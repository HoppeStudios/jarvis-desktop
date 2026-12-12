/**
 * The session's "never pause this goal" flag.
 *
 * host-core owns the goal record and has no field for it, and the Host binary
 * is not rebuilt from here, so the flag lives in Electron main: one small JSON
 * file beside the app's data holding the sessions the user asked to keep
 * running. It is read once at startup and written on every change, which is
 * enough because the goal resume path is a 30 s tick rather than a hot path.
 *
 * The flag only decides whether a failure pauses the goal. It never resumes a
 * goal on its own: the tick and the deadline watchdog keep doing that.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type GoalKeepAlive = {
  /** Whether the user asked this session's goal to keep running. */
  isEnabled(sessionId: string): boolean;
  /** Set the flag; answers the value now stored. */
  setEnabled(sessionId: string, enabled: boolean): boolean;
  /** Every session that currently holds the flag. */
  sessions(): string[];
};

const FILE_VERSION = 1;
/** The Host bounds a session id the same way the goal IPC does. */
const SESSION_ID_LIMIT = 200;

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= SESSION_ID_LIMIT;
}

type Persisted = { version?: unknown; sessions?: unknown };

export function createGoalKeepAlive(options: {
  filePath: string;
  /** Reports a file that could not be read or written; never fails the caller. */
  report?: (message: string, data?: string) => void;
}): GoalKeepAlive {
  const enabled = new Set<string>();

  try {
    if (existsSync(options.filePath)) {
      const parsed = JSON.parse(readFileSync(options.filePath, "utf8")) as Persisted;
      if (parsed.version === FILE_VERSION && Array.isArray(parsed.sessions)) {
        for (const sessionId of parsed.sessions) if (validSessionId(sessionId)) enabled.add(sessionId);
      }
    }
  } catch (error) {
    // A corrupt or unreadable file means the flag is off, which is the safe
    // default: the goal pauses like it always did.
    options.report?.("the goal keep-alive file was not read", String(error));
  }

  function save(): void {
    try {
      mkdirSync(dirname(options.filePath), { recursive: true });
      writeFileSync(
        options.filePath,
        JSON.stringify({ version: FILE_VERSION, sessions: [...enabled].sort() }, null, 2) + "\n",
        "utf8",
      );
    } catch (error) {
      // The flag still holds in memory for this run; only the next restart
      // loses it, and a goal that paused once is recoverable by the user.
      options.report?.("the goal keep-alive file was not written", String(error));
    }
  }

  return {
    isEnabled(sessionId: string): boolean {
      return validSessionId(sessionId) && enabled.has(sessionId);
    },
    setEnabled(sessionId: string, next: boolean): boolean {
      if (!validSessionId(sessionId)) return false;
      if (next) enabled.add(sessionId);
      else enabled.delete(sessionId);
      save();
      return enabled.has(sessionId);
    },
    sessions(): string[] {
      return [...enabled].sort();
    },
  };
}