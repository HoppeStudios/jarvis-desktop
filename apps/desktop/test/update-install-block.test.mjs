import assert from "node:assert/strict";
import test from "node:test";
import {
  APP_UPDATE_ALLOW_ENV,
  isAppUpdateInstallBlocked,
  resolveUpdateModeWithInstallPolicy,
} from "../electron/main/update-policy.ts";

test("the install block is on unless the escape hatch says exactly 1", () => {
  assert.equal(APP_UPDATE_ALLOW_ENV, "PI_DESKTOP_ALLOW_APP_UPDATE");
  assert.equal(isAppUpdateInstallBlocked({}), true);
  assert.equal(isAppUpdateInstallBlocked({ PI_DESKTOP_ALLOW_APP_UPDATE: "" }), true);
  assert.equal(isAppUpdateInstallBlocked({ PI_DESKTOP_ALLOW_APP_UPDATE: "0" }), true);
  assert.equal(isAppUpdateInstallBlocked({ PI_DESKTOP_ALLOW_APP_UPDATE: "true" }), true);
  assert.equal(isAppUpdateInstallBlocked({ PI_DESKTOP_ALLOW_APP_UPDATE: "1" }), false);
});

test("the policy downgrades in-app to manual without hiding newer versions", () => {
  const env = {};
  const blocked = resolveUpdateModeWithInstallPolicy("win32", true, env);
  const unblocked = resolveUpdateModeWithInstallPolicy("win32", true, env, undefined, undefined, false);
  // Unblocked Windows defaults to automatic delivery for an installed build.
  assert.equal(unblocked, "in-app");
  // Blocked keeps reporting through `manual`: the feed still checks.
  assert.equal(blocked, "manual");
  // Explicit manual stays manual; dev builds stay disabled either way.
  assert.equal(
    resolveUpdateModeWithInstallPolicy("win32", true, env, undefined, "manual", true),
    "manual",
  );
  assert.equal(
    resolveUpdateModeWithInstallPolicy("win32", false, env, undefined, "automatic", true),
    "disabled",
  );
});

test("the updater refuses every bundle-replacing path while blocked", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../electron/main/updater.ts", import.meta.url), "utf8");
  assert.match(source, /isAppUpdateInstallBlocked/);
  assert.match(source, /resolveUpdateModeWithInstallPolicy/);
  assert.match(
    source,
    /application updates cannot be downloaded in this deployment/,
    "download() is guarded",
  );
  assert.match(
    source,
    /application updates cannot be installed in this deployment/,
    "install() is guarded",
  );
  // The block is reported to the renderer, not hidden.
  assert.match(source, /installBlocked: this\.installBlocked/);
});

test("the settings card never offers restart or download while blocked", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    new URL("../src/features/settings/agent-sections.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /installBlocked === true/);
  assert.match(source, /if \(!installBlocked && update\?\.status === "downloaded"\)/);
  assert.match(
    source,
    /else if \(!installBlocked && update\?\.status === "available" && update\.mode === "in-app"\)/,
  );
  // The manual branch survives the block so "View release" keeps working.
  assert.match(source, /update\?\.status === "available" && update\.mode === "manual"/);
  assert.match(source, /t\("updates\.installBlockedHint"\)/);
});

test("the version chip tooltip explains the block next to the available version", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    new URL("../src/components/SidebarNavigation.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /update\?\.installBlocked === true/);
  assert.match(source, /t\("updates\.installBlockedHint"\)/);
});

test("every locale ships the install-blocked hint", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const localesRoot = new URL("../../../packages/i18n/src/locales/", import.meta.url);
  const locales = (await readdir(localesRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.ok(locales.length >= 9, "all locale catalogs present");
  for (const locale of locales) {
    const source = await readFile(new URL(`${locale}/index.ts`, localesRoot), "utf8");
    assert.match(source, /installBlockedHint/, `${locale} has installBlockedHint`);
  }
});