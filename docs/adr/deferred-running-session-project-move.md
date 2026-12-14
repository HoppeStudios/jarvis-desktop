# ADR: Defer running-session project moves to the durable turn boundary

- Status: Implementation candidate
- Related: ADR 0044 (session-bound instruction preflight), ADR 0213 (durable
  turn queue), ADR 0329 (worktree isolation)

## Context

Rejecting a running move prevents a chat from requesting its own reassignment.
Waiting for settlement in that tool deadlocks the turn waiting on the tool.
Changing live roots instead would split filesystem authority from cached
instructions, MCP/plugin activation and vendor authentication bindings.

## Decision

Host-core persists one versioned KV intent per session. The existing move RPC
returns additive queued/applied status and nullable pending metadata. Valid
requests replace deterministically, identical outstanding targets keep identity,
and selecting the effective source cancels. Detach is an explicit null target.
Registered local roots and source protections are checked before storing intent
and again before settlement; destination project identity is retained so deletion
cannot silently recreate it.

Complete, abort and error settle after the durable terminal transition, with
association/intent removal in one transaction. Startup's orphan-turn fence runs
before recovery, which runs before RPC serving. Failed intents remain observable
and fence launch. Prompt/approved-plan setup fences before reading snapshots,
not merely before beginTurn. Electron keeps the executing runtime alive; committed
cache rebind uses the prompt operation FIFO. Finalization reserves reconciliation
without awaiting that lease, since abort/regenerate can hold it while joining an
already claimed event finalizer. Successor setup also rebinds within its lease.

## Compatibility and consequences

No schema rewrite or version bump: the existing Host KV extension boundary holds
`session-project-move-v1`. Older clients can ignore response fields; older hosts
continue rejecting busy moves. Downgrade does not apply the new intent; upgrading
again resumes recovery. Session identities/history/permissions/provider/model and
session-owned artifacts are not copied or reset. Native/remote/isolated moves stay
unsupported, and the remote permission whitelist does not change.

## Alternatives

Renderer-only or Electron-only pending state loses intent at restart and creates
a second authority. Waiting on the blocking turn deadlocks self-request. Mutating
live runtime scope breaks the turn boundary. None is acceptable.
