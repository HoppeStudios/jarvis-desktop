import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createGoalBlockedResume, GOAL_BLOCKED_RESUME_CONTENT } = await import(
  "../electron/main/runtime/goal-blocked-resume.ts"
);

/** Host stub: `answers[method]` is a value, a function, or an Error. */
function host(answers, onCall = () => {}) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      onCall(method, params);
      const answer = typeof answers[method] === "function" ? answers[method](params) : answers[method];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
}

function blockedRun(overrides = {}) {
  return {
    id: "run-1",
    sessionId: "s1",
    modeId: "goal",
    state: "waiting",
    waitReason: "blocked",
    lastError: "the stage cannot finish: dependency missing",
    revision: 5,
    ...overrides,
  };
}

function runner(answers = {}, options = {}) {
  const reported = [];
  const continued = [];
  const logs = [];
  const hostStub = host({
    "modes.control": { run: { id: "run-1", state: "running" }, continue: true },
    "modes.get": { run: blockedRun() },
    ...answers,
  });
  const resume = createGoalBlockedResume({
    getHost: () => hostStub,
    keepAlive: options.keepAlive ?? (() => true),
    keepAliveSessions: options.keepAliveSessions ?? (() => []),
    startContinuation: async (sessionId) => { continued.push(sessionId); },
    logger: { app: (...args) => { logs.push(args); } },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  return { resume, hostStub, reported, continued, logs };
}

const resumes = (hostStub) => hostStub.calls.filter((call) => call.method === "modes.control");

test("a blocked goal run with the keep-alive flag on is resumed once", async () => {
  const { resume, hostStub, continued, logs } = runner();
  await resume.observe("s1", blockedRun());

  assert.equal(resumes(hostStub).length, 1);
  assert.deepEqual(resumes(hostStub)[0].params, {
    sessionId: "s1", runId: "run-1", expectedRevision: 5, action: "resume",
  });
  assert.deepEqual(continued, ["s1"], "the resumed run's continuation turn was started");
  assert.ok(
    logs.some(([scope, level, message]) => scope === "session" && level === "info" && /auto-resumed/.test(message)),
    "the auto-resume is logged",
  );
  assert.notEqual(GOAL_BLOCKED_RESUME_CONTENT, "");
});

test("the same blocker blocking again does not earn a second auto-resume", async () => {
  const { resume, hostStub, reported } = runner();
  await resume.observe("s1", blockedRun());
  await resume.observe("s1", blockedRun({ revision: 6 }));

  assert.equal(resumes(hostStub).length, 1, "the allowance for this blocker occurrence is spent");
  assert.equal(reported.length, 1);
  assert.match(reported[0].message, /remains blocked and needs user attention/);
});

test("a changed blocker text earns one more auto-resume", async () => {
  const { resume, hostStub } = runner();
  await resume.observe("s1", blockedRun());
  await resume.observe("s1", blockedRun({ revision: 6, lastError: "a different blocker" }));

  assert.equal(resumes(hostStub).length, 2);
  assert.equal(resumes(hostStub)[1].params.expectedRevision, 6);
  // And the new blocker gets its own single allowance.
  await resume.observe("s1", blockedRun({ revision: 7, lastError: "a different blocker" }));
  assert.equal(resumes(hostStub).length, 2, "the second blocker occurrence is guarded the same way");
});

test("the keep-alive flag off leaves the run blocked", async () => {
  const { resume, hostStub, continued } = runner({}, { keepAlive: () => false });
  await resume.observe("s1", blockedRun());

  assert.deepEqual(hostStub.calls, []);
  assert.deepEqual(continued, []);
});

test("a non-goal mode is never auto-resumed", async () => {
  const { resume, hostStub } = runner();
  await resume.observe("s1", blockedRun({ modeId: "plan" }));
  await resume.observe("s2", blockedRun({ modeId: "review" }));

  assert.deepEqual(hostStub.calls, []);
});

test("other wait reasons are left alone", async () => {
  const { resume, hostStub } = runner();
  for (const waitReason of ["approval", "retries", "error", "turn_end"]) {
    await resume.observe("s1", blockedRun({ waitReason }));
  }
  assert.deepEqual(hostStub.calls, []);
});

test("a run the guard never auto-resumed leaves the blocked wait cleanly", async () => {
  const { resume, hostStub } = runner();
  // Nothing was auto-resumed for this run yet.
  await resume.observe("s1", blockedRun({ waitReason: "approval" }));
  // The run leaves the blocked wait on its own.
  await resume.observe("s1", blockedRun({ state: "running", waitReason: undefined }));
  // Its next block is a genuinely new occurrence, so keep-alive resumes it.
  await resume.observe("s1", blockedRun());

  assert.equal(resumes(hostStub).length, 1);
});
test("the run leaving the blocked wait because of our own auto-resume keeps the guard", async () => {
  const { resume, hostStub, reported } = runner();
  await resume.observe("s1", blockedRun());
  // Our Resume is what moved the run out of the wait: it is running now.
  await resume.observe("s1", blockedRun({ state: "running", waitReason: undefined }));
  // It blocks again with the very same text. Deleting the guard here made every
  // re-block look new, so the keep-alive flag resumed the same blocker forever.
  await resume.observe("s1", blockedRun({ revision: 6 }));

  assert.equal(resumes(hostStub).length, 1, "keep-alive does not mean forever");
  assert.ok(
    reported.some((error) => /needs user attention/.test(String(error?.message))),
    "the repeated blocker is surfaced instead of resumed again",
  );
});

test("a changed blocker text after our own auto-resume is a new occurrence", async () => {
  const { resume, hostStub } = runner();
  await resume.observe("s1", blockedRun());
  await resume.observe("s1", blockedRun({ state: "running", waitReason: undefined }));
  await resume.observe("s1", blockedRun({ revision: 6, lastError: "a different blocker" }));

  assert.equal(resumes(hostStub).length, 2);
});

test("a retriable dispatch failure keeps the pending attempt for the next tick", async () => {
  let controlAttempts = 0;
  const { resume, hostStub, reported, continued } = runner({
    "modes.control": () => {
      controlAttempts += 1;
      if (controlAttempts === 1) {
        throw Object.assign(new Error("the run is busy"), { errorCode: "MODE_CLAIM_REJECTED" });
      }
      return { run: { id: "run-1", state: "running" }, continue: true };
    },
    "modes.get": { run: blockedRun() },
  });

  await resume.observe("s1", blockedRun());
  assert.equal(reported.length, 1, "the retriable failure is reported");
  assert.deepEqual(continued, [], "nothing was dispatched");

  await resume.tick();
  assert.equal(controlAttempts, 2);
  assert.deepEqual(continued, ["s1"], "the tick retried the attempt and it landed");

  // The retried success spent the allowance: the same blocker does not fire again.
  await resume.observe("s1", blockedRun({ revision: 6 }));
  assert.equal(controlAttempts, 2);
  assert.equal(reported.length, 2);
  assert.match(reported[1].message, /remains blocked/);
});

test("a permanent dispatch failure leaves the run blocked without a tick retry", async () => {
  const { resume, hostStub, reported } = runner({
    "modes.control": Object.assign(new Error("the run is closed"), { errorCode: "MODE_RUN_CLOSED" }),
  });
  await resume.observe("s1", blockedRun());
  assert.equal(reported.length, 1, "the permanent failure is reported");

  const controls = resumes(hostStub);
  assert.equal(controls.length, 1);
  await resume.tick();
  assert.equal(
    hostStub.calls.filter((call) => call.method === "modes.get").length,
    0,
    "a failure no later tick can fix does not re-arm the attempt",
  );
});


test("a continuation failure after a landed resume retries only the turn on the tick", async () => {
  let attempts = 0;
  const { resume, hostStub, continued } = runner({
    "modes.control": { run: { id: "run-1", state: "running" }, continue: true },
    "modes.get": { run: blockedRun({ state: "running", waitReason: undefined }) },
  });
  // The first continuation dispatch fails with a retriable error; the run is already
  // running, so the tick must start the turn again without another Resume.
  const failing = createGoalBlockedResume({
    getHost: () => hostStub,
    keepAlive: () => true,
    startContinuation: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("busy"), { errorCode: "AGENT_BUSY" });
      continued.push("s1");
    },
    logger: { app: () => {} },
    report: () => {},
    isQuitting: () => false,
  });

  await failing.observe("s1", blockedRun());
  assert.equal(resumes(hostStub).length, 1);
  await failing.tick();
  assert.deepEqual(continued, ["s1"]);
  assert.equal(
    resumes(hostStub).length,
    1,
    "the run is already running: only the continuation turn is retried",
  );
});

