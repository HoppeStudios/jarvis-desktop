import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import type { ContextCompactionRecord, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import { compact, compactionThinkingLevel } from "./pi-runtime-compaction-summary.js";
import { boundedFileLedger, extractFileLedger, fileContextText, stageCheckpointContext } from "./compaction-file-context.js";
import { estimatePromptTextTokens } from "./compaction-summary-input.js";
import { prepareCompaction } from "./pi-runtime-compaction-plan.js";
import { buildProviderModel } from "./provider-binding.js";

const provider = { id: "fixture", name: "Fixture", baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture", apiKey: "fixture-only",
  apiStyle: "completions" as const, supportsReasoning: false, supportedThinkingLevels: ["off" as const], modelConfig: { source: "generic" as const, name: "Fixture", baseUrl: "http://127.0.0.1:1/v1", reasoning: false, input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 32_000 } };
const summary = "## Goal\nFinish the migration.\n## Constraints & Preferences\nNever delete user data.\n## Next Steps\nValidate unfinished migration.";
const response = (text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
  role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "fixture", model: "fixture", stopReason, timestamp: 1,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(compaction?: ContextCompactionRecord, scratch?: string) {
  const dir = scratch ?? await mkdtemp(join(tmpdir(), "bounded-compact-"));
  if (!scratch) cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const checkpoints: ContextCompactionRecord[] = [];
  let rejectAppend = false;
  const history: UiMessage[] = [
    { id: "u1", role: "user", content: "Finish migration without deleting user data.", createdAt: "2026-01-01T00:00:00Z" },
    { id: "a1", role: "assistant", content: "Migration remains unfinished.", createdAt: "2026-01-01T00:00:01Z", status: "complete" },
  ];
  const runtime = new DesktopAgentRuntime({ sessionId: "bounded-fixture", mode: "agent", provider, history, compaction, checkpointAnchorIndex: compaction ? 0 : undefined, scratchDir: dir,
    thinkingLevel: "off", commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T>(method: string, args?: unknown): Promise<T> => {
      if (method === "session.appendCompaction") {
        if (rejectAppend) throw new Error("fixture disk failure");
        checkpoints.push((args as { compaction: ContextCompactionRecord }).compaction);
      }
      if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
      return undefined as T;
    }, onNotification: () => () => {} }, onEvent: () => {},
  });
  cleanups.push(() => runtime.dispose());
  const models = Reflect.get(runtime, "models") as Models;
  const complete = vi.spyOn(models, "completeSimple").mockResolvedValue(response(summary));
  return { runtime, checkpoints, complete, dir, rejectAppend: () => { rejectAppend = true; } };
}
const oldCheckpoint = (text = summary): ContextCompactionRecord => ({ id: "old-checkpoint", summary: text,
  throughMessageId: "old-boundary", firstKeptMessageId: "old-boundary", tokensBefore: 100_000, retainedTail: [],
  createdAt: "2025-12-31T23:59:59Z", details: { readFiles: ["old-read.ts"], modifiedFiles: ["old-edit.ts"] } });

describe("bounded compaction user path", () => {
  it("rebuilds legacy inventories outside the checkpoint across compaction, restart and another compaction", async () => {
    const paths = Array.from({ length: 4000 }, (_, i) => `src/long-name-${i}.ts`);
    const old = oldCheckpoint(`${summary}\n<read-files>\n${paths.join("\n")}\n</read-files>\n<modified-files>\ncritical.ts\ncritical.ts\n</modified-files>`);
    const first = await fixture(old);
    await first.runtime.compactManually();
    const checkpoint = first.checkpoints[0];
    expect(checkpoint.summary).toContain("compaction-context.md");
    expect(checkpoint.summary).not.toContain("<read-files>");
    expect(checkpoint.summary).toContain("Never delete user data");
    expect(estimatePromptTextTokens(checkpoint.summary)).toBeLessThanOrEqual(10_000);
    const file = await readFile(join(first.dir, "compaction-context.md"), "utf8");
    expect(estimatePromptTextTokens(file)).toBeLessThanOrEqual(2000);
    expect(file).toContain("critical.ts");
    expect(file.match(/critical\.ts/g)).toHaveLength(1);
    const prompt = JSON.stringify(first.complete.mock.calls[0]?.[1]);
    expect(prompt).not.toContain("<read-files>");
    expect(prompt).not.toContain("long-name-3999");
    // Simulate a crash after a newer projection was staged but before its host append.
    await writeFile(join(first.dir, "compaction-context.md"), "uncommitted projection");
    const second = await fixture({ ...checkpoint, throughMessageId: "old-boundary" }, first.dir);
    expect(await readFile(join(first.dir, "compaction-context.md"), "utf8")).toContain("critical.ts");
    await second.runtime.compactManually();
    expect(second.checkpoints[0].summary.match(/<file-context>/g)).toHaveLength(1);
    expect(second.checkpoints[0].summary).not.toContain("long-name-");
    expect(estimatePromptTextTokens(await readFile(join(first.dir, "compaction-context.md"), "utf8"))).toBeLessThanOrEqual(2000);
  });

  it("keeps the previous checkpoint and file on host persistence failure", async () => {
    const f = await fixture(oldCheckpoint());
    const before = await readFile(join(f.dir, "compaction-context.md"), "utf8");
    f.complete.mockResolvedValue(response(`${summary}\n<modified-files>\nnew.ts\n</modified-files>`));
    f.rejectAppend();
    await expect(f.runtime.compactManually()).rejects.toMatchObject({ errorCode: "CONTEXT_COMPACTION_FAILED" });
    expect(f.checkpoints).toHaveLength(0);
    expect(Reflect.get(f.runtime, "activeCompaction").id).toBe("old-checkpoint");
    expect(await readFile(join(f.dir, "compaction-context.md"), "utf8")).toBe(before);
  });

  it("does not persist if the context Markdown cannot be replaced", async () => {
    const f = await fixture();
    // A directory occupying the final filename gives a deterministic cross-platform I/O failure.
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(f.dir, "compaction-context.md"));
    await expect(f.runtime.compactManually()).rejects.toMatchObject({ errorCode: "CONTEXT_COMPACTION_FAILED" });
    expect(f.checkpoints).toHaveLength(0);
    expect(Reflect.get(f.runtime, "activeCompaction")).toBeUndefined();
  });

  it("rejects oversized or structureless summaries without truncating goals or installing a fallback", async () => {
    const f = await fixture(oldCheckpoint());
    for (const result of [response(summary + " unfinished".repeat(5000)), response("prose with no checkpoint structure", "length")]) {
      f.complete.mockResolvedValue(result);
      await expect(f.runtime.compactManually()).rejects.toMatchObject({ errorCode: "CONTEXT_COMPACTION_FAILED" });
      expect(f.checkpoints).toHaveLength(0);
      expect(Reflect.get(f.runtime, "activeCompaction").id).toBe("old-checkpoint");
    }
  });

  it("accepts a cut summary that still carries the prescribed structure", async () => {
    const f = await fixture(oldCheckpoint());
    f.complete.mockResolvedValue(response(`${summary}\n- cut mid`, "length"));
    await f.runtime.compactManually();
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(f.checkpoints[0].summary).toContain("Never delete user data");
  });

  it("rewrites an oversized response once with a tighter budget and preserves unfinished constraints", async () => {
    const f = await fixture(oldCheckpoint());
    f.complete.mockResolvedValueOnce(response(summary + " unfinished".repeat(5000))).mockResolvedValueOnce(response(summary));
    await f.runtime.compactManually();
    expect(f.complete).toHaveBeenCalledTimes(2);
    expect(f.complete.mock.calls[1][2]?.maxTokens).toBeLessThan(f.complete.mock.calls[0][2]?.maxTokens ?? 0);
    expect(f.checkpoints[0].summary).toContain("Never delete user data");
    expect(estimatePromptTextTokens(f.checkpoints[0].summary)).toBeLessThanOrEqual(10_000);
  });

  it("does not rewrite or persist an aborted summary", async () => {
    const f = await fixture(oldCheckpoint());
    f.complete.mockResolvedValue(response(summary, "aborted"));
    await expect(f.runtime.compactManually()).rejects.toMatchObject({ errorCode: "CONTEXT_COMPACTION_FAILED" });
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(f.checkpoints).toHaveLength(0);
    expect(Reflect.get(f.runtime, "activeCompaction").id).toBe("old-checkpoint");
  });

  it("keeps the no-files checkpoint unchanged and removes stale generated pointers", async () => {
    const f = await fixture();
    f.complete.mockResolvedValue(response(`${summary}\n<file-context>obsolete.md</file-context>`));
    await f.runtime.compactManually();
    expect(f.checkpoints[0].summary).toBe(summary);
  });
});

