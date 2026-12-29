import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rm } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { SessionThinkingLevel } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import { AntigravityError, antigravityExecutable, cliEnvironment } from "./antigravity-cli.js";
export { AntigravityError, antigravityExecutable } from "./antigravity-cli.js";

type ObjectMap = Record<string, unknown>;
export type AntigravityAcpMode = "plan" | "default" | "accept-edits" | "auto";

type Turn = {
  modelId: string;
  thinkingLevel?: SessionThinkingLevel;
  cwd?: string;
  mode?: AntigravityAcpMode;
  sandbox?: boolean;
  skipPermissions?: boolean;
  readOnly?: boolean;
  approveAction?: (kind?: string) => Promise<boolean>;
  /** @deprecated alias for approveAction */
  approveRead?: () => Promise<boolean>;
  prompt: string;
  signal?: AbortSignal;
  onText: (delta: string) => void;
  onThought?: (delta: string) => void;
  onActivity?: (status?: string) => void;
};

const TURN_IDLE_MS = 5 * 60_000;

const protocolError = () => new AntigravityError("Invalid response from agy acp. Check the installed Antigravity CLI version.");
const unavailableEffort = () => new AntigravityError("Antigravity could not apply the selected reasoning level. Select a supported level or refresh the provider's models.");
const unavailableModel = () => new AntigravityError("Antigravity model unavailable. Refresh the provider's models and select an available model.");

function configOption(result: ObjectMap, category: "model" | "thought_level") {
  const options = Array.isArray(result.configOptions) ? result.configOptions.filter((option: unknown) =>
    isRecord(option) && option.type === "select" && option.category === category) : [];
  const [option] = options;
  if (options.length !== 1 || typeof option?.id !== "string" || !Array.isArray(option.options)) return undefined;
  return { id: option.id, currentValue: option.currentValue, values: new Set<string>(option.options.flatMap((row: unknown) =>
    isRecord(row) && typeof row.value === "string" ? [row.value] : [])) };
}

function oneTimeAllowOption(params: unknown, sessionId: string, readOnly: boolean): { optionId: string; kind?: string } | undefined {
  if (!isRecord(params) || params.sessionId !== sessionId || !Array.isArray(params.options)) return undefined;
  const kind = isRecord(params.toolCall) && typeof params.toolCall.kind === "string"
    ? params.toolCall.kind
    : undefined;
  if (readOnly && (!kind || !["read", "search", "fetch"].includes(kind))) return undefined;
  const allow = params.options.filter((option: unknown) => isRecord(option) && option.kind === "allow_once");
  if (allow.length !== 1) return undefined;
  const id = allow[0].optionId;
  if (typeof id !== "string" || id.length === 0 || id.length > 128 ||
      params.options.filter((option: unknown) => isRecord(option) && option.optionId === id).length !== 1) {
    return undefined;
  }
  return { optionId: id, kind };
}

