import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ANTIGRAVITY_VENDOR, type SubscriptionLimit } from "@pi-desktop/shared";
import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";

type Selection = { providerId: string; modelId: string; running: boolean };

export function SubscriptionBadge(props: Selection) {
  const provider = useAppStore(s => s.providers.find(row => row.id === props.providerId));
  if (!provider?.enabled || provider.ownerPluginId) return null;
  const supported = provider.vendorKey === ANTIGRAVITY_VENDOR
    ? provider.authKind === "none"
    : provider.authKind === "oauth" && ["anthropic", "openai-codex"].includes(provider.vendorKey);
  // Remount before painting a different model, even while its usage request is in flight.
  return supported ? <Remaining key={JSON.stringify([provider.id, provider.updatedAt, props.modelId])} {...props} /> : null;
}

function Remaining({ providerId, modelId, running }: Selection) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState<SubscriptionLimit | null>();
  useEffect(() => {
    let active = true;
    let pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const value = await api.subscriptionLimit(providerId, modelId);
        if (active) setLimit(value);
      } catch {
        if (active) setLimit(null);
      } finally {
        pending = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [providerId, modelId, running]);

  if (limit === null) return null;
  if (!limit) return <span className="composer-subscription" role="status" aria-busy="true" aria-label={t("common.loading")} />;
  const period = limit.window === "weekly" ? t("settings.subscriptionWeekly") : limit.window;
  const reset = limit.resetAt ? new Date(limit.resetAt).toLocaleString() : "";
  const title = [t("settings.subscriptionRemaining") + ": " + limit.remaining + "%", period, reset].filter(Boolean).join(" · ");
  return <span className="composer-subscription" title={title} aria-label={title}
    data-depleted={limit.remaining === 0 || undefined}>{limit.remaining}%</span>;
}
