/**
 * The session's "never pause this goal" flag and its harder sibling, the hard
 * lock.
 *
 * host-core owns the goal record and has no field for either, and the Host
 * binary is not rebuilt from here, so both live in Electron main: one small
 * JSON file beside the app's data holding the sessions the user asked to keep
 * running and the ones the user locked. It is read once at startup and
 * written on every change, which is enough because the goal resume path is a
 * 30 s tick rather than a hot path.
 *
 * The keep-alive flag only decides whether a failure pauses the goal. It never
 * resumes a goal on its own: the tick and the deadline watchdog keep doing
 * that. The hard lock is stronger: `runtime/goal-hard-lock` re-arms whatever
 * state the agent left the run in, forever, so a hard-locked session also
 * answers `true` to `neverPauses`.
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
  /** Whether the user hard-locked this session's goal against the agent. */
  isHardLocked(sessionId: string): boolean;
  /** Set the hard lock; answers the value now stored. */
  setHardLocked(sessionId: string, enabled: boolean): boolean;
  /** Every session that currently holds the hard lock. */
  hardLockSessions(): string[];
  /**
   * Whether anything in here protects this session's goal: the keep-alive flag
   * or the hard lock. The lock implies the flag, so every consumer that asks
   * "will the user forgive a failure here?" reads this one.
   */
  neverPauses(sessionId: string): boolean;
};

const FILE_VERSION = 1;
/** The Host bounds a session id the same way the goal IPC does. */
const SESSION_ID_LIMIT = 200;

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= SESSION_ID_LIMIT;
}

type Persisted = { version?: unknown; sessions?: unknown; hardLocked?: unknown };

function readSet(parsed: Persisted, key: "sessions" | "hardLocked"): Set<string> {
  const found = new Set<string>();
  const stored = parsed[key];
  // `hardLocked` is optional: a file the previous build wrote carries no such
  // key, and every session it holds simply starts unlocked.
  if (Array.isArray(stored)) {
    for (const sessionId of stored) if (validSessionId(sessionId)) found.add(sessionId);
  }
  return found;
}

export function createGoalKeepAlive(options: {
  filePath: string;
  /** Reports a file that could not be read or written; never fails the caller. */
  report?: (message: string, data?: string) => void;
}): GoalKeepAlive {
  const enabled = new Set<string>();
  const hardLocked = new Set<string>();

  try {
    if (existsSync(options.filePath)) {
      const parsed = JSON.parse(readFileSync(options.filePath, "utf8")) as Persisted;
      if (parsed.version === FILE_VERSION) {
        for (const sessionId of readSet(parsed, "sessions")) enabled.add(sessionId);
        for (const sessionId of readSet(parsed, "hardLocked")) hardLocked.add(sessionId);
      }
    }
  } catch (error) {
    // A corrupt or unreadable file means both flags are off, which is the safe
    // default: the goal pauses like it always did.
    options.report?.("the goal keep-alive file was not read", String(error));
  }

  function save(): void {
    try {
      mkdirSync(dirname(options.filePath), { recursive: true });
      writeFileSync(
        options.filePath,
        JSON.stringify(
          { version: FILE_VERSION, sessions: [...enabled].sort(), hardLocked: [...hardLocked].sort() },
          null,
          2,
        ) + "\n",
        "utf8",
      );
    } catch (error) {
      // The flags still hold in memory for this run; only the next restart
      // loses them, and a goal that paused once is recoverable by the user.
      options.report?.("the goal keep-alive file was not written", String(error));
    }
  }

  function toggle(set: Set<string>, sessionId: string, next: boolean): boolean {
    if (!validSessionId(sessionId)) return false;
    if (next) set.add(sessionId);
    else set.delete(sessionId);
    save();
    return set.has(sessionId);
  }

  return {
    isEnabled(sessionId: string): boolean {
      return validSessionId(sessionId) && (enabled.has(sessionId) || hardLocked.has(sessionId));
    },
    setEnabled(sessionId: string, next: boolean): boolean {
      const stored = toggle(enabled, sessionId, next);
      // Turning the keep-alive flag off does not undo the hard lock: the lock
      // is the stronger promise, and only its own button lifts it.
      return stored || hardLocked.has(sessionId);
    },
    sessions(): string[] {
      return [...enabled].sort();
    },
    isHardLocked(sessionId: string): boolean {
      return validSessionId(sessionId) && hardLocked.has(sessionId);
    },
    setHardLocked(sessionId: string, next: boolean): boolean {
      const stored = toggle(hardLocked, sessionId, next);
      if (stored) enabled.add(sessionId);
      save();
      return stored;
    },
    hardLockSessions(): string[] {
      return [...hardLocked].sort();
    },
    neverPauses(sessionId: string): boolean {
      return validSessionId(sessionId) && (enabled.has(sessionId) || hardLocked.has(sessionId));
    },
  };
}