/** A single outstanding JSON-RPC call, one isolated ACP session per Pi turn. */
function exchange(child: ChildProcessWithoutNullStreams, cwd: string, turn: Turn): Promise<ObjectMap> {
  return new Promise((accept, reject) => {
    let id = 0;
    let method = "";
    let sessionId: string | undefined;
    let finished = false;
    let buffer = "";
    let modelConfigId: string | undefined;
    let selectingEffort = false;
    let permissionPending = false;
    const readOnly = turn.readOnly !== false;
    const targetMode: AntigravityAcpMode = turn.mode ?? "plan";
    const approveAction = turn.approveAction ?? turn.approveRead;
    const effort = turn.thinkingLevel === "off" ? "none" : turn.thinkingLevel === "omit" ? undefined : turn.thinkingLevel;
    let textLength = 0;
    let thoughtLength = 0;
    const send = (payload: ObjectMap) => {
      if (child.stdin.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    };
    const call = (name: string, params: ObjectMap) => {
      method = name;
      send({ id: ++id, method, params });
    };
    const finish = (error?: Error, result?: ObjectMap) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      turn.signal?.removeEventListener("abort", abort);
      if (sessionId && error) send({ method: "session/cancel", params: { sessionId } });
      child.stdin.end();
      if (error) reject(error);
      else accept(result ?? {});
    };
    const abort = () => finish(new AntigravityError("Antigravity request cancelled."));
    const deny = (requestId: number | string) => {
      send({ id: requestId, result: { outcome: { outcome: "cancelled" } } });
      finish(new AntigravityError("Antigravity action was not approved by Pi's current permission mode. Switch to Agent mode with Allow everything or review the action in agy."));
    };
    const prompt = () => call("session/prompt", { sessionId, prompt: [{ type: "text", text: turn.prompt }] });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(new AntigravityError("Antigravity CLI exceeded its turn deadline.")), TURN_IDLE_MS);
    };
    resetTimer();
    const handle = (frame: unknown) => {
      if (!isRecord(frame) || frame.jsonrpc !== "2.0") throw protocolError();
      resetTimer();
      if (typeof frame.method === "string") {
        if (frame.id !== undefined) {
          if (typeof frame.id !== "number" && typeof frame.id !== "string") throw protocolError();
          if (frame.method === "session/request_permission") {
            const requestId = frame.id;
            const allowed = sessionId && method === "session/prompt"
              ? oneTimeAllowOption(frame.params, sessionId, readOnly)
              : undefined;
            if (!allowed || permissionPending || !approveAction) return deny(requestId);
            permissionPending = true;
            void Promise.resolve().then(() => approveAction(allowed.kind)).then(approved => {
              if (finished) return;
              permissionPending = false;
              if (!approved || turn.signal?.aborted) return deny(requestId);
              send({ id: requestId, result: { outcome: { outcome: "selected", optionId: allowed.optionId } } });
            }, () => { if (!finished) deny(requestId); });
          } else {
            // ACP must not receive Pi filesystem or terminal capabilities.
            send({ id: frame.id, error: { code: -32601, message: "Method not supported" } });
          }
          return;
        }
        if (frame.method !== "session/update" || !sessionId || !isRecord(frame.params) ||
            frame.params.sessionId !== sessionId || !isRecord(frame.params.update)) return;
        const update = frame.params.update;
        if (readOnly && update.sessionUpdate === "current_mode_update" && update.currentModeId !== "plan") {
          finish(new AntigravityError("Antigravity left plan mode; stopped the request."));
        } else if (readOnly && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
            typeof update.kind === "string" && ["edit", "delete", "move", "execute"].includes(update.kind)) {
          // Notifications are not authorization requests. Stop on a reported
          // unsafe action as well, even if the CLI never asked for permission.
          finish(new AntigravityError("Antigravity reported a non-chat action; stopped the request."));
        } else if (method === "session/prompt" && update.sessionUpdate === "agent_message_chunk" &&
            isRecord(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
          textLength += update.content.text.length;
          if (textLength > 4 * 1024 * 1024) throw protocolError();
          if (update.content.text) turn.onText(update.content.text);
        } else if (method === "session/prompt" && update.sessionUpdate === "agent_thought_chunk" &&
            isRecord(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
          thoughtLength += update.content.text.length;
          if (thoughtLength > 4 * 1024 * 1024) throw protocolError();
          if (update.content.text) turn.onThought?.(update.content.text);
        } else if (method === "session/prompt" && update.sessionUpdate === "tool_call") {
          const kind = typeof update.kind === "string" && update.kind.trim() ? update.kind.trim() : "tool";
          const title = typeof update.title === "string" && update.title.trim() ? update.title.trim() : "";
          turn.onActivity?.(title ? `[${kind}] ${title}` : `[${kind}]`);
        } else if (method === "session/prompt" &&
            (update.sessionUpdate === "tool_call_update" ||
             update.sessionUpdate === "usage_update" ||
             update.sessionUpdate === "session_info_update")) {
          turn.onActivity?.();
        }
        return;
      }
      if (frame.id !== id) throw protocolError();
      if (isRecord(frame.error)) {
        const code = Number.isSafeInteger(frame.error.code) ? ` (${frame.error.code})` : "";
        throw new AntigravityError(`Antigravity ${method} failed${code}. Check agy login, agy models and quota.`);
      }
      const result = frame.result;
      if (!isRecord(result)) throw protocolError();
      switch (method) {
        case "initialize":
          if (result.protocolVersion !== 1) throw protocolError();
          call("session/new", { cwd, mcpServers: [] });
          break;
        case "session/new": {
          if (typeof result.sessionId !== "string" || !result.sessionId) throw protocolError();
          sessionId = result.sessionId;
          const model = configOption(result, "model");
          if (model?.values.has(turn.modelId)) modelConfigId = model.id;
          else {
            const models = isRecord(result.models) && result.models.availableModels;
            if (!Array.isArray(models) || !models.some((m: unknown) => isRecord(m) && m.modelId === turn.modelId)) {
              throw unavailableModel();
            }
            if (effort !== undefined) throw unavailableEffort();
          }
          call("session/set_mode", { sessionId, modeId: targetMode });
          break;
        }
        case "session/set_mode":
          if (modelConfigId) call("session/set_config_option", { sessionId, configId: modelConfigId, value: turn.modelId });
          else call("session/set_model", { sessionId, modelId: turn.modelId });
          break;
        case "session/set_config_option": {
          if (configOption(result, "model")?.currentValue !== turn.modelId) throw unavailableModel();
          const thinking = configOption(result, "thought_level");
          if (effort === undefined || thinking?.currentValue === effort) prompt();
          else if (!selectingEffort && thinking?.values.has(effort)) {
            selectingEffort = true;
            call("session/set_config_option", { sessionId, configId: thinking.id, value: effort });
          } else throw unavailableEffort();
          break;
        }
        case "session/set_model": prompt(); break;
        case "session/prompt": finish(undefined, result); break;
      }
    };
    const failed = () => finish(new AntigravityError("Antigravity CLI stopped unexpectedly. Check agy acp and agy login."));
    child.on("error", failed);
    child.once("exit", failed);
    child.stdout.once("end", failed);
    child.stdin.on("error", failed);
    child.stderr.on("error", failed).resume();
    child.stdout.on("error", failed).setEncoding("utf8").on("data", (chunk: string) => {
      if (finished) return;
      buffer += chunk;
      try {
        while (!finished) {
          const end = buffer.indexOf("\n");
          if ((end < 0 ? buffer.length : end) > 4 * 1024 * 1024) throw protocolError();
          if (end < 0) break;
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (line) handle(JSON.parse(line));
        }
      } catch (error) {
        finish(error instanceof AntigravityError ? error : protocolError());
      }
    });
    turn.signal?.addEventListener("abort", abort, { once: true });
    if (turn.signal?.aborted) abort();
    else call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  });
}

