# Local maintained Pi deployment

Build the latest `origin/main` plus the reviewed task changes in a request
worktree. Reuse the installed development environment. Preserve newer goal and
runtime changes when integrating a fix.

Package with `node scripts/package-codex-chat-update.mjs <installed app.asar>
<private staging directory>`. This preserves dependency and native payloads and
rejects application code that can automatically migrate unlinked local chats.
`node scripts/verify-local-chat-ownership.mjs <candidate app.asar>` is also a
standalone pre-install gate. A missing verifier or rejected package stops the
deployment before shutdown. Do not use an older scratch repacker as a substitute.

Deploy with the maintained `codex-customizations/agent-stack-restart` helpers.
Install its `restart-headless.pyw`, `register-headless-task.ps1`,
`install-asar-swap.ps1` and restart script as a set. Register tasks through the
headless registrar. Never restore a task action that directly launches console
PowerShell. Preserve drafts and active work before triggering a restart.
Two payloads live beside the archive rather than inside it, so the archive swap
alone does not ship them. `resources\bin\pi-desktop-host-core.exe` is replaced by
`install-asar-swap.ps1 -HostBinary` after `cargo build --release -p host-core`.
`resources\agent-runtime\` is the bundled sidecar (`pnpm --filter
@pi-desktop/agent-runtime bundle` writes `packages\agent-runtime\dist-bundle\`);
copy the whole directory — `sidecar.js`, `chunks\` and `package.json` — because
every source change renames the chunks. Its files are not held open, so it can be
replaced while the app runs.

After relaunch, independently verify the installed archive hash, a native Codex
shared history, an unlinked local Qwen history with its original provider and
model, an older Pi history and new runtime logs. Source merge, successful build,
task exit and installed acceptance are separate checks.
