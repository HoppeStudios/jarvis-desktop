import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/** Existing Inbox CLI only. No second database or human-answer operation. */
export function createNativeQueuePort(root = join(process.env.LOCALAPPDATA ?? "", "JarvisWake")) {
  async function run(operation: "tick" | "cooldown"): Promise<Record<string, unknown>> {
    if (!isAbsolute(root)) throw new Error("Canonical queue location unavailable");
    const file = await open(join(root, "inbox-runtime.json"), "r");
    let runtime: { node?: unknown };
    try {
      const buffer = Buffer.alloc(16385);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 16384) throw new Error("Queue metadata limit");
      runtime = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8").replace(/^\uFEFF/, ""));
    } finally { await file.close(); }
    if (typeof runtime.node !== "string" || !isAbsolute(runtime.node)) throw new Error("Pinned queue runtime unavailable");
    const text = await new Promise<string>((resolve, reject) => {
      execFile(runtime.node as string, ["--disable-warning=ExperimentalWarning", join(root, "Inbox", "cli.mjs"), operation],
        { windowsHide: true, timeout: 8000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
        (error, stdout) => error ? reject(new Error("Canonical queue unavailable")) : resolve(stdout));
    });
    const result: unknown = JSON.parse(text);
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid queue receipt");
    return result as Record<string, unknown>;
  }
  return {
    read: async () => {
      const packet = await run("tick");
      if (!Array.isArray(packet.pending) || packet.pending.length > 10000 ||
        packet.lastInvitation !== null && packet.lastInvitation !== undefined &&
        (!Number.isSafeInteger(packet.lastInvitation) || Number(packet.lastInvitation) < 0)) throw new Error("Invalid queue observation");
      return { pendingCount: packet.pending.length, lastInvitation: Number(packet.lastInvitation ?? 0) };
    },
    cooldown: async () => { if ((await run("cooldown")).recorded !== true) throw new Error("Cooldown not recorded"); },
  };
}