it("budgets the combined split-turn output rather than giving each half 10000 tokens", async () => {
  const f = await fixture();
  const requests = f.complete.mock.calls;
  f.complete.mockResolvedValue(response("x".repeat(16000)));
  const result = await compact({ messagesToSummarize: [{ role: "user", content: "history", timestamp: 1 }],
    turnPrefixMessages: [{ role: "user", content: "task", timestamp: 2 }], retainedTail: [], isSplitTurn: true, tokensBefore: 100_000,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() }, settings: { enabled: true, reserveTokens: 100_000, keepRecentTokens: 1000 } },
    Reflect.get(f.runtime, "models") as Models, buildProviderModel(provider), undefined, undefined, undefined, undefined, undefined);
  expect(result.ok).toBe(true);
  if (result.ok) expect(estimatePromptTextTokens(result.value.summary)).toBeLessThanOrEqual(9500);
  expect(requests.map(call => call[2]?.maxTokens)).toEqual([4750, 4750]);
});

it("extracts legacy file tags even without details, keeping unfinished narrative", () => {
  const prepared = prepareCompaction([{ type: "compaction", id: "old", parentId: null, seq: 0, timestamp: 1,
    summary: `${summary}\n<read-files>\nread.ts\n</read-files>\n<modified-files>\nedit.ts\n</modified-files>`, tokensBefore: 100,
    retainedTail: [] }, { type: "message", id: "new", parentId: "old", seq: 1, timestamp: 2, message: { role: "user", content: "continue", timestamp: 2 } }],
    { enabled: true, reserveTokens: 10000, keepRecentTokens: 10 });
  expect(prepared.ok).toBe(true);
  if (prepared.ok && prepared.value) {
    expect(prepared.value.previousSummary).toBe(summary);
    expect([...prepared.value.fileOps.read]).toEqual(["read.ts"]);
    expect([...prepared.value.fileOps.edited]).toEqual(["edit.ts"]);
  }
});

