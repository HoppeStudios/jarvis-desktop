import assert from "node:assert/strict";
import test from "node:test";
import { antigravitySelection } from "@pi-desktop/shared";
import { enabledConnectors, parseModels } from "../electron/main/antigravity.ts";
import { antigravityLimit, claudeLimit, codexLimit } from "../electron/main/subscription-limit.ts";
import { subscriptionReader } from "../electron/main/subscription-service.ts";

const bucket = (window, remaining_fraction) => ({ window, remaining_fraction });
const usage = (...groups) => ({ command: { data: { groups } } });

test("Antigravity selects the model pool before the window, including 0 and 100", () => {
  const data = usage(
    { name: "Gemini Models", description: "Models: Gemini Neon, Orchestrator (Carbon)",
      buckets: [bucket("weekly", 0.9), bucket("5h", 0)] },
    { name: "Claude and GPT models", buckets: [bucket("weekly", 0.4), bucket("5h", 1)] },
  );
  assert.deepEqual(antigravityLimit(data, "gemini-4-neon-high", "Gemini Neon (High)"), {
    remaining: 0, window: "5h",
    windows: [{ remaining: 0, window: "5h" }, { remaining: 90, window: "weekly" }],
  });
  assert.equal(antigravityLimit(data, "opaque", "Orchestrator (Carbon)").remaining, 0);
  assert.equal(antigravityLimit(data, "claude-opus-5-5-medium").remaining, 100);
  assert.equal(antigravityLimit(data, "unknown"), null);
  assert.deepEqual(antigravityLimit(usage({ name: "Overall", buckets: [bucket("weekly", 0.436)] }), "m"),
    { remaining: 44, window: "weekly", windows: [{ remaining: 44, window: "weekly" }] });
  assert.equal(antigravityLimit(usage({ name: "Overall", buckets: [bucket("5h", 2)] }), "m"), null);
});

test("OAuth quotas use the selected model and short window, not used percentage", () => {
  const weekly = { used_percent: 66, limit_window_seconds: 604800 };
  const short = { used_percent: 100, limit_window_seconds: 18000, reset_at: 1700000000 };
  const data = { rate_limit: { primary_window: weekly, secondary_window: short },
    additional_rate_limits: [{ limit_name: "GPT-Spark", rate_limit: { primary_window: weekly } }] };
  const first = { remaining: 0, window: "5h", resetAt: 1700000000000 };
  assert.deepEqual(codexLimit(data, "gpt"), {
    ...first, windows: [first, { remaining: 34, window: "weekly" }],
  });
  assert.deepEqual(codexLimit(data, "gpt-spark").windows, [{ remaining: 34, window: "weekly" }]);
  const claude = { seven_day: { utilization: 60 }, seven_day_opus: { utilization: 77 } };
  assert.equal(claudeLimit(claude, "claude-opus-5").remaining, 23);
  assert.equal(claudeLimit({ ...claude, five_hour: { utilization: 0 } }, "claude-opus-5").remaining, 100);
  assert.equal(claudeLimit(null, "unknown"), null);
  assert.equal(codexLimit({}, "unknown"), null);
});

test("Antigravity strips untrusted labels and metadata, skips malformed buckets and preserves valid resets", () => {
  const reset = "2026-03-01T10:00:00Z";
  const data = usage({ name: "Overall", buckets: [
    bucket("5h", NaN), bucket("5h", -0.5), bucket("5h", "1"),
    { ...bucket("weekly", 1), reset_time: reset, account: "private" },
    { ...bucket("private", 0.1), reset_time: "invalid" },
  ] });
  const weekly = { remaining: 100, window: "weekly", resetAt: Date.parse(reset) };
  assert.deepEqual(antigravityLimit(data, "m"), {
    ...weekly, windows: [weekly, { remaining: 10, window: "" }],
  });
  assert.equal(antigravityLimit(usage(
    { name: "Claude", buckets: [bucket("5h", 1)] },
    { name: "Claude pro", buckets: [bucket("5h", 0)] },
  ), "claude-opus"), null);
});

