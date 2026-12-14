#!/usr/bin/env node
// Disposable host RPC + real sidebar projection; no provider or live profile.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { createSession, beginTurn, endTurn } from "./e2e/session.mjs";
import { selectRecentSessions } from "../apps/desktop/src/lib/sidebar-recent-sessions.ts";

const scratch = await mkdtemp(join(tmpdir(), "pi-recency-e2e-"));
const host = new Host(resolveHostBinary(), join(scratch, "data"), { quiet: true });
const workspace = join(scratch, "workspace");
await mkdir(workspace);
const nextTime = async (after) => {
  while (Date.now() <= after) await setImmediate();
  return Date.now();
};
const list = async () => (await host.call("session.list")).sessions;
const ids = rows => selectRecentSessions(rows, new Set()).map(row => row.id);
try {
  await host.start();
  const a = await createSession(host, workspace, "Older chat");
  await nextTime(Date.parse(a.createdAt));
  const b = await createSession(host, workspace, "Newer chat");
  assert.deepEqual(ids(await list()), [b.id, a.id]);
  const at = await nextTime(Date.parse(b.createdAt));
  await host.call("session.appendMessage", { sessionId: a.id, message: {
    id: "prompt", role: "user", content: "User prompt", createdAt: new Date(at).toISOString(), status: "complete",
  }});
  assert.deepEqual(ids(await list()), [a.id, b.id]);
  const before = (await list()).find(row => row.id === b.id).conversationAt;
  const turn = await beginTurn(host, b.id);
  for (const role of ["tool", "assistant"]) {
    await host.call("session.appendMessage", { sessionId: b.id, turnId: turn, message: {
      id: role, role, content: "Background work", createdAt: new Date(at + 100000).toISOString(), status: "complete",
    }});
  }
  await assert.rejects(
    host.call("session.configure", { id: b.id, mode: "agent", permissionMode: "ask" }),
    error => error.errorCode === "PLAN_CONFIGURATION_BLOCKED",
    "active runtime configuration stays pinned; the renderer stages next-turn choices",
  );
  let rows = await list();
  assert.equal(rows.find(row => row.id === b.id).conversationAt, before);
  assert.deepEqual(ids(rows), [a.id, b.id]);
  await nextTime(at);
  await endTurn(host, turn);
  rows = await list();
  assert.deepEqual(ids(rows), [b.id, a.id]);
  const settled = rows.find(row => row.id === b.id).conversationAt;
  const aborted = await beginTurn(host, a.id);
  await endTurn(host, aborted, "aborted");
  assert.deepEqual(ids(await list()), [b.id, a.id]);
  for (const mode of ["plan", "goal"]) {
    const configured = await host.call("session.configure", {
      id: b.id, mode, permissionMode: "allow-everything",
    });
    assert.equal(configured.session.mode, mode);
    assert.equal(configured.session.permissionMode, "allow-everything");
    assert.deepEqual(ids(await list()), [b.id, a.id], "mode/permission changes do not reorder chats");
  }
  await host.stop();
  await host.start();
  rows = await list();
  assert.equal(rows.find(row => row.id === b.id).conversationAt, settled);
  assert.equal(rows.find(row => row.id === b.id).permissionMode, "allow-everything");
  assert.equal(rows.find(row => row.id === b.id).mode, "goal");
  assert.deepEqual(ids(rows), [b.id, a.id]);
  console.log("PASS conversation recency: prompt, tools/commentary, configure, completed/aborted turns, host reload");
} finally {
  await host.stop();
  await rm(scratch, { recursive: true, force: true });
}
