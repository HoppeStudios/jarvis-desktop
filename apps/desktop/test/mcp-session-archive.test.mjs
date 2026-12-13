import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createMcpControlController, McpControlServer } = await import("../electron/main/mcp-control.ts");
const { createLanOrganization } = await import("../electron/main/lan-webui/organization.ts");
const { readSidebarBackup, writeSidebarBackup } = await import("../electron/main/sidebar-preferences.ts");

test("archive running self through MCP, preserve metadata, survive stale sidebar writes and restart", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-archive-"));
  const original = { openProjectPaths: ["C:/project"], projectMeta: { project: { pinned: true } },
    sessionMeta: { self: { pinned: true, manualTitle: true }, other: { archived: false } },
    sessionView: { self: { scroll: 42 } }, extra: "preserved" };
  writeSidebarBackup(dataDir, original);
  const events = [], calls = [];
  const organization = createLanOrganization({ dataDir, notify: event => events.push(event) });
  const running = { sessionId: "self", turnId: "active-turn", running: true };
  const controller = createMcpControlController({ organization,
    readSidebarPreferences: () => organization.overlay(readSidebarBackup(dataDir)),
    channels: { sessionList: "list" }, invoke: async (channel, args) => {
      calls.push({ channel, args });
      assert.equal(channel, "list", "archive must not abort, configure, select or stop a session");
      return { sessions: [{ id: "self", title: "self" }, { id: "other" }] };
    } });
  const server = new McpControlServer({ dataDir, controller, channels: {}, invoke: async () => {}, port: 0 });
  const info = await server.start();
  t.after(async () => { await server.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  const initialized = await fetch(info.url, { method: "POST", headers: {
    Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } }) });
  const sessionId = initialized.headers.get("Mcp-Session-Id");
  await initialized.json();
  const call = async (name, args) => {
    const response = await fetch(info.url, { method: "POST", headers: {
      Authorization: `Bearer ${info.token}`, "Content-Type": "application/json", "Mcp-Session-Id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return (await response.json()).result;
  };
  const result = await call("pi_session_archive", { sessionId: "self" });
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text), { sessionId: "self", archived: true });
  assert.deepEqual(running, { sessionId: "self", turnId: "active-turn", running: true });
  assert.deepEqual(events[0].patches, [{ kind: "session", key: "self", patch: { archived: true } }]);
  const expected = structuredClone(original); expected.sessionMeta.self.archived = true;
  assert.deepEqual(readSidebarBackup(dataDir), expected);
  writeSidebarBackup(dataDir, organization.overlay(original));
  organization.ack(events[0].seq);
  assert.deepEqual(createLanOrganization({ dataDir }).read().sessionMeta.self, expected.sessionMeta.self);
  assert.equal((await controller.invoke({ operation: "session/list", args: [] })).sessions.length, 1);
  assert.equal((await controller.invoke({ operation: "session/list", args: [{ includeArchived: true }] })).sessions[0].archived, true);
  assert.deepEqual(await controller.invoke({ operation: "session/archive", args: ["self"] }), { sessionId: "self", archived: true });
  const before = events.length;
  for (const args of [[], [""], [" self "], [42], ["self", {}]]) {
    await assert.rejects(() => controller.invoke({ operation: "session/archive", args }), error => error.code === "INVALID_PARAMS");
  }
  await assert.rejects(() => controller.invoke({ operation: "session/archive", args: ["missing"] }), error => error.code === "NOT_FOUND");
  assert.equal(events.length, before);
  assert.ok(calls.every(call => call.channel === "list"));
});
