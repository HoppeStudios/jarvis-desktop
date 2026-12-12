# Codex shared chat routing

Enabling Codex shared chats exposes native Codex histories under the
`codex-shared` backend. It does not transfer ownership of existing local Pi
sessions. Opening, listing, reading or continuing an unlinked local session
must keep its Pi provider, model and history and must not invoke the importer.

A local Pi sidebar identity routes to Codex only after an explicit importer
operation recorded a completed `linked` entry in the private origin registry.
Those established bindings load before local sessions are registered and remain
available after reconnecting. Native Codex session identifiers continue to use
the shared backend independently of local bindings.

Acceptance: the real Main adapter integration exercises an unlinked local
history read, an explicit fixture import, shared continuation, streaming, stable
sidebar identity and reconnect without a duplicate import. Installed acceptance
also reads an existing local Qwen history with its original model and provider.
