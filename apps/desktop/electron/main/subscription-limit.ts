import type { SubscriptionLimit, SubscriptionWindow } from "@pi-desktop/shared";

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const normalized = (name: unknown) => typeof name === "string"
  ? name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() : "";

function quotaWindow(
  percent: number,
  window: string,
  reset: unknown,
  modelFamily?: SubscriptionWindow["modelFamily"],
): SubscriptionWindow | null {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const timestamp = typeof reset === "number" ? reset * 1000
    : typeof reset === "string" && /^\d{4}-\d{2}-\d{2}/.test(reset) ? Date.parse(reset) : NaN;
  return {
    remaining: Math.round(percent), window,
    ...(timestamp > 0 && timestamp < 8.64e15 ? { resetAt: timestamp } : {}),
    ...(modelFamily ? { modelFamily } : {}),
  };
}

// Rank only usable windows, keeping a family-specific weekly limit ahead of
// the shared weekly one. Never reorder the cached provider response itself.
function limit(candidates: (SubscriptionWindow | null)[]): SubscriptionLimit | null {
  const priority = (row: SubscriptionWindow) => row.window === "5h" ? 0 : row.window === "weekly" ? 1 : 2;
  const windows = candidates.filter(row => row !== null).sort((a, b) => priority(a) - priority(b));
  return windows.length ? { ...windows[0], windows } : null;
}

function bucketPeriod(value: unknown): string {
  if (value === "weekly" || value === "7d") return "weekly";
  if (value === "daily") return "1d";
  if (value === "monthly") return "1mo";
  // Don't pass arbitrary CLI-provided text across IPC.
  return typeof value === "string" && /^[1-9]\d{0,3}(?:m|h|d|mo)$/.test(value) ? value : "";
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
  return limit(rows(group?.buckets).map(bucket => typeof bucket.remaining_fraction === "number"
    ? quotaWindow(bucket.remaining_fraction * 100, bucketPeriod(bucket.window), bucket.reset_time) : null));
}

function codexPeriod(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) return "";
  if (seconds === 604_800) return "weekly";
  if (seconds % 86_400 === 0) return bucketPeriod(`${seconds / 86_400}d`);
  if (seconds % 3_600 === 0) return bucketPeriod(`${seconds / 3_600}h`);
  return bucketPeriod(`${seconds / 60}m`);
}

export function codexLimit(raw: unknown, modelId: string) {
  const usage = object(raw);
  const model = normalized(modelId);
  const extra = rows(usage.additional_rate_limits).find(row =>
    model && [row.limit_name, row.metered_feature].some(key => normalized(key) === model));
  const rates = object(extra ? extra.rate_limit : usage.rate_limit);
  return limit([rates.primary_window, rates.secondary_window].map(object).map(row =>
    typeof row.used_percent === "number"
      ? quotaWindow(100 - row.used_percent, codexPeriod(row.limit_window_seconds), row.reset_at) : null));
}

function claudeWindow(raw: unknown, window: string, family?: SubscriptionWindow["modelFamily"]) {
  const row = object(raw);
  return typeof row.utilization === "number"
    ? quotaWindow(100 - row.utilization, window, row.resets_at, family) : null;
}

export function claudeLimit(raw: unknown, modelId: string) {
  const usage = object(raw);
  const family = normalized(modelId).split(" ").find(part => part === "sonnet" || part === "opus");
  return limit([
    claudeWindow(usage.five_hour, "5h"),
    family ? claudeWindow(usage[`seven_day_${family}`], "weekly", family) : null,
    claudeWindow(usage.seven_day, "weekly"),
  ]);
}
