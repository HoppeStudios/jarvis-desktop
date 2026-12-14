# ADR 0352: The post-restart restore chat archives itself through its own objective

- Status: Accepted for implementation
- Date: 2026-12-13
- Amends: none
- Related: `agent-stack-restart` (`agent-stack-resume.mjs`, `README.md`),
  ADR 0351 (the same restart pass that surfaced the hard-lock noise)
- Amended by: ADR 0353 (the `session/archive` control-plane operation replaces
  the pc-control sidebar click this ADR prescribes)

## Context

Every stack restart creates a chat titled `Obnovení chatů po restartu` whose
objective is the list of chats that were open in the last five minutes. It does
its job — each listed chat gets a `Continue` — and then stays in the active
sidebar forever, because nothing ever closes it. After a day of restarts the
sidebar fills with finished restores, and the one entry the user actually wants
to read (the summary of what was resumed) scrolls away.

There is no control-surface path to archive a chat. `mcp-control.ts` exposes no
session-archive operation, archiving is renderer state
(`pi.desktop.sidebarPreferences` in `src/lib/sidebar-preferences.ts`, mirrored
to `sidebar-preferences.json` by `writeSidebarBackup`), and the only writer is
the renderer's own last-writer-wins save. An out-of-process caller writing that
file races the renderer.

The user's instruction was explicit: automate the archival, and prefer telling
the restoring agent in its prompt over building new product code.

## Decision

The restore objective in `agent-stack-resume.mjs` gains a final step. After the
restoring agent reports which chats it resumed, it archives the restore chat
itself: right-click the chat in the PI-Desktop sidebar and choose `Archive`
(`toggle-session-archive` in `src/components/Sidebar.tsx`), driving the visible
desktop through pc-control. The step names the restore chat only, warns that the
chat above it must stay in the list, and asks for a note in the final report when
the menu item is unavailable.

No product code changes. The renderer keeps the single owner of archive state,
and the change ships with the restorer that already runs detached after every
restart — in the canonical `codex-customizations/agent-stack-restart` copy and
in the installed `%LOCALAPPDATA%\AgentStackRestart\` copy, which are hash-equal.

> Amended in part by ADR 0353: the pc-control click prescribed above is no longer
> the supported mechanism. The restore chat archives itself through the
> `session/archive` control-plane operation instead. What this ADR still owns is
> the shape of the problem: the restore chat must close itself, and archiving is
> preferred over deleting the summary it leaves behind.

## Consequences

- A finished restore leaves the active sidebar on its own. The next restart's
  collector reads the same session list, so a stale restore chat is no longer
  mistaken for unfinished work worth continuing.
- The behaviour is visible and reversible: the chat is archived, not deleted,
  and its summary stays readable under the archived group.
- The step depends on the UI. If the sidebar menu changes its label or the
  agent cannot reach the window, the restore still completes and reports why the
  archive did not happen — the fallback is a sentence in the report, not a
  failure.
- `use-inactive-chat-archive.ts` remains the backstop for a restore that dies
  before its last step: after ten idle hours the sweep archives it anyway.

## Alternatives

- Add a `session/archive` operation to the control surface: rejected. It would
  duplicate renderer state ownership. `setSidebarPreferences` is a whole-object
  write from the renderer, so a second writer outside the process would either
  be overwritten on the next save or clobber the renderer's preferences.
- Have the restart script write `sidebar-preferences.json` directly: rejected
  for the same reason, worse — the app is not running when the restorer starts,
  so the write would land before the renderer restores its own copy.
- Delete the restore chat instead of archiving it: rejected. The summary of what
  was resumed is the one artifact worth keeping, and deletion is irreversible.
- Skip creating the chat and post the summary into the most recent chat:
  rejected. The restore chat is the audit trail the receipt points at
  (`resume-receipt.json` records its id), and the restored chats are exactly the
  ones that must not receive the meta-report.