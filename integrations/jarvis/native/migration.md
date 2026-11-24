# External closed-process native owner migration

Status: implemented source/fixture candidate, not deployed. The installed legacy
listener, Startup shortcut and phone bridge are unchanged. No maintenance-idle
lease exists; a voice-idle snapshot or composer-draft read is not restart authority.

## Prerequisites and scope

This migrates the existing Windows Jarvis owner, not the Desktop binary itself.
First prepare, review and scan the matching packaged Pi Desktop/Host build through
the existing supported release process. Do not replace a running Desktop, Host,
agent or call. Supply the exact packaged Host executable and existing data profile;
do not guess a profile from an empty directory or copy production data to a test.
The script pins the existing Desktop/Host/PowerShell bytes in the reviewed plan.
The pinned stable PowerShell 7, Python, import directory, MCP registration and
existing Jarvis opt-in are reused, never automatically replaced or enabled.

The fixed target is %LOCALAPPDATA%/JarvisWake. Existing settings.json,
data/pi-state.json, pi-runtime.json, inbox-runtime.json and Inbox/cli.mjs must be
present and unchanged. Pause, ordered intent and cooldown are imported by Rust;
settings/queue/profile/credentials are not rewritten by the migration. This is
not an initial-install wizard or a Codex-to-Pi conversion. Unknown legacy ownership
must be resolved in its actual owning interface, not killed or adopted here.

## Three explicit stages

Use the reviewed pinned PowerShell, with PI_SCRATCH_DIR naming an existing private
session scratch directory. The plan is machine-local evidence and must not enter
Git. Examples below are a future operator procedure, not a deployment receipt:

~~~powershell
$plan = Join-Path $env:PI_SCRATCH_DIR 'native-owner-reviewed.json'
& <pinned-pwsh.exe> -NoProfile -File integrations/jarvis/native/install.ps1 -Action Inspect -PlanPath $plan -HostPath <packaged-host.exe> -DataDir <existing-host-profile>
# Review the complete source, binary hashes, file inventory and exact registration.
# Exit Desktop/Host and the old listener through their own supported controls.
& <pinned-pwsh.exe> -NoProfile -File integrations/jarvis/native/install.ps1 -Action Apply -PlanPath $plan
~~~

Inspect creates only a bounded hash inventory in scratch. It never changes
installed files, registrations, paused state or processes. It requires the exact
existing Jarvis Wake.lnk identity, working directory and arguments; conflicting
Startup/Run/RunOnce/task registrations or unavailable inspection defer migration.

Apply rechecks the reviewed bytes and requires positive absence of Desktop, Host,
legacy listener/control workers and phone workers before each replacement. Unknown
process metadata defers. It scans the exact source through the signed system
Defender scanner and requires successful completion; it neither remediates files
nor substitutes a claimed prior scan time. It never stops an existing process.
The migration mutex only serializes installers; it is not an application lease.
Concurrent independent Desktop startup is detected conservatively; the migration
never terminates it or retries by weakening the check.

The original single Startup shortcut is not rewritten or duplicated. Its same
launch.ps1 path becomes a guarded Desktop-only launcher. wake.ps1 becomes an inert
refusal, control.ps1 permits read-only native status only, and the existing wake
settings path opens Pi settings instead of its former GUI. The maintained legacy
wake/install entry points also refuse an existing migration or native marker.
No legacy invitation timer, listener or fallback is started by these paths.

After all installed hashes match, Apply writes the profile-bound native-owner.json
marker and launches the reviewed Desktop once. The Host must be closed before
publication: an already-running Host that observed no marker remains inert until
its own later restart. Jarvis opt-in is never changed. Existing paused state must
match fresh nativeWake status; unpaused state additionally requires a real listening
receipt. The health port uses only authenticated voice/status, not a voice start,
pairing request, queue acknowledgement or synthetic human answer. Launching a
previously unpaused opted-in owner can resume its normal microphone/invitation
behavior, so Apply remains an explicitly authorized deployment action.

Health binds the exact Desktop MCP PID, Host executable/parent and live creation
identity, current native owner, absence of legacy workers and exact adapter parent.
Runtime errors remain visible through Main's status. Only after fresh matching
health may the two hash-reviewed obsolete invitation/settings-form files be
removed. Source/history, settings, persistent queue, profile, MCP/import identity
and unrelated files/registrations are never retirement targets. No backup/rollback
installation is created.

## Interruption and uncertain health

An exact plan may resume interrupted staging only when every file is still either
its reviewed old or new hash and processes remain closed. The known pre-marker
interruption also resumes only with the complete reviewed staged payload. Unknown
staging temporaries, edits, reparse points, changed registrations, hashes, pause
state, marker or ownership defer rather than being removed/adopted.

If launch/health fails, the native launcher remains fail-closed and no legacy
retirement occurs. There is no automatic rollback, restart or re-enable path.
After diagnosing the real cause and deliberately starting the reviewed replacement,
confirm without restarting it:

~~~powershell
& <pinned-pwsh.exe> -NoProfile -File integrations/jarvis/native/install.ps1 -Action Complete -PlanPath $plan
~~~

Complete requires the exact owned awaiting-health receipt, marker, reviewed bytes,
registration and preserved pause evidence. The Desktop PID, Host PID and native
owner must stay the same generation throughout retirement. Its receipt records
approved retirement before deletion so the same plan can finish an interrupted
cleanup; an unrelated missing or edited file is never assumed retired.

## Verification boundary

From the repository root, run node --test
apps/desktop/test/native-jarvis-migration.test.mjs. Actual scratch-file staging,
hashes, marker, receipts, partial staging/retirement, unchanged profile/queue,
legacy refusal and read-only Windows process classification are exercised.
Only OS process/registration/scan/launch/health boundaries use synthetic evidence.
This does not validate a real Defender scan, Startup migration, installed binary,
physical speech accuracy, audio capture/release, phone, Bluetooth, screen-off or
human listening. Actual Host/Main/managed-child tests remain a separate source
integration gate. Installed and physical acceptance still require later explicit
work without disturbing this running session.
