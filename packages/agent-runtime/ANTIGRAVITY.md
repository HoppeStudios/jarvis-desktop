# Antigravity CLI chat

Install `agy`, run `agy login` in the same OS account as Pi, and select an exact model ID from `agy models`. Windows uses `%LOCALAPPDATA%\agy\bin\agy.exe`, not shell lookup or command shims. Other platforms use executable files on absolute PATH entries outside the current directory.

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

Each turn starts `agy acp --stdio --sandbox` in a new temporary directory. The adapter opens an ACP v1 session, selects plan mode and the requested model, and sends the retained user and assistant text plus the new question through stdin. It never resumes the CLI's last conversation. Only assistant text chunks and reported token counts are mapped to Pi. Stop requests send `session/cancel` when possible, close stdin and terminate an unresponsive CLI. The five-minute deadline also covers startup. Pi's idle timeout may apply sooner. Temporary workspace cleanup does not delete CLI-managed state, logs or conversation history.

## Trust boundary

- Configure only trusted, read-only connectors in Antigravity's own profile. They must work with the restricted subprocess environment. No Pi MCP servers, tools, system prompts, reasoning blocks, tool results, summaries or plugin context are sent. The visible chat text itself goes to Antigravity; don't include secrets. Connector data can appear in the model's answer.
- Pi offers no ACP filesystem or terminal capabilities. Every ACP permission request is cancelled and ends the turn. No interactive approval or automatic retry is attempted. A reported departure from plan mode or an edit, move, deletion or command execution also stops the turn.
- **Native permissions remain authoritative.** Sandbox and plan mode do not guarantee read-only remote access. Tool notifications can arrive after an action. Pi cannot prevent or undo an operation the CLI or connector independently permits without asking. Do not use this transport with preauthorized write access. Review permission-dependent tasks in `agy` directly.
- Text chat only: no attachments, Pi tool selection, staged runs, approved-plan execution, session deliveries, subagents, plugin one-shot completions, cache warming or model-generated compaction. Start a fresh chat if history reaches the context limit. The CLI controls generation limits and reasoning.

Run `pnpm exec vitest run src/antigravity.test.ts` from this package for mocked ACP and runtime checks without contacting a provider.
