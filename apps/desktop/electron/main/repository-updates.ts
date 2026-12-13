/**
 * HoppeStudios repository-updates scanner.
 *
 * Lives in the main process for two reasons: the renderer's CSP only allows
 * localhost connections, and reading a local checkout needs the filesystem and
 * `git`. Everything is injectable so the classification path stays testable
 * without Electron or the network.
 */

import { net } from "electron";
import { resolve } from "node:path";
import {
  GITHUB_TOKEN_SECRET_REF,
  HOPPE_STUDIOS_ORG,
  IPC,
  classifyRepositoryStatus,
  repositoryCloneUrl,
  repositoryLocalPath,
  repositoryWebUrl,
  type RepositoryRemoteHead,
  type RepositoryRemoteInfo,
  type RepositoryTokenCheck,
  type RepositoryUpdateEntry,
  type RepositoryUpdatesState,
} from "@pi-desktop/shared";
import { runGitCapture, type GitCaptureRunResult } from "./git-clone";
import type { Logger } from "./logger";

const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 10_000;
/** Local `git` queries are cheap; a hung index must not stall the whole scan. */
const LOCAL_GIT_TIMEOUT_MS = 10_000;
/** Parallel GitHub requests, so a large organization stays inside the deadline. */
const REMOTE_CONCURRENCY = 4;
/** Poll cadence while the app runs; the user drives every refresh that matters. */
const REFRESH_INTERVAL_MS = 30 * 60 * 1000;

/**
 * The app logger's `app` sink, taken structurally so the controller stays
 * testable without the whole logger and the production wiring stays exact.
 */
export type RepositoryUpdatesLogger = Pick<Logger, "app">;

export type RepositoryUpdatesOptions = {
  logger?: RepositoryUpdatesLogger;
  send: (channel: string, payload: unknown) => void;
  /** Host RPC call, e.g. `settings.get` or `secrets.getForRuntime`. */
  call: <T>(method: string, params?: unknown) => Promise<T>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  runGit?: (cwd: string, args: string[]) => Promise<GitCaptureRunResult>;
  /** Overrides for tests; production keeps the half-hour poll. */
  refreshIntervalMs?: number;
};

type GitHubRepoPayload = {
  name?: unknown;
  description?: unknown;
  default_branch?: unknown;
  archived?: unknown;
};

/** Trims a GitHub string field to something safe to render. */
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Short form of a commit SHA, the version chip this page shows. */
function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * Turns one remote repo plus whatever the local scan read into a rendered
 * entry. Pure, so the classification table can be tested without IO.
 */
export function toRepositoryEntry(input: {
  root: string | null;
  info: RepositoryRemoteInfo;
  head: RepositoryRemoteHead | null;
  localPath: string | null;
  localHead: string | null;
}): RepositoryUpdateEntry {
  const remoteHead = input.head?.sha ?? "";
  return {
    name: input.info.name,
    fullName: `${HOPPE_STUDIOS_ORG}/${input.info.name}`,
    url: repositoryWebUrl(HOPPE_STUDIOS_ORG, input.info.name),
    cloneUrl: repositoryCloneUrl(HOPPE_STUDIOS_ORG, input.info.name),
    description: input.info.description,
    defaultBranch: input.info.defaultBranch,
    version: remoteHead ? shortSha(remoteHead) : "",
    remoteHead,
    remoteDate: input.head?.date ?? "",
    localPath: input.localPath,
    localHead: input.localHead,
    status: classifyRepositoryStatus({
      hasRoot: Boolean(input.root),
      archived: input.info.archived,
      localPathFound: Boolean(input.localPath),
      localHead: input.localHead,
      remoteHead,
    }),
  };
}

export class RepositoryUpdatesController {
  private readonly send: (channel: string, payload: unknown) => void;
  private readonly call: <T>(method: string, params?: unknown) => Promise<T>;
  private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  private readonly runGit: (cwd: string, args: string[]) => Promise<GitCaptureRunResult>;
  private readonly logger?: RepositoryUpdatesLogger;
  private readonly refreshIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<RepositoryUpdatesState> | null = null;
  private state: RepositoryUpdatesState = {
    org: HOPPE_STUDIOS_ORG,
    root: null,
    tokenConfigured: false,
    checkedAt: null,
    loading: false,
    error: null,
    entries: [],
  };

