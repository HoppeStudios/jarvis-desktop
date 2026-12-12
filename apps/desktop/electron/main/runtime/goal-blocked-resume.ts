/**
 * Auto-resume for perpetual mode runs: the Goal mode's blocked runs and the
 * custom "infinite-work" mode's runs.
 *
 * host-core parks a run in `waiting` with wait reason `blocked` when the model
 * reports the stage blocked (and in `waiting`/`error` when a turn fails), and
 * refuses every further claim until a Resume arrives. The Goal mode carries
 * the user's "never pause this goal" flag: with the flag on, a blocked Goal run
 * is resumed through the Host's own control semantics so the agent keeps going.
 * The infinite-work mode carries that promise unconditionally — by design it
 * never stops and never waits for the user, so every state it can park itself
 * in (blocked, error, paused, budget exhausted) is re-armed here without the
 * keep-alive flag and without the give-up guard.
 *
 * The Goal loop guard is deliberate: auto-resume fires at most once per
 * distinct blocker occurrence, keyed on (runId, lastError). A run that blocks
 * again changed blocker text — or an intervention that moved the run out of the
 * blocked wait — earns another auto-resume. The guard state is kept in memory
 * only: a restart clears it, and the worst case is one extra auto-resume for
 * a blocker already seen, which is what the flag asks for. Persisting it
 * would outlive blockers that changed while the app was closed. Infinite-work
 * has no guard: the mode's contract is that it never runs out of work.
 *
 * A dispatch that fails with a retriable error keeps its pending attempt for
 * the runner's next tick and does not burn the allowance: only a Resume that
 * actually counts. Infinite-work resets its attempt budget at the cap instead
 * of giving up, because a mode that halts on a retry deadlock breaks its
 * contract; a run the user stopped (`MODE_RUN_CLOSED`) is still final.
 *
 * The `modes.changed` push only carries state changes that happen while the
 * app runs. A run that was already parked when the app started — the restart
 * case — never gets one, so the runner's tick calls `sweep()` once: it reads
 * the keep-alive sessions plus the perpetual registry's sessions and feeds any
 * run it finds through the same `observe` path, guards included.
 */
import { isModeRunOpen, type ModeRun, type ModeRunResult, type ModeSettleResult } from "@pi-desktop/shared";
import { RETRIABLE_ERRORS, errorCode } from "./goal-resumptions";
import {
  GOAL_MODE_ID,
  INFINITE_WORK_MODE_ID,
  isPerpetualModeId,
  type PerpetualRegistry,
} from "./perpetual-modes";

/** Model-facing content of a keep-alive resumption; the stage brief carries the rest. */
export const GOAL_BLOCKED_RESUME_CONTENT =
  "The user chose to keep this goal running despite its reported blocker. Continue the objective from the goal artifact and the stage brief; if the blocker still applies, work around it.";

/**
 * Model-facing content of an infinite-work resumption. The stage prompt already
 * forbids completing or blocking; this restates the contract at the moment the
 * run is re-armed so the continuation turn does not spend itself on a blocker
 * report the mode must never emit.
 */
export const INFINITE_WORK_RESUME_CONTENT =
  "This infinite-work run continues by design: the mode never stops and never waits for the user. Read the ledger artifact, pick the next open task and keep working toward the goal; do not call CompleteStage and do not report blocked.";

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

/** What the guard remembers about one session's last blocked occurrence. */
type Guard = {
  runId: string;
  blockerText: string;
  /** Auto-resumes that succeeded for this exact (runId, blockerText) key. */
  autoResumedCount: number;
  /** Auto-resumes since the run last left the blocked wait. */
  consecutiveAutoResumes: number;
};

export type GoalBlockedResume = {
  /**
   * The Host's `modes.changed` push. Fire-and-forget: it never throws, and a
   * perpetual run that parked itself starts its auto-resume here.
   */
  observe(sessionId: string, run: ModeRun | null): Promise<void>;
  /**
   * Retries the pending attempts a retriable dispatch failure left behind, and
   * re-reads the sessions the perpetual registry remembers. Runs from the
   * scheduled runner's tick, like the goal resumptions.
   */
  tick(): Promise<void>;
  /**
   * One pass over the keep-alive and registry sessions' existing runs, for the
   * runs that were already parked when the app started and so never earned a
   * `modes.changed` push. Runs at most once per process (and not before the
   * Host answers); every run it finds goes through `observe`, guards included.
   */
  sweep(): Promise<void>;
};

