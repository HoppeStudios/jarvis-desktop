# ADR 0349: Compaction drops finished work, and an oversized post-compaction checkpoint recovers instead of dead-ending

- Status: Accepted for implementation
- Date: 2026-12-13
- Amends: ADR 0302 (an oversized checkpoint after a successful compaction is
  recovered like any other budget failure, not thrown) / ADR 0049 (the carried
  summary keeps only what the unfinished work needs)
- Related: issue #827, issue #2494

## Context

A long unattended run stalled with roughly eight hundred provider errors and a
"waiting for model" counter that never resolved. The transcript shows the
compaction machinery working as designed and still dead-ending: the summary
prompts instructed the model to "PRESERVE all existing information from the
previous summary" and only "may remove" irrelevant items, so the carried
summary grew every generation, and a threshold compaction whose checkpoint
still measured at or above the hard limit threw
`CONTEXT_COMPACTION_FAILED: checkpoint remained above the safe model context
budget` from `prepareNextTurn` without attempting any recovery. The goal
keep-alive then auto-resumed the run, the next turn hit the same wall, and the
loop repeated until it was stopped.

The retained-tail recovery inside `recoverCompactionFailure` already shrinks a
checkpoint until it fits (tail scale down to 1/128, summary capped), but two
paths never reached it: the post-compaction recheck, and any summary failure
whose error code is `aborted`.

## Decision

The summary prompts now direct compression of finished work: completed items
are one line each and are removed once they no longer matter for the remaining
work, resolved blockers and superseded results are dropped, tool output and
logs are never copied verbatim, and an updated summary may be shorter than the
one it replaces. The checkpoint format is unchanged.

`prepareNextTurn` no longer throws on its own when a successfully installed
checkpoint still measures at or above the safe budget. It routes through
`recoverCompactionFailure` with the `checkpoint_oversized` failure reason, the
same retained-tail recovery an oversized build uses, and only when that
recovery itself fails does the turn end with the original
`CONTEXT_COMPACTION_FAILED: checkpoint remained above the safe model context
budget` error.

## Consequences

- A long session's carried summary stops growing without bound, so later
  compactions start from a smaller checkpoint and the hard limit is reached
  later.
- The dead-end throw becomes a last resort: the deterministic recovery gets a
  chance to shrink the window before the turn fails, which breaks the
  resume-into-the-same-wall loop even when the summarizer cannot help.
- Nothing in the persisted record, protocol, or settings changes; the
  fail-fast contract of manual `/compact` and the `fresh_window` family are
  untouched.

## Alternatives

- Keep "preserve everything" and rely on chunked summaries alone: rejected
  because chaining chunk summaries still preserves every generation's content,
  which is exactly how the carried summary outgrew the window.
- Treat an `aborted` summary error as recoverable too: rejected here because
  `aborted` means the turn's own abort signal fired, and installing a
  fallback checkpoint after a user Stop would fight the stop; the
  post-compaction recovery covers the stall without that risk.