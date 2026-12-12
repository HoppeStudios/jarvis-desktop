/**
 * Due autonomous goals (issue #1995 layer 2).
 *
 * host-core owns the goal, its deadline and the run state machine. This module
 * only turns the Host's due list into a continuation turn through the existing
 * mode-run admission, so the scheduled runner's single 30 s tick owns it and no
 * second timer exists. The deadline is cleared only after the dispatch has
 * succeeded: a crash before then leaves the goal due for another tick, while a
 * repeated dispatch is rejected by the run claim. A goal whose run a Stop
 * closed for good has that run restored first, so every goal the due list
 * returns is one a run can carry.
 */
import type { GoalDueResult, ModeRunResult } from "@pi-desktop/shared";
import type { GoalRestoreHook } from "./goal-recovery";
import { goalRetryDeadline } from "./goal-retry-backoff";

/** Model-facing content of a Host-started resumption; the stage brief carries the rest. */
export const GOAL_RESUME_CONTENT =
  "The goal's waiting period is over. Continue the objective from the goal artifact and the stage brief.";

/** The builtin Goal mode id; only its runs are resumed. */
const GOAL_MODE_ID = "goal";

/**
 * Failures that another tick may fix: the session, not the goal, is in the
 * way. `AGENT_BUSY` belongs here because the Agent Host raises it while a user
 * turn or a queued prompt still holds the session; the goal must not be
 * paused for a second, it waits for the next tick.
 */
export const RETRIABLE_ERRORS = new Set([
  "MODE_CLAIM_REJECTED",
  "MODE_REVISION_CONFLICT",
  "MODE_RUN_ACTIVE",
  "AGENT_BUSY",
  "HOST_UNAVAILABLE",
  "AGENT_UNAVAILABLE",
]);

/**
 * Failures that no later tick can fix: the Host closed or cannot open the run
 * at all, so retrying would rediscover the same refusal forever.
 */
const PERMANENT_ERRORS = new Set(["MODE_RUN_CLOSED", "MODE_RUN_NOT_FOUND"]);

/**
 * Consecutive failures of one goal before an unrecognised error is treated as
 * permanent. The Agent Host refuses operations with codes this module never
 * enumerates — an admission refusal, a rejected prompt — and those are often
 * transient: a goal that was paused for one of them lost work the user could
 * not recover. An unknown code therefore stays retriable for a bounded number
 * of attempts, which still ends a genuine deadlock.
 */
const UNKNOWN_ERROR_ATTEMPTS = 3;

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { errorCode: code });
}

/**
 * The one failure keep-alive may not override: a run that spent its turn
 * budget cannot continue at all, whatever the user asked for.
 */
function budgetExhausted(): Error {
  return Object.assign(failure("MODE_RUN_CLOSED", "the goal run spent its turn budget"), { budgetExhausted: true });
}

function spentBudget(error: unknown): boolean {
  return typeof error === "object" && error !== null
    && (error as { budgetExhausted?: unknown }).budgetExhausted === true;
}

export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const data = (error as { data?: unknown }).data;
  const nested = typeof data === "object" && data !== null
    ? (data as { errorCode?: unknown }).errorCode
    : undefined;
  if (typeof nested === "string") return nested;
  const own = (error as { errorCode?: unknown }).errorCode;
  return typeof own === "string" ? own : undefined;
}

export type GoalResumptions = { tick: () => Promise<void> };

