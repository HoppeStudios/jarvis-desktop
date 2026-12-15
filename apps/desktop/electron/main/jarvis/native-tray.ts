import type { NativeJarvisDriver } from "./native-driver";
type Labels = { nativeUnavailable: string; nativePaused: string; nativeListening: string; nativeStarting: string; nativeResume: string; nativePause: string; nativeEnd: string };
/** Existing tray only; no window, input injection, or independent activation. */
export function nativeJarvisMenu(driver: Pick<NativeJarvisDriver, "snapshot" | "command"> | null, labels: Labels, quitting: boolean, failed: () => void) {
  const status = driver?.snapshot();
  const command = (action: "pause" | "resume" | "end") => { void driver?.command(action).catch(failed); };
  return [
    { label: !status || status.error ? labels.nativeUnavailable : status.paused ? labels.nativePaused : status.listening ? labels.nativeListening : labels.nativeStarting, enabled: false },
    { label: status?.paused ? labels.nativeResume : labels.nativePause, enabled: Boolean(status) && !quitting, click: () => command(status?.paused ? "resume" : "pause") },
    { label: labels.nativeEnd, enabled: Boolean(status?.desired) && !quitting, click: () => command("end") },
  ];
}
