import { randomUUID } from "node:crypto";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  Models,
  RetryCallbacks,
  RetryPolicy,
  SimpleStreamOptions,
  ThinkingBudgets,
  Usage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ANTIGRAVITY_API } from "./antigravity.js";
import { boundedFileLedger, extractFileLedger, GENERATED_SUMMARY_TOKENS } from "./compaction-file-context.js";
import { estimatePromptTextTokens } from "./compaction-summary-input.js";
import { addSummaryUsage } from "./compaction-summary-input.js";
import { convertToLlm, serializeConversation, textFromContent } from "./pi-runtime-messages.js";
import type {
  CompactResult,
  CompactionPreparation,
  Result,
  RuntimeThinkingLevel,
} from "./pi-runtime-types.js";
import { CompactionError } from "./pi-runtime-types.js";

const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const NEW_SUMMARY_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

The summary must be far shorter than the conversation. Summarize, do not restate:
- Completed tasks: one line each, and only when they still matter for the remaining work. Drop the details of finished subtasks, resolved blockers, rejected approaches, and superseded intermediate results.
- Never copy tool output, logs, diffs, or file contents verbatim; keep at most the exact paths, names, and error messages the unfinished work still needs.
- When relevance to the unfinished work is unclear, leave the item out.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes, one line each]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of next steps]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages that unfinished work depends on.`;

const UPDATE_SUMMARY_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE the information the unfinished work still needs from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: compress completed items to one line, and remove them when they no longer matter for the remaining work
- UPDATE "Next Steps" based on what was accomplished
- REMOVE everything no longer relevant — resolved blockers, finished subtasks, superseded results — this is required, not optional
- The updated summary may be SHORTER than the previous one when work was completed; it must not grow by repetition
- PRESERVE exact file paths, function names, and error messages the remaining work depends on

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items, one line each]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve the ones that still matter, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages that unfinished work depends on.`;

const TURN_PREFIX_PROMPT = `This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained.

Summarize the prefix to provide context for the retained suffix:

## Original Request
[What did the user ask for in this turn?]

## Early Progress
- [Key decisions and work done in the prefix]

## Context for Suffix
- [Information needed to understand the retained recent work]

Be concise. Focus on what's needed to understand the kept suffix.`;

const MAX_SUMMARY_TOKENS = 0.8;
/** Reasoning is triage for a prescribed format, not the answer; keep it far below the text budget. */
const SUMMARY_THINKING_BUDGETS: ThinkingBudgets = { minimal: 256, low: 512, medium: 1024, high: 1024 };
/** Cap compaction reasoning effort so high/max sessions do not burn thousands of thinking tokens per checkpoint. */
export function compactionThinkingLevel(
  level: RuntimeThinkingLevel | undefined,
): Exclude<RuntimeThinkingLevel, "off"> | undefined {
  if (!level || level === "off") return undefined;
  return level === "minimal" ? "minimal" : "low";
}
/** Descending bounded rewrites when a summary is cut or oversized. Never slices critical state. */
const REWRITE_LADDER = [0.6, 0.35, 0.2];
/** Share of the model's hard output cap a summary may request, so it can self-terminate. */
const SUMMARY_CAP_RATIO = 0.5;
/** Input tokens per chunk when one budgeted generation cannot cover the whole range. */
const CHUNK_INPUT_TOKENS = 12_000;
const CHUNK_SUMMARY_TOKENS = 3_000;

/** A cut summary is still a checkpoint when it started the prescribed structure and fits the budget. */
function isUsableTruncation(text: string, budget: number): boolean {
  const trimmed = text.trim();
  return Boolean(trimmed) && estimatePromptTextTokens(trimmed) <= budget && trimmed.includes("## ");
}