it("bounds adversarial path encodings, deduplicates modifications and never truncates the narrative", () => {
  const ledger = boundedFileLedger({ readFiles: ["same.ts", ...Array.from({ length: 2000 }, (_, i) => `${i}${"\\\"漢".repeat(50)}`)], modifiedFiles: ["same.ts", "same.ts"] });
  expect(ledger.readFiles).not.toContain("same.ts");
  expect(ledger.modifiedFiles).toEqual(["same.ts"]);
  expect(estimatePromptTextTokens(fileContextText(ledger))).toBeLessThanOrEqual(2000);
  expect(() => stageCheckpointContext({ summary: "漢".repeat(10001) })).toThrow(/10000/);
  expect(extractFileLedger(summary).summary).toBe(summary);
});

it("caps compaction reasoning effort to low while preserving off and minimal", async () => {
  expect(compactionThinkingLevel(undefined)).toBeUndefined();
  expect(compactionThinkingLevel("off")).toBeUndefined();
  expect(compactionThinkingLevel("minimal")).toBe("minimal");
  for (const level of ["low", "medium", "high", "xhigh", "max"] as const) {
    expect(compactionThinkingLevel(level)).toBe("low");
  }
  const f = await fixture();
  const reasoningModel = { ...buildProviderModel(provider), reasoning: true };
  f.complete.mockResolvedValue(response(summary));
  const result = await compact({ messagesToSummarize: [{ role: "user", content: "history", timestamp: 1 }],
    turnPrefixMessages: [], retainedTail: [], isSplitTurn: false, tokensBefore: 100_000,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() }, settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1000 } },
    Reflect.get(f.runtime, "models") as Models, reasoningModel, undefined, "max", undefined, undefined, undefined);
  expect(result.ok).toBe(true);
  expect(f.complete.mock.calls[0]?.[2]?.reasoning).toBe("low");
});