function isBlockedGoalRun(run: ModeRun | null | undefined): boolean {
  return Boolean(
    run && run.modeId === GOAL_MODE_ID && run.state === "waiting" && run.waitReason === "blocked",
  );
}

/**
 * The infinite-work states the runner re-arms. `approval` waits are exempt on
 * purpose (the hard lock's rule too): re-arming one would answer the user's
 * own approval prompt. The other wait reasons are transient engine states that
 * settle on their own.
 */
function isInfiniteWorkResumable(run: ModeRun): boolean {
  if (run.modeId !== INFINITE_WORK_MODE_ID) return false;
  if (run.state === "paused" || run.state === "budget_exhausted") return true;
  return run.state === "waiting" && (run.waitReason === "blocked" || run.waitReason === "error");
}

export function createGoalBlockedResume(options: {
  getHost: () => Host | null;
  /**
   * Whether the user asked this session's goal never to be paused. Without it
   * a blocked Goal run stays blocked, like it always was. The infinite-work
   * mode does not read this: its runs are resumed unconditionally.
   */
  keepAlive: (sessionId: string) => boolean;
  /** The sessions currently holding the keep-alive flag; the sweep reads them. */
  keepAliveSessions: () => string[];
  /**
   * The registry of sessions holding an open infinite-work run. Optional:
   * without it the runner only serves the Goal mode and the push-driven
   * infinite-work cases.
   */
  registry?: PerpetualRegistry;
  /** Starts the Host-origin continuation turn a resumed run waits for. */
  startContinuation: (sessionId: string, modeId: string) => Promise<unknown>;
  logger: { app: (...args: any[]) => void };
  /** Mirrors the goal resumptions' reporting: one callback for every failure and decision. */
  report: (error: unknown) => void;
  isQuitting: () => boolean;
}): GoalBlockedResume {
  /** The startup sweep runs once per process; a later tick must not repeat it. */
  let swept = false;
  const guards = new Map<string, Guard>();
  /** Sessions whose attempt failed retriable and awaits the next tick. */
  const pending = new Map<string, { runId: string; blockerText: string; attempts: number }>();
  const inFlight = new Set<string>();

  /** How often a pending attempt may fail before the run is left to the user. */
  const PENDING_ATTEMPTS = 3;

  function rememberSuccess(sessionId: string, runId: string, blockerText: string): void {
    const guard = guards.get(sessionId);
    if (!guard || guard.runId !== runId || guard.blockerText !== blockerText) {
      guards.set(sessionId, { runId, blockerText, autoResumedCount: 0, consecutiveAutoResumes: 0 });
    }
    const next = guards.get(sessionId)!;
    next.autoResumedCount += 1;
    next.consecutiveAutoResumes += 1;
    options.logger.app("session", "info", "the blocked goal run was auto-resumed by the keep-alive flag", {
      sessionId,
      ...(blockerText ? { data: blockerText } : {}),
    });
  }

  /**
   * Drops the remembered guard for `sessionId`, unless the keep-alive flag is
   * what moved this run out of its blocked wait — in that case the guard
   * stays so a re-block of the same text is still the same occurrence.
   */
  function retireGuard(sessionId: string, runId: string): void {
    const guard = guards.get(sessionId);
    if (guard && guard.runId === runId && guard.autoResumedCount > 0) return;
    guards.delete(sessionId);
  }

  /**
   * One auto-resume attempt for a run already known to be parkable. Only a
   * dispatch that succeeds clears the pending entry; a retriable failure keeps
   * it for the next tick.
   */
  async function attempt(sessionId: string, run: ModeRun): Promise<void> {
    if (inFlight.has(sessionId)) return;
    inFlight.add(sessionId);
    const blockerText = run.lastError ?? "";
    // A tick retry keeps the attempt budget of the entry it retries.
    const attempts = pending.get(sessionId)?.attempts ?? 0;
    pending.set(sessionId, { runId: run.id, blockerText, attempts });
    try {
      const host = options.getHost();
      if (!host) throw Object.assign(new Error("host unavailable"), { errorCode: "HOST_UNAVAILABLE" });
      let target = run;
      if (run.modeId === INFINITE_WORK_MODE_ID && run.state === "waiting" && run.waitReason !== "blocked") {
        // `resume` is refused for a wait other than `blocked`, and it answers
        // `unchanged` rather than failing. Pausing clears the wait reason and
        // `resume` then accepts the run — the hard lock's pattern.
        await host.call("modes.control", {
          sessionId,
          runId: run.id,
          expectedRevision: run.revision,
          action: "pause",
        });
        const paused = await host.call<ModeRunResult>("modes.get", { sessionId });
        if (paused.run) target = paused.run;
      }
      const result = await host.call<ModeSettleResult>("modes.control", {
        sessionId,
        runId: target.id,
        expectedRevision: target.revision,
        action: "resume",
      });
      // The Resume landed, so this occurrence is spent — unless the
      // continuation turn it waits for fails with a retriable error, which re-arms the
      // pending attempt without spending another allowance.
      if (result.continue) await options.startContinuation(sessionId, target.modeId);
      pending.delete(sessionId);
      if (target.modeId === GOAL_MODE_ID) {
        rememberSuccess(sessionId, target.id, blockerText);
      } else {
        options.logger.app(
          "session",
          "info",
          "the infinite-work run was auto-resumed to keep working",
          { sessionId, ...(blockerText ? { data: blockerText } : {}) },
        );
      }
    } catch (error) {
      options.report(error);
      const code = errorCode(error) ?? "";
      if (RETRIABLE_ERRORS.has(code)) {
        // The allowance is not spent: the next tick retries this attempt.
        return;
      }
      if (run.modeId === INFINITE_WORK_MODE_ID) {
        // A closed run is final: the user stopped it, and the mode respects
        // that. Any other permanent failure must not halt the mode, so the
        // attempt budget resets and the next tick tries again.
        if (code === "MODE_RUN_CLOSED") pending.delete(sessionId);
        else {
          const entry = pending.get(sessionId);
          if (entry) entry.attempts = 0;
        }
        return;
      }
      // A failure no later tick can fix leaves the run blocked and reported.
      pending.delete(sessionId);
    } finally {
      inFlight.delete(sessionId);
    }
  }

  /** The Goal mode's observe path, unchanged: keep-alive flag and guard. */
  async function observeGoal(sessionId: string, run: ModeRun): Promise<void> {
    if (!isBlockedGoalRun(run)) {
      // The run left the blocked wait. When our own auto-resume is what
      // moved it there, the guard has to survive: deleting it made every
      // re-block look like a brand new occurrence, so the keep-alive flag
      // resumed the same blocker forever. A run this guard never resumed
      // leaves cleanly and its next block is genuinely new.
      retireGuard(sessionId, run.id);
      pending.delete(sessionId);
      return;
    }
    if (!options.keepAlive(sessionId)) return;
    if (pending.has(sessionId) || inFlight.has(sessionId)) return;
    const blockerText = run.lastError ?? "";
    const guard = guards.get(sessionId);
    if (
      guard &&
      guard.runId === run.id &&
      guard.blockerText === blockerText &&
      guard.autoResumedCount >= 1
    ) {
      // The same blocker blocked again after an auto-resume already fired
      // for it: keep-alive does not mean forever. Leave it and surface it.
      options.report(
        new Error(
          `the goal remains blocked and needs user attention after ${guard.consecutiveAutoResumes} keep-alive auto-resume(s): ${blockerText || "no blocker text"}`,
        ),
      );
      return;
    }
    // No guard, a different run, or a changed blocker text: one auto-resume
    // is allowed for this occurrence.
    await attempt(sessionId, run);
  }

  /**
   * The infinite-work observe path: no keep-alive flag, no guard. A run that
   * parked itself in a resumable state is re-armed; a running run with no turn
   * holding it only misses its turn.
   */
  async function observeInfiniteWork(sessionId: string, run: ModeRun): Promise<void> {
    if (pending.has(sessionId) || inFlight.has(sessionId)) return;
    if (run.state === "running") {
      if (run.activeTurnId) return;
      // The run is running but no turn holds it: only the turn is missing.
      inFlight.add(sessionId);
      try {
        await options.startContinuation(sessionId, run.modeId);
        pending.delete(sessionId);
      } finally {
        inFlight.delete(sessionId);
      }
      return;
    }
    if (!isInfiniteWorkResumable(run)) return;
    await attempt(sessionId, run);
  }

  const api: GoalBlockedResume = {
    async observe(sessionId: string, run: ModeRun | null): Promise<void> {
      try {
        // Registry bookkeeping: the tick and the sweep re-read these sessions
        // after a restart, so an open infinite-work run has to be remembered
        // while it is open and forgotten the moment it closes.
        if (options.registry) {
          if (run && run.modeId === INFINITE_WORK_MODE_ID && isModeRunOpen(run.state)) {
            options.registry.remember(sessionId);
          } else {
            options.registry.forget(sessionId);
          }
        }
        if (!run || !isPerpetualModeId(run.modeId)) {
          // A foreign run or a closed one ended whatever the guard remembered.
          guards.delete(sessionId);
          pending.delete(sessionId);
          return;
        }
        if (run.modeId === GOAL_MODE_ID) {
          await observeGoal(sessionId, run);
          return;
        }
        await observeInfiniteWork(sessionId, run);
      } catch (error) {
        // The push handler must never fail; `attempt` reports its own failures,
        // so anything reaching here is unexpected.
        options.report(error);
      }
    },

    async tick(): Promise<void> {
      if (options.isQuitting()) return;
      const sessionIds = new Set(pending.keys());
      for (const sessionId of options.registry?.sessions() ?? []) sessionIds.add(sessionId);
      if (sessionIds.size === 0) return;
      for (const sessionId of sessionIds) {
        if (options.isQuitting()) return;
        if (inFlight.has(sessionId)) continue;
        const host = options.getHost();
        if (!host) continue;
        try {
          const entry = pending.get(sessionId);
          if (!entry) {
            // A registry session the push has not told us about: read its run
            // and feed it through `observe`, guards included.
            const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
            if (options.isQuitting()) return;
            await api.observe(sessionId, run);
            continue;
          }
          if (pending.get(sessionId) !== entry) continue;
          const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
          if (options.isQuitting()) return;
          if (pending.get(sessionId) !== entry) continue;
          if (!run || run.id !== entry.runId || !isPerpetualModeId(run.modeId)) {
            pending.delete(sessionId);
            guards.delete(sessionId);
            continue;
          }
          if (run.state === "running" && !run.activeTurnId) {
            // The Resume landed but its continuation turn did not: retry just
            // the turn, the run is already running.
            inFlight.add(sessionId);
            try {
              await options.startContinuation(sessionId, run.modeId);
              pending.delete(sessionId);
              if (run.modeId === GOAL_MODE_ID) rememberSuccess(sessionId, entry.runId, entry.blockerText);
            } finally {
              inFlight.delete(sessionId);
            }
            continue;
          }
          if (run.modeId === GOAL_MODE_ID) {
            if (!isBlockedGoalRun(run) || !options.keepAlive(sessionId)) {
              // The wait ended on its own or the flag went off: the attempt is moot.
              pending.delete(sessionId);
              if (!isBlockedGoalRun(run)) retireGuard(sessionId, entry.runId);
              continue;
            }
          } else if (!isInfiniteWorkResumable(run)) {
            // The run moved on by itself: the attempt is moot.
            pending.delete(sessionId);
            continue;
          }
          entry.attempts += 1;
          const infiniteWork = run.modeId === INFINITE_WORK_MODE_ID;
          if (entry.attempts >= PENDING_ATTEMPTS) {
            if (!infiniteWork) {
              // Bounded guessing: the same retriable refusal three times is a
              // deadlock, and the run stays blocked and reported.
              pending.delete(sessionId);
              options.report(
                new Error(`the blocked goal run was not auto-resumed: ${entry.blockerText || "the dispatch kept failing"}`),
              );
              continue;
            }
            // Infinite-work never gives up: the attempt budget resets instead.
            entry.attempts = 0;
          }
          await attempt(sessionId, run);
        } catch (error) {
          // A read that failed says nothing about the run; the attempt stays
          // pending for the next tick, bounded by PENDING_ATTEMPTS.
          options.report(error);
          const entry = pending.get(sessionId);
          if (!entry) continue;
          entry.attempts += 1;
          if (entry.attempts >= PENDING_ATTEMPTS) {
            if (options.registry?.sessions().includes(sessionId)) entry.attempts = 0;
            else pending.delete(sessionId);
          }
        }
      }
    },

    async sweep(): Promise<void> {
      if (swept || options.isQuitting()) return;
      const host = options.getHost();
      // Without the Host there is nothing to read yet; the next tick retries.
      if (!host) return;
      swept = true;
      const sessionIds = new Set(options.keepAliveSessions());
      for (const sessionId of options.registry?.sessions() ?? []) sessionIds.add(sessionId);
      for (const sessionId of sessionIds) {
        if (options.isQuitting() || options.getHost() !== host) return;
        try {
          const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
          await api.observe(sessionId, run);
        } catch (error) {
          // One unreadable session must not abandon the rest of the sweep.
          options.report(error);
        }
      }
    },
  };
  return api;
}