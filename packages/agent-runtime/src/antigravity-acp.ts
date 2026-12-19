import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rm } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { isRecord } from "./agent-messages.js";
import { AntigravityError, antigravityExecutable, cliEnvironment } from "./antigravity-cli.js";
export { AntigravityError, antigravityExecutable } from "./antigravity-cli.js";

type ObjectMap = Record<string, unknown>;
type Turn = {
  modelId: string;
  prompt: string;
  signal?: AbortSignal;
  onText: (delta: string) => void;
};

const protocolError = () => new AntigravityError("Invalid response from agy acp. Check the installed Antigravity CLI version.");

/** A single outstanding JSON-RPC call, one isolated ACP session per Pi turn. */
function exchange(child: ChildProcessWithoutNullStreams, cwd: string, turn: Turn): Promise<ObjectMap> {
  return new Promise((accept, reject) => {
    let id = 0;
    let method = "";
    let sessionId: string | undefined;
    let finished = false;
    let buffer = "";
    let textLength = 0;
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
    const timer = setTimeout(() => finish(new AntigravityError("Antigravity CLI exceeded its turn deadline.")), 5 * 60_000);
    const handle = (frame: unknown) => {
      if (!isRecord(frame) || frame.jsonrpc !== "2.0") throw protocolError();
      if (typeof frame.method === "string") {
        if (frame.id !== undefined) {
          // Never act as a filesystem/terminal host or pick an allow option.
          if (frame.method === "session/request_permission") {
            send({ id: frame.id, result: { outcome: { outcome: "cancelled" } } });
            finish(new AntigravityError("Antigravity requested permission. Action denied; review it in agy directly."));
          } else {
            send({ id: frame.id, error: { code: -32601, message: "Method not supported" } });
          }
          return;
        }
        if (frame.method !== "session/update" || !sessionId || !isRecord(frame.params) ||
            frame.params.sessionId !== sessionId || !isRecord(frame.params.update)) return;
        const update = frame.params.update;
        if (update.sessionUpdate === "current_mode_update" && update.currentModeId !== "plan") {
          finish(new AntigravityError("Antigravity left plan mode; stopped the request."));
        } else if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
            typeof update.kind === "string" && ["edit", "delete", "move", "execute"].includes(update.kind)) {
          // Notifications are not authorization requests. Stop on a reported
          // unsafe action as well, even if the CLI never asked for permission.
          finish(new AntigravityError("Antigravity reported a non-chat action; stopped the request."));
        } else if (method === "session/prompt" && update.sessionUpdate === "agent_message_chunk" &&
            isRecord(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
          textLength += update.content.text.length;
          if (textLength > 4 * 1024 * 1024) throw protocolError();
          if (update.content.text) turn.onText(update.content.text);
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
          const models = isRecord(result.models) && result.models.availableModels;
          if (!Array.isArray(models) || !models.some((m: unknown) => isRecord(m) && m.modelId === turn.modelId)) {
            throw new AntigravityError("Antigravity model unavailable. Refresh agy models and select an available model.");
          }
          call("session/set_mode", { sessionId, modeId: "plan" });
          break;
        }
        case "session/set_mode":
          call("session/set_model", { sessionId, modelId: turn.modelId });
          break;
        case "session/set_model":
          call("session/prompt", { sessionId, prompt: [{ type: "text", text: turn.prompt }] });
          break;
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
  const cwd = mkdtempSync(resolve(tmpdir(), "pi-agy-"));
  const cleanup = () => rm(cwd, { force: true, recursive: true, maxRetries: 3 }, (error) => {
    if (error) console.warn("Failed to clean up Antigravity temporary workspace.");
  });
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(file, ["acp", "--stdio", "--sandbox"], {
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
