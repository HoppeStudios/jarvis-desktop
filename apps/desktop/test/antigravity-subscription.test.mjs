import assert from "node:assert/strict";
import test from "node:test";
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
  assert.deepEqual(antigravityLimit(data, "gemini-4-neon-high", "Gemini Neon (High)"), { remaining: 0, window: "5h" });
  assert.equal(antigravityLimit(data, "opaque", "Orchestrator (Carbon)").remaining, 0);
  assert.equal(antigravityLimit(data, "claude-opus-5-5-medium").remaining, 100);
  assert.equal(antigravityLimit(data, "unknown"), null);
  assert.deepEqual(antigravityLimit(usage({ name: "Overall", buckets: [bucket("weekly", 0.436)] }), "m"),
    { remaining: 44, window: "weekly" });
  assert.equal(antigravityLimit(usage({ name: "Overall", buckets: [bucket("5h", 2)] }), "m"), null);
});

test("OAuth quotas use the selected model and short window, not used percentage", () => {
  const weekly = { used_percent: 66, limit_window_seconds: 604800 };
  const short = { used_percent: 100, limit_window_seconds: 18000, reset_at: 1700000000 };
  const data = { rate_limit: { primary_window: weekly, secondary_window: short },
    additional_rate_limits: [{ limit_name: "GPT-Spark", rate_limit: { primary_window: weekly } }] };
  assert.deepEqual(codexLimit(data, "gpt"), { remaining: 0, window: "5h", resetAt: 1700000000000 });
  assert.equal(codexLimit(data, "gpt-spark").remaining, 34);
  const claude = { seven_day: { utilization: 60 }, seven_day_opus: { utilization: 77 } };
  assert.equal(claudeLimit(claude, "claude-opus-5").remaining, 23);
  assert.equal(claudeLimit({ ...claude, five_hour: { utilization: 0 } }, "claude-opus-5").remaining, 100);
  assert.equal(claudeLimit(null, "unknown"), null);
  assert.equal(codexLimit({}, "unknown"), null);
});

test("CLI discovery keeps exact IDs, filters disabled connectors and omits command details", () => {
  const [model] = parseModels("Fetching models...\r\ngemini-4-neon-low\tGemini Neon (Low)\r\n");
  assert.equal(model.id, "gemini-4-neon-low");
  assert.equal(model.alias, "Gemini Neon (Low)");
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
  assert.equal(requests, 1);
  await read({ ...p, updatedAt: "2" }, "claude-opus");
  await read({ ...p, id: "b" }, "claude-opus");
  assert.equal(await read({ ...p, authKind: "api_key" }, "claude-opus"), null);
  assert.equal(requests, 3);
});
