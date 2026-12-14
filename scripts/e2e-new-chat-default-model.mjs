#!/usr/bin/env node
/** Real React/Electron interaction regression for the new-chat default setting. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-new-chat-default-model-"));
try {
  await build({
    entryPoints: [join(root, "scripts/e2e/new-chat-default-model.tsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    alias: {
      "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
    },
    nodePaths: [join(root, "apps/desktop/node_modules")],
    plugins: [{
      name: "new-chat-default-model-store",
      setup(buildApi) {
        buildApi.onResolve({ filter: /stores\/app-store$/ }, (args) =>
          args.path.endsWith("stores/app-store")
            ? { path: join(root, "scripts/e2e/fixtures/composer-model-selection-store.ts") }
            : undefined,
        );
      },
    }],
  });

  await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><title>Default model test</title><body><script src="renderer.js"></script>');
  await writeFile(
    join(temp, "main.cjs"),
    `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    const result = await window.webContents.executeJavaScript("globalThis.newChatDefaultModelProbe()");
    console.log("NEW_CHAT_DEFAULT_MODEL " + JSON.stringify(result));
    app.quit();
  } catch (error) {
    console.error("NEW_CHAT_DEFAULT_MODEL_ERROR " + String(error?.stack || error));
    app.exit(1);
  }
});
`,
  );

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [join(temp, "main.cjs")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output += data; });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
  }

  const line = output.split(/\r?\n/).find((item) => item.startsWith("NEW_CHAT_DEFAULT_MODEL "));
  assert(line, `renderer returned no result (exit=${code}): ${output.slice(-3000)}`);
  assert.equal(code, 0, output.slice(-3000));
  const result = JSON.parse(line.slice("NEW_CHAT_DEFAULT_MODEL ".length));
  assert.equal(result.ok, true);
  console.log("PASS new-chat default model UI: " + JSON.stringify(result));
} finally {
  await rm(temp, { recursive: true, force: true });
}
