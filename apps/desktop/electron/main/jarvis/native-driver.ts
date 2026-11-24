import { randomUUID } from "node:crypto";
import type { LiveAutomationControl, LiveAutomationResult } from "@pi-desktop/shared";

export type NativeStatus = { ownerId: string; paused: boolean; listening: boolean; desired: boolean; intentSequence: number; error: string | null; pollIntervalSeconds?: number };
type Packet = { configured: boolean; status: NativeStatus | null; error: string | null; controls: LiveAutomationControl[] };
type Host = { call<T>(method: string, params?: unknown): Promise<T> };
type Queue = { pendingCount: number; lastInvitation: number };
type Dependencies = {
  host: () => Host | null;
  enabled: () => Promise<{ enabled: boolean; queue: boolean }>;
  automation: { status: () => Promise<unknown>; control: (request: LiveAutomationControl) => Promise<LiveAutomationResult> };
  queue: { read: () => Promise<Queue>; cooldown: () => Promise<void> };
  changed: (status: NativeStatus | null) => void;
  failure: () => void;
  now?: () => number;
};

/** Thin private Host/Live orchestrator; no recognition or invitation policy. */
export class NativeJarvisDriver {
  private timer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  private pumping = false;
  private boundHost: Host | null = null;
  private status: NativeStatus | null = null;
  private queueValue: { value: Queue; at: number } | undefined;
  private queueRead: Promise<void> | undefined;
  private nextQueuePoll = 0;
  private readonly running = new Map<string, LiveAutomationControl>();
  private readonly seen = new Set<string>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly deps: Dependencies;
  constructor(deps: Dependencies) { this.deps = deps; }
  private now() { return this.deps.now?.() ?? Date.now(); }
  start() {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => { void this.poll(); }, 1000);
    this.timer.unref();
    void this.poll();
  }
  snapshot() { return this.status; }
  private current(host: Host) { return !this.disposed && this.deps.host() === host; }
  private publish(packet: Packet) {
    this.status = packet.status ? { ...packet.status, error: packet.error ?? packet.status.error } : null;
    this.deps.changed(this.status);
  }
  private accept(host: Host, packet: Packet) {
    if (!this.current(host)) return;
    this.publish(packet);
    for (const request of packet.controls) {
      if (this.seen.has(request.requestId)) continue;
      if (this.seen.size >= 4096 || this.running.size >= 8 && request.action !== "end") {
        this.deps.failure();
        void host.call("jarvis.native.control", { operation: "shutdown" }).catch(this.deps.failure);
        continue;
      }
      this.seen.add(request.requestId);
      const ownerId = packet.status?.ownerId;
      if (!ownerId) { this.deps.failure(); continue; }
      this.running.set(request.requestId, request);
      const task = this.execute(host, ownerId, request);
      this.tasks.add(task);
      void task.finally(() => this.tasks.delete(task));
    }
  }
  private async execute(host: Host, ownerId: string, request: LiveAutomationControl) {
    let response: { ok: true; result: LiveAutomationResult } | { ok: false };
    try {
      if (request.presenceGreeting) await this.deps.queue.cooldown();
      if (!this.current(host)) return;
      const result = await this.deps.automation.control(request);
      response = { ok: true, result };
      if (!this.current(host)) {
        if (request.action !== "end") await this.cancel(request);
        return;
      }
    } catch { response = { ok: false }; }
    finally { this.running.delete(request.requestId); }
    if (!this.current(host)) return;
    try {
      this.accept(host, await host.call<Packet>("jarvis.native.control", { operation: "receipt", ownerId, request, response }));
    } catch { this.deps.failure(); }
  }
  private refreshQueue(host: Host) {
    if (this.queueRead) return;
    this.queueRead = (async () => {
      const started = this.now();
      try {
        const value = await this.deps.queue.read();
        if (this.current(host)) this.queueValue = { value, at: started };
      } catch { if (this.current(host)) this.queueValue = undefined; }
    })().finally(() => { this.queueRead = undefined; });
  }
  async poll() {
    if (this.disposed || this.pumping) return;
    this.pumping = true;
    try {
      const host = this.deps.host();
      if (!host) { this.status = null; this.deps.changed(null); return; }
      if (this.boundHost !== host) {
        this.boundHost = host; this.status = null; this.queueValue = undefined; this.seen.clear();
        for (const request of this.running.values()) if (request.action !== "end") void this.cancel(request);
      }
      const settings = await this.deps.enabled();
      if (!this.current(host)) return;
      const packet = await host.call<Packet>("jarvis.native.control", { operation: "sync", enabled: settings.enabled });
      this.accept(host, packet);
      if (!this.current(host) || !packet.status || !settings.enabled) return;
      if (settings.queue && !packet.status.paused && this.now() >= this.nextQueuePoll) {
        this.nextQueuePoll = this.now() + (packet.status.pollIntervalSeconds ?? 2) * 1000;
        this.refreshQueue(host);
      }
      const pollStarted = this.now();
      const status = await this.deps.automation.status();
      if (!this.current(host)) return;
      const queue = settings.queue && this.queueValue && this.now() - this.queueValue.at <= 3000 ? this.queueValue.value : null;
      this.accept(host, await host.call<Packet>("jarvis.native.control", { operation: "tick", ownerId: packet.status.ownerId, pollStarted, status, queue }));
    } catch { this.status = null; this.deps.changed(null); this.deps.failure(); }
    finally { this.pumping = false; }
  }
  async drain() { await Promise.allSettled([...this.tasks]); }
  async disable() {
    const host = this.deps.host();
    if (!host || this.disposed) return;
    this.accept(host, await host.call<Packet>("jarvis.native.control", { operation: "sync", enabled: false }));
  }
  async command(action: "resume" | "pause" | "end" | "toggle" | "new-chat") {
    const host = this.deps.host(), status = this.status;
    if (this.disposed || !host || host !== this.boundHost || !status) throw new Error("JARVIS_NATIVE_UNAVAILABLE");
    const settings = await this.deps.enabled();
    if (!this.current(host) || !settings.enabled) throw new Error("JARVIS_NATIVE_UNAVAILABLE");
    this.accept(host, await host.call<Packet>("jarvis.native.control", { operation: "command", ownerId: status.ownerId, action }));
  }
  private async cancel(request: LiveAutomationControl) {
    try { await this.deps.automation.control({ requestId: randomUUID(), action: "end", expectedRequestId: request.requestId }); }
    catch { this.deps.failure(); }
  }
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const host = this.boundHost;
    await Promise.allSettled([...this.running.values()].filter(request => request.action !== "end").map(request => this.cancel(request)));
    if (host) { try { await host.call("jarvis.native.control", { operation: "shutdown" }); } catch { this.deps.failure(); } }
    this.status = null; this.deps.changed(null);
  }
}
