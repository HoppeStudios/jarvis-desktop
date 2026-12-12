/**
 * Perpetual mode ids and the session registry that keeps them running.
 *
 * The builtin Goal mode and the custom "infinite-work" mode both promise the
 * user that the run keeps going without intervention. The Goal mode carries
 * that promise through the per-session keep-alive flag (`goal-keepalive.json`);
 * the infinite-work mode carries it unconditionally, so its sessions are
 * recorded here instead: a small JSON file beside the app's data holding every
 * session that currently holds an open infinite-work run. It is read once at
 * startup and written on every change, which is enough because the resume path
 * is a scheduled tick rather than a hot path.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The builtin Goal mode id. */
export const GOAL_MODE_ID = "goal";
/** The custom "infinite-work" mode id. */
export const INFINITE_WORK_MODE_ID = "infinite-work";
/** Every mode id whose runs the resume runner keeps alive without the user. */
export const PERPETUAL_MODE_IDS: readonly string[] = [GOAL_MODE_ID, INFINITE_WORK_MODE_ID];

export function isPerpetualModeId(modeId: unknown): boolean {
  return typeof modeId === "string" && PERPETUAL_MODE_IDS.includes(modeId);
}

export type PerpetualRegistry = {
  /** Record that this session holds an open infinite-work run. */
  remember(sessionId: string): void;
  /** Drop a session that no longer holds one. */
  forget(sessionId: string): void;
  /** Every remembered session, sorted. */
  sessions(): string[];
};

const FILE_VERSION = 1;
/** The Host bounds a session id the same way the goal IPC does. */
const SESSION_ID_LIMIT = 200;

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= SESSION_ID_LIMIT;
}

type Persisted = { version?: unknown; sessions?: unknown };

export function createPerpetualRegistry(options: {
  filePath: string;
  /** Reports a file that could not be read or written; never fails the caller. */
  report?: (message: string, data?: string) => void;
}): PerpetualRegistry {
  const sessions = new Set<string>();

  try {
    if (existsSync(options.filePath)) {
      const parsed = JSON.parse(readFileSync(options.filePath, "utf8")) as Persisted;
      if (parsed.version === FILE_VERSION && Array.isArray(parsed.sessions)) {
        for (const sessionId of parsed.sessions) if (validSessionId(sessionId)) sessions.add(sessionId);
      }
    }
  } catch (error) {
    // A corrupt or unreadable file means no remembered session, which is the
    // safe default: the next `modes.changed` push re-remembers it.
    options.report?.("the perpetual mode registry file was not read", String(error));
  }

  function save(): void {
    try {
      mkdirSync(dirname(options.filePath), { recursive: true });
      writeFileSync(
        options.filePath,
        JSON.stringify({ version: FILE_VERSION, sessions: [...sessions].sort() }, null, 2) + "\n",
        "utf8",
      );
    } catch (error) {
      // The registry still holds in memory for this run; only the next restart
      // loses it, and the next push re-remembers the session.
      options.report?.("the perpetual mode registry file was not written", String(error));
    }
  }

  return {
    remember(sessionId: string): void {
      if (!validSessionId(sessionId) || sessions.has(sessionId)) return;
      sessions.add(sessionId);
      save();
    },
    forget(sessionId: string): void {
      if (!sessions.delete(sessionId)) return;
      save();
    },
    sessions(): string[] {
      return [...sessions].sort();
    },
  };
}