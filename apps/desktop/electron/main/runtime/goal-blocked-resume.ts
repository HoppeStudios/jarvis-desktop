/**
 * Keep-alive auto-resume for blocked Goal runs.
 *
 * host-core parks a Goal run in `waiting` with wait reason `blocked` when the
 * model reports the stage blocked, and refuses every further claim until a
 * Resume arrives. The session's "never pause this goal" flag so far only kept
 * the goal *record* from being auto-paused; this module carries the same
 * intent into the run: with the flag on, a blocked Goal run is resumed through
 * the Host's own control semantics so the agent keeps going.
 *
 * The loop guard is deliberate: auto-resume fires at most once per distinct
 * blocker occurrence, keyed on (runId, lastError). A run that blocks again
 * changed blocker text — or an intervention that moved the run out of the
 * blocked wait — earns another auto-resume. The guard state is kept in memory
 * only: a restart clears it, and the worst case is one extra auto-resume for
 * a blocker already seen, which is what the flag asks for. Persisting it
 * would outlive blockers that changed while the app was closed.
 *
 * A dispatch that fails with a retriable error keeps its pending attempt for
 * the runner's next tick and does not burn the allowance: only a Resume that
 * actually succeeds counts.
 *
 * The `modes.changed` push only carries blockers that happen while the app
 * runs. A run that was already blocked when the app started — the restart
 * case — never gets one, so the runner's tick calls `sweep()` once: it reads
 * the sessions holding the keep-alive flag and feeds any blocked Goal run it
 * finds through the same `observe` path, guards included.
 */
import type { ModeRun, ModeRunResult, ModeSettleResult } from "@pi-desktop/shared";
import { RETRIABLE_ERRORS, errorCode } from "./goal-resumptions";

/** Model-facing content of a keep-alive resumption; the stage brief carries the rest. */
export const GOAL_BLOCKED_RESUME_CONTENT =
  "The user chose to keep this goal running despite its reported blocker. Continue the objective from the goal artifact and the stage brief; if the blocker still applies, work around it.";

/** The builtin Goal mode id; only its runs are auto-resumed. */
const GOAL_MODE_ID = "goal";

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
   * blocked Goal run with the keep-alive flag on starts its auto-resume here.
   */
  observe(sessionId: string, run: ModeRun | null): Promise<void>;
  /**
   * Retries the pending attempts a retriable dispatch failure left behind.
   * Runs from the scheduled runner's tick, like the goal resumptions.
   */
  tick(): Promise<void>;
  /**
   * One pass over the keep-alive sessions' existing runs, for the blockers
   * that predate this app instance and so never earned a `modes.changed`
   * push. Runs at most once per process (and not before the Host answers);
   * every run it finds goes through `observe`, guards included.
   */
  sweep(): Promise<void>;
};

function isBlockedGoalRun(run: ModeRun | null | undefined): boolean {
  return Boolean(
    run && run.modeId === GOAL_MODE_ID && run.state === "waiting" && run.waitReason === "blocked",
  );
}

export function createGoalBlockedResume(options: {
  getHost: () => Host | null;
  /**
   * Whether the user asked this session's goal never to be paused. Without it
   * a blocked run stays blocked, like it always was.
   */
  keepAlive: (sessionId: string) => boolean;
  /** The sessions currently holding the keep-alive flag; the sweep reads them. */
  keepAliveSessions: () => string[];
  /** Starts the Host-origin continuation turn a resumed run waits for. */
  startContinuation: (sessionId: string) => Promise<unknown>;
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
   * One auto-resume attempt for a run already known to be blocked. Only a
   * dispatch that succeeds consumes the allowance; a retriable failure keeps
   * the pending attempt for the next tick.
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
      const result = await host.call<ModeSettleResult>("modes.control", {
        sessionId,
        runId: run.id,
        expectedRevision: run.revision,
        action: "resume",
      });
      // The Resume landed, so this blocker occurrence is spent — unless the
      // continuation turn it waits for fails with a retriable error, which re-arms the
      // pending attempt without spending another allowance.
      if (result.continue) await options.startContinuation(sessionId);
      pending.delete(sessionId);
      rememberSuccess(sessionId, run.id, blockerText);
    } catch (error) {
      options.report(error);
      const code = errorCode(error) ?? "";
      if (RETRIABLE_ERRORS.has(code)) {
        // The allowance is not spent: the next tick retries this attempt.
        return;
      }
      // A failure no later tick can fix leaves the run blocked and reported.
      pending.delete(sessionId);
    } finally {
      inFlight.delete(sessionId);
    }
  }

  const api: GoalBlockedResume = {
    async observe(sessionId: string, run: ModeRun | null): Promise<void> {
      try {
        if (!run || run.modeId !== GOAL_MODE_ID) {
          // A foreign run or a closed one ended whatever the guard remembered.
          guards.delete(sessionId);
          pending.delete(sessionId);
          return;
        }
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
      } catch (error) {
        // The push handler must never fail; `attempt` reports its own failures,
        // so anything reaching here is unexpected.
        options.report(error);
      }
    },

    async tick(): Promise<void> {
      if (options.isQuitting() || pending.size === 0) return;
      for (const [sessionId, entry] of [...pending]) {
        if (options.isQuitting()) return;
        if (inFlight.has(sessionId)) continue;
        const host = options.getHost();
        if (!host) continue;
        try {
          const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
          if (options.isQuitting()) return;
          if (pending.get(sessionId) !== entry) continue;
          if (!run || run.id !== entry.runId || run.modeId !== GOAL_MODE_ID) {
            pending.delete(sessionId);
            guards.delete(sessionId);
            continue;
          }
          if (run.state === "running" && !run.activeTurnId) {
            // The Resume landed but its continuation turn did not: retry just
            // the turn, the run is already running.
            inFlight.add(sessionId);
            try {
              await options.startContinuation(sessionId);
              pending.delete(sessionId);
              rememberSuccess(sessionId, entry.runId, entry.blockerText);
            } finally {
              inFlight.delete(sessionId);
            }
            continue;
          }
          if (!isBlockedGoalRun(run) || !options.keepAlive(sessionId)) {
            // The wait ended on its own or the flag went off: the attempt is moot.
            pending.delete(sessionId);
            if (!isBlockedGoalRun(run)) retireGuard(sessionId, entry.runId);
            continue;
          }
          entry.attempts += 1;
          if (entry.attempts >= PENDING_ATTEMPTS) {
            // Bounded guessing: the same retriable refusal three times is a
            // deadlock, and the run stays blocked and reported.
            pending.delete(sessionId);
            options.report(
              new Error(`the blocked goal run was not auto-resumed: ${entry.blockerText || "the dispatch kept failing"}`),
            );
            continue;
          }
          await attempt(sessionId, run);
        } catch (error) {
          // A read that failed says nothing about the run; the attempt stays
          // pending for the next tick, bounded by PENDING_ATTEMPTS.
          options.report(error);
          entry.attempts += 1;
          if (entry.attempts >= PENDING_ATTEMPTS) pending.delete(sessionId);
        }
      }
    },

    async sweep(): Promise<void> {
      if (swept || options.isQuitting()) return;
      const host = options.getHost();
      // Without the Host there is nothing to read yet; the next tick retries.
      if (!host) return;
      swept = true;
      for (const sessionId of options.keepAliveSessions()) {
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