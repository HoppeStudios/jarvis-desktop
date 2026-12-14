import { readComposerSourceSync, readMainSourceSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const protocol = read("../../../packages/shared/src/protocol.ts");
const rpc = read("../../../crates/host-core/src/rpc/mod.rs");
const main = readMainSourceSync();
const mcpControl = read("../electron/main/mcp-control.ts");
const api = read("../src/lib/api.ts");
const sidebar = read("../src/components/Sidebar.tsx");
const sidebarPreferences = read("../src/lib/sidebar-preferences.ts");
const composer = readComposerSourceSync();
const sessionsCss = read("../src/styles/sessions.css");
const composerCss = read("../src/styles/composer.css");

test("session project moves are host-owned requests with an immediate busy backstop", () => {
  assert.match(protocol, /sessionMoveProject:\s*"pi-desktop\/session\/moveProject"/);
  assert.match(rpc, /"session\.moveProject" \| "session\.settleProjectMove"/);
  const moves = read("../../../crates/host-core/src/session_project_moves.rs");
  assert.match(moves, /pub fn request/);
  assert.match(moves, /pub fn settle/);
  assert.match(moves, /if session_has_running_turn\(db, id\)\?/);
  assert.match(moves, /MoveSessionProjectResult::Busy/);
  assert.match(moves, /project_path: Option<String>/);
  assert.doesNotMatch(moves, /transcripts::/);
});

test("running self requests return queued before runtime rebinding or settlement waits", () => {
  const handler = main.match(/IPC\.invoke\.sessionMoveProject,[\s\S]*?\n  \);\n/)?.[0] ?? "";
  assert.match(handler, /"session\.moveProject", \{ sessionId, projectPath \}/);
  assert.match(handler, /result.status === "queued" \|\| activeTurns.has\(sessionId\)/);
  assert.doesNotMatch(handler, /waitForTurnSettlement|Cannot move a running session/);
  assert.match(handler, /rebindCommittedProject/);
  const rebind = read("../electron/main/runtime/session-project-move.ts");
  assert.match(rebind, /clearProjectInstructionRoot/);
  assert.match(rebind, /clearVendorAuthBindings/);
  assert.match(rebind, /agent.disposeSession/);
  assert.match(mcpControl, /spec\("sessionMoveProject", "session\/moveProject"/);
});

test("renderer keeps the effective project while a request is pending", () => {
  assert.match(api, /IPC\.invoke\.sessionMoveProject/);
  const action = read("../src/stores/slices/session-project-move.ts");
  assert.match(action, /result.status === "queued"/);
  assert.match(action, /pendingProjectMove: result.pendingProjectMove/);
  assert.match(action, /state.openProjectPaths.some/);
  assert.doesNotMatch(action, /if \(state.runningSessions/);
});

test("sidebar sessions drag onto project groups without a menu fallback", () => {
  assert.match(sidebar, /const SESSION_DRAG_MIME = "application\/x-pi-desktop-session";/);
  assert.match(sidebar, /draggable=\{!session.worktree && session.source !== "pi-native" && !isRemoteSession\(session\)\}/);
  assert.match(sidebar, /if \(session.worktree \|\| session.source === "pi-native" \|\| isRemoteSession\(session\)\)[\s\S]*?event\.preventDefault\(\)/);
  assert.match(sidebar, /beginSessionDrag\(event, session\.id\)/);
  assert.match(sidebar, /onDragEnd=\{endSessionDrag\}/);
  assert.match(sidebar, /is-dragging/);
  assert.match(sidebar, /onProjectDropTargetOver\(event, entry\)/);
  assert.match(sidebar, /onProjectDropTargetDrop\(event, entry\)/);
  assert.match(sidebar, /dropProjectKey === entry\.key \? "is-drop-target" : ""/);
  assert.doesNotMatch(sidebar, /data-action="move-session-to-project"/);
  assert.doesNotMatch(sidebar, /nav\.moveToProject/);
  assert.match(sidebar, /disabled: Boolean\(runningSessions\[session\.id\]\)/);
  // A drag inside the same project group must not offer itself as a target.
  assert.match(
    sidebar,
    /normalizeProjectPath\(dragged\.projectPath\) === entry\.key/,
  );
});

test("dropping a folder on the projects list adds or switches that project", () => {
  assert.match(sidebar, /onDragOver=\{onProjectsAreaDragOver\}/);
  assert.match(sidebar, /onDrop=\{onProjectsAreaDrop\}/);
  const dropBlock = sidebar.match(
    /const onProjectsAreaDrop = async[\s\S]*?\n  \};\n/,
  )?.[0] ?? "";
  assert.match(dropBlock, /composerDropItems\(event\.dataTransfer, api\.getDroppedFilePath\)/);
  assert.match(dropBlock, /item\.isDirectory/);
  assert.match(dropBlock, /await activateProject\(directory\.path!\)/);
  assert.match(dropBlock, /nav\.dropFolderToAddProject/);
  assert.match(sessionsCss, /\.project-group\.is-drop-target\s*\{[\s\S]*?outline:/);
  assert.match(sessionsCss, /\.thread-item\.is-dragging\s*\{[\s\S]*?opacity: 0\.5/);
});

test("a composer folder drop asks for an explicit project decision", () => {
  const dropBlock = composer.match(
    /const onComposerDrop = \([\s\S]*?\n  \};\n/,
  )?.[0] ?? "";
  assert.match(dropBlock, /const directories = items\.filter\(\(item\) => item\.isDirectory\)/);
  assert.match(dropBlock, /const files = items\.filter\(\(item\) => !item\.isDirectory\)/);
  // Files attach; directories are held for a decision, never attached blindly.
  assert.match(dropBlock, /if \(directories\.length\) setDroppedDirectories\(directories\)/);
  assert.match(dropBlock, /if \(files\.length\) void attachDroppedItems\(files\)/);
  assert.doesNotMatch(dropBlock, /attachDroppedItems\(items\)/);
  assert.match(composer, /data-action="open-dropped-folder-project"/);
  assert.match(composer, /data-action="reference-dropped-folder"/);
  assert.match(composer, /activateProject\(directory\.path\)/);
  assert.match(composer, /void attachDroppedItems\(directories\)/);
  assert.match(composerCss, /\.composer-directory-drop\s*\{/);
});

test("new drag/drop copy ships in the reviewed locales", () => {
  const en = read("../../../packages/i18n/src/locales/en/index.ts");
  const zhCN = read("../../../packages/i18n/src/locales/zh-CN/index.ts");
  const zhTW = read("../../../packages/i18n/src/locales/zh-TW/index.ts");

  for (const source of [en, zhCN, zhTW]) {
    for (const key of [
      "sessionMoved",
      "moveRunningSessionBlocked",
      "moveSessionUnavailable",
      "dropFolderToAddProject",
      "dismissFolderDrop",
      "droppedFolder",
      "openAsProject",
      "referenceFolder",
    ]) {
      assert.match(source, new RegExp(`${key}:`));
    }
  }
});

test("drag state cannot outlive the dragged row or trust a stale id", () => {
  // A row can unmount mid-drag (sort refresh, archive, delete) before its own
  // dragend fires, so the drag session is also cleared from the window.
  assert.match(sidebar, /window\.addEventListener\("dragend", clearDragState\)/);
  assert.match(sidebar, /window\.addEventListener\("drop", clearDragState, true\)/);

  const overBlock = sidebar.match(
    /const onProjectDropTargetOver = \([\s\S]*?\n  \};\n/,
  )?.[0] ?? "";
  const dropBlock = sidebar.match(
    /const onProjectDropTargetDrop = \([\s\S]*?\n  \};\n/,
  )?.[0] ?? "";
  // The transfer payload wins over renderer state in both directions, and an
  // unknown id is dropped rather than moving a session the user never dragged.
  assert.match(overBlock, /const sessionId = sessionIdForDragOver\(event\.dataTransfer, draggingSessionId\);/);
  assert.match(dropBlock, /const sessionId = sessionIdFromDrag\(event\.dataTransfer\);/);
  assert.match(sidebar, /Array\.from\(dataTransfer\.types\)\.includes\(SESSION_DRAG_MIME\)/);
  assert.doesNotMatch(sidebar, /sessionIdFromDrag\(event\.dataTransfer\) \?\? draggingSessionId/);
  assert.match(dropBlock, /if \(!dragged\) return;/);
  // A drop without a session payload belongs to the native folder handler.
  assert.match(dropBlock, /const dragged = sessionId/);
  assert.match(
    sidebar,
    /onDragLeave=\{\(event\) => \{[\s\S]*?event\.currentTarget\.contains\(relatedTarget\)/,
  );
});

test("session move and prompt setup share a per-session critical section", () => {
  assert.match(main, /const sessionOperationTails = new Map<string, Promise<void>>\(\)/);
  assert.match(main, /async function acquireSessionOperation\(sessionId: string\)/);
  const moveHandler = main.match(
    /IPC\.invoke\.sessionMoveProject,[\s\S]*?\n  \);\n/,
  )?.[0] ?? "";
  assert.match(moveHandler, /acquireSessionOperation\(sessionId\)/);
  assert.match(moveHandler, /finally \{[\s\S]*?releaseSessionOperation\(\)/);
  const promptHandler = main.match(
    /handle\(IPC\.invoke\.agentPrompt,[\s\S]*?\n  \}\);\n\n  handle\(IPC\.invoke\.agentCompact/,
  )?.[0] ?? "";
  assert.match(promptHandler, /acquireSessionOperation\(req\.sessionId\)/);
  assert.match(promptHandler, /finally \{[\s\S]*?releaseSessionOperation\(\)/);
  const planDispatch = main.match(
    /async function dispatchApprovedPlan\([\s\S]*?\n\}\n\nasync function drainApprovedPlanExecutions/,
  )?.[0] ?? "";
  assert.match(planDispatch, /acquireSessionOperation\(initial\.sessionId\)/);
  assert.match(sidebar, /window\.addEventListener\("dragend", clearDragState\)/);
});

test("drag ordering keeps priority buckets and rejects malformed ranks", () => {
  assert.match(sidebar, /sameProjectReorderBucket\(source\.meta, target\.meta\)/);
  assert.match(sidebar, /const source = projectEntries\[sourceIndex\]/);
  assert.match(sidebarPreferences, /Number\.isSafeInteger\(value\)/);
  assert.match(sidebarPreferences, /manualOrder\(meta\[ak\]\?\.order\)/);
});
