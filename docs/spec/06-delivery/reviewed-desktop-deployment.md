# Reviewed external Windows deployment

Status: external installer implementation; actual machine deployment requires a
closed-process window and separately recorded installed/physical acceptance.

## Contract

The existing manual upstream updater preference is unchanged. Deployment does
not gain a hidden renderer command, quit API, app-owned maintenance lease or
permission to terminate agents/calls. The old Desktop cannot be retroactively
fenced. A positive observation of absent Desktop/Host/related interpreters is
required; active or unknown state waits or defers. An idle voice response alone
is never restart authority. Every existing native/phone migration retains its
own stronger ownership, data, Startup and closed-process guards.

`integrations/jarvis/deployment/desktop_package.py` provides Inspect, explicit
independent plan/source review, Apply and later Verify. The reviewed SHA-256
binds the complete payload manifest, installed preimages, destination, source,
creation time and public executable-prefix recovery evidence. Source changes,
unknown installed edits, links/reparse targets or foreign receipts defer.
Apply scans exact source using Microsoft-signed Defender, takes deny-sharing
Windows handles to both installed executable entry points, rechecks absence,
and verifies installed bytes before releasing those handles. It copies only
manifest-owned files, leaving profiles, pairing, queue and unrelated files alone.

An incomplete mutation leaves the main entry non-executable. Only the exact
reviewed plan can resume recognized old/new/sentinel or partial-write evidence.
Partially written public executable prefixes are accepted only when they match
the reviewed source/sentinel overlay or reconstruct the complete preimage hash.
Temporary resource prefixes must match reviewed new source bytes. Unknown
partial bytes defer; no old-payload rollback installation is created. A valid
same-plan interrupted receipt temp can be recovered without trusting a stale
health result. `installed-unverified` is not acceptance.

Verify requires every installed manifest hash, a fresh exact installed main/Host
parent-child process generation newer than plan review, matching authenticated
endpoint before and after the call, version, and nativeWake UUID/error/pause/
listening health. Same version labels are insufficient. Native owner migration
separately verifies preserved pause, canonical Host/data ownership and single
Startup identity before retiring its fixed legacy files.

## External orchestration

`ReviewedDeployment.cs` is a one-shot .NET executable, scheduled with the existing
current user's Interactive/Limited rights. It does not parent another Python
coordinator during strict phone migration. WMI process observation is read-only;
standard executable identity and transparent arguments are retained. It does not
hide relevant processes, weaken the phone migration's interpreter guards, or
introduce a service or recurring maintenance schedule.

A separately reviewed bounded job pins all runtime/source/plan/candidate inputs
by SHA-256 and contains at most sixteen explicit argv steps with an expiry within
24 hours. `closed=true` waits for absent owners. `closed=false` is reserved for
reviewed later health/start operations whose own contracts permit activity; it
is not a live-mutation bypass. No shell is added by the coordinator. CommandLineToArgvW
escaping preserves argument contents. Each stage retains its own safety guards.

Phase/index/PID receipts contain no stage stdout/stderr or secrets. Any failed
step stops later steps. A private `.cancel` marker cooperatively stops waiting or
prevents the next step, without killing an in-flight mutation. Expiry likewise
stops new steps. Existing status/temp receipts and an exclusive lock prevent
replay/duplicates. An interrupted job requires inspection and an explicitly new
reviewed job; package-level recovery still requires its original exact plan.

`task.ps1` exposes Register/Status/Cancel/Remove. It creates no triggers, restart,
elevation or execution-time-limit kill. Remove refuses a running task. Receipts
survive unregister. Scheduler completion is distinct from installed health.
The Python runner remains a package-only option and must not parent the separate
phone migration, which correctly refuses unrelated Python processes.

## Review and acceptance

Never automatically forward a freshly generated Inspect hash as independent
review. Phone Inspect itself requires closed processes; inventory-only execution
may therefore need one closed window, followed by actual plan review, then a
second closed window for Apply/Complete. Do not bypass this condition merely to
make an active in-app agent finish its own deployment. Native/package plans must
bind the exact binary generation used at their stage.

Deployment inputs must be committed/reviewed snapshots, not live dependencies on
another worktree's uncommitted changes. Preserve those worktrees. The implemented
installer tests, real copied-EXE loader locks and scheduled-task fixtures are not
physical audio, mobile reconnect, provider-call or installed Startup acceptance.
Those results must be recorded separately after real deployment.


### Console-independent coordinator

Production runner builds use `/target:winexe`, not the console subsystem. The
build helper and scheduler Register both validate the PE subsystem. A launcher
console interruption must not stop the waiting GUI coordinator; a real isolated
console-control fixture verifies this boundary. No application stop/kill API or
weaker process guard is introduced. Scheduler Status reports interrupted when
its task is no longer running despite an old waiting/running receipt, without
rewriting that receipt. Recovery requires stage inspection and a new separately
reviewed job, never blind replay of an interrupted mutation.