export function createGoalResumptions(options: {
  getHost: () => Host | null;
  /** Starts a Host-origin turn through the Agent Host admission. */
  startContinuation: (sessionId: string) => Promise<unknown>;
  /**
   * Restores the run a due goal lost when its session was stopped. Without it
   * a goal that lost its run is left for the user.
   */
  restore?: GoalRestoreHook;
  /**
   * Whether the user asked this session's goal never to be paused. Without it
   * the goal pauses like it always has.
   */
  keepAlive?: (sessionId: string) => boolean;
  report: (error: unknown) => void;
  isQuitting: () => boolean;
}): GoalResumptions {
  const inFlight = new Set<string>();
  /**
   * Consecutive failures per session. Only a successful resumption clears it,
   * so an unknown error gets its bounded set of attempts and nothing more.
   */
  const failures = new Map<string, number>();
  /**
   * Consecutive failures per session for the retry ladder alone. Unlike
   * `failures` the keep-alive path does not clear it: a goal the user asked to
   * keep running still must not be retried six times a minute forever.
   */
  const streaks = new Map<string, number>();

  async function resume(host: Host, sessionId: string): Promise<void> {
    const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
    if (!run || run.modeId !== GOAL_MODE_ID) {
      // A Stop closes the run for good while the goal survives it, so a due
      // goal that lost its run is restored before it can be continued. An open
      // run of another mode is not that case and stays the user's.
      if (run || !options.restore) {
        throw failure("MODE_RUN_NOT_FOUND", "the session has no open goal run");
      }
      const restored = await options.restore({ sessionId });
      if (restored.dispatched) {
        // The restored run is already working the goal: the deadline is spent.
        // A failed clear is bookkeeping and keeps the deadline, exactly as the
        // dispatch path below does.
        await host
          .call("goals.setNextDue", { sessionId, nextDueAt: null })
          .catch(options.report);
        return;
      }
      // A retriable failure keeps the deadline so the next tick may restore
      // again; a permanent one leaves the due list through the catch below.
      throw failure(
        restored.retriable ? "AGENT_BUSY" : "MODE_RUN_NOT_FOUND",
        restored.reason ?? "the goal run could not be restored",
      );
    }
    if (run.activeTurnId) {
      // The run is working the goal right now. That is the opposite of a
      // failed resumption, and treating it as one made every long turn a
      // stream of bogus `goal resumption failed` warnings — each one burning
      // a rung of the retry ladder against a goal that was never stuck, and
      // telling the user a goal was failing while it was plainly working.
      // Nothing is dispatched, nothing is reported and the deadline is left
      // exactly as it is, so the first tick after the turn ends still
      // continues the goal. `goal-hard-lock` holds the same line.
      return;
    }
    if (run.state === "budget_exhausted") {
      throw budgetExhausted();
    }
    if (run.state === "paused") {
      // Resume through the Host's own control semantics, then dispatch; the
      // turn claim is still the admission check.
      await host.call("modes.control", {
        sessionId,
        runId: run.id,
        expectedRevision: run.revision,
        action: "resume",
      });
    } else if (run.state !== "running") {
      throw failure("MODE_RUN_CLOSED", `the goal run is ${run.state}`);
    }
    await options.startContinuation(sessionId);
    // The dispatch worked, so the deadline is spent — unless clearing it fails.
    // That failure is bookkeeping, not a failed resumption: it is reported and
    // the deadline stays, so a later tick may dispatch again and the run claim
    // rejects a duplicate. A goal that is already working is never paused for it.
    await host
      .call("goals.setNextDue", { sessionId, nextDueAt: null })
      .catch(options.report);
  }

  return {
    async tick(): Promise<void> {
      if (options.isQuitting()) return;
      const host = options.getHost();
      if (!host) return;
      const { goals } = await host.call<GoalDueResult>("goals.due");
      for (const goal of goals ?? []) {
        if (options.isQuitting() || options.getHost() !== host) return;
        if (inFlight.has(goal.sessionId)) continue;
        inFlight.add(goal.sessionId);
        try {
          await resume(host, goal.sessionId);
          failures.delete(goal.sessionId);
          streaks.delete(goal.sessionId);
        } catch (error) {
          options.report(error);
          const code = errorCode(error) ?? "";
          const attempts = (failures.get(goal.sessionId) ?? 0) + 1;
          failures.set(goal.sessionId, attempts);
          const streak = (streaks.get(goal.sessionId) ?? 0) + 1;
          streaks.set(goal.sessionId, streak);
          if (RETRIABLE_ERRORS.has(code) || (!PERMANENT_ERRORS.has(code) && attempts < UNKNOWN_ERROR_ATTEMPTS)) {
            // A retriable failure keeps the deadline and is backfilled to now
            // plus its rung on the shared ladder, so an old deadline does not
            // depend on the due-list threshold and a session that cannot be
            // claimed yet is not polled every tick.
            await host
              .call("goals.setNextDue", {
                sessionId: goal.sessionId,
                nextDueAt: goalRetryDeadline(streak),
              })
              .catch(options.report);
          } else if (options.keepAlive?.(goal.sessionId) && !spentBudget(error)) {
            // The user asked this goal to keep running, so nothing pauses it:
            // the deadline is backfilled so the next tick continues the goal
            // again, and the counter is cleared so an attempt made while the
            // flag was off cannot cut this one short. A spent budget is the
            // only exception — there is nothing left to continue.
            failures.delete(goal.sessionId);
            options.report(
              new Error(`the goal was kept running instead of paused: ${code || "unrecognised failure"}`),
            );
            await host
              .call("goals.setNextDue", {
                sessionId: goal.sessionId,
                nextDueAt: goalRetryDeadline(streak),
              })
              .catch(options.report);
          } else {
            // A permanent failure must leave the due list: every tick would
            // otherwise rediscover the same goal and report the same error.
            // Pausing it needs the revision this tick just read; if that CAS
            // loses, clearing the deadline is still enough to stop the loop.
            await host
              .call("goals.setStatus", {
                sessionId: goal.sessionId,
                status: "paused",
                expectedRevision: goal.revision,
              })
              .catch(async (statusError: unknown) => {
                options.report(statusError);
                await host
                  .call("goals.setNextDue", { sessionId: goal.sessionId, nextDueAt: null })
                  .catch(options.report);
              });
          }
        } finally {
          inFlight.delete(goal.sessionId);
        }
      }
    },
  };
}
