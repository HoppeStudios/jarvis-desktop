import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createGoalHardLock, GOAL_HARD_LOCK_CONTENT } = await import(
  "../electron/main/runtime/goal-hard-lock.ts"
);
const { goalRetryDelayMs } = await import("../electron/main/runtime/goal-retry-backoff.ts");

/** Host stub: `answers[method]` is a value, a function, or an Error. */
function host(answers) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      const answer = typeof answers[method] === "function" ? answers[method](params) : answers[method];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
}

function goalRun(overrides = {}) {
  return {
    id: "run-1",
    sessionId: "s1",
    modeId: "goal",
    state: "paused",
    waitReason: null,
    revision: 5,
    ...overrides,
  };
}

function runner(answers = {}, options = {}) {
  const reported = [];
  const continued = [];
  const logs = [];
  const restored = [];
  let clock = options.now ?? 1_000_000;
  const locked = new Set(options.locked ?? ["s1"]);
  const hostStub = host({
    "modes.control": { run: { id: "run-1", state: "running" }, continue: true },
    "modes.get": { run: goalRun() },
    "goals.get": { goal: { sessionId: "s1", status: "active", revision: 3 } },
    ...answers,
  });
  const hardLock = createGoalHardLock({
    getHost: () => hostStub,
    hardLock: (sessionId) => locked.has(sessionId),
    hardLockSessions: () => [...locked],
    startContinuation: async (sessionId) => { continued.push(sessionId); },
    restore: options.restore ?? (async (input) => { restored.push(input.sessionId); return { dispatched: true }; }),
    logger: { app: (...args) => { logs.push(args); } },
    report: (error) => reported.push(error),
    isQuitting: () => options.quitting ?? false,
    now: () => clock,
  });
  return {
    hardLock,
    hostStub,
    reported,
    continued,
    logs,
    restored,
    locked,
    advance: (ms) => { clock += ms; },
  };
}

const controls = (hostStub) => hostStub.calls.filter((call) => call.method === "modes.control");
const messages = (reported) => reported.map((error) => String(error?.message ?? error));

test("the model-facing content of a re-arm is not empty", () => {
  assert.notEqual(GOAL_HARD_LOCK_CONTENT, "");
});

test("a locked session with nothing locked is never read", async () => {
  const { hardLock, hostStub } = runner({}, { locked: [] });
  await hardLock.tick();
  assert.deepEqual(hostStub.calls, [], "an unlocked app must not talk to the Host at all");
});

test("a paused goal run is resumed and its continuation started", async () => {
  const { hardLock, hostStub, continued, logs } = runner();
  await hardLock.tick();

  assert.deepEqual(controls(hostStub), [
    { method: "modes.control", params: { sessionId: "s1", runId: "run-1", expectedRevision: 5, action: "resume" } },
  ]);
  assert.deepEqual(continued, ["s1"]);
  const spent = hostStub.calls.find((call) => call.method === "goals.setNextDue");
  assert.ok(spent, "a re-armed goal must not wait for a deadline nobody wrote");
  assert.equal(spent.params.nextDueAt, null);
  assert.ok(
    logs.some(([scope, level, message]) => scope === "session" && level === "info" && /re-armed/.test(message)),
    "the re-arm is logged",
  );
});

test("a run the agent left blocked is resumed through the Host's own control", async () => {
  const { hardLock, hostStub } = runner({ "modes.get": { run: goalRun({ state: "waiting", waitReason: "blocked" }) } });
  await hardLock.tick();

  assert.equal(controls(hostStub).length, 1);
  assert.equal(controls(hostStub)[0].params.action, "resume");
});

test("a wait the resume is refused for is paused first, then resumed", async () => {
  const { hardLock, hostStub, continued } = runner({
    // The pause lands, so the re-read shows the paused run with its wait reason
    // cleared and a revision of its own.
    "modes.get": () =>
      controls(hostStub).some((call) => call.params.action === "pause")
        ? { run: goalRun({ state: "paused", waitReason: null, revision: 6 }) }
        : { run: goalRun({ state: "waiting", waitReason: "turn_end", revision: 5 }) },
  });
  await hardLock.tick();

  assert.deepEqual(
    controls(hostStub).map((call) => [call.params.action, call.params.expectedRevision]),
    [["pause", 5], ["resume", 6]],
    "the resume must carry the revision the pause produced",
  );
  assert.deepEqual(continued, ["s1"]);
});

