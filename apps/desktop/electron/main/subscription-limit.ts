import type { SubscriptionLimit } from "@pi-desktop/shared";

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const normalized = (name: unknown) => typeof name === "string"
  ? name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() : "";

function limit(percent: unknown, window: string, reset: unknown): SubscriptionLimit | null {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const timestamp = typeof reset === "number" ? reset * 1000 : typeof reset === "string" ? Date.parse(reset) : NaN;
  return {
    remaining: Math.round(percent), window,
    ...(Number.isFinite(timestamp) && timestamp > 0 && timestamp < 8.64e15 ? { resetAt: timestamp } : {}),
  };
}

export function antigravityLimit(raw: unknown, modelId: string, label?: string) {
  const groups = rows(object(object(object(raw).command).data).groups);
  const name = normalized(label || modelId).replace(/ (?:low|medium|high|xhigh|max|none)$/, "");
  const exact = groups.filter(group => typeof group.description === "string" &&
    group.description.replace(/^[^:]*:/, "").split(",").some(item => normalized(item) === name));
  const family = normalized(modelId).split(" ")[0];
  const candidates = exact.length ? exact : groups.filter(group => normalized(group.name).split(" ").includes(family));
  const group = candidates.length === 1 ? candidates[0] : groups.length === 1 &&
    /^(all models|overall)$/.test(normalized(groups[0].name)) ? groups[0] : undefined;
  const buckets = rows(group?.buckets);
  const bucket = buckets.find(b => b.window === "5h") ?? buckets.find(b => b.window === "weekly") ?? buckets[0];
  if (!bucket || typeof bucket.remaining_fraction !== "number") return null;
  return limit(bucket.remaining_fraction * 100, typeof bucket.window === "string" ? bucket.window : "", bucket.reset_time);
}

export function codexLimit(raw: unknown, modelId: string) {
  const usage = object(raw);
  const extra = rows(usage.additional_rate_limits).find(row =>
    [row.limit_name, row.metered_feature].some(key => normalized(key) === normalized(modelId)));
  const rates = object(extra?.rate_limit ?? usage.rate_limit);
  const windows = [rates.primary_window, rates.secondary_window].map(object);
  const selected = windows.find(w => w.limit_window_seconds === 18_000) ?? windows.find(w => typeof w.used_percent === "number");
  if (!selected || typeof selected.used_percent !== "number") return null;
  const seconds = selected.limit_window_seconds;
  return limit(100 - selected.used_percent, seconds === 18_000 ? "5h" : seconds === 604_800 ? "weekly" : "", selected.reset_at);
}

export function claudeLimit(raw: unknown, modelId: string) {
  const usage = object(raw);
  const family = /(?:^|-)(sonnet|opus)(?:-|$)/.exec(modelId)?.[1];
  const five = object(usage.five_hour);
  const weekly = object((family && usage[`seven_day_${family}`]) ?? usage.seven_day);
  const selected = typeof five.utilization === "number" ? five : weekly;
  return typeof selected.utilization === "number"
    ? limit(100 - selected.utilization, selected === five ? "5h" : "weekly", selected.resets_at) : null;
}
