import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ProviderStreams,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { SessionThinkingLevel } from "@pi-desktop/shared";
import { isRecord, usageToPi } from "./agent-messages.js";
import { AntigravityError, runAntigravity } from "./antigravity-acp.js";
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
function chatPrompt(context: TranscriptContext): string {
  const history: { role: "user" | "assistant"; text: string }[] = [];
  let pendingUser = false;
  for (const message of context.messages) {
    if (message.role === "system") continue;
    pendingUser = message.role === "user";
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = typeof message.content === "string" ? message.content : message.content
      .flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    if (text.trim()) history.push({ role: message.role, text });
    else pendingUser = false;
  }
  if (!pendingUser) throw new AntigravityError("Antigravity chat needs a new text prompt.");
  const latest = history.pop()!;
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

export type AntigravityTurnSettings = {
  thinkingLevel: () => SessionThinkingLevel;
  approveRead: () => Promise<boolean>;
};

function stream(settings: AntigravityTurnSettings | undefined, ...[model, context, options]: Parameters<ProviderStreams["stream"]>) {
  const events = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant", provider: model.provider, model: model.id, api: model.api,
    content: [], timestamp: Date.now(), usage: usageToPi(undefined), stopReason: "pending",
  };
  const block = { type: "text" as const, text: "" };
  const signal = options?.signal;
  void (async () => {
    let cancelled = false;
    try {
      signal?.throwIfAborted();
      const prompt = chatPrompt(context);
      events.push({ type: "start", partial: message });
      const result = await runAntigravity({
        modelId: model.id, signal, prompt,
        thinkingLevel: model.reasoning ? settings?.thinkingLevel() : undefined,
        approveRead: settings?.approveRead,
        onText(delta) {
          if (!message.content.length) {
            message.content.push(block);
            events.push({ type: "text_start", contentIndex: 0, partial: message });
          }
          block.text += delta;
          events.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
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
      message.stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
      events.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
      events.push({ type: "done", reason: message.stopReason, message });
    } catch (error) {
      message.stopReason = signal?.aborted || cancelled ? "aborted" : "error";
      message.errorMessage = message.stopReason === "aborted" ? "Antigravity request cancelled."
        : error instanceof AntigravityError ? error.message : "Unable to start Antigravity CLI. Check agy acp and agy login.";
      events.push({ type: "error", reason: message.stopReason, error: message });
    } finally {
      events.end();
    }
  })();
  return events;
}

export function antigravityApi(settings?: AntigravityTurnSettings): ProviderStreams {
  const adapter: ProviderStreams["stream"] = (...args) => stream(settings, ...args);
  return { stream: adapter, streamSimple: adapter };
}
