import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ANTIGRAVITY_VENDOR, type SubscriptionLimit } from "@pi-desktop/shared";
import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";
import { SubscriptionInspector } from "./SubscriptionInspector";

type Selection = { providerId: string; modelId: string; running: boolean };

export function SubscriptionBadge(props: Selection) {
  const provider = useAppStore(s => s.providers.find(row => row.id === props.providerId));
  if (!provider?.enabled || provider.ownerPluginId) return null;
  const supported = provider.vendorKey === ANTIGRAVITY_VENDOR
    ? provider.authKind === "none"
    : provider.authKind === "oauth" && ["anthropic", "openai-codex"].includes(provider.vendorKey);
  if (!supported || !props.modelId) return null;
  const model = provider.models.find(row => row.id === props.modelId)?.alias || props.modelId;
  // Remount before painting a different model, even while its usage request is in flight.
  return <Remaining key={JSON.stringify([provider.id, provider.updatedAt, props.modelId])} {...props} model={model} />;
}

function Remaining({ providerId, modelId, model, running }: Selection & { model: string }) {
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
  return <SubscriptionInspector limit={limit} model={model} />;
}