test("a run waiting for the user's approval is reported and left alone", async () => {
  const { hardLock, hostStub, reported } = runner({
    "modes.get": { run: goalRun({ state: "waiting", waitReason: "approval" }) },
  });
  await hardLock.tick();

  assert.deepEqual(controls(hostStub), [], "the lock must not answer an approval on the user's behalf");
  assert.deepEqual(hostStub.calls.map((call) => call.method), ["modes.get", "goals.get"]);
  assert.match(messages(reported).join(" "), /does not override .*approval/);
});

test("a run that spent its turn budget is reported and left alone", async () => {
  const { hardLock, hostStub, reported } = runner({ "modes.get": { run: goalRun({ state: "budget_exhausted" }) } });
  await hardLock.tick();

  assert.deepEqual(controls(hostStub), []);
  assert.match(messages(reported).join(" "), /does not override .*turn budget/);
});

test("a running run with no turn holding it only needs the turn", async () => {
  const { hardLock, hostStub, continued } = runner({ "modes.get": { run: goalRun({ state: "running" }) } });
  await hardLock.tick();

  assert.deepEqual(controls(hostStub), []);
  assert.deepEqual(continued, ["s1"]);
});

test("a run already working on the goal is left to finish", async () => {
  const { hardLock, hostStub, reported } = runner({
    "modes.get": { run: goalRun({ state: "running", activeTurnId: "turn-1" }) },
  });
  await hardLock.tick();

  assert.deepEqual(controls(hostStub), []);
  assert.deepEqual(reported, []);
});

test("a foreign mode's open run is not this lock's to move", async () => {
  const { hardLock, hostStub, reported } = runner({
    "modes.get": { run: goalRun({ modeId: "plan" }) },
  });
  await hardLock.tick();

  assert.deepEqual(controls(hostStub), []);
  assert.match(messages(reported).join(" "), /open run is plan/);
});

test("a paused goal is lifted back to active before its run is re-armed", async () => {
  const { hardLock, hostStub } = runner({
    "goals.get": { goal: { sessionId: "s1", status: "paused", revision: 3 } },
    "goals.setStatus": { goal: { sessionId: "s1", status: "active", revision: 4 } },
  });
  await hardLock.tick();

  const lifted = hostStub.calls.find((call) => call.method === "goals.setStatus");
  assert.ok(lifted, "the only closed status the Host lets back out is paused");
  assert.deepEqual(lifted.params, { sessionId: "s1", status: "active", expectedRevision: 3 });
  assert.ok(
    hostStub.calls.findIndex((call) => call.method === "goals.setStatus") <
      hostStub.calls.findIndex((call) => call.method === "modes.control"),
    "the goal must be active before the run is resumed",
  );
});

test("a goal the Host already closed is reported, never reopened", async () => {
  const { hardLock, hostStub, reported } = runner({
    "modes.get": { run: null },
    "goals.get": { goal: { sessionId: "s1", status: "achieved", revision: 9 } },
  });
  await hardLock.tick();

  assert.deepEqual(hostStub.calls.map((call) => call.method), ["modes.get", "goals.get"]);
  assert.match(messages(reported).join(" "), /achieved, which the Host does not reopen/);
});

test("a session whose goal row is gone is quiet, not reported every tick", async () => {
  const { hardLock, hostStub, reported, advance } = runner({
    "modes.get": { run: null },
    "goals.get": { goal: null },
  });
  await hardLock.tick();

  assert.deepEqual(reported, [], "an absent goal row is nothing to protect, not a refusal");

  // Nothing was refused, so nothing stretches the ladder: the next tick still
  // reads, which is what keeps the lock armed for a goal started later.
  advance(goalRetryDelayMs(1) + 1);
  await hardLock.tick();
  assert.deepEqual(
    hostStub.calls.map((call) => call.method),
    ["modes.get", "goals.get", "modes.get", "goals.get"],
    "the lock stays set so a goal started later is protected",
  );
});

