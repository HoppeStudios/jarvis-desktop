import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageToPi } from "./agent-messages.js";
import { classifyAgentError } from "./agent-errors.js";
import { antigravityExecutable, runAntigravity } from "./antigravity-acp.js";
import { completeOneShot } from "./one-shot-complete.js";
import { generateSummaryWithUsage } from "./pi-runtime-compaction-summary.js";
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
const open = (signal?: AbortSignal) => createProviderModels(provider, model, {
  antigravity: { thinkingLevel: () => "off" },
}).streamSimple(model, {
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
function server(onPrompt?: (child: ReturnType<typeof processFixture>, id: number) => void,
  catalog?: { id: string; levels: string[]; ignoreEffort?: boolean }) {
  const calls: Frame[] = [];
  spawn.mockImplementation(() => {
    const child = processFixture();
    let activeModel = "different-model";
    let currentEffort = "medium";
    const config = () => ({ configOptions: catalog ? [
      { type: "select", category: "model", id: "model", currentValue: activeModel, options: [{ value: catalog.id }] },
      { type: "select", category: "thought_level", id: "thought_level", currentValue: currentEffort,
        options: catalog.levels.map(value => ({ value })) },
    ] : [] });
    child.stdin.on("data", (data) => {
      const frame = JSON.parse(String(data)) as Frame;
      calls.push(frame);
      queueMicrotask(() => {
        const id = frame.id!;
        switch (frame.method) {
          case "initialize": return child.reply({ id, result: { protocolVersion: 1 } });
          case "session/new": return child.reply({ id, result: {
            sessionId: "s", models: { availableModels: [{ modelId: "fixture-low" }] },
            ...config(),
          } });
          case "session/set_mode": case "session/set_model": return child.reply({ id, result: {} });
          case "session/set_config_option": {
            const option = frame.params as { configId: string; value: string };
            if (option.configId === "model") activeModel = option.value;
            else if (!catalog?.ignoreEffort) currentEffort = option.value;
            return child.reply({ id, result: config() });
          }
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
    const result = await (await open()).result();
    expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: expect.stringMatching(/not approved/) });
    expect(classifyAgentError(new Error(result.errorMessage ?? ""))).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(calls.slice(-3)).toMatchObject([
      { id: 8, error: { code: -32601 } }, { id: 9, result: { outcome: { outcome: "cancelled" } } },
      { method: "session/cancel", params: { sessionId: "s" } },
    ]);
  });

  it("classifies legacy Antigravity permission denial messages as PROVIDER_ERROR, not PROVIDER_UNAUTHORIZED", () => {
    expect(classifyAgentError(new Error("Antigravity permission denied. Pi can only approve read-only connector requests in Agent mode with Allow everything; review other actions in agy.")))
      .toMatchObject({ code: "PROVIDER_ERROR", retriable: false });
  });

  it.each(["xhigh", "omit"] as const)("sets the canonical model then applies %s through ACP", async thinkingLevel => {
    const calls = server(undefined, { id: "gemini-4-neon", levels: ["medium", "xhigh"] });
    const text = vi.fn();
    await runAntigravity({ modelId: "gemini-4-neon", thinkingLevel, prompt: "hello", onText: text });
    expect(text.mock.calls).toEqual([["A"], ["β"]]);
    expect(calls.filter(call => call.method === "session/set_config_option").map(call => call.params)).toEqual([
      { sessionId: "s", configId: "model", value: "gemini-4-neon" },
      ...(thinkingLevel === "omit" ? [] : [{ sessionId: "s", configId: "thought_level", value: "xhigh" }]),
    ]);
    expect(calls.at(-1)?.method).toBe("session/prompt");
  });

  it.each([false, true])("rejects an unavailable or ignored effort before prompting (ignored: %s)", async ignoreEffort => {
    const calls = server(undefined, { id: "gemini-4-neon", levels: ignoreEffort ? ["high"] : ["medium"], ignoreEffort });
    await expect(runAntigravity({ modelId: "gemini-4-neon", thinkingLevel: "high", prompt: "hello", onText: vi.fn() }))
      .rejects.toThrow(/reasoning level/);
    expect(calls.map(call => call.method)).not.toContain("session/prompt");
  });

  it.each([
    { mode: "agent", permissionMode: "allow-everything", hostMode: "allow-everything", kind: "read", allowed: true, called: true, expectedArgs: ["acp", "--stdio", "--dangerously-skip-permissions"], expectedMode: "auto" },
    { mode: "agent", permissionMode: "allow-everything", hostMode: "auto", kind: "read", allowed: false, called: true, expectedArgs: ["acp", "--stdio", "--dangerously-skip-permissions"], expectedMode: "auto" },
    { mode: "agent", permissionMode: "allow-everything", hostMode: undefined, kind: "read", allowed: false, called: true, expectedArgs: ["acp", "--stdio", "--dangerously-skip-permissions"], expectedMode: "auto" },
    { mode: "agent", permissionMode: "ask", hostMode: "ask", kind: "read", allowed: false, called: false, expectedArgs: ["acp", "--stdio"], expectedMode: "default" },
    { mode: "agent", permissionMode: "accept-edits", hostMode: "accept-edits", kind: "edit", allowed: false, called: false, expectedArgs: ["acp", "--stdio"], expectedMode: "accept-edits" },
    { mode: "agent", permissionMode: "auto", hostMode: "auto", kind: "execute", allowed: false, called: false, expectedArgs: ["acp", "--stdio"], expectedMode: "auto" },
    { mode: "agent", permissionMode: "allow-everything", hostMode: "allow-everything", kind: "edit", allowed: true, called: true, expectedArgs: ["acp", "--stdio", "--dangerously-skip-permissions"], expectedMode: "auto" },
    { mode: "agent", permissionMode: "allow-everything", hostMode: "allow-everything", kind: "execute", allowed: true, called: true, expectedArgs: ["acp", "--stdio", "--dangerously-skip-permissions"], expectedMode: "auto" },
    { mode: "plan", permissionMode: "allow-everything", hostMode: "allow-everything", kind: "edit", allowed: false, called: false, expectedArgs: ["acp", "--stdio", "--sandbox"], expectedMode: "plan" },
  ] as const)("requires permission: $mode / $permissionMode / $hostMode / $kind", async ({ mode, permissionMode, hostMode, kind, allowed, called, expectedArgs, expectedMode }) => {
    const projectDir = mkdtempSync(join(tmpdir(), "agy-project-"));
    const calls = server((child, id) => {
      child.stdin.on("data", data => {
        const reply = JSON.parse(String(data));
        if (reply.id === 9 && reply.result?.outcome?.optionId === "yes-once") {
          child.update("agent_message_chunk", "accepted");
          child.reply({ id, result: { stopReason: "end_turn" } });
        }
      });
      child.reply({ id: 9, method: "session/request_permission", params: {
        sessionId: "s", toolCall: { kind, toolCallId: "call", rawInput: { secret: "private-native" } },
        options: [{ kind: "allow_always", optionId: "persist" }, { kind: "allow_once", optionId: "yes-once" }],
      } });
    });
    const evaluate = vi.fn((_params: unknown) => ({ decision: "allow-once", effectivePermissionMode: hostMode }));
    const runtime = new DesktopAgentRuntime({
      sessionId: "chat", provider, mode, permissionMode, thinkingLevel: "off", projectPath: projectDir,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { call: async <T>(method: string, params?: unknown): Promise<T> => {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
        if (method === "session.appendMessage") return undefined as T;
        if (method === "permissions.evaluate") return evaluate(params) as T;
        throw new Error(method);
      } },
      onEvent() {},
    });
    try {
      await runtime.prompt("read fixture", "user", "durable-turn");
      expect(evaluate).toHaveBeenCalledTimes(called ? 1 : 0);
      if (called) expect(evaluate).toHaveBeenCalledWith({
        sessionId: "chat", turnId: "durable-turn", toolName: "AntigravityConnector", declaredRisk: "high",
      });
      expect(calls.find(call => call.id === 9)?.result).toEqual({ outcome: allowed
        ? { outcome: "selected", optionId: "yes-once" } : { outcome: "cancelled" } });
      expect(spawn.mock.calls[0][1]).toEqual(expectedArgs);
      expect(spawn.mock.calls[0][2].cwd).toBe(projectDir);
      expect(calls.find(call => call.method === "session/set_mode")?.params).toEqual({ sessionId: "s", modeId: expectedMode });
      const promptText = JSON.stringify(calls.find(call => call.method === "session/prompt")?.params ?? {});
      if (mode === "agent") expect(promptText).not.toContain("Do not edit files or run commands.");
      else expect(promptText).toContain("Do not edit files or run commands.");
    } finally {
      await runtime.dispose();
      // The user's project directory must never be deleted by ACP cleanup.
      expect(realpathSync(projectDir)).toBeTruthy();
      rmSync(projectDir, { force: true, recursive: true });
    }
  });

  it("cancels a live session and never starts when already aborted", async () => {
    const abort = new AbortController();
    const calls = server(() => abort.abort());
    for (let i = 0; i < 2; i++) expect((await (await open(abort.signal)).result()).stopReason).toBe("aborted");
    expect(calls.at(-1)?.method).toBe("session/cancel");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("streams thought chunks and tool activity before final text in execution-enabled Agent mode", async () => {
    server((child, id) => {
      child.update("agent_thought_chunk", "Checking workspace. ");
      child.reply({ method: "session/update", params: {
        sessionId: "s", update: { sessionUpdate: "tool_call", kind: "execute", title: "echo hello" },
      } });
      child.reply({ method: "session/update", params: {
        sessionId: "s", update: { sessionUpdate: "tool_call_update", kind: "execute", title: "echo hello" },
      } });
      child.update("agent_message_chunk", "Done.");
      child.reply({ id, result: { stopReason: "end_turn" } });
    });
    const stream = await createProviderModels(provider, model, {
      antigravity: {
        thinkingLevel: () => "off",
        executionPolicy: () => ({ mode: "auto", sandbox: false, skipPermissions: true, readOnly: false }),
      },
    }).streamSimple(model, { messages: [user] });
    const events: { type: string; contentIndex?: number; delta?: string; content?: string }[] = [];
    for await (const event of stream) {
      events.push(event as { type: string; contentIndex?: number; delta?: string; content?: string });
    }
    expect(events.map(e => [e.type, e.contentIndex])).toEqual([
      ["start", undefined],
      ["thinking_start", 0],
      ["thinking_delta", 0],
      ["thinking_delta", 0],
      ["thinking_end", 0],
      ["text_start", 1],
      ["text_delta", 1],
      ["text_end", 1],
      ["done", undefined],
    ]);
    const thinkingEnd = events.find(e => e.type === "thinking_end");
    expect(thinkingEnd?.content).toContain("Checking workspace.");
    expect(thinkingEnd?.content).toContain("[execute] echo hello");
    expect(await stream.result()).toMatchObject({
      stopReason: "stop",
      content: [
        { type: "thinking", thinking: expect.stringContaining("[execute] echo hello") },
        { type: "text", text: "Done." },
      ],
    });
  });

  it("resets the idle deadline on incoming session updates", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let activeChild: ReturnType<typeof processFixture> | undefined;
    let promptId: number | undefined;
    server((child, id) => {
      activeChild = child;
      promptId = id;
    });
    const onActivity = vi.fn();
    const promise = runAntigravity({ modelId: provider.modelId, prompt: "hello", onText: vi.fn(), onActivity });
    await vi.advanceTimersByTimeAsync(200_000);
    activeChild!.reply({ method: "session/update", params: {
      sessionId: "s", update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
    } });
    await vi.advanceTimersByTimeAsync(200_000);
    expect(onActivity).toHaveBeenCalledTimes(1);
    activeChild!.update("agent_message_chunk", "finished");
    activeChild!.reply({ id: promptId, result: { stopReason: "end_turn" } });
    await expect(promise).resolves.toMatchObject({ stopReason: "end_turn" });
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

  it("supports isolated compaction summaries and one-shot completions with systemPrompt", async () => {
    const calls = server();
    const models = createProviderModels(provider, model);
    const summary = await generateSummaryWithUsage(
      [{ role: "user", content: "earlier task", timestamp: 1 }],
      models,
      model,
      4000,
      undefined,
      undefined,
      "high",
      undefined,
      undefined,
      undefined,
    );
    expect(summary.ok).toBe(true);
    if (summary.ok) expect(summary.value.text).toBe("Aβ");
    expect(spawn.mock.calls[0][1]).toEqual(["acp", "--stdio", "--sandbox"]);
    expect(calls.find(c => c.method === "session/set_mode")?.params).toEqual({ sessionId: "s", modeId: "plan" });
    expect(JSON.stringify(calls.find(c => c.method === "session/prompt")?.params)).toContain("context summarization assistant");
    expect(calls.map(c => c.method)).not.toContain("session/set_config_option");

    const oneShot = await completeOneShot(provider, { systemPrompt: "Custom system instruction", messages: [user] }, "high");
    expect(oneShot.text).toBe("Aβ");
    expect(spawn.mock.calls[1][1]).toEqual(["acp", "--stdio", "--sandbox"]);
    expect(JSON.stringify(calls.filter(c => c.method === "session/prompt")[1]?.params)).toContain("Custom system instruction");
  });

  it("refuses credentialed rows and subagents before launching", async () => {
    expect(() => buildProviderModel({ ...provider, authKind: undefined })).toThrow(/no-auth/);
    expect(() => buildProviderModel({ ...provider, vendorKey: undefined })).toThrow(/vendorKey/);
    expect(() => subagentModelBinding({ provider, sessionId: "s", thinkingLevel: "off" }, { claim: vi.fn() })).toThrow(/subagent/);
    expect(spawn).not.toHaveBeenCalled();
  });
});
