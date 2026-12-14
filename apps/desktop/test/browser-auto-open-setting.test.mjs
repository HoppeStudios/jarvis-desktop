import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const renderer = await import("../src/lib/api.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const main = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: {} });

const here = dirname(fileURLToPath(import.meta.url));
const runtimeSource = readFileSync(join(here, "../src/features/app/useAppShellRuntime.tsx"), "utf8");
const sliceSource = readFileSync(join(here, "../src/stores/slices/work-panel-slice.ts"), "utf8");
const agentBehaviorSource = readFileSync(
  join(here, "../src/features/settings/pages/AgentBehaviorSettings.tsx"),
  "utf8",
);
const sharedSettingsSource = readFileSync(
  join(here, "../../../packages/shared/src/types/settings.ts"),
  "utf8",
);
const localeDirectories = [
  "de",
  "en",
  "es",
  "fr",
  "ko",
  "pt-BR",
  "tr",
  "zh-CN",
  "zh-TW",
];

function withWindow(run) {
  const previous = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    return run();
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
}

test("browser auto-open is off unless the user turns it on, at both settings boundaries", () => {
  withWindow(() => {
    // Absent means off in stored settings, in a fresh write and when only a
    // truthy-but-not-boolean value is persisted.
    for (const stored of [
      {},
      { browserAutoOpenInSidebar: true },
      { browserAutoOpenInSidebar: false },
      { browserAutoOpenInSidebar: "yes" },
      { browserAutoOpenInSidebar: 1 },
    ]) {
      const expected = stored.browserAutoOpenInSidebar === true;
      for (const normalize of [renderer.normalizeSettings, main.normalizeSettings]) {
        const normalized = normalize(stored);
        assert.equal(normalized.browserAutoOpenInSidebar, expected);
        // The flag survives its own round trip through both validators.
        assert.equal(
          renderer.validateSettingsWrite(renderer.validateSettingsWrite(normalized))
            .browserAutoOpenInSidebar,
          expected,
        );
      }
    }
  });
});

test("a non-boolean browser auto-open value is rejected at both settings boundaries", () => {
  withWindow(() => {
    for (const validate of [renderer.validateSettingsWrite, main.validateSettingsWrite]) {
      for (const bad of ["true", null, 1, 0]) {
        assert.throws(() => validate({ browserAutoOpenInSidebar: bad }), /browserAutoOpenInSidebar/);
      }
    }
    // A boolean still passes, and an absent key is simply left alone.
    for (const validate of [renderer.validateSettingsWrite, main.validateSettingsWrite]) {
      assert.equal(validate({ browserAutoOpenInSidebar: false }).browserAutoOpenInSidebar, false);
      assert.equal(
        Object.prototype.hasOwnProperty.call(validate({}), "browserAutoOpenInSidebar"),
        false,
      );
    }
  });
});

test("the setting is a typed, documented shared-settings field defaulting to off", () => {
  assert.match(sharedSettingsSource, /browserAutoOpenInSidebar\?: boolean;/);
  // The docblock has to state the shipped default, not just describe the field.
  assert.match(sharedSettingsSource, /Absent means off/);
});

test("agent previews only reveal the browser pane when the setting is on", () => {
  // The gate reads the setting strictly and passes the intent into the store.
  assert.match(runtimeSource, /const autoReveal = state\.settings\?\.browserAutoOpenInSidebar === true;/);
  assert.match(runtimeSource, /if \(!autoReveal && event\.revealOnly\) return;/);
  assert.equal(
    runtimeSource.match(/\{ autoReveal \}/g)?.length,
    2,
    "both the reveal and the open event must carry the autoReveal intent",
  );
  // The background tab is still recorded when the pane stays closed.
  assert.match(runtimeSource, /useAppStore\.getState\(\)\.updateBrowserWorkPanelTab\(event\)/);
});

test("a suppressed auto-open keeps the tab without stealing the pane", () => {
  assert.match(sliceSource, /openWorkPanelTabForSession: \(sessionId, tab, options\) => \{/);
  assert.match(sliceSource, /const autoReveal = options\?\.autoReveal !== false;/);
  // Closed pane stays closed and the file request is not replayed on it.
  assert.match(sliceSource, /open: autoReveal \? true : context\.open/);
  assert.match(sliceSource, /workPanelOpen: autoReveal \? true : state\.workPanelOpen/);
  assert.match(sliceSource, /\.\.\.\(autoReveal \? \{ workPanelFileRequest: fileRequest \} : \{\}\)/);
  // The user's chosen tab stays active, and a visible session still sees the tab.
  assert.match(sliceSource, /const activeTabId = autoReveal/);
  assert.match(sliceSource, /workPanelTabs: next\.tabs/);
  // Turning the setting on keeps the previous always-open behavior.
  assert.doesNotMatch(sliceSource, /openWorkPanelTabForSession: \(sessionId, tab\) => \{/);
});

test("Agent behavior exposes the switch in the execution card", () => {
  assert.match(agentBehaviorSource, /t\("settings\.browserAutoOpenInSidebar"\)/);
  assert.match(agentBehaviorSource, /t\("settings\.browserAutoOpenInSidebarDesc"\)/);
  assert.match(agentBehaviorSource, /checked=\{settings\.browserAutoOpenInSidebar === true\}/);
  assert.match(
    agentBehaviorSource,
    /onChange=\{\(\) => void saveSettings\(\{ browserAutoOpenInSidebar: settings\.browserAutoOpenInSidebar !== true \}\)\}/,
  );
});

test("every locale ships the browser auto-open strings", () => {
  for (const locale of localeDirectories) {
    const source = readFileSync(join(here, "../../../packages/i18n/src/locales", locale, "index.ts"), "utf8");
    assert.match(source, /browserAutoOpenInSidebar:/, `${locale} is missing the browser auto-open title`);
    assert.match(
      source,
      /browserAutoOpenInSidebarDesc:/,
      `${locale} is missing the browser auto-open description`,
    );
  }
});