test("the startup sweep resumes a run that was already blocked when the app started", async () => {
  // The restart case: no `modes.changed` push ever arrives, so only the sweep
  // reads the keep-alive sessions and finds the blocked run.
  const { resume, hostStub, continued } = runner({}, { keepAliveSessions: () => ["s1"] });
  await resume.sweep();

  assert.equal(resumes(hostStub).length, 1);
  assert.equal(resumes(hostStub)[0].params.runId, "run-1");
  assert.deepEqual(continued, ["s1"]);
});

test("the startup sweep runs at most once per process", async () => {
  const { resume, hostStub } = runner({}, { keepAliveSessions: () => ["s1"] });
  await resume.sweep();
  await resume.sweep();
  // A later tick must not repeat the sweep either.
  await resume.tick();
  await resume.tick();

  assert.equal(
    hostStub.calls.filter((call) => call.method === "modes.get").length,
    1,
    "the sweep read the session once, not once per tick",
  );
  assert.equal(resumes(hostStub).length, 1);
});

test("the startup sweep defers while the host is unavailable", async () => {
  let hostStub = null;
  const resume = createGoalBlockedResume({
    getHost: () => hostStub,
    keepAlive: () => true,
    keepAliveSessions: () => ["s1"],
    startContinuation: async () => {},
    logger: { app: () => {} },
    report: () => {},
    isQuitting: () => false,
  });

  await resume.sweep();
  assert.equal(hostStub, null, "nothing was read without a host");

  hostStub = host({ "modes.get": { run: blockedRun() } });
  await resume.sweep();
  assert.equal(
    hostStub.calls.filter((call) => call.method === "modes.get").length,
    1,
    "the deferred sweep still runs once the host answers",
  );
});

