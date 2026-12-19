import { execFile } from "node:child_process";
import { antigravityExecutable, cliEnvironment } from "@pi-desktop/agent-runtime/antigravity-cli";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ModelBinding } from "@pi-desktop/shared";

const run = promisify(execFile);

/** No shell, project settings, terminal output or credentials cross IPC. */
async function read(args: string[]) {
  const file = antigravityExecutable();
  try {
    const { stdout } = await run(file, args, {
      env: cliEnvironment(),
      cwd: homedir(), encoding: "utf8", timeout: 15_000, maxBuffer: 512 * 1024, windowsHide: true,
    });
    return stdout;
  } catch {
    throw new Error("Antigravity is unavailable. Check agy login and try again.");
  }
}

export function parseModels(output: string): ModelBinding[] {
  const models = new Map<string, ModelBinding>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9._:/-]{0,127})\t+([^\x00-\x1f]{1,120})$/i.exec(line.trim());
    if (!match) continue;
    const [, id, alias] = match;
    // Effort is part of the CLI model ID. Never send a second override.
    models.set(id, {
      id, alias, contextWindow: 0, maxTokens: 0, thinkingLevels: [], defaultThinkingLevel: null,
      supportsImages: false, supportsDocuments: false,
    });
  }
  if (!models.size) throw new Error("No Antigravity models available. Check agy login.");
  return [...models.values()];
}

export async function antigravityModels() {
  return parseModels(await read(["models"]));
}

export async function antigravityUsage(): Promise<unknown> {
  return JSON.parse(await read(["usage", "--json"]));
}

export async function antigravityCatalog() {
  const [models, servers] = await Promise.all([
    antigravityModels(), read(["mcp", "list"]).catch(() => null),
  ]);
  return { models, connectors: servers === null ? null : enabledConnectors(servers) };
}

/** Only surface server names, never command lines, environment or URLs. */
export function enabledConnectors(servers: string) {
  return servers.split(/\r?\n/).flatMap(line => {
    const name = /^\s*([\w.-]{1,80})\s+\S+\s+enabled(?:\s|$)/i.exec(line)?.[1];
    return name ? [name] : [];
  });
}
