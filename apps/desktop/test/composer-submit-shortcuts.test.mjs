import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { composerSteeringShortcut } from "../src/features/chat/composer/submit-shortcuts.ts";

const active = { runActive: true, steeringAllowed: true, enterToSend: true };

test("only an explicit opt-in swaps the steering shortcut during an active reply", () => {
  assert.equal(composerSteeringShortcut(active), "Alt+Enter");
  for (const enterToSteer of [false, null, "true", 1]) {
    assert.equal(composerSteeringShortcut({ ...active, enterToSteer }), "Alt+Enter");
  }
  assert.equal(composerSteeringShortcut({ ...active, enterToSteer: true }), "Enter");
});

test("idle, unavailable steering, and Enter-to-send off keep their existing behavior", () => {
  for (const enterToSteer of [false, true]) {
    const options = { ...active, enterToSteer };
    assert.equal(composerSteeringShortcut({ ...options, runActive: false }), null);
    assert.equal(composerSteeringShortcut({ ...options, steeringAllowed: false }), null);
    assert.equal(composerSteeringShortcut({ ...options, enterToSend: false }), "Alt+Enter");
  }
});

test("the steering preference survives a settings round trip independently of Enter-to-send", async (t) => {
  register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
  const renderer = await import("../src/lib/api.ts");
  const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
  const main = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: {} });
  const previous = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  for (const enterToSteer of [true, false]) {
    const settings = { defaultMode: "agent", theme: "light", enterToSend: false, enterToSteer };
    const stored = main.validateSettingsWrite(renderer.validateSettingsWrite(settings));
    const read = renderer.normalizeSettings(main.normalizeSettings(structuredClone(stored)));
    assert.equal(read.enterToSteer, enterToSteer);
    assert.equal(read.enterToSend, false);
  }
});