test("a closed goal climbs the ladder while an absent goal row does not", async () => {
  const closed = runner({
    "modes.get": { run: null },
    "goals.get": { goal: { sessionId: "s1", status: "abandoned", revision: 9 } },
  });
  await closed.hardLock.tick();
  await closed.hardLock.tick();
  assert.equal(closed.reported.length, 2, "the refusal climbs the ladder");

  // Past the first rung a refusal is held back for 30 s.
  closed.advance(goalRetryDelayMs(2) - 1);
  await closed.hardLock.tick();
  assert.equal(closed.hostStub.calls.length, 4, "the second rung holds a refusal back");

  const absent = runner({ "modes.get": { run: null }, "goals.get": { goal: null } });
  await absent.hardLock.tick();
  await absent.hardLock.tick();
  assert.equal(absent.reported.length, 0);
  assert.equal(absent.hostStub.calls.length, 4, "an absent goal row never stretches the ladder");
});

test("a locked goal whose run the agent closed is restored through the hook", async () => {
  const { hardLock, hostStub, restored } = runner({ "modes.get": { run: null } });
  await hardLock.tick();

  assert.deepEqual(restored, ["s1"]);
  assert.equal(
    hostStub.calls.filter((call) => call.method === "modes.control").length,
    0,
    "a restored run needs no control call",
  );
  assert.ok(hostStub.calls.some((call) => call.method === "goals.setNextDue"));
});

test("a restore that refuses leaves the goal to the ladder, not to the user", async () => {
  const { hardLock, restored, reported } = runner({ "modes.get": { run: null } }, {
    restore: async () => ({ dispatched: false, reason: "the Agent Host is unavailable" }),
  });
  await hardLock.tick();
  assert.deepEqual(restored, []);
  assert.match(messages(reported).join(" "), /could not be restored: the Agent Host is unavailable/);
});

test("a session unlocked between two ticks is skipped", async () => {
  const { hardLock, hostStub, locked } = runner();
  locked.delete("s1");
  await hardLock.tick();

  assert.deepEqual(hostStub.calls, []);
});

test("a refused attempt climbs the ladder instead of giving up", async () => {
  const { hardLock, reported, advance } = runner({
    "modes.get": { run: goalRun({ state: "waiting", waitReason: "approval" }) },
  });
  await hardLock.tick();
  assert.equal(reported.length, 1);

  // The first rung is immediate: the very next tick tries again.
  await hardLock.tick();
  assert.equal(reported.length, 2);

  // The second rung is 30 s out, so a tick inside it does nothing at all.
  advance(goalRetryDelayMs(2) - 1);
  await hardLock.tick();
  assert.equal(reported.length, 2, "the second rung holds the attempt back");

  // And the lock never gives up: the attempt comes back once the rung elapses.
  advance(1);
  await hardLock.tick();
  assert.equal(reported.length, 3, "the lock never gives up: the attempt comes back");
});

test("a goal working again starts the ladder over", async () => {
  let reads = 0;
  const { hardLock, hostStub, reported, advance } = runner({
    // Two refusals, then the user approves: the third read sees a paused run.
    "modes.get": () => {
      reads += 1;
      return {
        run: reads <= 2 ? goalRun({ state: "waiting", waitReason: "approval" }) : goalRun(),
      };
    },
  });
  await hardLock.tick();
  await hardLock.tick();
  assert.equal(reported.length, 2);
  advance(30_000);
  await hardLock.tick();

  assert.equal(controls(hostStub).length, 1, "the paused run is resumed on the first rung after the success");
  assert.equal(reported.length, 2, "a re-armed goal reports nothing");
});

test("a failing read is reported and never throws out of the tick", async () => {
  const { hardLock, reported } = runner({ "modes.get": new Error("HOST_UNAVAILABLE") });
  await hardLock.tick();

  assert.match(messages(reported).join(" "), /HOST_UNAVAILABLE/);
});

test("quitting ends the pass before the Host is read", async () => {
  const { hardLock, hostStub } = runner({}, { quitting: true });
  await hardLock.tick();
  assert.deepEqual(hostStub.calls, []);
});