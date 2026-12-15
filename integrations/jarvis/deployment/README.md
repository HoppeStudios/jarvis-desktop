# Reviewed closed-process Desktop deployment

This is an external installer candidate, not proof of production deployment.
It does not add an idle-quit API, maintenance lease, force-stop, updater feed or
microphone activation. Existing agents/calls are protected by requiring their
Desktop and Host processes to be genuinely absent. Unknown observations defer.

## Package stages

Use the existing pinned Python environment and PowerShell 7. Do not install a
second environment. Run `desktop_package.py Inspect --source <win-unpacked>
--plan <private-plan.json>`, review the entire candidate, provenance and JSON,
then independently compute the explicit SHA-256. `Apply --plan ...
--reviewed-sha256 ...` targets only the existing fixed user installation.
`Verify` requires the exact Apply receipt, all installed payload hashes, a fresh
installed main/Host parent-child generation, authenticated matching endpoint,
version and healthy nativeWake owner. Same version strings do not prove equality.

Apply scans the exact candidate through Microsoft-signed Defender, rechecks
process absence, takes Windows deny-sharing handles to both installed EXEs,
checks installed preimages and replaces only candidate-manifest files. Private
profiles, pairing and unrelated installation files are not deployment targets.
Normal installed launch is denied until all payload files are verified. A failed
mutation leaves a non-executable main sentinel and a staging receipt; only the
same reviewed plan can resume recognized preimage/new/sentinel bytes. There is
no rollback copy or automatic recovery to old binaries. Unknown bytes defer.
`installed-unverified` is deliberately not successful deployment acceptance.

## One-shot package runner

`external_runner.py` accepts a separately reviewed job with exactly `version=1`,
`expiresNs` (within 24 hours), `pins` (absolute file to SHA-256 map), and `steps`
(`argv` and boolean `closed`). Pin all runtime, imported implementation, plans
and candidate files. Every command executable must be pinned. The full command
sequence and each stage's stronger guards remain review responsibilities.
`closed=false` is only for reviewed operations that legitimately require a
running replacement, such as health. It is not permission to mutate a live app.

The runner checks pins before each step and throughout waits, writes non-secret
phase/index/PID receipts, never invokes a shell, never kills an in-flight action,
and never replays an existing receipt. A `.cancel` file prevents subsequent
steps and ends waits. Expiry also stops new steps, not a half-written mutation.
A leftover `.runner.lock` requires inspection, not automatic adoption.

`task.ps1 -Action Register -Job ... -ReviewedSha256 ... -Python ...` uses one
current-user Interactive/Limited Windows scheduled task, without triggers,
periodic scheduling, elevation, restart or timeout-kill. `Status` reads the
scheduler and receipt; `Cancel` requests cooperative cancellation; `Remove`
unregisters only a non-running task and preserves receipts. Never use
`Stop-ScheduledTask` for installer cancellation. This is not a second recurring
maintenance schedule. Task completion is not installed health proof.

**Composition limitation:** the Python runner must not parent the separate
phone offline migration: that migration correctly refuses additional Python
owners. Nor should its output hash be automatically forwarded as external plan
review. Use the independent `ReviewedDeployment.cs` runner for coordinated deployment,
with explicit reviewed bridge/native plans without weakening their guards.
The existing native-owner migration separately preserves pause/Startup and
launches/health-checks the replacement; this package installer does not replace
that contract. The bridge's strict Inspect/Apply/Complete contracts remain intact.

## Checks

From this directory with the provisioned Python:

```text
python -W error::ResourceWarning -m unittest test_desktop_package test_external_runner test_desktop_health test_native_runner test_task_controller -v
```

Tests cover active/unknown refusal, preimages/pins, interruptions/exact recovery,
private-state preservation, native health/generation/endpoint refusal, wait,
cancel, expiration, duplicate/replay prevention and failure stopping later steps.
Windows loader and live-image tests use real copied fixture EXEs; only those
owned fixture children are terminated. Health responses are synthetic fixtures.

A real scheduled-task smoke test should wait while Desktop is open, leave its
harmless marker action unexecuted, cooperate with Cancel and permit Remove only
after exit. Production installed hashes/native ownership/Startup identity and
physical-phone Pi connection/reconnect/End remain separate acceptance gates.
No source tests or scheduler fixture establish those installed behaviors.


## Native runner build and scheduling

Compile reviewed `ReviewedDeployment.cs` using the existing Windows .NET
Framework64 v4.0.30319 csc, `/target:winexe /optimize+`, references
`System.Management.dll` and `System.Runtime.Serialization.dll`, with output
`ReviewedDeployment.exe` in private session scratch. Review/scan and pin the
actual produced EXE, source, task controller and every stage input; compilation
alone is not review. `task.ps1 -Action Register ... -Runner <absolute-exe>` uses
that EXE directly instead of the Python package runner. Native argv is the
absolute job path followed by its independently reviewed SHA-256.

The native runner reads WMI itself and keeps no extra Python process alive.
Its standard Windows executable name/arguments remain visible. Directly launching
protected Store runtime binaries is not supported: use each existing stage's
provisioned launcher contract, without bypassing OS refusals. Tests use compiled
harmless C# fixtures, not a protected Store interpreter.


Use `build-runner.ps1 -OutputPath <private-scratch-directory>/ReviewedDeployment.exe`
to produce the console-independent Windows GUI subsystem executable. The builder
refuses overwriting a reviewed binary and verifies its PE subsystem. Register
likewise rejects console runners. Closing or interrupting a launcher console
must not terminate the separate coordinator. Native tests interrupt only their
own isolated fixture console and verify the GUI runner remains alive before
cooperative cancellation; no user console or app receives that event.

Status reports an `effectivePhase` of `interrupted` when a receipt says waiting
or running but the scheduled task is no longer running. The original receipt is
preserved. Do not replay or delete a terminated job's lock/receipt: inspect its
last stage and installed state, then explicitly review a new job when safe.


The Python branch schedules the explicitly pinned interpreter (`pythonw.exe` is
supported for console-independent package-only coordination), never the `.py`
file association. Its script-path variable must stay distinct from `-Runner`
because PowerShell variable names are case-insensitive. Controller tests run the
actual script in isolated PowerShell with scheduler mutations mocked and assert
both executable/argv branches plus interrupted-status semantics. Neither branch
relaxes the selected stage's own process/data guards.
