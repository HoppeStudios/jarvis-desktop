# Local maintained Pi deployment

Build the latest `origin/main` plus the reviewed task changes in a request
worktree. Reuse the installed development environment. Preserve newer goal and
runtime changes when integrating a fix.

Before building, identify the running custom installation by its archive
SHA-256 and recorded source revision. A version label or a clean `main` does
not establish that a candidate preserves the deployed build. Check the installed
source changes against the candidate (including squash-merged changes),
integrate any deployed local changes that would otherwise be lost, and verify
the packaged update-install block and affected custom behavior before
shutdown. If the running build cannot be identified or those checks fail,
stop before replacing it. Record the candidate source revision and archive
hash for the next update.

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
pass the whole directory as `-SidecarSource` to the maintained archive installer.
It checks the candidate layout during `-ValidateOnly` and invokes the atomic
sidecar helper while Pi is stopped. Never replace a live runtime's lazy chunks.

After relaunch, independently verify the installed archive hash, a native Codex
shared history, an unlinked local Qwen history with its original provider and
model, an older Pi history and new runtime logs. Source merge, successful build,
task exit and installed acceptance are separate checks.

## Published updates replace this deployment

`electron-updater` in `apps/desktop/electron/main/updater.ts` installs whole
platform installers from the feed baked into the build: GitHub releases of the
upstream repository named in `apps/desktop/package.json` (`publish`) and copied
to `resources\app-update.yml`. It never patches single files. A published
update therefore overwrites `resources\app.asar`, `resources\bin\pi-desktop-host-core.exe`
and every bundled `resources\` payload with upstream builds, which drops the
local changes this repository carries. Only state outside the install
directory survives: `~\.pi-desktop` (sessions, secrets, plugins, `pi.sqlite`
settings) and `%APPDATA%\PI-Desktop`.

Three things keep this deployment authoritative today. The packaged build
advertises a portable/zip Windows distribution, so
`apps/desktop/electron/main/update-policy.ts` resolves the mode to `manual` and
the updater cancels any automatic download; the stored `updatePreference`
is `manual` in the host `kv` settings; and the install policy is hard-coded:
`isAppUpdateInstallBlocked` refuses `download()` and `install()` outright and
`resolveUpdateModeWithInstallPolicy` downgrades any `in-app` mode to `manual`,
so no build configuration can reintroduce a bundle-replacing path by accident.
Feed checks keep running: the version chip still reports a newer release
(with the `updates.installBlockedHint` tooltip) and the settings card keeps its
manual "View release" action, only never a download or restart button.

The single escape hatch is the environment variable `PI_DESKTOP_ALLOW_APP_UPDATE`
set to exactly `1` in the environment the app launches with, for a deliberate
agent-driven upstream update. Unset, empty or any other value keeps the block
on. After any such update, re-deploy with the steps above:
`install-asar-swap.ps1` keeps the replaced archive in
`%LOCALAPPDATA%\AgentStackRestart\backup\`, and the installed hash recorded
here is the check that the local build is back.
