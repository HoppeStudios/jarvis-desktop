import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { RuntimeState } from "./context";

/** Caller holds the session operation mutex. Never called by an executing move
 * tool when its request is queued: disposing that runtime would deadlock itself. */
export async function rebindCommittedProject(
  sessionId: string, projectPath: string | null,
  sessionProjects: Map<string, string | null>, sidecar: AgentSidecar | null,
): Promise<boolean> {
  if (sessionProjects.has(sessionId) && sessionProjects.get(sessionId) === projectPath) return false;
  if (sidecar) {
    await sidecar.call("agent.disposeSession", { sessionId });
    sidecar.clearProjectInstructionRoot(sessionId);
    sidecar.clearVendorAuthBindings(sessionId);
    if (projectPath) sidecar.setProjectInstructionRoot(sessionId, projectPath);
  }
  sessionProjects.set(sessionId, projectPath);
  return true;
}

/** Caller holds the operation lease; launch paths always fence before their snapshot. */
export async function reconcileSessionProject(
  runtimeState: RuntimeState, sessionProjects: Map<string, string | null>, sessionId: string,
) {
  const host = runtimeState.host;
  if (!host) throw new Error("host unavailable");
  await settleProjectMove(host, sessionId);
  const { session } = await host.call<{ session?: { projectPath?: string | null } }>("session.get", {
    id: sessionId, messageLimit: 1, contentLimit: 1,
  });
  if (!session) throw new Error("Session not found");
  return rebindCommittedProject(sessionId, session.projectPath?.trim() || null, sessionProjects, runtimeState.sidecar);
}

/** Settle before reading any launch snapshot, including after process recovery. */
export async function settleProjectMove(host: HostProcess, sessionId: string): Promise<void> {
  await host.call("session.settleProjectMove", { sessionId });
}
