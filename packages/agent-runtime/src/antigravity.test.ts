import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageToPi } from "./agent-messages.js";
import { antigravityExecutable } from "./antigravity-acp.js";
import { completeOneShot } from "./one-shot-complete.js";
import { buildProviderModel, createProviderModels } from "./provider-binding.js";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import { subagentModelBinding } from "./subagent-model-binding.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn }));
const provider: RuntimeProviderConfig = {
  id: "local", name: "Antigravity", modelId: "fixture-low", vendorKey: "google-antigravity",
  apiStyle: "chat_completions", authKind: "none", baseUrl: "https://antigravity.invalid/cli",
  apiKey: "private-key", resolveAuth: vi.fn(async () => ({ apiKey: "private-auth" })),
  supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const model = buildProviderModel(provider);
const user = { role: "user" as const, content: "/hello", timestamp: 1 };
const open = (signal?: AbortSignal) => createProviderModels(provider, model).streamSimple(model, {
  messages: [
    { role: "system", content: "private-system", timestamp: 0 }, user,
    { role: "assistant", provider: "other", api: "openai-completions", model: "other", timestamp: 2,
      usage: usageToPi(undefined), stopReason: "toolUse", content: [
        { type: "thinking", thinking: "private-thinking" }, { type: "text", text: "earlier answer" },
        { type: "toolCall", id: "1", name: "Read", arguments: { path: "private-path" } },
      ] },
    { role: "toolResult", toolName: "Read", toolCallId: "1", isError: false, timestamp: 3,
      content: [{ type: "text", text: "private-result" }] },
    { ...user, content: "follow up", timestamp: 4 },
  ],
}, { signal, apiKey: "private-option" });

type Frame = { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown };
function server(onPrompt?: (child: ReturnType<typeof processFixture>, id: number) => void) {
  const calls: Frame[] = [];
  spawn.mockImplementation(() => {
    const child = processFixture();
    child.stdin.on("data", (data) => {
      const frame = JSON.parse(String(data)) as Frame;
      calls.push(frame);
      queueMicrotask(() => {
        const id = frame.id!;
        switch (frame.method) {
          case "initialize": return child.reply({ id, result: { protocolVersion: 1 } });
          case "session/new": return child.reply({ id, result: {
            sessionId: "s", models: { availableModels: [{ modelId: "fixture-low" }] },
          } });
          case "session/set_mode": case "session/set_model": return child.reply({ id, result: {} });
          case "session/prompt":
            if (onPrompt) return onPrompt(child, id);
            child.update("agent_thought_chunk", "private-thought");
            child.update("agent_message_chunk", "A");
            child.update("agent_message_chunk", "β");
            return child.reply({ id, result: { stopReason: "end_turn", usage: {
              totalTokens: 25, outputTokens: 5, cachedReadTokens: 4, thoughtTokens: 1,
            } } });
        }
      });
    });
    return child;
  });
  return calls;
}
function processFixture() {
  const stdout = new PassThrough();
  function reply(frame: Frame) {
    const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\r\n`);
    const cut = Math.max(1, bytes.indexOf("β") + 1);
    stdout.write(bytes.subarray(0, cut));
    stdout.write(bytes.subarray(cut));
  }
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout, stderr: new PassThrough(), exitCode: null, signalCode: null,
    kill: vi.fn(), reply,
    update(sessionUpdate: string, text: string) {
      reply({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate, content: { type: "text", text } } } });
    },
  });
  child.stdin.once("finish", () => child.emit("close"));
  return child;
}

let root: string;
let file: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agy-fixture-"));
  const bin = join(root, "agy", "bin");
  mkdirSync(bin, { recursive: true });
  file = join(bin, process.platform === "win32" ? "agy.exe" : "agy");
  writeFileSync(file, "", { mode: 0o700 });
  vi.stubEnv("LOCALAPPDATA", root);
  vi.stubEnv("PATH", [".", process.cwd(), bin].join(delimiter));
  vi.stubEnv("OPENAI_API_KEY", "private-env");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected HTTP")));
  spawn.mockReset();
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
    expect(provider.resolveAuth).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { force: true, recursive: true });
  }
});

describe("Antigravity chat over ACP", () => {
  it("selects a trusted CLI and model, streams fragmented UTF-8 and accounts usage without Pi secrets", async () => {
    const calls = server();
    const stream = await open();
    const types = [], deltas = [];
    for await (const event of stream) {
      types.push(event.type);
      if (event.type === "text_delta") deltas.push(event.delta);
    }
    expect(model).toMatchObject({ api: "antigravity-acp", baseUrl: provider.baseUrl, input: ["text"] });
    expect(types).toEqual(["start", "text_start", "text_delta", "text_delta", "text_end", "done"]);
    expect(deltas).toEqual(["A", "β"]);
    expect(await stream.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Aβ" }],
      usage: { totalTokens: 25, input: 16, output: 5, cacheRead: 4, reasoning: 1 } });
    const [executable, args, options] = spawn.mock.calls[0];
    expect(executable).toBe(realpathSync(file));
    expect(args).toEqual(["acp", "--stdio", "--sandbox"]);
    expect(options).toMatchObject({ shell: false, windowsHide: true, stdio: "pipe" });
    expect(options.env.PATH.split(delimiter)).toEqual([join(root, "agy", "bin")]);
    expect(options.cwd).not.toBe(process.cwd());
    expect(calls.map(c => c.method)).toEqual(["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]);
    expect(calls[0].params).toEqual({ protocolVersion: 1, clientCapabilities: {} });
    expect(calls[1].params).toEqual({ cwd: options.cwd, mcpServers: [] });
    expect(calls[2].params).toEqual({ sessionId: "s", modeId: "plan" });
    expect(calls[3].params).toEqual({ sessionId: "s", modelId: provider.modelId });
    expect(JSON.stringify(calls[4])).toMatch(/\/hello.*earlier answer.*follow up/);
    expect(JSON.stringify([spawn.mock.calls, calls])).not.toContain("private-");
  });

  it("uses fresh sessions with visible chat history on the runtime path", async () => {
    const calls = server();
    const readPluginModelContext = vi.fn();
    const errors: unknown[] = [];
    const runtime = new DesktopAgentRuntime({
      sessionId: "chat", provider, mode: "agent", thinkingLevel: "off", readPluginModelContext,
      pluginSkills: [{ id: "p/s", name: "private-skill", description: "private-description" }],
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { call: async <T>(method: string): Promise<T> => {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
        if (method === "session.appendMessage") return undefined as T;
        throw new Error(method);
      } },
      onEvent: ({ event }) => { if (event.type === "error") errors.push(event.error); },
    });
    try {
      await expect(runtime.prompt({ text: "attach", attachments: [
        { name: "private-session", path: "private-session", kind: "session", text: "private-data" },
      ] })).rejects.toThrow(/plain text/);
      await expect(runtime.prompt({ text: "mcp", mcpToolNames: ["private-tool"] })).rejects.toThrow(/plain text/);
      await runtime.prompt("first question", "u1", "t1");
      await runtime.prompt("second question", "u2", "t2");
      expect(errors).toEqual([]);
      expect(readPluginModelContext).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls[0][2].cwd).not.toBe(spawn.mock.calls[1][2].cwd);
      const prompts = calls.filter(c => c.method === "session/prompt");
      expect(JSON.stringify(prompts[1])).toMatch(/first question.*Aβ.*second question/);
      expect(JSON.stringify(prompts)).not.toMatch(/private-|ToolSearch|system_prompt/);
    } finally { await runtime.dispose(); }
  });

  it("rejects host capabilities, cancels permission requests and does not continue", async () => {
    const calls = server((child) => {
      child.reply({ id: 8, method: "fs/write_text_file" });
      child.reply({ id: 9, method: "session/request_permission", params: { options: [{ kind: "allow_once" }] } });
      child.update("agent_message_chunk", "must not appear");
    });
    expect(await (await open()).result()).toMatchObject({ stopReason: "error", content: [], errorMessage: expect.stringMatching(/denied/) });
    expect(calls.slice(-3)).toMatchObject([
      { id: 8, error: { code: -32601 } }, { id: 9, result: { outcome: { outcome: "cancelled" } } },
      { method: "session/cancel", params: { sessionId: "s" } },
    ]);
  });

  it("cancels a live session and never starts when already aborted", async () => {
    const abort = new AbortController();
    const calls = server(() => abort.abort());
    for (let i = 0; i < 2; i++) expect((await (await open(abort.signal)).result()).stopReason).toBe("aborted");
    expect(calls.at(-1)?.method).toBe("session/cancel");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("times out an unresponsive session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const calls = server(() => undefined);
    const stream = await open();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await stream.result()).toMatchObject({ stopReason: "error", errorMessage: expect.stringMatching(/deadline/) });
    expect(calls.at(-1)?.method).toBe("session/cancel");
  });

  it("does not expose raw connector results or continue after a reported edit", async () => {
    const calls = server(child => {
      for (const kind of ["read", "edit"]) child.reply({ method: "session/update", params: {
        sessionId: "s", update: { sessionUpdate: "tool_call", kind, rawOutput: "private-connector" },
      } });
    });
    expect(await (await open()).result()).toMatchObject({
      stopReason: "error", content: [], errorMessage: expect.stringMatching(/non-chat action/),
    });
    expect(calls.at(-1)?.method).toBe("session/cancel");
  });

  it.each(["bad-json", "exit", "rpc-error", "mode-change", "no-text"])("fails closed on %s without process diagnostics", async (scenario) => {
    server((child, id) => {
      child.stderr.write("private-stderr");
      if (scenario === "exit") child.emit("exit", 1);
      else if (scenario === "bad-json") child.stdout.write("private-output\n");
      else if (scenario === "rpc-error") child.reply({ id, error: { code: -32000, message: "private-error" } });
      else if (scenario === "mode-change") child.reply({ method: "session/update", params: {
        sessionId: "s", update: { sessionUpdate: "current_mode_update", currentModeId: "edit" },
      } });
      else child.reply({ id, result: { stopReason: "end_turn" } });
    });
    const message = await (await open()).result();
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).not.toContain("private-");
  });

  it("does not fall back to another model, HTTP, or a missing executable", async () => {
    const calls = server();
    const other = { ...model, id: "other" };
    expect((await (await createProviderModels(provider, other).stream(other, { messages: [user] })).result()).errorMessage).toMatch(/unavailable/);
    expect(calls.map(c => c.method)).not.toContain("session/prompt");
    rmSync(file);
    expect(() => antigravityExecutable()).toThrow(/not found/);
    expect((await (await open()).result()).stopReason).toBe("error");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("refuses credentialed rows and non-chat callers before launching", async () => {
    expect(() => buildProviderModel({ ...provider, authKind: undefined })).toThrow(/no-auth/);
    expect(() => buildProviderModel({ ...provider, vendorKey: undefined })).toThrow(/vendorKey/);
    await expect(completeOneShot(provider, { messages: [user] }, "off")).rejects.toThrow(/only in chat/);
    expect(() => subagentModelBinding({ provider, sessionId: "s", thinkingLevel: "off" }, { claim: vi.fn() })).toThrow(/subagent/);
    expect(spawn).not.toHaveBeenCalled();
  });
});
