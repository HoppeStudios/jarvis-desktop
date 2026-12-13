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

test("the protection stays bounded to reads that started before the pick", async (t) => {
  const harness = storeHarness(t);
  harness.patch({ runningSessions: { session: true } });
  await harness.slice.configureActiveSession({ mode: "plan" });

  // This read begins after the pick, so the Host's answer is authoritative.
  const { refreshing, read } = pendingListRead(t, harness);
  read.resolve({ sessions: [{ id: "session", title: "Session", mode: "agent" }] });
  await refreshing;
  assert.equal(harness.mode(), "agent", "a read that saw the write may commit it");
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