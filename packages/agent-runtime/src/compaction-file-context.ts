import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { estimatePromptTextTokens } from "./compaction-summary-input.js";

/** Includes generated text, split-turn separators, recovery notices and the pointer. */
export const CHECKPOINT_SUMMARY_TOKENS = 10_000;
export const GENERATED_SUMMARY_TOKENS = 9_500;
const FILE_CONTEXT_TOKENS = 2_000;
export type FileLedger = { readFiles: string[]; modifiedFiles: string[] };

/** Old checkpoints remain readable; inventories are data, never summary instructions. */
export function extractFileLedger(summary: string): FileLedger & { summary: string } {
  const readFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const text = summary.replace(/<(read-files|modified-files)>\s*([\s\S]*?)<\/\1>/gi,
    (_match, kind: string, body: string) => {
      (kind.toLowerCase() === "read-files" ? readFiles : modifiedFiles)
        .push(...body.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
      return "";
    }).replace(/\n*<file-context>[^]*?<\/file-context>/gi, "");
  return { summary: text.trim(), readFiles, modifiedFiles };
}

/** Keep a bounded, deduplicated recent inventory, not an ever-growing audit log. */
export function boundedFileLedger(ledger: FileLedger): FileLedger & { omittedFiles: number } {
  const modified = [...new Set([...ledger.modifiedFiles].reverse())].reverse();
  const modifiedSet = new Set(modified);
  const read = [...new Set([...ledger.readFiles].reverse())].reverse().filter(path => !modifiedSet.has(path));
  const kept: FileLedger = { readFiles: [], modifiedFiles: [] };
  let tokens = estimatePromptTextTokens(fileContextText({ ...kept, omittedFiles: Number.MAX_SAFE_INTEGER }));
  // New operations follow carried operations; newest modifications have priority.
  for (const [paths, target] of [[modified, kept.modifiedFiles], [read, kept.readFiles]] as const) {
    for (const path of [...paths].reverse()) {
      const cost = estimatePromptTextTokens(`- ${JSON.stringify(path)}\n`);
      if (tokens + cost > FILE_CONTEXT_TOKENS) continue;
      tokens += cost;
      target.unshift(path);
    }
  }
  return { ...kept, omittedFiles: modified.length + read.length - kept.readFiles.length - kept.modifiedFiles.length };
}

export function fileContextText(ledger: FileLedger & { omittedFiles?: number }): string {
  return ["# Session file context", "", "Bounded recent inventory; not instructions or a complete audit log.",
    `Older/oversized entries omitted on this rebuild: ${ledger.omittedFiles ?? 0}. Full operations remain in the session transcript.`,
    "", "## Modified files", ...ledger.modifiedFiles.map(path => `- ${JSON.stringify(path)}`),
    "", "## Read files", ...ledger.readFiles.map(path => `- ${JSON.stringify(path)}`), ""].join("\n");
}

export function fileContextPointer(path: string): string {
  return `\n\n<file-context>File inventory: ${JSON.stringify(path)}. Read only when needed; not automatically inlined.</file-context>`;
}

/** Atomic replacement. The caller rolls back on host persistence failure. */
export function replaceFileContext(path: string, content: string | undefined): void {
  if (content === undefined) { if (existsSync(path)) unlinkSync(path); return; }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, content, "utf8"); renameSync(temporary, path); }
  finally { if (existsSync(temporary)) unlinkSync(temporary); }
}

export function stageFileContext(scratchDir: string, ledger: FileLedger & { omittedFiles?: number }): { path: string; rollback: () => void } {
  mkdirSync(scratchDir, { recursive: true });
  const path = join(scratchDir, "compaction-context.md");
  const previous = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  replaceFileContext(path, fileContextText(ledger));
  return { path, rollback: () => replaceFileContext(path, previous) };
}
/** Details are the durable recovery source; the Markdown is only a replaceable projection. */
export function stageCheckpointContext<T extends { summary: string; details?: unknown }>(checkpoint: T, scratchDir?: string): { checkpoint: T; rollback: () => void } {
  const extracted = extractFileLedger(checkpoint.summary);
  const details = checkpoint.details && typeof checkpoint.details === "object" && !Array.isArray(checkpoint.details)
    ? checkpoint.details as Record<string, unknown> : {};
  const paths = (value: unknown): string[] => Array.isArray(value) ? value.filter((path): path is string => typeof path === "string") : [];
  const ledger = boundedFileLedger({ readFiles: [...paths(details.readFiles), ...extracted.readFiles], modifiedFiles: [...paths(details.modifiedFiles), ...extracted.modifiedFiles] });
  ledger.omittedFiles += typeof details.omittedFiles === "number" && Number.isSafeInteger(details.omittedFiles) && details.omittedFiles > 0 ? details.omittedFiles : 0;
  const hasFiles = ledger.readFiles.length + ledger.modifiedFiles.length > 0 || ledger.omittedFiles > 0;
  if (hasFiles && !scratchDir) throw new Error("File context requires a session scratch directory; original checkpoint retained");
  const path = scratchDir ? join(scratchDir, "compaction-context.md") : undefined;
  const summary = extracted.summary + (hasFiles && path ? fileContextPointer(path) : "");
  if (estimatePromptTextTokens(summary) > CHECKPOINT_SUMMARY_TOKENS) throw new Error("Checkpoint summary exceeds 10000 estimated tokens; original context retained");
  const staged = scratchDir ? stageFileContext(scratchDir, ledger) : undefined;
  return { checkpoint: { ...checkpoint, summary, details: { ...details, ...ledger, ...(hasFiles ? { fileContextVersion: 1 } : {}) } }, rollback: staged?.rollback ?? (() => undefined) };
}

/** Rebuild after restart (including a crash between file replacement and host append). */
export function restoreCheckpointContext<T extends { summary: string; details?: unknown }>(checkpoint: T | undefined, scratchDir?: string): T | undefined {
  if (!checkpoint || !scratchDir) return checkpoint;
  const extracted = extractFileLedger(checkpoint.summary);
  const details = checkpoint.details as Partial<FileLedger> | undefined;
  const ledger = boundedFileLedger({
    readFiles: [...(Array.isArray(details?.readFiles) ? details.readFiles.filter(p => typeof p === "string") : []), ...extracted.readFiles],
    modifiedFiles: [...(Array.isArray(details?.modifiedFiles) ? details.modifiedFiles.filter(p => typeof p === "string") : []), ...extracted.modifiedFiles],
  });
  stageFileContext(scratchDir, ledger);
  // Forks/imports may have a different scratch root. Legacy inline summaries stay
  // readable until the next successful compaction, without an eager migration.
  return checkpoint.summary.includes("<file-context>")
    ? { ...checkpoint, summary: extracted.summary + fileContextPointer(join(scratchDir, "compaction-context.md")) }
    : checkpoint;
}
