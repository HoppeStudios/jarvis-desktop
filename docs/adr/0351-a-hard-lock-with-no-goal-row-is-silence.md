# ADR 0351: A hard lock with no goal row is silence, not a refusal

- Status: Accepted for implementation
- Date: 2026-12-13
- Amends: ADR 0350 (unattended-run stall sources bounded at the source; the
  retry ladder it keeps is the mechanism this ADR stops spending)
- Related: `goal-hard-lock.ts`, `goal-retry-backoff.ts`, `runtime.log`

## Context

`logs/app/runtime.log` carried `goal.hard.lock.re.arm.failed` 296 times for one
session, once every five minutes, with the message "the locked session has no
goal to protect". The cadence is the ladder doing its job:
`GOAL_RETRY_LADDER_MS = [0, 30_000, 120_000, 300_000]` caps a refusal at one
attempt per five minutes, which is exactly why the storm had to be retired in
the first place — and exactly why a permanent refusal costs one log line per
five minutes forever.

The locked session's goal row was gone. Run `b27987f9-9f84-4503-a1e0-37c883a1a2c9`
had reached a terminal state, `engine.rs:433` treats `stopped` as final, and no
RPC creates a goal row for a session that does not have one: `mcp-control.ts`
exposes no `goals.*` or `modes.*` operations at all. The report was therefore
not a refusal the user could act on, and no future tick could act on it either.

Meanwhile the deliberate case stayed intact: a goal the Host closed
(`achieved`, `abandoned`) is reported, because that report says "this goal is
over, here is which one", and the ladder is right to stretch it.

## Decision

`apps/desktop/electron/main/runtime/goal-hard-lock.ts` separates the two.

**An absent goal row is nothing to protect.** When `goals.get` returns no goal
for a locked session, `protect()` calls `settled(sessionId)` and returns without
reporting. The lock stays set, so a goal started later is protected from the
next tick on; nothing is stretched, because nothing was refused.

**A closed goal keeps its report.** `goal.status !== "active"` now reports
`the locked goal is ${goal.status}, which the Host does not reopen` instead of a
message that read as a missing-goal error. The module doc comment says which of
the two cases is which.

## Consequences

- The repeating `goal.hard.lock.re.arm.failed` noise for a session whose goal
  row is gone is gone. The two `node:test` cases added to
  `apps/desktop/test/goal-hard-lock.test.mjs` pin both halves: an absent row is
  quiet and never stretches the ladder, a closed goal still reports and climbs
  it.
- A locked session with no goal row now costs two reads per tick instead of one
  attempt per five minutes. That is the price of staying armed, and both reads
  are the same `modes.get`/`goals.get` the lock already issues for every other
  locked session.
- The report a user sees for a closed goal names its status, so "achieved" and
  "abandoned" are distinguishable in the log instead of collapsing into one
  "has no goal" line.
- Unchanged: every other refusal still stretches the ladder, and the lock still
  never gives up.

## Alternatives

- Drop the lock when the goal row is missing: rejected. The lock is the user's
  standing intent for the session, not a property of one run. Clearing it would
  silently disarm a goal the user asked to keep running, and the row can
  reappear the moment they start one.
- Log it once per session instead of every tick: rejected as bookkeeping for a
  message with no audience. The report exists so a refusal reaches the ladder;
  a first-time note would be a third code path that neither stretches nor
  settles anything.
- Add a `goals.create` operation so the lock can re-arm a dead goal: rejected.
  `engine.rs:433` makes `stopped` terminal, so the new row would be born
  unreachable, and resurrecting a goal the user stopped is not what the keep
  running button promised.
- Silence every refusal the ladder cannot resolve: rejected. A run `waiting`
  for approval or a spent turn budget is a real stop the user must hear about;
  only the row that no longer exists is not.