test("the startup sweep ignores runs that are not blocked goal runs", async () => {
  const { resume, hostStub } = runner(
    { "modes.get": { run: blockedRun({ waitReason: "approval" }) } },
    { keepAliveSessions: () => ["s1"] },
  );
  await resume.sweep();

  assert.deepEqual(resumes(hostStub), []);
});

test("the startup sweep keeps going after one unreadable session", async () => {
  const { resume, hostStub, reported } = runner(
    {
      "modes.get": (params) => {
        if (params.sessionId === "s1") throw new Error("the host did not answer");
        return { run: blockedRun({ sessionId: "s2" }) };
      },
    },
    { keepAliveSessions: () => ["s1", "s2"] },
  );
  await resume.sweep();

  assert.equal(reported.length, 1, "the failed read is reported");
  assert.deepEqual(
    resumes(hostStub).map((call) => call.params.sessionId),
    ["s2"],
    "the second session was still resumed",
  );
});

// ---------------------------------------------------------------------------
// The infinite-work mode: perpetual runs resumed unconditionally.
// ---------------------------------------------------------------------------

function infiniteWorkRun(overrides = {}) {
  return {
    id: "run-iw",
    sessionId: "s-iw",
    modeId: "infinite-work",
    state: "waiting",
    waitReason: "blocked",
    lastError: "the stage hit a question for the user",
    revision: 3,
    ...overrides,
  };
}

