import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { sessionModeForPlanningState, withoutRecordKey } = await import(
  "../src/stores/helpers/store-helpers.ts"
);
const { api } = await import("../src/lib/api.ts");
const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");

/**
 * The configuration stamp is a wall-clock comparison, so the clock must be
 * ours: a chip switch inside the same millisecond as the list read must still
 * read as newer than the read that started before it.
 */
function controlledClock(t, start = 1_000) {
  const clock = { now: start };
  t.mock.method(Date, "now", () => clock.now);
  return clock;
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function storeHarness(t, { initialMode = "agent" } = {}) {
  const clock = controlledClock(t);
  const stateRef = {
    current: {
      activeSessionId: "session",
      sessions: [{ id: "session", title: "Session", mode: initialMode }],
      runningSessions: {},
      pendingPlans: {},
      planCheckpoints: {},
      planningStates: {},
      sessionMeta: {},
      messages: [],
      retainedTranscripts: {},
      openWorkPanelTabForSession: () => {},
      pluginViews: {},
      restorePendingPlan: () => {},
      refreshSessions: () => {},
      refreshQueuedPrompts: () => {},
    },
  };
  const access = {
    get: () => stateRef.current,
    set: (patch) => {
      stateRef.current = {
        ...stateRef.current,
        ...(typeof patch === "function" ? patch(stateRef.current) : patch),
      };
    },
  };
  const runtime = createSessionRuntime(access);
  const slice = createSessionSlice({
    ...access,
    runtime,
    decorateSessions: (sessions) => sessions,
    withoutRecordKey,
    sessionModeForPlanningState,
    openPlanArtifact: () => {},
    rememberSessionCompactions: () => {},
    commitForkedSession: () => {},
    persistSessionAndSelect: async () => null,
    flushPendingSessionConfiguration: async () => {},
  });
  const events = createEventsSlice({
    ...access,
    runtime,
    withoutRecordKey,
    sessionModeForPlanningState,
    openPlanArtifact: () => {},
    notifyInteractivePrompt: () => {},
    flushPendingSessionConfiguration: async () => {},
    assistantErrorMessage: () => ({}),
    withCompactionMark: (marks, mark) => [...(marks ?? []), mark],
  });
  return {
    clock,
    runtime,
    coordination: createSessionCoordination({ ...access, runtime,
      decorateSessions: (sessions) => sessions, withoutRecordKey,
      untitledTaskTitle: () => "Task" }),
    slice,
    events,
    state: () => stateRef.current,
    patch: (value) => {
      stateRef.current = { ...stateRef.current, ...value };
    },
    mode: () => stateRef.current.sessions.find((entry) => entry.id === "session")?.mode,
  };
}

/** A list read the test resolves whenever the stale commit lands. */
function pendingListRead(t, harness) {
  const read = deferred();
  const started = read.promise.then(() => undefined);
  t.mock.method(api, "listSessions", () => read.promise);
  const refreshing = harness.slice.refreshSessions();
  return { started, refreshing, read };
}

test("a mode chip switch during a running turn survives the stale session list", async (t) => {
  const harness = storeHarness(t);
  harness.patch({ runningSessions: { session: true } });
  const { refreshing, read } = pendingListRead(t, harness);

  // The Host still answers `agent` for this session: the queued configuration
  // has not reached it yet.
  harness.clock.now += 1;
  await harness.slice.configureActiveSession({ mode: "plan" });
  assert.equal(harness.mode(), "plan", "the chip flips at click time");
  assert.ok(
    harness.runtime.sessionConfigurationStamp("session") > 0,
    "the queued write must stamp the session",
  );
  assert.equal(
    harness.runtime.pendingSessionConfigurations.get("session").mode,
    "plan",
    "the pick stays queued for the Host",
  );

  read.resolve({ sessions: [{ id: "session", title: "Session", mode: "agent" }] });
  await refreshing;
  assert.equal(harness.mode(), "plan", "the coalesced read must not undo the pick");
});

test("an in-flight configuration flush keeps the same protection while running", async (t) => {
  const harness = storeHarness(t, { initialMode: "plan" });
  // Not `runningSessions`: the previous write is still awaiting the Host.
  harness.runtime.sessionConfigurationFlushes.set("session", new Promise(() => {}));
  const { refreshing, read } = pendingListRead(t, harness);

  harness.clock.now += 1;
  await harness.slice.configureActiveSession({ mode: "agent" });
  assert.equal(harness.mode(), "agent");

  read.resolve({ sessions: [{ id: "session", title: "Session", mode: "plan" }] });
  await refreshing;
  assert.equal(harness.mode(), "agent", "a queued pick outranks the Host snapshot");
});

test("a list refresh started after a queued pick cannot acknowledge that pick", async (t) => {
  const harness = storeHarness(t);
  harness.patch({ runningSessions: { session: true } });
  await harness.slice.configureActiveSession({ mode: "plan" });

  // The Host has not received the staged choice, regardless of read start time.
  const { refreshing, read } = pendingListRead(t, harness);
  read.resolve({ sessions: [{ id: "session", title: "Session", mode: "agent" }] });
  await refreshing;
  assert.equal(harness.mode(), "plan", "only a successful configuration write acknowledges the pick");
});

const proposal = {
  id: "proposal-1",
  sessionId: "session",
  status: "pending",
  action: "review",
  kind: "plan",
  version: 1,
  createdAt: "2026-12-13T00:00:00.000Z",
  updatedAt: "2026-12-13T00:00:00.000Z",
};

const awaitingApproval = {
  sessionId: "session",
  state: "awaiting_approval",
  kind: "plan",
  proposal,
};

test("a queued local pick outranks the plans projection", (t) => {
  const harness = storeHarness(t);
  // The user switched Plan -> Agent mid turn; the pick is queued for the Host.
  harness.runtime.pendingSessionConfigurations.set("session", { mode: "agent" });
  harness.patch({ runningSessions: { session: true } });

  harness.events.handlePlansChanged(awaitingApproval);

  assert.equal(harness.mode(), "agent", "the projection must not recompute the user's pick");
  assert.equal(
    harness.state().planningStates.session,
    "awaiting_approval",
    "the rest of the projection still lands",
  );
  assert.equal(harness.state().planCheckpoints.session.id, proposal.id);
  assert.equal(harness.state().pendingPlans.session.id, proposal.id);
});

test("the plans projection rewrites the mode once no pick is queued", (t) => {
  const harness = storeHarness(t);
  harness.events.handlePlansChanged(awaitingApproval);
  assert.equal(harness.mode(), "plan", "without a queued pick the projection owns the mode");

  harness.runtime.pendingSessionConfigurations.set("session", { mode: "agent" });
  harness.patch({
    sessions: [{ id: "session", title: "Session", mode: "agent" }],
  });
  const goalProposal = {
    sessionId: "session",
    state: "awaiting_approval",
    kind: "goal",
    proposal: { ...proposal, id: "proposal-2", kind: "goal" },
  };
  harness.events.handlePlansChanged(goalProposal);
  assert.equal(harness.mode(), "agent", "a queued pick suppresses only the rewrite");

  harness.runtime.pendingSessionConfigurations.delete("session");
  harness.events.handlePlansChanged(goalProposal);
  assert.equal(harness.mode(), "goal", "a cleared queue lets the projection commit again");
});
for (const flushing of [false, true]) {
  test(`a completed ${flushing ? "staged" : "idle"} write must not overwrite a newer mode pick`, async (t) => {
    const harness = storeHarness(t);
    const first = deferred();
    const second = deferred();
    const calls = [];
    t.mock.method(api, "configureSession", (id, config) => {
      calls.push(config);
      return calls.length === 1 ? first.promise : second.promise;
    });
    let write;
    if (flushing) {
      harness.runtime.pendingSessionConfigurations.set("session", { mode: "plan" });
      harness.patch({ sessions: [{ id: "session", mode: "plan" }] });
      write = harness.coordination.flushPendingSessionConfiguration("session");
    } else {
      write = harness.slice.configureActiveSession({ mode: "plan" });
    }
    await harness.slice.configureActiveSession({ mode: "goal", permissionMode: "allow-everything" });
    first.resolve({ session: { id: "session", mode: "plan", permissionMode: "ask" } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.mode(), "goal", "acknowledging the older write must not flash the old selection");
    assert.equal(harness.state().sessions[0].permissionMode, "allow-everything");
    if (!flushing) {
      // The slice harness leaves draining to this explicit coordinator.
      await write;
      write = harness.coordination.flushPendingSessionConfiguration("session");
    }
    second.resolve({ session: { id: "session", mode: "goal", permissionMode: "allow-everything" } });
    await write;
    assert.equal(harness.mode(), "goal");
    assert.equal(harness.runtime.pendingSessionConfigurations.has("session"), false);
    assert.deepEqual(calls.map((config) => config.mode), ["plan", "goal"]);
  });
}

for (const mode of ["plan", "goal"]) {
  test(`${mode} keeps an explicit allow-everything selection through active-turn refreshes`, async (t) => {
    const harness = storeHarness(t, { initialMode: mode });
    harness.patch({ runningSessions: { session: true } });
    const calls = [];
    t.mock.method(api, "configureSession", async (id, config) => {
      calls.push(config);
      return { session: { id, ...config } };
    });
    await harness.slice.configureActiveSession({ mode, permissionMode: "allow-everything" });
    for (let i = 0; i < 3; i++) {
      const { refreshing, read } = pendingListRead(t, harness);
      read.resolve({ sessions: [{ id: "session", mode, permissionMode: "ask" }] });
      await refreshing;
      assert.equal(harness.state().sessions[0].permissionMode, "allow-everything");
    }
    assert.equal(calls.length, 0, "the active runtime configuration must stay pinned");
    harness.patch({ runningSessions: { session: false } });
    await harness.coordination.flushPendingSessionConfiguration("session");
    assert.deepEqual(calls, [{ mode, permissionMode: "allow-everything" }]);
    assert.equal(harness.state().sessions[0].permissionMode, "allow-everything");
  });
}
test("a list read begun during a flush cannot roll back its later acknowledgement", async (t) => {
  const harness = storeHarness(t);
  harness.runtime.pendingSessionConfigurations.set("session", { mode: "plan" });
  harness.patch({ sessions: [{ id: "session", mode: "plan" }] });
  const acknowledgement = deferred();
  t.mock.method(api, "configureSession", () => acknowledgement.promise);
  const flushing = harness.coordination.flushPendingSessionConfiguration("session");
  const { refreshing, read } = pendingListRead(t, harness);
  acknowledgement.resolve({ session: { id: "session", mode: "plan" } });
  await flushing;
  await new Promise((resolve) => setImmediate(resolve));
  read.resolve({ sessions: [{ id: "session", mode: "agent" }] });
  await refreshing;
  assert.equal(harness.mode(), "plan");
  // Protection is bounded: a fresh read after acknowledgement is authoritative.
  const fresh = pendingListRead(t, harness);
  fresh.read.resolve({ sessions: [{ id: "session", mode: "goal" }] });
  await fresh.refreshing;
  assert.equal(harness.mode(), "goal");
});