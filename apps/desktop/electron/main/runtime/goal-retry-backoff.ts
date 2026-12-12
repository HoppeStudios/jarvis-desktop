/**
 * The retry ladder every goal continuation path shares.
 *
 * Goal resumptions backfill their deadline to "now" after a retriable
 * failure, and the scheduled runner ticks far more often than a blocked Goal
 * run can make progress. Backfilling to now therefore turns one busy session
 * into a storm: the observed rate was six attempts a minute for weeks, every
 * attempt refusing for the same reason and none of them able to succeed until
 * the session went idle.
 *
 * The ladder keeps the "never pause this goal" promise — the deadline is
 * always kept, so a later tick still continues the goal — while stretching the
 * gap between attempts that cannot succeed yet. The first attempt stays
 * immediate because most refusals are genuine contention that the next tick
 * does clear; the cap is deliberately modest so a goal the user unblocks is
 * picked up within minutes, not tens of minutes.
 */

/** Delay added to the deadline after N consecutive failed attempts (0-based). */
export const GOAL_RETRY_LADDER_MS = [0, 30_000, 120_000, 300_000] as const;

/** The longest the ladder ever waits between two attempts of one goal. */
export const GOAL_RETRY_CAP_MS = GOAL_RETRY_LADDER_MS[GOAL_RETRY_LADDER_MS.length - 1];

/**
 * The delay for `attempts` consecutive failures, where `attempts` counts the
 * failure that just happened. Anything past the last rung holds the cap.
 */
export function goalRetryDelayMs(attempts: number): number {
  if (!Number.isFinite(attempts) || attempts <= 0) return 0;
  const index = Math.min(Math.floor(attempts) - 1, GOAL_RETRY_LADDER_MS.length - 1);
  return GOAL_RETRY_LADDER_MS[index < 0 ? 0 : index];
}

/** The deadline a failed attempt should leave behind, on the ladder rung. */
export function goalRetryDeadline(attempts: number, now: number = Date.now()): number {
  return now + goalRetryDelayMs(attempts);
}