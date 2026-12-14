import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  HOPPE_STUDIOS_ORG,
  classifyRepositoryStatus,
  repositoryCloneUrl,
  repositoryLocalPath,
  repositoryWebUrl,
} = await import("@pi-desktop/shared");
const { SIDEBAR_MODULES } = await import("../../../packages/shared/src/sidebar-modules.ts");
const { buildRepositoryPrompt } = await import("../src/features/repositories/prompts.ts");

/**
 * The Repositories page lists the first-party organization: its status vocabulary
 * drives the badge on every card, and the same vocabulary reaches the renderer
 * through the shared module, the sidebar module registry and the settings write
 * validator.
 */

const entry = (extra = {}) => ({
  name: "pi-desktop",
  fullName: `${HOPPE_STUDIOS_ORG}/pi-desktop`,
  url: repositoryWebUrl(HOPPE_STUDIOS_ORG, "pi-desktop"),
  cloneUrl: repositoryCloneUrl(HOPPE_STUDIOS_ORG, "pi-desktop"),
  description: "The desktop app.",
  defaultBranch: "main",
  version: "8e3c862",
  remoteHead: "8e3c862ca",
  remoteDate: "2026-06-01T00:00:00Z",
  localPath: "C:\\repos\\pi-desktop",
  localHead: "8e3c862ca",
  status: "current",
  ...extra,
});

test("organization urls and checkout paths are derived from the org and name", () => {
  assert.equal(repositoryWebUrl("HoppeStudios", "hoppe-repo-sync"),
    "https://github.com/HoppeStudios/hoppe-repo-sync");
  assert.equal(repositoryCloneUrl("HoppeStudios", "hoppe-repo-sync"),
    "https://github.com/HoppeStudios/hoppe-repo-sync.git");
  // A trailing separator is never doubled.
  assert.equal(repositoryLocalPath("C:\\repos\\", "pc-control-windows"),
    "C:\\repos\\pc-control-windows");
  assert.equal(repositoryLocalPath("C:/repos", "pc-control-windows"),
    "C:/repos\\pc-control-windows");
});

test("status classification puts the root and the archive ahead of everything", () => {
  const base = { hasRoot: true, archived: false, localPathFound: true, localHead: "a", remoteHead: "a" };
  assert.equal(classifyRepositoryStatus(base), "current");
  assert.equal(classifyRepositoryStatus({ ...base, localHead: "b" }), "outdated");
  assert.equal(classifyRepositoryStatus({ ...base, localPathFound: false }), "missing");
  assert.equal(classifyRepositoryStatus({ ...base, localHead: null }), "unknown");
  // Nothing can be compared without a remote head or a configured root.
  assert.equal(classifyRepositoryStatus({ ...base, remoteHead: "" }), "unknown");
  assert.equal(classifyRepositoryStatus({ ...base, hasRoot: false }), "unknown");
  // An archived repository is excluded even where a checkout exists.
  assert.equal(classifyRepositoryStatus({ ...base, archived: true }), "excluded");
});

test("the update and install prompts name the repository and its checkout", () => {
  const seen = [];
  const t = (key, values) => {
    seen.push([key, values]);
    return `${key}:${JSON.stringify(values)}`;
  };
  const update = buildRepositoryPrompt(t, entry(), "C:\\repos", "update");
  assert.equal(seen[0][0], "repositories.updatePrompt");
  assert.equal(seen[0][1].fullName, "HoppeStudios/pi-desktop");
  assert.equal(seen[0][1].path, "C:\\repos\\pi-desktop");
  assert.equal(seen[0][1].branch, "main");
  assert.ok(update.includes("repositories.updatePrompt"));

  seen.length = 0;
  // Without a scanner finding the prompt still points at the expected folder.
  buildRepositoryPrompt(t, entry({ localPath: null }), "C:\\repos", "install");
  assert.equal(seen[0][0], "repositories.installPrompt");
  assert.equal(seen[0][1].url, "https://github.com/HoppeStudios/pi-desktop.git");
  assert.equal(seen[0][1].path, "C:\\repos\\pi-desktop");
  // With no root at all there is no path to promise.
  buildRepositoryPrompt(t, entry({ localPath: null }), null, "install");
  assert.equal(seen[1][1].path, "");
});

test("repositories is a hideable sidebar module", () => {
  assert.ok(SIDEBAR_MODULES.some((module) => module.id === "repositories"));
});