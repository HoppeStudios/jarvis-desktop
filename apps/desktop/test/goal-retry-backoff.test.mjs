import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  GOAL_RETRY_LADDER_MS,
  GOAL_RETRY_CAP_MS,
  goalRetryDelayMs,
  goalRetryDeadline,
} = await import("../electron/main/runtime/goal-retry-backoff.ts");

test("the first failed attempt is retried on the next tick", () => {
  assert.equal(goalRetryDelayMs(1), 0);
  assert.equal(goalRetryDelayMs(0), 0);
  assert.equal(goalRetryDelayMs(-3), 0);
});

test("repeated failures stretch the gap instead of polling every tick", () => {
  const delays = [1, 2, 3, 4, 5, 40].map(goalRetryDelayMs);
  assert.deepEqual(delays, [0, 30_000, 120_000, 300_000, 300_000, 300_000]);
  assert.ok(
    delays.every((delay, index) => index === 0 || delay >= delays[index - 1]),
    "the ladder never shortens",
  );
});

test("the cap is the last rung and is bounded", () => {
  assert.equal(GOAL_RETRY_CAP_MS, GOAL_RETRY_LADDER_MS[GOAL_RETRY_LADDER_MS.length - 1]);
  assert.ok(GOAL_RETRY_CAP_MS > 0 && GOAL_RETRY_CAP_MS <= 600_000, "a goal is picked up within minutes");
});

test("the deadline keeps the goal due, on the ladder rung", () => {
  const now = 1_800_000_000_000;
  assert.equal(goalRetryDeadline(1, now), now);
  assert.equal(goalRetryDeadline(2, now), now + 30_000);
  assert.equal(goalRetryDeadline(9, now), now + GOAL_RETRY_CAP_MS);
  assert.equal(goalRetryDeadline(Number.NaN, now), now);
});