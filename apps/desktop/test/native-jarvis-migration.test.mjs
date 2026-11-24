import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../../integrations/jarvis/", import.meta.url));
const fixtureScript = join(source, "native/test-migration.ps1");
const skip = process.platform !== "win32" ? "Windows migration fixtures" : !process.env.PI_SCRATCH_DIR ? "PI_SCRATCH_DIR required" : false;
for (const scenario of ["pre-marker-retry", "reparse-refused", "unowned-temp", "registration-conflict", "generation-changed", "retirement-retry", "legacy-refused", "plan-outside-scratch", "process-owned-adapter", "process-unknown", "process-wrong-parent", "process-wrong-script", "process-duplicate-host", "process-phone-worker", "inspect", "busy-desktop", "busy-host", "busy-legacy", "unknown", "registration-changed", "local-edit", "source-edit", "settings-changed", "binary-changed", "null-source-hash", "scan-failed", "marker-collision", "health-failed", "confirm-after-failure", "staging-retry", "late-edit", "foreign-parent", "success-paused", "success-listening"]) {
  test(`Native migration: ${scenario}`, { skip, timeout: 30000 }, () => {
    const fixture = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "native-migration-"));
    try {
      const result = spawnSync(process.env.PI_JARVIS_PWSH || "pwsh", ["-NoProfile", "-NonInteractive", "-File", fixtureScript, "-Case", scenario, "-Fixture", fixture, "-Source", source], { encoding: "utf8", windowsHide: true, timeout: 25000 });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(JSON.parse(result.stdout.trim()).passed, true);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  });
}
