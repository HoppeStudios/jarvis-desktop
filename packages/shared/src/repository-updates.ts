/**
 * First-party HoppeStudios repository-updates integration: the vocabulary shared
 * by the Electron Main scanner, the renderer page and the settings write
 * validator, so all three agree on one module id, one status set and one wire
 * shape.
 */

/** The GitHub organization whose repositories this page lists. */
export const HOPPE_STUDIOS_ORG = "HoppeStudios";


export { GITHUB_TOKEN_SECRET_REF } from "./secret-refs.js";


/** The sidebar page id and the hideable module id of the Repositories page. */
export const REPOSITORY_PAGE_ID = "repositories";
export const REPOSITORY_SIDEBAR_MODULE = "repositories";

/**
 * How current a repository is on this machine.
 *
 * - `current` — the local checkout head equals the remote default-branch head.
 * - `outdated` — a local checkout exists but its head differs.
 * - `missing` — no local checkout under the configured root.
 * - `unknown` — the root is unset, or the local head could not be read.
 * - `excluded` — the repository is archived on GitHub.
 */
export type RepositoryUpdateStatus =
  | "current"
  | "outdated"
  | "missing"
  | "unknown"
  | "excluded";

/** One repository as the page renders it. */
export interface RepositoryUpdateEntry {
  name: string;
  fullName: string;
  url: string;
  cloneUrl: string;
  description: string;
  defaultBranch: string;
  version: string;
  remoteHead: string;
  remoteDate: string;
  localPath: string | null;
  localHead: string | null;
  status: RepositoryUpdateStatus;
}

/** The whole page state, broadcast to the renderer after every change. */
export interface RepositoryUpdatesState {
  org: string;
  root: string | null;
  tokenConfigured: boolean;
  checkedAt: number | null;
  loading: boolean;
  error: string | null;
  entries: RepositoryUpdateEntry[];
}

/** Result of asking GitHub whether a candidate token is accepted. */
export interface RepositoryTokenCheck {
  /** False only when GitHub answered with an authentication failure. */
  ok: boolean;
  /** False when the check never reached GitHub, so nothing was proven. */
  checked: boolean;
}

/** The shape one GitHub repository entry has on the wire. */
export interface RepositoryRemoteInfo {
  name: string;
  description: string;
  defaultBranch: string;
  archived: boolean;
}

/** The default-branch head commit as the GitHub API reports it. */
export interface RepositoryRemoteHead {
  sha: string;
  date: string;
}

/** Builds the browser URL of a repository in the organization. */
export function repositoryWebUrl(org: string, name: string): string {
  return `https://github.com/${org}/${name}`;
}

/** Builds the clone URL of a repository in the organization. */
export function repositoryCloneUrl(org: string, name: string): string {
  return `${repositoryWebUrl(org, name)}.git`;
}

/** The folder a repository is expected to occupy under the configured root. */
export function repositoryLocalPath(root: string, name: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  return `${trimmed}\\${name}`;
}

/**
 * Classifies one repository from what the scanner managed to read. A missing
 * root dominates everything: without it no local comparison is possible.
 */
export function classifyRepositoryStatus(input: {
  hasRoot: boolean;
  archived: boolean;
  localPathFound: boolean;
  localHead: string | null;
  remoteHead: string;
}): RepositoryUpdateStatus {
  if (input.archived) return "excluded";
  if (!input.hasRoot) return "unknown";
  if (!input.localPathFound) return "missing";
  if (input.localHead === null) return "unknown";
  // A head that could not be read cannot be compared, so the entry stays unknown.
  if (!input.remoteHead) return "unknown";
  return input.localHead === input.remoteHead ? "current" : "outdated";
}