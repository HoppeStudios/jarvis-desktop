import type { BrowserWindow } from "electron";
import { IPC } from "@pi-desktop/shared";
import { liveOwnerFromWebContents, liveOwnerFrame } from "../live-voice/owner";

/** Same trusted-frame route for the native tray and the existing settings IPC. */
export function showJarvisSettings(window: BrowserWindow | null) {
  const fail = () => Object.assign(new Error("Live owner unavailable"), { errorCode: "LIVE_INVALID_OWNER" });
  if (!window || window.isDestroyed()) throw fail();
  const identity = liveOwnerFromWebContents(window, window.webContents);
  const frame = identity && liveOwnerFrame(window, identity);
  if (!frame) throw fail();
  frame.send(IPC.event.liveVoiceWidgetAction, { action: "settings" });
  window.showInactive();
  return { dispatched: true, visible: window.isVisible() };
}
