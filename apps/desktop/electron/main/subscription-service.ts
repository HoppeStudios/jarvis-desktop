import { antigravitySelection, type ProviderPublic, type SubscriptionLimit } from "@pi-desktop/shared";
import { antigravityUsage } from "./antigravity.ts";
import { resolveCodexRequestAuth } from "./live-voice/auth-resolver.ts";
import type { VendorOAuth } from "./oauth";
import { antigravityLimit, claudeLimit, codexLimit } from "./subscription-limit.ts";

async function getUsage(url: string, headers: Record<string, string>) {
  const response = await fetch(url, {
    headers, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Subscription usage unavailable");
  return response.json();
}

/** Share one request per saved account across composers, not one result across models. */
export function subscriptionReader(oauth: Pick<VendorOAuth, "resolveAuth">) {
  const snapshots = new Map<string, { expires: number; read: Promise<unknown> }>();
  async function load(provider: ProviderPublic) {
    if (provider.vendorKey === "google-antigravity") return antigravityUsage();
    const auth = await oauth.resolveAuth(provider.id);
    if (provider.vendorKey === "openai-codex") {
      const { accessToken, accountId } = resolveCodexRequestAuth(auth);
      return getUsage("https://chatgpt.com/backend-api/wham/usage", {
        authorization: "Bearer " + accessToken, "chatgpt-account-id": accountId,
      });
    }
    if (provider.vendorKey === "anthropic" && auth.apiKey) {
      return getUsage("https://api.anthropic.com/api/oauth/usage", {
        authorization: "Bearer " + auth.apiKey, "anthropic-beta": "oauth-2025-04-20",
      });
    }
    return null;
  }
  return async (provider: ProviderPublic, modelId: string): Promise<SubscriptionLimit | null> => {
    if (!provider.enabled || provider.ownerPluginId) return null;
    const vendor = provider.vendorKey;
    if (vendor === "google-antigravity" ? provider.authKind !== "none" :
      provider.authKind !== "oauth" || !["openai-codex", "anthropic"].includes(vendor)) return null;
    const key = JSON.stringify([provider.id, vendor, provider.updatedAt]);
    const now = Date.now();
    for (const [id, entry] of snapshots) if (entry.expires <= now) snapshots.delete(id);
    let cached = snapshots.get(key);
    if (!cached) {
      cached = { expires: now + 30_000, read: load(provider).catch(() => null) };
      snapshots.set(key, cached);
    }
    const raw = await cached.read;
    if (vendor === "openai-codex") return codexLimit(raw, modelId);
    if (vendor === "anthropic") return claudeLimit(raw, modelId);
    const binding = antigravitySelection(provider.models, modelId)?.binding;
    return antigravityLimit(raw, binding?.id ?? modelId, binding?.alias);
  };
}
