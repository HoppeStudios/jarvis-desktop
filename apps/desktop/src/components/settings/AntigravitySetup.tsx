import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ANTIGRAVITY_VENDOR, type AntigravityCatalog, type ProviderPublic } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { Button } from "../ui";
import type { ProviderSetupDialogProps } from "./ProviderSetupDialog";

export function AntigravitySetup({ existing, saving, setSaving, onClose, onSaved }: {
  existing?: ProviderPublic;
  saving: boolean;
  setSaving: (value: boolean) => void;
} & Pick<ProviderSetupDialogProps, "onSaved" | "onClose">) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<AntigravityCatalog>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    api.antigravityCatalog().then(result => { if (active) setCatalog(result); },
      () => { if (active) setError(true); });
    return () => { active = false; };
  }, [attempt]);

  async function save() {
    if (!catalog || saving) return;
    setSaving(true);
    setError(false);
    try {
      const models = catalog.models.map(model => existing?.models.find(old => old.id === model.id) ?? model);
      const { provider } = existing
        ? await api.updateProvider({ id: existing.id, models })
        : await api.createProvider({
          vendorKey: ANTIGRAVITY_VENDOR, name: "Google Antigravity", type: "native", protocol: "antigravity",
          authKind: "none", apiStyle: "chat_completions", baseUrl: "https://antigravity.invalid/cli", models,
        });
      if (!provider) throw new Error("Provider unavailable");
      await onSaved(provider, provider.models);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return <>
    <div className="provider-setup-head">
      <h3 id="provider-setup-title" className="provider-setup-title">Google Antigravity</h3>
      <div className="provider-setup-head-actions">
        <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>{t("common.cancel")}</Button>
        <Button disabled={!catalog || saving} onClick={() => void save()}>
          {saving ? t("common.saving") : t("common.save")}
        </Button>
      </div>
    </div>
    <div className="antigravity-setup">
      <p>{t("settings.antigravityAccount")}</p>
      {error && <p role="alert">{catalog ? t("settings.providerUnavailable") : t("settings.modelsFetchFailed")} · <code>agy login</code></p>}
      {error && !catalog && <Button onClick={() => { setError(false); setAttempt(value => value + 1); }}>
        {t("pluginPage.retry")}
      </Button>}
      {catalog ? <>
        <p><strong>MCP</strong> · {catalog.connectors === null ? "—" : catalog.connectors.join(", ") || "0"}</p>
        <ul>{catalog.models.map(model => <li key={model.id}>{model.alias}</li>)}</ul>
      </> : !error && <div role="status" aria-label={t("common.loading")}>
        {[0, 1, 2, 3].map(key => <div key={key} className="agent-capability-skeleton-line" />)}
      </div>}
    </div>
  </>;
}
