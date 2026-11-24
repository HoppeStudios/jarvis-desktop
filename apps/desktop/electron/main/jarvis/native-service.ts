import type { AppSettings } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { LiveVoiceAutomation } from "../live-voice/automation";
import { onConfirmedQuit } from "../bootstrap/confirmed-quit";
import { NativeJarvisDriver } from "./native-driver";
import { createNativeQueuePort } from "./native-queue-port";

let driver: NativeJarvisDriver | null = null;
const listeners = new Set<() => void>();
export const nativeJarvis = {
  current: () => driver,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  async disable() { await driver?.disable(); },
};
/** One process-owned driver, created by IPC/Live wiring and stopped on committed quit. */
export function installNativeJarvis(input: {
  getHost: () => HostProcess | null;
  automation: LiveVoiceAutomation;
  failure: () => void;
}) {
  if (process.platform !== "win32" || driver) return;
  driver = new NativeJarvisDriver({
    host: input.getHost, automation: input.automation, queue: createNativeQueuePort(),
    enabled: async () => {
      const settings = await input.getHost()?.call<AppSettings>("settings.get");
      return { enabled: settings?.jarvisEnabled === true, queue: settings?.jarvisQueueEnabled === true };
    },
    changed: () => { for (const listener of listeners) listener(); },
    failure: input.failure,
  });
  const owned = driver;
  onConfirmedQuit(() => { void owned.dispose().catch(input.failure); driver = null; listeners.clear(); });
  owned.start();
}
