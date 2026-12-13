/**
 * The hard lock: an endless re-arm loop that keeps a Goal run alive.
 *
 * The keep-alive flag answers one question — "does a failure pause this goal?"
 * — and stops there. A locked session goes further: whatever state the agent
 * leaves the run in, the next tick puts it back to work. Every way the agent
 * has of ending a stage (`CompleteStage` reporting a blocker, an aborted turn,
 * a failed turn, a stopped run) is reversible through the Host's own control
 * semantics, so this module spends those on the promise the user made with the
 * second button in the goal bar.
 *
 * "Endless" does not mean "every 30 s". The shared retry ladder from
 * `goal-retry-backoff` rate-limits the attempts that cannot succeed yet, so a
 * locked goal that is genuinely waiting on something costs at most one attempt
 * every five minutes instead of the six-a-minute storm that had to be retired.
 * Nothing here ever gives up: a refusal only stretches the next attempt.
 *
 * Two things are deliberately out of reach, and are reported instead:
 * - a run `waiting` for the user's approval. Re-arming it would answer the
 *   approval on the user's behalf, which the flag never promised.
 * - a run that spent its turn budget. That is a limit the user set, not the
 *   agent switching the goal off; `goal-resumptions` holds the same line.
 *
 * A goal the Host already closed (`achieved`, `abandoned`) is terminal in
 * host-core — no RPC reopens it — so the lock reports it and keeps the ladder
 * rather than pretending it can continue a goal that no longer exists. A
 * session whose goal row is gone entirely is not that case: there is nothing
 * to protect yet, so the lock stays quiet instead of reporting every tick.
 */
import type { GoalResult, ModeRun, ModeRunResult, ModeSettleResult } from "@pi-desktop/shared";
import type { GoalRestoreHook } from "./goal-recovery";
import { goalRetryDelayMs } from "./goal-retry-backoff";

/** Model-facing content of a hard-lock re-arm; the stage brief carries the rest. */
export const GOAL_HARD_LOCK_CONTENT =
  "The user locked this goal to keep running. Whatever stopped the previous attempt, continue the objective from the goal artifact and the stage brief.";

/** The builtin Goal mode id; only its runs are re-armed. */
const GOAL_MODE_ID = "goal";

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

export type GoalHardLock = {
  /**
   * One pass over the locked sessions. Runs from the scheduled runner's tick,
   * like the goal resumptions, so the app keeps a single timer. Never throws.
   */
  tick(): Promise<void>;
};

function isGoalRun(run: ModeRun | null | undefined): boolean {
  return Boolean(run && run.modeId === GOAL_MODE_ID);
}

/** States `modes.control resume` accepts directly (host-core `engine.rs` control). */
function resumable(run: ModeRun): boolean {
  if (run.state === "paused") return true;
  return run.state === "waiting" && run.waitReason === "blocked";
}

/**
 * A wait the resume is refused for. `set_state` clears the wait reason, so
 * pausing first and resuming after is the way back into a running run.
 */
function needsPauseFirst(run: ModeRun): boolean {
  return run.state === "waiting" && run.waitReason !== "blocked";
}

/** The reason the lock must not act, or `null` when it may. */
function exemptReason(run: ModeRun): string | null {
  if (run.state === "budget_exhausted") return "the goal run spent its turn budget";
  if (run.state === "waiting" && run.waitReason === "approval") return "the goal run is waiting for the user's approval";
  return null;
}

