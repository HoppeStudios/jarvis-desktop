import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { availableRecentModels } from "../../lib/session-model";
import { defaultModelOptions } from "./default-model";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { SettingsRow } from "../../features/settings/primitives";

/** A separate preference: legacy defaults are also populated automatically. */
export function NewChatModelRow({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const providers = useAppStore(s => s.providers);
  const discovered = useAppStore(s => s.providerModels);
  const showToast = useAppStore(s => s.showToast);
  const [busy, setBusy] = useState(false);
  const choices = defaultModelOptions(providers, [
    ...(settings.imageGenerationModels ?? []),
    ...(settings.imageGeneration ? [settings.imageGeneration] : []),
  ], discovered).filter(({ provider, modelId }) => availableRecentModels(
    [{ providerId: provider.id, modelId }], providers, settings, discovered[provider.id],
  ).length > 0);
  const key = (providerId: string, modelId: string) => JSON.stringify([providerId, modelId]);
  const selected = settings.newChatModel;
  const options = [
    { id: "", label: t("settings.newChatModelRecent") },
    ...choices.map(({ provider, modelId }) => ({
      id: key(provider.id, modelId), label: provider.name + " · " + modelId,
    })),
  ];
  const value = selected ? key(selected.providerId, selected.modelId) : "";
  if (selected && !options.some(option => option.id === value)) {
    options.push({ id: value, label: selected.providerId + " · " + selected.modelId + " (" + t("settings.newChatModelUnavailable") + ")" });
  }
  const change = async (id: string) => {
    const choice = choices.find(({ provider, modelId }) => key(provider.id, modelId) === id);
    if (id && !choice) return;
    setBusy(true);
    try {
      await saveSettings({ newChatModel: choice ? { providerId: choice.provider.id, modelId: choice.modelId } : null });
    } catch {
      showToast(t("settings.newChatModelSaveError"), { variant: "error" });
    } finally { setBusy(false); }
  };
  return <SettingsRow title={t("settings.defaultModel")} description={t("settings.newChatModelDesc")}>
    <SettingsMenuSelect label={t("settings.defaultModel")} value={value} options={options}
      busy={busy} onChange={id => void change(id)} className="settings-model-select" />
  </SettingsRow>;
}
