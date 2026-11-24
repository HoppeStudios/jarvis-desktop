import { IPC } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

const invalid = (): never => { throw Object.assign(new Error("Invalid phone command"), { errorCode: "INVALID_PARAMS" }); };
function parse(raw: unknown, keys: string[]): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== keys.length || keys.some(key => typeof value[key] !== "string" ||
    !(key === "expectedOwnerId" ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).test(value[key] as string))) return invalid();
  return value as Record<string, string>;
}

/** Main renderer only: not registered with the plugin or external MCP gateways. */
export function registerJarvisPhoneIpc({ registrar, getHost }: {
  registrar: IpcRegistrar;
  getHost: () => Pick<HostProcess, "call"> | null;
}) {
  const call = (command: Record<string, string>) => {
    const host = getHost();
    if (!host) throw Object.assign(new Error("Phone transport unavailable"), { errorCode: "JARVIS_PHONE_UNAVAILABLE" });
    return host.call("jarvis.phone.control", command);
  };
  registrar.handleWithEvent(IPC.invoke.jarvisPhoneStatus, async (event, raw?: unknown) => {
    registrar.assertMainWindowSender(event);
    if (raw !== undefined) invalid();
    return call({ action: "status" });
  });
  registrar.handleWithEvent(IPC.invoke.jarvisPhonePair, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    return call({ action: "pair", ...parse(raw, ["requestId", "expectedOwnerId"]) });
  });
  registrar.handleWithEvent(IPC.invoke.jarvisPhoneRevoke, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    return call({ action: "revoke", ...parse(raw, ["requestId", "deviceId", "expectedOwnerId"]) });
  });
}
