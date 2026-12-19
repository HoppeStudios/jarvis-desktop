# ADR: Native Jarvis coordination and phone administration

## Status

Implementation candidate; not deployed

## Context

The Windows PowerShell listener owns invitation policy and a separate tray. The
AGPL phone bridge also has a Tk pairing window. Pi already owns a native tray,
Live settings, the agent runtime, and renderer media. Copying the phone transport
into LGPL packages or implementing media again in Rust would mix ownership and
licensing without solving the user's coordination problem.

## Decision

Rust Host owns the process-local invitation state machine. A private stdio RPC
transitions a single capability-bound invitation and generates exact End requests.
Main supplies trusted call observations and executes controls through the existing
Live automation. The original measured greeting timestamp, 400 ms echo gate,
ordered intent sequence, one in-flight End and explicit deadline-pending receipt
remain invariant. Retry additionally requires a newer matching status observation.
No invitation or cleanup capability survives a Host restart. New manual intent,
pause, speech, work and uncertain call state invalidate automatic authority.

The phone audio/enrollment service remains a separate AGPL program and retains
its existing TLS identity and device database. Its bounded versioned administration
listener is authenticated on IPv4 loopback, with header-only bearer credentials
in private local metadata. Rust reads the fixed installed metadata path, disables
proxies and redirects, validates responses, and passes only status, one-use pairing
link/PNG and revocation receipts to the main renderer. No general file, shell,
power, clipboard or remote-control channel is introduced. Pi does not import the
bridge's implementation or take over its credential database.

Pairing UI belongs to the existing Jarvis/Live settings. It never automatically
enrolls a phone or starts a microphone. A pairing link stays in mounted component
memory only and disappears on expiry, observed consumption, uncertainty or
unmount. Retrying a lost pairing reply keeps its request ID. Revocation names an
exact device and the transport's existing watcher releases an active revoked call.

## Alternatives

Keeping separate pairing/tray applications duplicates the user's control surface.
Moving the AGPL transport into Pi would change licensing and media ownership.
Using a generic local URL or renderer-supplied metadata path would broaden authority
unnecessarily. None is needed for the three status/pair/revoke commands.

## Consequences and migration

Source and fixture acceptance are separate from replacement acceptance. The old
listener must not run concurrently with an enabled native invitation owner.
Existing Startup registrations, paused state, queue, settings and signing/enrollment
identities remain unchanged until an idle external installer verifies the complete
replacement. The source candidate now includes the complete Rust wake/pause/
invitation owner, a bounded managed System.Speech child and the actual Main Live
orchestrator, with existing-tray controls. The child contains no coordination or
invitation timer. A fixed activation marker is bound to the canonical Host binary
and data profile, and absent/uncertain migration evidence remains inert. Pause,
intent and cooldown use the Host's existing SQLite extension boundary; process
call authority is never restored. The source candidate includes an external
closed-process migration: reviewed hashes, unchanged Startup identity, inert legacy
launch paths, real process/status health binding and narrow post-health retirement.
It is not an idle lease or a running-Desktop updater. It has not been applied and
the installed legacy listener remains unchanged. Physical
phone, Bluetooth, microphone, screen-off and human-listening checks remain separate.
