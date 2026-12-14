import i18n from "i18next";
import { api } from "../../lib/api";
import { isRemoteSession } from "../../lib/remote-session-safety";
import { normalizeProjectPath } from "../../lib/sidebar-preferences";
import type { StoreAccess } from "./types";

/** Renderer projection only: the Host owns admission, pending intent and commit. */
export async function moveSessionProject(
  { get, set }: StoreAccess, id: string, projectPath: string | null,
): Promise<boolean> {
  const state = get();
  const session = state.sessions.find((item) => item.id === id);
  if (!id || !session || session.worktree || session.source === "pi-native" || isRemoteSession(session)) return false;
  const destinationKey = projectPath === null ? null : normalizeProjectPath(projectPath);
  if (projectPath !== null && !destinationKey) return false;
  if ((normalizeProjectPath(session.projectPath) || null) === destinationKey && !session.pendingProjectMove) return true;
  if (
    destinationKey !== null &&
    !state.openProjectPaths.some(
      (path) => normalizeProjectPath(path) === destinationKey,
    )
  ) {
    return false;
  }
  const result = await api.moveSessionProject(id, projectPath);
  if (result.status === "queued") {
    // A committed refresh may have overtaken the IPC response. Never restore
    // stale pending state over a session that already changed effective project.
    const effective = get().sessions.find((item) => item.id === id);
    if (!effective || normalizeProjectPath(effective.projectPath) !== normalizeProjectPath(result.session.projectPath)) return true;
    set((current) => ({ sessions: current.sessions.map((item) => item.id === id
      ? { ...item, pendingProjectMove: result.pendingProjectMove } : item) }));
    get().showToast(i18n.t("nav.sessionMoveQueued"), { variant: "success" });
    return true;
  }
  set((current) => ({
    sessions: current.sessions.map((item) =>
      item.id === id ? { ...item, ...result.session, projectPath: result.session.projectPath ?? undefined } : item,
    ),
  }));
  // The active session decides the visible project: follow it so the
  // composer, file tree, and project instructions match the new owner.
  // Re-selecting aligns the workspace while keeping the conversation.
  if (get().activeSessionId === id) await get().selectSession(id, { record: false });
  return true;
}
