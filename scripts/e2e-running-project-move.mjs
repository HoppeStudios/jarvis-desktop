#!/usr/bin/env node
/** Isolated real Host + production IPC admission, coordination, terminal runtime
 * and launch resolver. No live chat/provider/Electron instance is contacted.
 * Provider, plugin and sidecar adapters are deterministic external boundaries. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { register } from "node:module";
import ts from "typescript";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC, ErrorCodes } = await import("../packages/shared/dist/index.js");
const moves = await import("../apps/desktop/electron/main/runtime/session-project-move.ts");
const { createSessionCoordination } = await import("../apps/desktop/electron/main/runtime/session-coordination.ts");
const { createPlanRuntime } = await import("../apps/desktop/electron/main/runtime/plans.ts");
const { createSessionLaunchRuntime } = await import("../apps/desktop/electron/main/runtime/session-launch.ts");
const temp = await mkdtemp(path.join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-running-project-move-"));
const host = new Host(resolveHostBinary(), path.join(temp, "profile"));
const activeTurns = new Map(), sessionProjects = new Map(), handlers = new Map(), retired = [];
const roots = new Map(), auth = new Map();
const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
let executing = false;
const sidecar = {
  async call(method, { sessionId }) {
    assert.equal(method, "agent.disposeSession");
    assert.equal(executing, false, "never dispose the runtime executing the self-request");
    retired.push(sessionId);
  },
  clearProjectInstructionRoot: (id) => roots.delete(id), setProjectInstructionRoot: (id, root) => roots.set(id, root),
  clearVendorAuthBindings: (id) => auth.delete(id), setVendorAuthBindings: (id, value) => auth.set(id, value),
};
// Only unused IPC domains are substituted. The move handler and its mutex,
// persistence and rebind collaborators are the shipped implementations.
const ipcFile = new URL("../apps/desktop/electron/main/ipc/session-ipc.ts", import.meta.url);
const { outputText } = ts.transpileModule(fs.readFileSync(ipcFile, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const module = { exports: {} };
new Function("require", "exports", "module", outputText)((id) => ({
  electron: { shell: {} }, "node:fs": fs, "node:path": path,
  "@pi-desktop/shared": { IPC, ErrorCodes }, "../runtime/session-project-move": moves,
  "../importers": {}, "../services/session-collaboration": {}, "../services/session-search": {},
  "../bootstrap/remote-hosts.js": {}, "../codex/codex-chat-bridge": {}, "../jarvis/execution-policy": {},
})[id] ?? assert.fail(`Unexpected dependency ${id}`), module.exports, module);
module.exports.registerSessionIpc({
  registrar: { handle: (channel, handler) => handlers.set(channel, handler) }, getHost: () => host,
  getSidecar: () => sidecar, dataDir: temp, activeTurns, sessionProjects,
  acquireSessionOperation: coordination.acquireSessionOperation, logger: { app() {} },
  sessionCapabilityContext: async () => ({ providers: [], defaults: {} }), enrichSession: (s) => s,
});
const runtimeState = { host, sidecar, agentHostBridge: null };
const plan = createPlanRuntime({
  runtimeState, planState: { approvedExecutionDrain: null }, coordination, logger: { app() {} },
  sendToRenderer() {}, scheduledRunsBySession: new Map(), activeToolCalls: new Map(),
  planSubmissionTurnIds: new Set(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
  approvedExecutionTurns: new Map(), startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(),
  dispatchingApprovedExecutions: new Set(), inFlightExecutionFinishes: new Set(), pendingExecutionFinishes: new Map(),
  announceTurnEnded() {}, emitAgentEvent() {}, persistInterruptionMessage: async () => {},
  acquireSessionOperation: coordination.acquireSessionOperation, resolveAgentRuntimeLaunch: async () => assert.fail("unused"),
  reconcileSessionProject: (id) => moves.reconcileSessionProject(runtimeState, sessionProjects, id), isQuitting: () => false,
});
const provider = { id: "fixture", name: "Fixture", enabled: true, authKind: "none", apiStyle: "openai-chat",
  baseUrl: "http://127.0.0.1:1/v1", defaultModelId: "fixture-model", models: [] };
const launchHost = { isAvailable: () => true, call: (method, input) =>
  method === "providers.list" ? Promise.resolve({ providers: [provider] }) : host.call(method, input) };
const launch = createSessionLaunchRuntime({
  runtimeState: { ...runtimeState, host: launchHost }, sessionProjects, dataDir: temp, logger: { app() {} },
  userMcp: { setRecords() {}, async toolsForProject(project) {
    return [{ fullName: project?.endsWith("target") ? "target_mcp" : "source_mcp", description: "Fixture", serverId: "fixture" }];
  } },
  plugins: { listLoaded: () => [], getSkills: () => [], getAgentExtensions: () => [],
    getTools: () => ["source", "target"].map((pluginId) => ({ pluginId, fullName: pluginId + "_plugin", description: "Fixture" })) },
  vendorOAuth: { bindingFor: async () => undefined },
  modelsDevCatalog: { ensureLoaded: async () => {}, configureAccount() {}, findModel() {} },
  getWorkspacePath: () => null, pluginActiveInProject: (pluginId, project) => project?.endsWith(pluginId),
  bindingForModel: () => undefined, effectiveSubagentModelConfig: () => ({}), normalizeThinkingLevel: () => "off",
});
async function promptly(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("self move did not return promptly while its turn was running")), 5000);
  })]); } finally { clearTimeout(timer); }
}
const move = (id, projectPath) => promptly(handlers.get(IPC.invoke.sessionMoveProject)({ sessionId: id, projectPath }));
const snapshot = async (id) => (await host.call("session.get", { id, messageLimit: 10 })).session;
async function launchSnapshot(id) {
  const release = await coordination.acquireSessionOperation(id);
  try {
    await moves.settleProjectMove(host, id); // production prompt setup fence, BEFORE snapshot
    const session = await snapshot(id);
    const result = await launch.resolveAgentRuntimeLaunch(id, session, { defaultProviderId: provider.id, defaultModelId: provider.defaultModelId });
    roots.set(id, result.projectPath);
    return result;
  } finally { release(); }
}
try {
  const source = path.join(temp, "source"), target = path.join(temp, "target");
  for (const [directory, text] of [[source, "SOURCE ONLY RULES"], [target, "TARGET ONLY RULES"]]) {
    await mkdir(directory); await writeFile(path.join(directory, "AGENTS.md"), text);
  }
  await host.start();
  await host.call("session.create", { title: "Register target", projectPath: target });
  for (const status of ["completed", "aborted", "error", "restart"]) {
    const { session } = await host.call("session.create", { title: "Keep history", projectPath: source,
      mode: "agent", permissionMode: "ask", providerId: provider.id, modelId: provider.defaultModelId });
    const id = session.id;
    const before = await launchSnapshot(id);
    assert.match(JSON.stringify(before.sidecarParams.projectInstructions), /SOURCE ONLY RULES/);
    const { turnId } = await host.call("session.beginTurn", { sessionId: id }); activeTurns.set(id, turnId);
    const message = { id: `message-${status}`, role: "user", content: "Keep this transcript", status: "complete", createdAt: new Date().toISOString() };
    await host.call("session.appendMessage", { sessionId: id, turnId, message });
    const preserved = await snapshot(id), oldAuth = auth.get(id), retireCount = retired.length;
    executing = true;
    const result = await move(id, target); // must return while the blocking turn still exists
    assert.equal(result.status, "queued"); assert.equal(result.session.projectPath, before.projectPath);
    assert.equal(result.pendingProjectMove.blockingTurnId, turnId);
    assert.equal((await move(id, target)).pendingProjectMove.requestId, result.pendingProjectMove.requestId);
    assert.equal(roots.get(id), before.projectPath); assert.equal(sessionProjects.get(id), before.projectPath);
    assert.equal(auth.get(id), oldAuth); assert.equal(retired.length, retireCount);
    await host.call("session.queuePush", { sessionId: id, principal: "desktop", inputHash: "fixture", content: "Next prompt", permissionMode: "ask" });
    executing = false;
    if (status === "restart") { await host.restart(); activeTurns.delete(id); }
    else await plan.finishTurn(id, status, undefined, { turnId });
    const { entries } = await host.call("session.queueList", { sessionId: id }); assert.equal(entries.length, 1);
    const next = await launchSnapshot(entries[0].sessionId);
    assert.equal(path.normalize(next.projectPath), path.normalize(target));
    assert.match(JSON.stringify(next.sidecarParams.projectInstructions), /TARGET ONLY RULES/);
    assert.doesNotMatch(JSON.stringify(next.sidecarParams.projectInstructions), /SOURCE ONLY RULES/);
    assert.ok(next.sidecarParams.pluginTools.some((t) => t.name === "target_plugin"));
    assert.ok(next.sidecarParams.pluginTools.some((t) => t.name === "target_mcp"));
    assert.ok(!next.sidecarParams.pluginTools.some((t) => t.name === "source_plugin" || t.name === "source_mcp"));
    const settled = await snapshot(id);
    assert.equal(settled.id, id); assert.equal(settled.permissionMode, preserved.permissionMode);
    assert.equal(settled.providerId, preserved.providerId); assert.equal(settled.modelId, preserved.modelId);
    assert.deepEqual(settled.messages, preserved.messages); assert.equal(settled.pendingProjectMove, null);
    await host.call("session.endTurn", { turnId, status: "error", createNotification: false });
    assert.equal((await snapshot(id)).projectPath, settled.projectPath, "terminal replay is inert");
    const nextTurn = await host.call("session.beginTurn", { sessionId: id });
    assert.ok(nextTurn.turnId);
    await host.call("session.queueRemove", { id: entries[0].id });
    await host.call("session.appendMessage", { sessionId: id, turnId: nextTurn.turnId,
      message: { ...message, id: `next-${status}`, content: entries[0].content } });
    await host.call("session.endTurn", { turnId: nextTurn.turnId, status: "completed", createNotification: false });
  }
  console.log("PASS E2E-SESSION-running-project-move: self-request/source scope/terminal statuses/restart/queued next launch/preservation");
} finally { executing = false; await host.stop(); await rm(temp, { recursive: true, force: true }); }
