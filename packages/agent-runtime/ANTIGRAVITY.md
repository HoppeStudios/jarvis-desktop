# Antigravity CLI chat

Install `agy`, run `agy login` in the same OS account as Pi, and select a model from the signed-in CLI catalog. Windows uses `%LOCALAPPDATA%\agy\bin\agy.exe`, not shell lookup or command shims. Other platforms use executable files on absolute PATH entries outside the current directory.

Use these provider fields alongside the normal row ID, name and model ID:

```json
{
  "vendorKey": "google-antigravity",
  "apiStyle": "chat_completions",
  "authKind": "none",
  "apiKey": "",
  "baseUrl": "https://antigravity.invalid/cli",
  "supportsReasoning": false,
  "supportedThinkingLevels": ["off"]
}
```

The URL and API style are storage metadata. The vendor key selects `antigravity-acp` in `provider-binding.ts`; there is no HTTP fallback, Pi credential lookup or model substitution. Discovery and login are outside the chat adapter.

Each turn starts `agy acp --stdio` in the session's local workspace directory (or a new temporary directory when no local workspace is active, such as compaction or remote sessions). In Agent mode with a local workspace, Pi maps its permission mode directly to ACP (`allow-everything` uses `--dangerously-skip-permissions` and `modeId: "auto"`, `auto` uses `modeId: "auto"`, `accept-edits` uses `modeId: "accept-edits"`, and `ask`/`inherit` uses `modeId: "default"`). In Plan mode, remote sessions, compaction summaries, and one-shot completions, Pi keeps `--sandbox`, `modeId: "plan"`, and a read-only prompt. Only temporary directories created by Pi are cleaned up; user workspace directories are never deleted. It never resumes the CLI's last conversation. Only assistant text chunks and reported token counts are mapped to Pi. Stop requests send `session/cancel` when possible, close stdin and terminate an unresponsive CLI. The five-minute deadline also covers startup. Pi's idle timeout may apply sooner. Temporary workspace cleanup does not delete CLI-managed state, logs or conversation history.

Pi groups the CLI's reasoning-suffixed rows into one model and uses the existing
reasoning bar. ACP must confirm the selected model and an explicit reasoning
level before prompting. Omit leaves the provider default in effect. Existing
variant IDs retain their old effort until the user switches it. Pi does not
invent an Orchestrator route (including Opus) when the native catalog omits it.

## Trust boundary

- Configure only trusted, read-only connectors in Antigravity's own profile. They must work with the restricted subprocess environment. No Pi MCP servers, tools, system prompts, reasoning blocks, tool results, summaries or plugin context are sent. The visible chat text itself goes to Antigravity; don't include secrets. Connector data can appear in the model's answer.
- Pi offers no ACP filesystem or terminal capabilities. In a local Agent turn
  using Allow everything, Pi may select the single `allow_once` option for an
  ACP request classified as read, search or fetch, after host-core confirms the
  effective permission for that turn. It never saves an Antigravity grant. Any
  other permission request, departure from native plan mode or reported edit,
  move, deletion or command execution stops the turn.
- **Native permissions remain authoritative.** Sandbox and plan mode do not guarantee read-only remote access. Tool notifications can arrive after an action. Pi cannot prevent or undo an operation the CLI or connector independently permits without asking. Do not use this transport with preauthorized write access. Review unsupported actions in `agy` directly.
- Text chat only: no attachments, Pi tool selection, staged runs, approved-plan execution, session deliveries, subagents, plugin one-shot completions, cache warming or model-generated compaction. Start a fresh chat if history reaches the context limit.

Run `pnpm exec vitest run src/antigravity.test.ts` from this package for mocked ACP and runtime checks without contacting a provider.