export function createGoalHardLock(options: {
  getHost: () => Host | null;
  /** Whether the user hard-locked this session's goal. */
  hardLock: (sessionId: string) => boolean;
  /** The sessions currently holding the lock; the tick reads them. */
  hardLockSessions: () => string[];
  /** Starts the Host-origin continuation turn a re-armed run waits for. */
  startContinuation: (sessionId: string) => Promise<unknown>;
  /** Gives a locked goal a run again when the agent closed it. */
  restore?: GoalRestoreHook;
  logger: { app: (...args: any[]) => void };
  report: (error: unknown) => void;
  isQuitting: () => boolean;
  /** Test seam. */
  now?: () => number;
}): GoalHardLock {
  const now = options.now ?? (() => Date.now());
  const inFlight = new Set<string>();
  /** Consecutive attempts that could not continue the goal; drives the ladder. */
  const streaks = new Map<string, number>();
  /** The earliest moment the next attempt for a session is allowed. */
  const nextAttemptAt = new Map<string, number>();

  function fail(sessionId: string, message: string): void {
    options.report(new Error(message));
    const streak = (streaks.get(sessionId) ?? 0) + 1;
    streaks.set(sessionId, streak);
    nextAttemptAt.set(sessionId, now() + goalRetryDelayMs(streak));
  }

  /** The goal is working again: the ladder starts over. */
  function settled(sessionId: string): void {
    streaks.delete(sessionId);
    nextAttemptAt.delete(sessionId);
  }

  async function control(
    host: Host,
    sessionId: string,
    run: ModeRun,
    action: "pause" | "resume",
  ): Promise<ModeSettleResult> {
    return host.call<ModeSettleResult>("modes.control", {
      sessionId,
      runId: run.id,
      expectedRevision: run.revision,
      action,
    });
  }

  /**
   * Spend the goal's deadline once the lock dispatched it. A failed clear is
   * bookkeeping: the run is working either way, and `goal-resumptions` rejects
   * a duplicate dispatch through the run claim.
   */
  async function spendDeadline(host: Host, sessionId: string): Promise<void> {
    await host.call("goals.setNextDue", { sessionId, nextDueAt: null }).catch(options.report);
  }

  async function protect(host: Host, sessionId: string): Promise<void> {
    const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
    if (run && !isGoalRun(run)) {
      // Another mode's open run is not this lock's to move.
      fail(sessionId, `the session's open run is ${run.modeId}, not the Goal mode`);
      return;
    }
    if (run && run.activeTurnId) {
      // A turn is already working the goal: nothing to re-arm, and the ladder
      // must not grow while the goal is simply running.
      settled(sessionId);
      return;
    }
    let { goal } = await host.call<GoalResult>("goals.get", { sessionId });
    if (goal?.status === "paused") {
      // A paused goal is the one closed status the Host lets back out.
      const lifted = await host.call<GoalResult>("goals.setStatus", {
        sessionId,
        status: "active",
        expectedRevision: goal.revision,
      });
      if (lifted.goal?.status !== "active") {
        fail(sessionId, "the locked goal could not be lifted back to active");
        return;
      }
      // Everything past this point reads the goal's status, so it must see
      // the status the Host just accepted rather than the one it read.
      goal = lifted.goal;
    }
    if (!goal) {
      // The lock outlived its goal: the run was achieved, abandoned or stopped
      // and the Host no longer carries a goal row for the session. Nothing can
      // re-arm it and no RPC would ever create one, so a report per tick is
      // noise rather than a refusal the ladder should stretch. The lock stays
      // set — a goal started later is protected from the next tick on.
      settled(sessionId);
      return;
    }
    if (goal.status !== "active") {
      fail(sessionId, `the locked goal is ${goal.status}, which the Host does not reopen`);
      return;
    }
    if (!run) {
      // The agent closed the run (Stop, or a stage that finished it). The
      // restore hook is the only place that starts a run on a goal's behalf.
      if (!options.restore) {
        fail(sessionId, "the locked goal lost its run and no restore hook is wired");
        return;
      }
      const restored = await options.restore({ sessionId, goal });
      if (restored.dispatched) {
        await spendDeadline(host, sessionId);
        options.logger?.app?.("session", "info", "the hard-locked goal run was restored", { sessionId });
        settled(sessionId);
        return;
      }
      fail(sessionId, `the locked goal run could not be restored: ${restored.reason ?? "unknown reason"}`);
      return;
    }
    const exempt = exemptReason(run);
    if (exempt) {
      fail(sessionId, `the hard lock does not override ${exempt}`);
      return;
    }
    let current = run;
    if (needsPauseFirst(current)) {
      // Resume is refused for a wait other than `blocked`, and it answers
      // `unchanged` rather than failing. Pausing clears the wait reason.
      await control(host, sessionId, current, "pause");
      const paused = await host.call<ModeRunResult>("modes.get", { sessionId });
      current = paused.run ?? current;
    }
    if (current.state === "running") {
      // Running with no turn holding it: it only needs the turn.
      await options.startContinuation(sessionId);
      await spendDeadline(host, sessionId);
      settled(sessionId);
      return;
    }
    if (!resumable(current)) {
      fail(sessionId, `the locked goal run is ${current.state} and cannot be re-armed`);
      return;
    }
    const resumed = await control(host, sessionId, current, "resume");
    if (resumed.continue) await options.startContinuation(sessionId);
    await spendDeadline(host, sessionId);
    options.logger.app("session", "info", "the hard-locked goal run was re-armed", { sessionId });
    settled(sessionId);
  }

  return {
    async tick(): Promise<void> {
      if (options.isQuitting()) return;
      const sessionIds = options.hardLockSessions();
      if (sessionIds.length === 0) return;
      const host = options.getHost();
      if (!host) return;
      for (const sessionId of sessionIds) {
        if (options.isQuitting() || options.getHost() !== host) return;
        // The user may have unlocked the session between the read and now.
        if (!options.hardLock(sessionId)) continue;
        if (inFlight.has(sessionId)) continue;
        if ((nextAttemptAt.get(sessionId) ?? 0) > now()) continue;
        inFlight.add(sessionId);
        try {
          await protect(host, sessionId);
        } catch (error) {
          // A read or a control that failed says nothing about the goal: the
          // ladder decides when to try again, and nothing here gives up.
          fail(sessionId, `the hard-locked goal could not be re-armed: ${String(error)}`);
        } finally {
          inFlight.delete(sessionId);
        }
      }
    },
  };
}
