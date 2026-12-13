# ADR 0350: Three unattended-run stall sources bounded at the source instead of at the retry loop

- Status: Accepted for implementation
- Date: 2026-12-13
- Amends: ADR 0349 (compaction recovers an oversized checkpoint; a checkpoint
  that still cannot fit is a failure to report, not a failure to retry) /
  ADR 0049 (the carried summary keeps only what the unfinished work needs)
- Related: `runtime-hardening-findings.md`, the `8e9a11ee` and `cccc4c2a`
  session diagnoses

## Context

Two unattended runs stalled for very different reasons, and both reasons were
inside this repository.

Run `8e9a11ee` was a goal run whose host-origin continuation turn reached an
MCP tool that is hard-classified `Risk::Medium`. The permission request went to
the Host, nobody was there to answer it, and the tool call sat in
`crates/host-core/src/rpc/mod.rs` for 590,072 ms before it was finally denied.
`RPC_PERMISSION_WAIT_CAP_MS` already bounds other waits, but `create_request`
only arms that deadline for an interactive prompt; a host-origin turn had no
deadline at all, and `effective_timeout_ms` in `crates/host-core/src/tools/mod.rs`
only defaults `"Bash"`, so MCP tools carry no budget of their own either.

Run `cccc4c2a` reached Basalt's hard limit, compaction could not produce a
checkpoint that fit, and the runtime reported
`CONTEXT_COMPACTION_FAILED`. The client then claimed a provider retry for that
failure, because `claimProviderRetry` accepts a retriable error without asking
whether the retained context could possibly fit, and the run issued roughly
eight hundred identical requests against a limit that had not moved.

Independently, one `Read` result of about 76 KB and one `Bash` result of about
268 KB entered the same context. The shell path gave stdout and stderr separate
96 KB budgets with nothing bounding the pair, so a command that was verbose and
failed put ~192 KB into a single tool result.

## Decision

**One combined shell budget.** `crates/host-core/src/tools/mod.rs` gains
`SHELL_RESULT_MAX_BYTES = 128 * 1024` and `SHELL_ERR_SHARE_BYTES = 32 * 1024`,
and a `shell_result_budgets(stdout_len, stderr_len)` helper. stderr keeps its
tail share first, because the actionable end of a failed command is at the tail;
stdout takes the remainder with the head budget. The Bash call site derives both
budgets before the existing `truncate_with_spill` pass, so the cap and the spill
marker are one cut, not two.

**A deadline on host-origin permission waits.** `crates/host-core/src/rpc/mod.rs`
arms an `approval_deadline` future only when `authorization.host_turn` is set,
capped at the existing `RPC_PERMISSION_WAIT_CAP_MS` (120,000 ms), as a third
`tokio::select!` branch beside the approval and the abort. On expiry it cancels
the pending permission and denies with a new `TOOL_APPROVAL_TIMEOUT` code and an
`approvalWaitExpired` flag in the denial audit. An interactive prompt keeps no
deadline, as `pending_permissions_remain_resolvable_without_deadline` requires.

**A retry is never claimed when the request cannot fit.**
`packages/agent-runtime/src/runtime.ts` gains
`providerRetryCannotFitContext()`, called from inside `claimProviderRetry`
immediately after the `!error.retriable || origin === "local"` check. It returns
true when `automaticCompactionWouldExceedHardLimit()` holds and either
compaction is disabled or `overflowRecoveryAttempted` is already set. The
predicate is computed from the budget, not from the error text, so it does not
depend on how the provider words its rejection.

## Consequences

- An unattended run that reaches a medium-risk MCP gate ends that turn in two
  minutes with a named `TOOL_APPROVAL_TIMEOUT` denial instead of holding the run
  open for ten minutes and then denying it anyway.
- A context-overflow rejection ends the turn with its real error. The
  "waiting for model" counter stops climbing, and the reason a user sees is the
  compaction failure rather than eight hundred transport retries.
- A single Bash result can no longer exceed 128 KB, so the two largest observed
  context blow-ups are bounded at the point they were produced.
- The guard is narrow. A transport failure such as a 502 with a context that
  still fits retries exactly as before, and after a successful compaction the
  predicate recomputes to false so the retry the user asked for still happens.
- Existing single-stream behaviour is unchanged: `bash_over_budget_output_spills_to_scratch`
  and `bash_stderr_keeps_the_tail` still pass, because a stream that does not
  contend for the ceiling keeps its own budget.

## Alternatives

- Truncate the tool-state system message that carries `toolsAdded`: rejected.
  That message is contract-bearing. `toToolDeclaration` in the vendored pi-ai
  transcript path is how tool `name`, `description` and `parameters` reach the
  model, so cutting it would break tool use rather than shrink the context.
- Widen `CONTEXT_PATTERN` in `packages/agent-runtime/src/agent-errors.ts` to
  catch the rejected wording: rejected as speculation. The exact retried error
  text is not recoverable from the `cccc4c2a` transcript, which carries no error
  rows, and nothing in `logs/app/runtime.log` matched either. A wording match
  would also be defeated by the next provider's phrasing, while the budget
  predicate is wording-independent by construction.
- Bound every MCP tool with its own `effective_timeout_ms` default: rejected as
  too broad. MCP calls that legitimately take minutes would fail, and the
  permission gate, not the tool's own execution, is what stalled.
- Add a deadline to interactive prompts too: rejected. A user who steps away
  from a prompt should not have their pending approval silently denied.