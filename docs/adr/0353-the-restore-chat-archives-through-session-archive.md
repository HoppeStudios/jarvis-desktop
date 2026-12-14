# ADR 0353: The restore chat archives itself through the session/archive operation

- Status: Accepted for implementation
- Date: 2026-12-13
- Amends: ADR 0352 (the restore chat archives itself; the pc-control sidebar
  click it prescribes is replaced by a control-surface operation)
- Related: `agent-stack-restart` (`agent-stack-resume.mjs`, `README.md`),
  ADR 0203 (the local MCP control plane), ADR 0351

## Context

ADR 0352 closed the "finished restore chats pile up in the sidebar" problem by
telling the restoring agent to right-click its own chat and choose `Archive`,
driving the visible desktop through pc-control. It rejected a `session/archive`
operation because `setSidebarPreferences` is a whole-object write from the
renderer, so a second writer would clobber the renderer's preferences.

That reasoning held only for an out-of-process writer. Archiving is not a
preference write at all: it is one `sessionMeta` entry, and the app already has
a single owner for it — `LanOrganization.patch` on the shared catalog. The
control plane can therefore route a presentation-only mutation through that
owner instead of racing it.

Meanwhile the restorer's real constraint bit: pc-control cannot reliably reach a
window it did not open, so the archive step was the one part of the restore
objective that could silently not happen, leaving a sentence in the report as
its only trace. The user's instruction is that the restore chat must be archived
through a PI-Desktop API, never by driving the sidebar.

## Decision

`session/archive` is a control-plane operation and the only supported way the
restore chat archives itself.

- `mcp-session-metadata.ts` owns it: `archiveOperation` (id `session/archive`,
  channel `internal:session-archive`, risk `write`), the `pi_session_archive`
  tool, and `archiveSession(args, organization, inventory)`. It validates a
  single non-empty trimmed `sessionId`, requires the id to exist in the session
  inventory, then calls `organization.patch({ kind: "session", key: sessionId,
  patch: { archived: true } }, true)` and reads the flag back, failing with
  `Session archive readback failed` if the owner did not keep it.
- `mcp-control.ts` registers it next to `session/list` and `session/find`, and
  routes both metadata operations through one `invokeSessionMetadata` boundary.
  The operation is exposed only when both the inventory and the organization
  exist, so it is never callable in a shape that cannot honour it.
- The restore objective in `agent-stack-resume.mjs` states the constraint
  outright — the API only, never pc-control, never clicking in the sidebar — and
  runs the last step through `agent-stack-resume.mjs archive --session-id <id>`,
  which asserts `result.archived === true`. A false or missing flag is a
  reported failure, not a quiet skip.

The renderer keeps ownership of archive state; the operation is the sanctioned
door into it, and nothing outside the process writes `sidebar-preferences.json`.

## Consequences

- A finished restore leaves the active sidebar with no UI dependency. The step
  no longer depends on a menu label, a focus state, or an open window, so it
  cannot fail because the desktop was in an unexpected shape.
- The result is checkable: the restorer asserts the readback flag, and the
  resume log records `archive: {"sessionId": "...", "archived": true}`. The
  earlier design could only report that it had asked.
- The mutation stays narrow. Archiving one chat cannot disturb the other
  entries in `sessionMeta`, which is the failure ADR 0352 was protecting the
  renderer against.
- The control surface gained a `write` operation, so it is subject to the same
  risk classification and permission handling as the other writes.
- `use-inactive-chat-archive.ts` remains the backstop for a restore chat that
  dies before its last step.

## Alternatives

- Keep the pc-control sidebar click: rejected. It is the one step of the
  restore that depends on the visible desktop, it cannot confirm its own
  outcome, and it is explicitly not what the user wants.
- Have the restorer write `sidebar-preferences.json` directly: still rejected.
  It is a whole-object write against a live renderer and races the
  last-writer-wins save, which is exactly the hazard `organization.patch`
  avoids by patching one key through the owner.
- Delete the restore chat instead of archiving it: still rejected. The summary
  of what was resumed is the artifact worth keeping.