export async function runAntigravity(turn: Turn): Promise<ObjectMap> {
  turn.signal?.throwIfAborted();
  const file = antigravityExecutable();
  const tempCwd = turn.cwd ? undefined : mkdtempSync(resolve(tmpdir(), "pi-agy-"));
  const cwd = turn.cwd ?? tempCwd!;
  const cleanup = () => {
    if (!tempCwd) return;
    rm(tempCwd, { force: true, recursive: true, maxRetries: 3 }, (error) => {
      if (error) console.warn("Failed to clean up Antigravity temporary workspace.");
    });
  };
  const sandbox = turn.sandbox !== false;
  const args = ["acp", "--stdio"];
  if (sandbox) args.push("--sandbox");
  else if (turn.skipPermissions) args.push("--dangerously-skip-permissions");
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(file, args, {
      cwd, env: cliEnvironment(), shell: false, windowsHide: true, stdio: "pipe",
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  child.once("close", cleanup);
  try {
    return await exchange(child, cwd, turn);
  } finally {
    // Give ACP cancellation and stdin EOF a chance to drain, but never leave a
    // stuck CLI running after the turn has settled.
    if (child.exitCode === null && child.signalCode === null) {
      const kill = setTimeout(() => child.kill("SIGKILL"), 750);
      kill.unref();
      child.once("close", () => clearTimeout(kill));
    }
  }
}
