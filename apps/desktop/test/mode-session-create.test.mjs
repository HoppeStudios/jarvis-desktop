import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as jarvisExecutionPolicy from "../electron/main/jarvis/execution-policy.ts";
import * as sessionProjectMoves from "../electron/main/runtime/session-project-move.ts";
import { IPC, ErrorCodes, isModeId } from "@pi-desktop/shared";

// Execute the production registrar with only external services replaced.
const source = readFileSync(new URL("../electron/main/ipc/session-ipc.ts", import.meta.url), "utf8");
const module = { exports: {} };
const imports = {
  "../codex/codex-chat-bridge": { getCodexChatBridge: () => undefined },
  electron: { shell: {} }, "node:fs": {}, "node:path": {},
  "@pi-desktop/shared": { IPC, ErrorCodes, isModeId }, "../importers": {},
  "../services/session-collaboration": {}, "../bootstrap/remote-hosts.js": {},
  "../services/session-search": {},
  "../jarvis/execution-policy": jarvisExecutionPolicy,
  "../runtime/session-project-move": sessionProjectMoves,
};
new Function("require", "exports", "module", ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText)((id) => {
  assert.ok(Object.hasOwn(imports, id), `unexpected dependency: ${id}`);
  return imports[id];
}, module.exports, module);

test("creating a Goal or custom session persists its selected snapshot before returning", async () => {
  for (const mode of ["goal", "review"]) {
    const handlers = new Map();
    const calls = [];
    const snapshot = { id: mode, stages: [{ id: "work" }] };
    const host = { async call(method, input) {
      calls.push([method, input]);
      return { session: { id: "s", mode } };
    } };
    module.exports.registerSessionIpc({
      registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
      getHost: () => host, getSidecar: () => null, logger: { app() {} },
      sessionCapabilityContext: async () => ({ providers: [], defaults: {} }),
      enrichSession: session => session,
      modeCatalog: { snapshotFor: async id => { assert.equal(id, mode); return snapshot; } },
    });
    await handlers.get(IPC.invoke.sessionCreate)({ mode });
    assert.deepEqual(calls, [
      ["session.create", { mode, modeSnapshot: snapshot }],
    ]);
  }
});

test("failed capability reads prevent creation and cannot leave an undisclosed session", async () => {
  const handlers = new Map();
  module.exports.registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async () => assert.fail("failed enrichment still created a session") }),
    getSidecar: () => null,
    modeCatalog: { snapshotFor: async () => undefined },
    sessionCapabilityContext: async () => { throw new Error("providers unavailable"); },
  });
  await assert.rejects(() => handlers.get(IPC.invoke.sessionCreate)(), /providers unavailable/);
});

test("invalid create input fails before catalog lookup or Host mutation", async () => {
  const handlers = new Map();
  module.exports.registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async () => assert.fail("invalid input reached Host") }),
    getSidecar: () => null,
    modeCatalog: { snapshotFor: async () => assert.fail("invalid mode reached catalog") },
  });
  for (const input of [null, [], "goal", { mode: 7 }, { mode: null }, { mode: "Bad Id" }]) {
    await assert.rejects(() => handlers.get(IPC.invoke.sessionCreate)(input), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
});

test("the configuration IPC forwards Qwen and Astra selections with Jarvis enabled", async () => {
  const handlers = new Map();
  const calls = [];
  let saved = { id: "local-session", mode: "agent", providerId: "openai", modelId: "gpt-6.1-sol" };
  const host = { async call(method, input) {
    assert.equal(method, "session.configure");
    calls.push(input);
    saved = { ...saved, ...input };
    return { session: saved };
  } };
  module.exports.registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => null,
    logger: { app() {} }, plugins: { broadcastEvent() {} },
    sessionCapabilityContext: async () => ({ providers: [], defaults: { jarvisEnabled: true } }),
    enrichSession: session => session,
    modeCatalog: { snapshotFor: async () => undefined },
  });
  for (const [providerId, modelId] of [["basalt", "Qwen4-35B-A3B-Unbound"], ["openai", "gpt-6.2-astra"]]) {
    const result = await handlers.get(IPC.invoke.sessionConfigure)("local-session", {
      mode: "agent", providerId, modelId, thinkingLevel: "medium",
    });
    assert.equal(calls.at(-1).modelId, modelId);
    assert.equal(result.session.modelId, modelId);
    assert.equal(result.session.providerId, providerId);
  }
});
