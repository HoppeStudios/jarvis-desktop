# Native Windows Jarvis owner

Status: source candidate, not installed. Do not create the activation marker by
hand or run this owner alongside the legacy invitation timer. The implemented
[external closed-process migration](migration.md) preserves the existing single
Startup identity and verifies the replacement before narrow legacy retirement.
It has not been applied to the installed listener or this active Desktop.

## Responsibilities

Rust Host owns ordered wake intent, paused listening, cooldown, exact call/start
ownership, invitation eligibility and the capability-bound unanswered-call policy.
Main's single process-owned driver pumps private stdio RPC and executes resulting
controls through the same LiveVoiceAutomation instance as the existing Live IPC.
The renderer still owns media and Pi's runtime still owns agent execution.

The child adapter is deliberately narrow: Windows System.Speech recognition and
read-only presence/CoreAudio observations only. It reuses the existing grammar,
confidence, repeated toggles, negation and device observer. PowerShell is a thin
managed speech adapter, not the coordinator, tray, queue, voice-control client or
invitation scheduler. There is no TTS, model, shell-command dispatch or transcript
output in this protocol. An installed PowerShell 7 runtime is still required.

## Activation and persistence

The fixed %LOCALAPPDATA%/JarvisWake/native-owner.json marker is version 1, with
backend pi-native and absolute pwsh, hostPath and dataDir fields. Both canonical
Host executable and data profile must match the running Host. Its path is never
accepted from renderer/plugin/external MCP input. The marker is absent in the
current installed version, so enabling Jarvis alone does not switch owners.

Initial migration reads the existing settings.json and data/pi-state.json without
rewriting them. Known legacy defaults and finite fractional intervals remain
compatible. Missing or invalid paused/intent/cooldown evidence refuses activation.
Subsequent state lives in the Host's existing SQLite extension key
jarvis.native.state.v1; no second database or queue is created. Only changed state
is written. Pause, intent sequence and cooldown survive restart; desired calls,
cleanup capabilities and call ownership do not.

The child acquires Local\JarvisWakeWord before ready and never opens speech input
until start. Rust binds its PID, kills and reaps it on pause, fault or shutdown,
and only explicit Resume recreates it after pause. EOF/parent death also makes the
adapter dispose recognition and exit. Repeated Resume does not replace a healthy
child. Unknown capture evidence clears presence and defers invitations; protocol
faults, lost process, queue overflow and oversized frames fail closed.

## Real control path

The existing Pi tray shows native listening status, Pause/Resume and scoped End,
plus the existing Jarvis settings/phone entry. voice/status adds read-only
nativeWake status. No new microphone-control API is exposed to external MCP or
plugins. Main pumps at one-second intervals; queue polling uses the saved interval.

A fresh manual/native start uses action start, not ensure-on: a foreign call is
refused, never adopted or unmuted. Toggle-off and pause cancel only the owner's
exact start request, including a lost start receipt. New chat first ends that
request and waits for a fresh idle observation with confirmed media release.
Stale polls and receipts cannot overwrite a newer intent. JSON numeric timeout
roundtrips preserve typed equality while every other field and key must match.

Automatic invitations require fresh unlocked/recently-active presence, no foreign
capture, known idle Live state, an eligible canonical Inbox tick and the maximum
of saved/shared cooldown. The existing pinned Inbox CLI performs only tick and
cooldown; these calls never acknowledge presence, review items or record answers.
Unknown evidence defers. Confirmed greeting timestamps, the echo gate, sticky user
speech/work and Main's independent monotonic deadline still guard exact End and
conditional empty-coordinator cleanup.

## Protocol and checks

Child commands: start/resume with validated legacy settings, stop, observe.
Child events: ready, listening, recognized (bounded action/confidence/audio ID),
speech, presence and fixed error codes. Commands are bounded to 32 KiB, child
events to 4 KiB, transport queues to 16 frames. Rust additionally bounds reader
frames, event batches and duplicate-ID history. stdout never contains recognized
text. Fixture switches are explicit and cannot activate devices.

From apps/desktop run node --test test/native-jarvis-owner.test.mjs
test/native-jarvis-tray.test.mjs test/jarvis-speech-adapter.test.mjs. These exercise
real child processes, Host stdio, Main Live automation, queue CLI fixtures,
pause/restart/stale owners, foreign calls and one unanswered invitation. Rust
jarvis tests cover policy and persistence; the original invitation differential
suite remains applicable. Fixtures are not physical microphone, speech accuracy,
phone, Bluetooth, screen-off or human-listening acceptance.
