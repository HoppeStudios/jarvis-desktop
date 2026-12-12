import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createGoalKeepAlive } = await import(
  "../electron/main/runtime/goal-keepalive.ts"
);

/*
 * The "never pause this goal" flag is Electron main's own: host-core owns the
 * goal record and has no field for it. What matters is that a session the user
 * never touched is off, that the flag survives a restart, and that a file this
 * app cannot read or write never becomes a goal that stops working.
 */

function tempFile(name = "goal-keepalive.json") {
  return join(mkdtempSync(join(tmpdir(), "goal-keepalive-")), name);
}

test("a session nobody touched is off", () => {
  const keepAlive = createGoalKeepAlive({ filePath: tempFile() });

  assert.equal(keepAlive.isEnabled("s1"), false);
  assert.deepEqual(keepAlive.sessions(), []);
});

test("the flag is set, answers what it stored and lists the session", () => {
  const keepAlive = createGoalKeepAlive({ filePath: tempFile() });

  assert.equal(keepAlive.setEnabled("s1", true), true);
  assert.equal(keepAlive.isEnabled("s1"), true);
  assert.equal(keepAlive.isEnabled("s2"), false);
  assert.deepEqual(keepAlive.sessions(), ["s1"]);

  assert.equal(keepAlive.setEnabled("s1", false), false);
  assert.equal(keepAlive.isEnabled("s1"), false);
  assert.deepEqual(keepAlive.sessions(), []);
});

test("the flag survives a restart and is stored sorted", () => {
  const filePath = tempFile();
  createGoalKeepAlive({ filePath }).setEnabled("b", true);
  createGoalKeepAlive({ filePath }).setEnabled("a", true);

  const reopened = createGoalKeepAlive({ filePath });
  assert.deepEqual(reopened.sessions(), ["a", "b"]);
  assert.equal(reopened.isEnabled("a"), true);
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")).version, 1);
});

test("a session id is bounded the way the goal IPC bounds it", () => {
  const keepAlive = createGoalKeepAlive({ filePath: tempFile() });
  const tooLong = "s".repeat(201);

  assert.equal(keepAlive.setEnabled(tooLong, true), false);
  assert.equal(keepAlive.setEnabled("   ", true), false);
  assert.equal(keepAlive.isEnabled(tooLong), false);
  assert.equal(keepAlive.isEnabled(""), false);
});

test("a file that cannot be read leaves the flag off instead of failing", () => {
  const filePath = tempFile();
  writeFileSync(filePath, "{ not json", "utf8");
  const reported = [];
  const keepAlive = createGoalKeepAlive({
    filePath,
    report: (message) => reported.push(message),
  });

  assert.equal(keepAlive.isEnabled("s1"), false);
  assert.equal(reported.length, 1);
});

test("a file from a newer shape is ignored rather than trusted", () => {
  const filePath = tempFile();
  writeFileSync(filePath, JSON.stringify({ version: 99, sessions: ["s1"] }), "utf8");
  const keepAlive = createGoalKeepAlive({ filePath });

  assert.equal(keepAlive.isEnabled("s1"), false);
});

test("a file that cannot be written keeps the flag for this run and reports it", () => {
  // A regular file where the store's parent directory must be cannot be
  // created into, so the write fails while the flag still holds in memory.
  const dir = mkdtempSync(join(tmpdir(), "goal-keepalive-"));
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "", "utf8");
  const reported = [];
  const keepAlive = createGoalKeepAlive({
    filePath: join(blocker, "goal-keepalive.json"),
    report: (message) => reported.push(message),
  });

  assert.equal(keepAlive.setEnabled("s1", true), true);
  assert.equal(keepAlive.isEnabled("s1"), true);
  assert.equal(reported.length, 1);
  assert.match(reported[0], /was not written/);
});