test("Codex filters invalid windows before selecting and keeps both windows of the exact model only", () => {
  const data = {
    rate_limit: {
      primary_window: { used_percent: 101, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: Infinity },
    },
    additional_rate_limits: [{ metered_feature: "GPT-Spark", rate_limit: {
      primary_window: { used_percent: 22, limit_window_seconds: 604800, reset_at: 1700000000 },
      secondary_window: { used_percent: 45, limit_window_seconds: 18000, reset_at: -1 },
    } }],
  };
  assert.deepEqual(codexLimit(data, "gpt").windows, [{ remaining: 100, window: "weekly" }]);
  assert.deepEqual(codexLimit(data, "gpt-spark").windows, [
    { remaining: 55, window: "5h" },
    { remaining: 78, window: "weekly", resetAt: 1700000000000 },
  ]);
});

test("Claude shows shared and selected-family windows without leaking the other family", () => {
  const reset = "2026-03-02T09:15:00+01:00";
  const data = {
    five_hour: { utilization: 100, resets_at: reset },
    seven_day: { utilization: 0 },
    seven_day_sonnet: { utilization: 52.3, resets_at: reset },
    seven_day_opus: { utilization: 90 },
  };
  const five = { remaining: 0, window: "5h", resetAt: Date.parse(reset) };
  const weekly = { remaining: 100, window: "weekly" };
  assert.deepEqual(claudeLimit(data, "claude-sonnet-5"), {
    ...five, windows: [five, { window: "weekly", modelFamily: "sonnet", remaining: 48, resetAt: Date.parse(reset) }, weekly],
  });
  assert.deepEqual(claudeLimit(data, "claude-haiku").windows, [five, weekly]);
  const invalid = { utilization: -1 };
  assert.deepEqual(claudeLimit({ ...data, five_hour: invalid, seven_day_opus: invalid }, "claude-opus").windows, [weekly]);
});

test("CLI discovery groups reasoning variants and retains exact Orchestrator routes", () => {
  const models = parseModels([
    "Fetching models...", "gemini-4-neon-high\tGemini Neon (High)", "gemini-4-neon-low\tGemini Neon (Low)",
    "gemini-4-neon-xhigh\tGemini Neon (XHigh)", "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)", "fixture-orchestrator\tOrchestrator (Opus)",
    "unrelated-high\tUnrelated High",
  ].join("\r\n"));
  assert.deepEqual(models.map(({ id, alias, thinkingLevels, defaultThinkingLevel }) =>
    [id, alias, thinkingLevels, defaultThinkingLevel]), [
    ["gemini-4-neon", "Gemini Neon", ["low", "high", "xhigh"], "high"],
    ["claude-opus-5-5", "Claude Opus 5.5", ["medium", "high"], "medium"],
    ["fixture-orchestrator", "Orchestrator (Opus)", ["off"], null],
    ["unrelated-high", "Unrelated High", ["off"], null],
  ]);
  assert.deepEqual(antigravitySelection(models, "gemini-4-neon-low"), { binding: models[0], legacyLevel: "low" });
  assert.equal(antigravitySelection(models, "gemini-4-neon-max"), undefined);
  assert.equal(antigravitySelection(models, "unadvertised-orchestrator"), undefined);
  assert.throws(() => parseModels("error"));
  assert.deepEqual(enabledConnectors("Name Type Status\nnotes stdio enabled private-command\nother http disabled https://private"), ["notes"]);
});

test("readers cache one pending request per account revision, not one quota across models", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({ seven_day: { utilization: 90 }, seven_day_opus: { utilization: 30 } });
  });
  const read = subscriptionReader({ resolveAuth: async () => ({ apiKey: "fixture" }) });
  const p = { enabled: true, vendorKey: "anthropic", authKind: "oauth", updatedAt: "1", id: "a" };
  const results = await Promise.all([read(p, "claude-opus"), read(p, "claude-sonnet")]);
  assert.deepEqual(results.map(r => r.remaining), [70, 10]);
  assert.deepEqual(results.map(r => r.windows.map(w => w.remaining)), [[70, 10], [10]]);
  assert.equal((await read(p, "claude-sonnet")).windows.length, 1);
  assert.equal(requests, 1);
  await read({ ...p, updatedAt: "2" }, "claude-opus");
  await read({ ...p, id: "b" }, "claude-opus");
  assert.equal(await read({ ...p, authKind: "api_key" }, "claude-opus"), null);
  assert.equal(requests, 3);
});