  constructor(options: RepositoryUpdatesOptions) {
    this.send = options.send;
    this.call = options.call;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => net.fetch(url, init));
    this.runGit = options.runGit ?? ((cwd, args) => runGitCapture(cwd, args, LOCAL_GIT_TIMEOUT_MS));
    this.refreshIntervalMs = options.refreshIntervalMs ?? REFRESH_INTERVAL_MS;
  }

  /** The last state this process produced, so a late subscriber gets an answer. */
  getState(): RepositoryUpdatesState {
    return this.state;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.refresh().catch(() => undefined);
    }, this.refreshIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * One scan at a time. A second caller joins the running one instead of
   * starting a competing burst of GitHub requests.
   */
  refresh(): Promise<RepositoryUpdatesState> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.scan()
      .then((state) => {
        this.state = state;
        this.emit(state);
        return state;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger?.app("repositories", "warn", "scan failed", { data: { message } });
        const failed: RepositoryUpdatesState = {
          ...this.state,
          loading: false,
          checkedAt: Date.now(),
          error: message,
        };
        this.state = failed;
        this.emit(failed);
        return failed;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /**
   * Ask GitHub whether a candidate token is accepted. Only an authentication
   * failure counts as a rejection: an unreachable network proves nothing and
   * must not block storing a token that may be perfectly good.
   */
  async checkToken(value: string): Promise<RepositoryTokenCheck> {
    const token = text(value);
    if (!token) return { ok: false, checked: false };
    try {
      const response = await this.fetchImpl(`${GITHUB_API}/user`, {
        headers: this.headers(token),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return { ok: response.ok, checked: true };
    } catch {
      return { ok: true, checked: false };
    }
  }

  private emit(state: RepositoryUpdatesState): void {
    this.send(IPC.event.repositoryUpdatesState, state);
  }

  private async scan(): Promise<RepositoryUpdatesState> {
    this.state = { ...this.state, loading: true, error: null };
    this.emit(this.state);
    const root = await this.readRoot();
    const tokenConfigured = await this
      .call<{ has?: boolean }>("secrets.has", { secretRef: GITHUB_TOKEN_SECRET_REF })
      .then((result) => result?.has === true)
      .catch(() => false);
    const token = tokenConfigured ? await this.readToken().catch(() => null) : null;
    const infos = await this.listRepositories(token);
    const heads = await this.mapConcurrent(infos, (info) => this.readRemoteHead(info.name, token));
    const localPaths = infos.map((info) => (root ? repositoryLocalPath(root, info.name) : null));
    const localHeads = await this.mapConcurrent(localPaths, (path) =>
      path ? this.readLocalHead(path) : Promise.resolve(null),
    );
    const entries = infos.map((info, index) =>
      toRepositoryEntry({
        root,
        info,
        head: heads[index] ?? null,
        localPath: localPaths[index] ?? null,
        localHead: localHeads[index] ?? null,
      }),
    );
    return {
      org: HOPPE_STUDIOS_ORG,
      root,
      tokenConfigured,
      checkedAt: Date.now(),
      loading: false,
      error: null,
      entries,
    };
  }

  private async readRoot(): Promise<string | null> {
    try {
      const settings = await this.call<{ repositoryUpdatesRoot?: unknown }>("settings.get");
      const raw = text(settings?.repositoryUpdatesRoot);
      return raw ? resolve(raw) : null;
    } catch {
      return null;
    }
  }

  private async readToken(): Promise<string | null> {
    const result = await this.call<{ value?: unknown }>("secrets.getForRuntime", {
      secretRef: GITHUB_TOKEN_SECRET_REF,
    });
    const value = text(result?.value);
    return value || null;
  }

  private headers(token: string | null): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "pi-desktop",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  private async listRepositories(token: string | null): Promise<RepositoryRemoteInfo[]> {
    const url = `${GITHUB_API}/orgs/${HOPPE_STUDIOS_ORG}/repos?per_page=100&type=public`;
    const response = await this.fetchImpl(url, {
      headers: this.headers(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`GitHub responded ${response.status}`);
    const payload = (await response.json()) as unknown;
    if (!Array.isArray(payload)) throw new Error("GitHub returned an unexpected payload");
    return payload
      .map((item): RepositoryRemoteInfo | null => {
        if (!item || typeof item !== "object") return null;
        const repo = item as GitHubRepoPayload;
        const name = text(repo.name);
        if (!name) return null;
        return {
          name,
          description: text(repo.description),
          defaultBranch: text(repo.default_branch) || "main",
          archived: repo.archived === true,
        };
      })
      .filter((item): item is RepositoryRemoteInfo => item !== null)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  private async readRemoteHead(
    name: string,
    token: string | null,
  ): Promise<RepositoryRemoteHead | null> {
    const url = `${GITHUB_API}/repos/${HOPPE_STUDIOS_ORG}/${name}/commits?per_page=1`;
    try {
      const response = await this.fetchImpl(url, {
        headers: this.headers(token),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as unknown;
      if (!Array.isArray(payload) || payload.length === 0) return null;
      const commit = payload[0] as { sha?: unknown; commit?: { author?: { date?: unknown } } };
      const sha = text(commit?.sha);
      if (!sha) return null;
      return { sha, date: text(commit?.commit?.author?.date) };
    } catch {
      // A single unreachable repository must not blank the whole page.
      return null;
    }
  }

  /** The local HEAD, or `null` when the checkout is absent or unreadable. */
  private async readLocalHead(path: string): Promise<string | null> {
    try {
      const result = await this.runGit(path, ["rev-parse", "HEAD"]);
      if (result.code !== 0) return null;
      const sha = result.stdout.split("\n")[0]?.trim() ?? "";
      return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }

  private async mapConcurrent<T, R>(
    items: T[],
    worker: (item: T, index: number) => Promise<R>,
  ): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const lanes = Array.from({ length: Math.min(REMOTE_CONCURRENCY, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index], index);
      }
    });
    await Promise.all(lanes);
    return results;
  }
}