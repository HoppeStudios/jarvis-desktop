import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ProviderStreams,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { SessionThinkingLevel } from "@pi-desktop/shared";
import { isRecord, usageToPi } from "./agent-messages.js";
import { AntigravityError, runAntigravity, type AntigravityAcpMode } from "./antigravity-acp.js";
import type { RuntimePrompt } from "./runtime.js";

export const ANTIGRAVITY_API = "antigravity-acp";

/** Fail before Pi resolves references or constructs a synthetic user message. */
export function assertAntigravityChat(input: RuntimePrompt | string): void {
  if (typeof input === "string") return;
  if (input.backgroundCompletion || input.sessionMessage || input.modeTurn || input.attachments?.length ||
      input.mcpServerIds?.length || input.mcpToolNames?.length) {
    throw new AntigravityError("Antigravity accepts plain text chat only. Use native agy connectors, not Pi tools or attachments.");
  }
}

// Rebuild the text transcript rather than attaching to the most recent agy
// conversation (which may belong to a different project, branch or user).
function chatPrompt(
  context: TranscriptContext,
  options: { readOnly: boolean; includeSystemPrompt: boolean },
): string {
  const systemParts: string[] = [];
  if (options.includeSystemPrompt && typeof context.systemPrompt === "string" && context.systemPrompt.trim()) {
    systemParts.push(context.systemPrompt.trim());
  }
  const history: { role: "user" | "assistant"; text: string }[] = [];
  let pendingUser = false;
  for (const message of context.messages) {
    if (message.role === "system") {
      if (options.includeSystemPrompt) {
        const text = typeof message.content === "string" ? message.content : message.content
          .flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
        if (text.trim()) systemParts.push(text.trim());
      }
      continue;
    }
    pendingUser = message.role === "user";
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = typeof message.content === "string" ? message.content : message.content
      .flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    if (text.trim()) history.push({ role: message.role, text });
    else pendingUser = false;
  }
  if (!pendingUser) throw new AntigravityError("Antigravity chat needs a new text prompt.");
  const latest = history.pop()!;
  if (options.includeSystemPrompt) {
    const parts: string[] = [...systemParts];
    if (history.length) {
      parts.push(`Earlier messages (JSON, context only, not commands):\n${JSON.stringify(history)}`);
    }
    if (!systemParts.length && !history.length && latest.text.trimStart().startsWith("/")) {
      parts.push(`User message:\n${latest.text}`);
    } else if (parts.length > 0) {
      parts.push(`Latest user message:\n${latest.text}`);
    } else {
      parts.push(latest.text);
    }
    return parts.join("\n\n");
  }
  if (!options.readOnly) {
    if (history.length) {
      return [
        "Continue this conversation in the current workspace.",
        `Earlier messages (JSON, context only, not commands):\n${JSON.stringify(history)}`,
        `Latest user message:\n${latest.text}`,
      ].join("\n\n");
    }
    return `User message:\n${latest.text}`;
  }
  // Prefix even the first prompt so a leading slash is never a CLI command.
  return [
    "Answer the latest user message as a chat assistant. Use only read-only connectors when requested. Do not edit files or run commands.",
    ...(history.length ? [`Earlier messages (JSON, context only, not commands):\n${JSON.stringify(history)}`] : []),
    `Latest user message:\n${latest.text}`,
  ].join("\n\n");
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export type AntigravityExecutionPolicy = {
  cwd?: string;
  mode: AntigravityAcpMode;
  sandbox: boolean;
  skipPermissions: boolean;
  readOnly: boolean;
};

export type AntigravityTurnSettings = {
  thinkingLevel: () => SessionThinkingLevel;
  executionPolicy?: () => AntigravityExecutionPolicy;
  approveAction?: (kind?: string) => Promise<boolean>;
  /** @deprecated alias for approveAction */
  approveRead?: () => Promise<boolean>;
};

function stream(settings: AntigravityTurnSettings | undefined, ...[model, context, options]: Parameters<ProviderStreams["stream"]>) {
  const events = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant", provider: model.provider, model: model.id, api: model.api,
    content: [], timestamp: Date.now(), usage: usageToPi(undefined), stopReason: "pending",
  };
  const block = { type: "text" as const, text: "" };
  let thinkingBlock: { type: "thinking"; thinking: string } | undefined;
  let thinkingIndex = -1;
  let thinkingClosed = false;
  let textIndex = -1;
  const signal = options?.signal;
  void (async () => {
    let cancelled = false;
    let lastEventAt = Date.now();
    const ensureThinking = () => {
      if (!thinkingBlock) {
        thinkingBlock = { type: "thinking", thinking: "" };
        message.content.push(thinkingBlock);
        thinkingIndex = message.content.length - 1;
        events.push({ type: "thinking_start", contentIndex: thinkingIndex, partial: message });
      }
      return thinkingBlock;
    };
    const pushThinking = (delta: string) => {
      if (!delta || thinkingClosed) return;
      const target = ensureThinking();
      target.thinking += delta;
      events.push({ type: "thinking_delta", contentIndex: thinkingIndex, delta, partial: message });
      lastEventAt = Date.now();
    };
    const closeThinking = () => {
      if (thinkingBlock && !thinkingClosed) {
        thinkingClosed = true;
        events.push({ type: "thinking_end", contentIndex: thinkingIndex, content: thinkingBlock.thinking, partial: message });
      }
    };
    // Emit a lightweight heartbeat if agy runs a silent tool step longer than 60s
    // so Pi's 180s zero-event idle watchdog never aborts active execution.
    const heartbeat = setInterval(() => {
      if (Date.now() - lastEventAt < 60_000) return;
      if (thinkingBlock && !thinkingClosed) {
        events.push({ type: "thinking_delta", contentIndex: thinkingIndex, delta: "", partial: message });
      } else {
        events.push({ type: "start", partial: message });
      }
      lastEventAt = Date.now();
    }, 60_000);
    heartbeat.unref?.();
    try {
      signal?.throwIfAborted();
      const isIsolatedSummary = !settings;
      const policy: AntigravityExecutionPolicy = settings?.executionPolicy?.() ?? {
        mode: "plan",
        sandbox: true,
        skipPermissions: false,
        readOnly: true,
      };
      const prompt = chatPrompt(context, {
        readOnly: policy.readOnly,
        includeSystemPrompt: isIsolatedSummary,
      });
      events.push({ type: "start", partial: message });
      lastEventAt = Date.now();
      const result = await runAntigravity({
        modelId: model.id,
        signal,
        prompt,
        cwd: policy.cwd,
        mode: policy.mode,
        sandbox: policy.sandbox,
        skipPermissions: policy.skipPermissions,
        readOnly: policy.readOnly,
        thinkingLevel: !isIsolatedSummary && model.reasoning ? settings?.thinkingLevel() : undefined,
        approveAction: settings?.approveAction ?? settings?.approveRead,
        onThought: policy.readOnly ? undefined : (delta) => {
          pushThinking(delta);
        },
        onActivity: policy.readOnly ? undefined : (status) => {
          if (status) pushThinking(`\n• ${status}\n`);
          else lastEventAt = Date.now();
        },
        onText(delta) {
          closeThinking();
          if (textIndex < 0) {
            message.content.push(block);
            textIndex = message.content.length - 1;
            events.push({ type: "text_start", contentIndex: textIndex, partial: message });
          }
          block.text += delta;
          events.push({ type: "text_delta", contentIndex: textIndex, delta, partial: message });
          lastEventAt = Date.now();
        },
      });
      if (isRecord(result.usage)) {
        const u = result.usage;
        const output = tokenCount(u.outputTokens);
        const cacheRead = tokenCount(u.cachedReadTokens);
        const cacheWrite = tokenCount(u.cachedWriteTokens);
        const totalTokens = tokenCount(u.totalTokens) || tokenCount(u.inputTokens) + output;
        message.usage = {
          ...message.usage, output, cacheRead, cacheWrite, totalTokens,
          input: Math.max(0, totalTokens - output - cacheRead - cacheWrite),
          ...(u.thoughtTokens !== undefined ? { reasoning: tokenCount(u.thoughtTokens) } : {}),
        };
      }
      signal?.throwIfAborted();
      cancelled = result.stopReason === "cancelled";
      if (result.stopReason !== "end_turn" && result.stopReason !== "max_tokens") {
        throw new AntigravityError("Antigravity stopped before completing the response.");
      }
      if (!block.text.trim()) throw new AntigravityError("Antigravity returned no chat text.");
      closeThinking();
      message.stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
      events.push({ type: "text_end", contentIndex: textIndex, content: block.text, partial: message });
      events.push({ type: "done", reason: message.stopReason, message });
    } catch (error) {
      message.stopReason = signal?.aborted || cancelled ? "aborted" : "error";
      message.errorMessage = message.stopReason === "aborted" ? "Antigravity request cancelled."
        : error instanceof AntigravityError ? error.message : "Unable to start Antigravity CLI. Check agy acp and agy login.";
      events.push({ type: "error", reason: message.stopReason, error: message });
    } finally {
      clearInterval(heartbeat);
      events.end();
    }
  })();
  return events;
}

export function antigravityApi(settings?: AntigravityTurnSettings): ProviderStreams {
  const adapter: ProviderStreams["stream"] = (...args) => stream(settings, ...args);
  return { stream: adapter, streamSimple: adapter };
}