/** Drop only a line cut mid-sentence; a complete trailing line is kept. */
function dropPartialTailLine(text: string): string {
  const newline = text.lastIndexOf("\n");
  if (newline < 0) return text;
  const tail = text.slice(newline + 1);
  return /[.)\]`:"']\s*$/.test(tail) ? text : text.slice(0, newline).trimEnd();
}

/** Split a range into chunks that each fit one budgeted generation. */
function chunkMessages(messages: AgentMessage[], limit: number): AgentMessage[][] {
  const chunks: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  let tokens = 0;
  for (const message of messages) {
    const cost = estimatePromptTextTokens(serializeConversation(convertToLlm([message])));
    if (current.length > 0 && tokens + cost > limit) { chunks.push(current); current = []; tokens = 0; }
    current.push(message);
    tokens += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** One budgeted generation per chunk; a single merge only when the parts still overflow. */
async function chunkedSummary(
  chunks: AgentMessage[][],
  model: Model<Api>,
  reserveTokens: number,
  models: Models,
  customInstructions: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<{ text: string; usage: Usage }>> {
  const parts: string[] = [];
  let usage: Usage | undefined;
  for (const chunk of chunks) {
    const result = await requestSummary(chunk, model, reserveTokens, {
      outputBudget: CHUNK_SUMMARY_TOKENS,
      ...(customInstructions ? { customInstructions } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(retry ? { retry } : {}),
      ...(callbacks ? { callbacks } : {}),
      ...(signal ? { signal } : {}),
    }, models);
    if (!result.ok) return result;
    parts.push(result.value.text);
    usage = addSummaryUsage(usage, result.value.usage);
  }
  const joined = parts.join("\n\n---\n\n");
  if (estimatePromptTextTokens(joined) <= GENERATED_SUMMARY_TOKENS) return { ok: true, value: { text: joined, usage: usage! } };
  return requestSummary([], model, reserveTokens, {
    prompt: UPDATE_SUMMARY_PROMPT,
    previousSummary: joined,
    ...(customInstructions ? { customInstructions } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  }, models);
}

async function requestSummary(
  messages: AgentMessage[],
  model: Model<Api>,
  reserveTokens: number,
  options: {
    previousSummary?: string;
    customInstructions?: string;
    errorLabel?: string;
    thinkingLevel?: RuntimeThinkingLevel;
    signal?: AbortSignal;
    retry?: RetryPolicy;
    callbacks?: RetryCallbacks;
    prompt?: string;
    outputRatio?: number;
    outputBudget?: number;
    attempt?: number;
  },
  models: Models,
): Promise<Result<{ text: string; usage: Usage }>> {
  // Summarization flattens private tool results and reasoning into user text.
  if (model.api === ANTIGRAVITY_API) {
    return { ok: false, error: new CompactionError("summarization_failed", "Select a non-agent model for compaction.") };
  }
  const hardCap = model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY;
  const maxTokens = Math.min(
    options.outputBudget ?? GENERATED_SUMMARY_TOKENS,
    Math.floor((options.outputRatio ?? MAX_SUMMARY_TOKENS) * reserveTokens),
    hardCap,
    // Requesting the whole hard cap leaves no room to self-terminate, so every summary is cut.
    Math.max(1, Math.floor(hardCap * SUMMARY_CAP_RATIO)),
  );
  const basePrompt = options.prompt ?? (options.previousSummary
    ? UPDATE_SUMMARY_PROMPT
    : NEW_SUMMARY_PROMPT);
  const summaryPrompt = options.customInstructions
    ? `${basePrompt}\n\nAdditional focus: ${options.customInstructions}`
    : basePrompt;
  const conversation = serializeConversation(convertToLlm(messages));
  let promptText = `<conversation>\n${conversation}\n</conversation>\n\n`;
  if (options.previousSummary) {
    promptText += `<previous-summary>\n${extractFileLedger(options.previousSummary).summary}\n</previous-summary>\n\n`;
  }
  promptText += summaryPrompt + `\n\nRebuild within ${maxTokens} tokens. Preserve task goals, critical unfinished constraints, blockers and next steps. Never emit read-files/modified-files inventories; these are maintained separately. Remove obsolete and duplicate state.`;
  const context: Context = {
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    messages: [{
      role: "user",
      content: [{ type: "text", text: promptText }],
      timestamp: Date.now(),
    }],
  };
  const summaryReasoning = model.reasoning ? compactionThinkingLevel(options.thinkingLevel) : undefined;
  const requestOptions: SimpleStreamOptions = {
    maxTokens,
    ...(summaryReasoning
      ? { reasoning: summaryReasoning, thinkingBudgets: SUMMARY_THINKING_BUDGETS }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    cacheRetention: "none",
    sessionId: randomUUID(),
  };
  let response: AssistantMessage;
  const errorLabel = options.errorLabel ?? "Summarization";
  try {
    response = await retryAssistantCall(
      () => models.completeSimple(model, context, requestOptions),
      options.retry,
      options.signal,
      options.callbacks,
    );
  } catch (error) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        error: new CompactionError(
          "aborted",
          error instanceof Error ? error.message : `${errorLabel} aborted`,
        ),
      };
    }
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        error instanceof Error ? error.message : `${errorLabel} failed`,
      ),
    };
  }
  if (response.stopReason === "aborted" || options.signal?.aborted) {
    return {
      ok: false,
      error: new CompactionError("aborted", response.errorMessage || `${errorLabel} aborted`),
    };
  }
  if (response.stopReason === "error") {
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        `${errorLabel} failed: ${response.errorMessage || "Unknown error"}`,
      ),
    };
  }
  // Thinking-only / output-limited replies extract to "" via textFromContent
  // (thinking blocks are excluded). An empty checkpoint would look like a
  // successful compaction while silently discarding working context.
  const text = textFromContent(response.content);
  const summaryText = extractFileLedger(text).summary;
  if (response.stopReason === "length" || estimatePromptTextTokens(summaryText) > maxTokens) {
    // A cut that still carries the prescribed structure is a usable checkpoint; one that never
    // started, or that overflows the budget, is not. Rejecting every cut discarded working context.
    if (isUsableTruncation(summaryText, maxTokens)) {
      return { ok: true, value: { text: dropPartialTailLine(summaryText), usage: response.usage } };
    }
    const rung = options.attempt ?? 0;
    if (rung >= REWRITE_LADDER.length) {
      return {
        ok: false,
        error: new CompactionError("summary_oversized",
          `Summary remained incomplete or oversized after ${REWRITE_LADDER.length} bounded rewrites (stop=${response.stopReason}, budget=${maxTokens}, produced=${estimatePromptTextTokens(summaryText)} tokens); original context retained`),
      };
    }
    // Rewrite from the original source, not a possibly cut-off draft. Never slice critical state.
    const repaired = await requestSummary(messages, model, reserveTokens, {
      ...options, attempt: rung + 1,
      outputBudget: Math.max(1, Math.floor(maxTokens * REWRITE_LADDER[rung])),
    }, models);
    if (!repaired.ok) return repaired;
    return { ok: true, value: { text: repaired.value.text, usage: addSummaryUsage(response.usage, repaired.value.usage)! } };
  }
  if (!text.trim()) {
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        `${errorLabel} failed: empty summary text`,
      ),
    };
  }
  return { ok: true, value: { text, usage: response.usage } };
}

export async function generateSummaryWithUsage(
  currentMessages: AgentMessage[],
  models: Models,
  model: Model<Api>,
  reserveTokens: number,
  customInstructions: string | undefined,
  previousSummary: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<{ text: string; usage: Usage }>> {
  return requestSummary(currentMessages, model, reserveTokens, {
    ...(customInstructions ? { customInstructions } : {}),
    ...(previousSummary ? { previousSummary } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  }, models);
}

function compactFileOperations(fileOps: CompactionPreparation["fileOps"]): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  return {
    readFiles: [...fileOps.read].filter((path) => !modified.has(path)),
    modifiedFiles: [...modified],
  };
}

export async function compact(
  preparation: CompactionPreparation,
  models: Models,
  model: Model<Api>,
  customInstructions: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<CompactResult>> {
  let summary: string;
  let usage: Usage | undefined;
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    let history = preparation.previousSummary ? extractFileLedger(preparation.previousSummary).summary : "No prior history.";
    let historyUsage: Usage | undefined;
    if (preparation.messagesToSummarize.length > 0 || preparation.previousSummary) {
      const result = await requestSummary(
        preparation.messagesToSummarize,
        model,
        preparation.settings.reserveTokens,
        {
          outputBudget: Math.floor(GENERATED_SUMMARY_TOKENS / 2),
          ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
          ...(customInstructions ? { customInstructions } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(retry ? { retry } : {}),
          ...(callbacks ? { callbacks } : {}),
          ...(signal ? { signal } : {}),
        },
        models,
      );
      if (!result.ok) return result;
      history = result.value.text;
      historyUsage = result.value.usage;
    }
    const prefix = await requestSummary(
      preparation.turnPrefixMessages,
      model,
      preparation.settings.reserveTokens,
      {
        prompt: TURN_PREFIX_PROMPT,
        errorLabel: "Turn prefix summarization",
        outputRatio: 0.5,
        outputBudget: Math.floor(GENERATED_SUMMARY_TOKENS / 2),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(retry ? { retry } : {}),
        ...(callbacks ? { callbacks } : {}),
        ...(signal ? { signal } : {}),
      },
      models,
    );
    if (!prefix.ok) return prefix;
    summary = `${history}\n\n---\n\n**Turn Context (split turn):**\n\n${prefix.value.text}`;
    usage = addSummaryUsage(historyUsage, prefix.value.usage);
  } else {
    const chunks = chunkMessages(preparation.messagesToSummarize, CHUNK_INPUT_TOKENS);
    if (chunks.length > 1) {
      const chunked = await chunkedSummary(chunks, model, preparation.settings.reserveTokens, models,
        customInstructions, thinkingLevel, retry, callbacks, signal);
      if (!chunked.ok) return chunked;
      summary = chunked.value.text;
      usage = chunked.value.usage;
    } else {
      const result = await requestSummary(
        preparation.messagesToSummarize,
        model,
        preparation.settings.reserveTokens,
        {
          ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
          ...(customInstructions ? { customInstructions } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(retry ? { retry } : {}),
          ...(callbacks ? { callbacks } : {}),
          ...(signal ? { signal } : {}),
        },
        models,
      );
      if (!result.ok) return result;
      summary = result.value.text;
      usage = result.value.usage;
    }
  }
  const { readFiles, modifiedFiles } = compactFileOperations(preparation.fileOps);
  const extracted = extractFileLedger(summary);
  summary = extracted.summary;
  if (estimatePromptTextTokens(summary) > GENERATED_SUMMARY_TOKENS) {
    return { ok: false, error: new CompactionError("summary_oversized", "Combined summary exceeded the checkpoint budget; original context retained") };
  }
  const ledger = boundedFileLedger({ readFiles: [...readFiles, ...extracted.readFiles], modifiedFiles: [...modifiedFiles, ...extracted.modifiedFiles] });
  return {
    ok: true,
    value: {
      summary,
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details: ledger,
    },
  };
}
