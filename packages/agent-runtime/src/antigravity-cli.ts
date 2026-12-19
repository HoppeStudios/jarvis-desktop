import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";

// Only these messages can cross the process boundary into a Pi error. ACP errors,
// parse errors and stderr can all include prompts, paths or credential material.
export class AntigravityError extends Error {}

function searchPath(): string[] {
  const cwd = realpathSync(process.cwd());
  return (process.env.PATH ?? "").split(delimiter).filter((entry) => {
    if (!isAbsolute(entry)) return false;
    try { return realpathSync(entry) !== cwd; } catch { return false; }
  });
}

export function antigravityExecutable(): string {
  // Do not invoke Windows command lookup (cwd, PATHEXT, .cmd shims). Only
  // accept the installer location, never a project-provided agy.exe.
  const local = process.env.LOCALAPPDATA;
  const candidates = process.platform === "win32"
    ? local && /^[a-z]:[\\/]/i.test(local) ? [join(local, "agy", "bin", "agy.exe")] : []
    : searchPath().map((entry) => join(entry, "agy"));
  for (const candidate of candidates) {
    try {
      const file = realpathSync(candidate);
      if (dirname(file) === realpathSync(process.cwd()) || !statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* not installed here */ }
  }
  throw new AntigravityError("Antigravity CLI not found. Install agy and run agy login.");
}

export function cliEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: searchPath().join(delimiter) };
  // Native auth and connectors belong to agy's profile. Do not pass Pi's
  // provider keys, MCP descriptors, NODE_OPTIONS or an arbitrary parent env.
  for (const name of ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH",
    "SystemRoot", "WINDIR", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ComSpec", "PATHEXT",
    "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}