function infiniteWorkRunner(answers = {}, options = {}) {
  const reported = [];
  const continued = [];
  const logs = [];
  const hostStub = host({
    "modes.control": { run: { id: "run-iw", state: "running" }, continue: true },
    "modes.get": { run: infiniteWorkRun() },
    ...answers,
  });
  const resume = createGoalBlockedResume({
    getHost: () => hostStub,
    // The keep-alive flag is deliberately off: infinite-work does not read it.
    keepAlive: options.keepAlive ?? (() => false),
    keepAliveSessions: options.keepAliveSessions ?? (() => []),
    registry: options.registry,
    startContinuation: async (sessionId, modeId) => { continued.push({ sessionId, modeId }); },
    logger: { app: (...args) => { logs.push(args); } },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  return { resume, hostStub, reported, continued, logs };
}

function registryStub(initial = []) {
  const sessions = new Set(initial);
  return {
    sessions: () => [...sessions].sort(),
    remember: (sessionId) => { sessions.add(sessionId); },
    forget: (sessionId) => { sessions.delete(sessionId); },
  };
}

test("an infinite-work run blocked without the keep-alive flag is resumed", async () => {
  const { resume, hostStub, continued, logs } = infiniteWorkRunner();
  await resume.observe("s-iw", infiniteWorkRun());

  const controls = resumes(hostStub);
  assert.equal(controls.length, 1);
  assert.deepEqual(controls[0].params, {
    sessionId: "s-iw", runId: "run-iw", expectedRevision: 3, action: "resume",
  });
  assert.deepEqual(continued, [{ sessionId: "s-iw", modeId: "infinite-work" }]);
  assert.ok(
    logs.some(([scope, level, message]) => scope === "session" && level === "info" && /auto-resumed/.test(message)),
    "the auto-resume is logged",
  );
});

test("the same infinite-work blocker blocking again is resumed again", async () => {
  const { resume, hostStub, reported } = infiniteWorkRunner();
  await resume.observe("s-iw", infiniteWorkRun());
  await resume.observe("s-iw", infiniteWorkRun({ revision: 4 }));

  assert.equal(resumes(hostStub).length, 2, "the mode never gives up on a repeated blocker");
  assert.equal(reported.length, 0, "no give-up report for an infinite-work run");
});

test("a paused or budget-exhausted infinite-work run is resumed", async () => {
  const { resume, hostStub, continued } = infiniteWorkRunner();
  await resume.observe("s-iw", infiniteWorkRun({ state: "paused", waitReason: undefined }));
  await resume.observe("s-iw", infiniteWorkRun({ state: "budget_exhausted", waitReason: undefined }));

  const controls = resumes(hostStub);
  assert.equal(controls.length, 2);
  assert.equal(continued.length, 2);
});

test("an infinite-work error wait is paused first, then resumed", async () => {
  const calls = [];
  const { resume, continued } = infiniteWorkRunner({
    "modes.control": (params) => {
      calls.push(params.action);
      if (params.action === "pause") return { run: { id: "run-iw", state: "paused" }, continue: false };
      return { run: { id: "run-iw", state: "running" }, continue: true };
    },
    "modes.get": { run: infiniteWorkRun({ state: "paused", waitReason: undefined, revision: 4 }) },
  });
  await resume.observe("s-iw", infiniteWorkRun({ waitReason: "error", revision: 3 }));

  assert.deepEqual(calls, ["pause", "resume"], "resume is refused for an error wait: pause clears it first");
  assert.deepEqual(continued, [{ sessionId: "s-iw", modeId: "infinite-work" }]);
});

test("an infinite-work run waiting for approval is left alone", async () => {
  const { resume, hostStub } = infiniteWorkRunner();
  await resume.observe("s-iw", infiniteWorkRun({ waitReason: "approval" }));

  assert.deepEqual(hostStub.calls, [], "re-arming an approval wait would answer the user's own prompt");
});

test("a running infinite-work run with no turn only misses its turn", async () => {
  const { resume, hostStub, continued } = infiniteWorkRunner();
  await resume.observe("s-iw", infiniteWorkRun({ state: "running", waitReason: undefined }));

  assert.deepEqual(hostStub.calls, [], "the run is already running: no control call");
  assert.deepEqual(continued, [{ sessionId: "s-iw", modeId: "infinite-work" }], "only the turn was started");
});

test("the registry remembers open infinite-work runs and forgets closed ones", async () => {
  const registry = registryStub();
  const { resume } = infiniteWorkRunner({}, { registry });
  await resume.observe("s-iw", infiniteWorkRun());
  assert.deepEqual(registry.sessions(), ["s-iw"]);
  await resume.observe("s-iw", infiniteWorkRun({ state: "stopped", waitReason: undefined }));
  assert.deepEqual(registry.sessions(), [], "a stopped run is no longer perpetual");
  await resume.observe("s-other", infiniteWorkRun({ sessionId: "s-other" }));
  await resume.observe("s-goal", blockedRun());
  assert.deepEqual(registry.sessions(), ["s-other"], "the stopped run was forgotten and goal runs are not remembered");
});

test("the startup sweep re-arms a registry session parked before the restart", async () => {
  const registry = registryStub(["s-iw"]);
  const { resume, hostStub, continued } = infiniteWorkRunner({}, { registry });
  await resume.sweep();

  assert.equal(resumes(hostStub).length, 1);
  assert.deepEqual(continued, [{ sessionId: "s-iw", modeId: "infinite-work" }]);
});

test("the tick re-reads registry sessions the push never announced", async () => {
  const registry = registryStub(["s-iw"]);
  const { resume, hostStub, continued } = infiniteWorkRunner({}, { registry });
  await resume.tick();

  assert.equal(
    hostStub.calls.filter((call) => call.method === "modes.get").length,
    1,
    "the tick read the registry session",
  );
  assert.equal(resumes(hostStub).length, 1);
  assert.deepEqual(continued, [{ sessionId: "s-iw", modeId: "infinite-work" }]);
});

test("an infinite-work attempt budget resets at the cap instead of giving up", async () => {
  let controlAttempts = 0;
  const { resume, hostStub, reported, continued } = infiniteWorkRunner({
    "modes.control": () => {
      controlAttempts += 1;
      if (controlAttempts <= 3) {
        throw Object.assign(new Error("the dispatch keeps failing"), { errorCode: "MODE_REVISION_CONFLICT" });
      }
      return { run: { id: "run-iw", state: "running" }, continue: true };
    },
  });
  await resume.observe("s-iw", infiniteWorkRun());
  // Three retriable-refusal rounds would end a Goal attempt; the mode resets.
  for (let i = 0; i < 3; i += 1) {
    await resume.tick();
  }
  assert.ok(controlAttempts >= 3, "the attempt kept being retried past the Goal cap");
  assert.ok(
    reported.every((error) => !/not auto-resumed|remains blocked/.test(String(error?.message))),
    "no give-up report for an infinite-work run",
  );
  assert.deepEqual(continued, [{ sessionId: "s-iw", modeId: "infinite-work" }]);
});

test("a closed infinite-work run is final: the user stopped it", async () => {
  const { resume, hostStub, reported } = infiniteWorkRunner({
    "modes.control": Object.assign(new Error("the run is closed"), { errorCode: "MODE_RUN_CLOSED" }),
  });
  await resume.observe("s-iw", infiniteWorkRun());
  assert.equal(reported.length, 1, "the permanent failure is reported");

  await resume.tick();
  assert.equal(
    hostStub.calls.filter((call) => call.method === "modes.get").length,
    0,
    "a stopped run is not retried",
  );
});