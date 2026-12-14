/**
 * Repositories settings destination.
 *
 * The repositories page needs two things this page owns: a GitHub token that
 * raises the API rate limit, and the folder that holds the local checkouts so
 * each entry can be compared with GitHub. The token is only ever written to
 * Host secure storage — the renderer never sees a stored value, it shows
 * whether one exists.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { Button, Input, PasswordInput } from "../../components/ui";
import { SettingsCard, SettingsRow } from "./primitives";

export type RepositoriesSettingsSectionProps = {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
};

export function RepositoriesSettingsSection({
  settings,
  saveSettings,
}: RepositoriesSettingsSectionProps) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [tokenConfigured, setTokenConfigured] = useState<boolean | null>(null);
  const [tokenDraft, setTokenDraft] = useState("");
  const [savingToken, setSavingToken] = useState(false);
  const [rootDraft, setRootDraft] = useState(settings.repositoryUpdatesRoot ?? "");

  useEffect(() => {
    let cancelled = false;
    void api
      .hasGithubToken()
      .then((has) => {
        if (!cancelled) setTokenConfigured(has);
      })
      .catch(() => {
        if (!cancelled) setTokenConfigured(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The saved value wins whenever it changes underneath this row, so switching
  // destinations never leaves a stale draft behind.
  useEffect(() => {
    setRootDraft(settings.repositoryUpdatesRoot ?? "");
  }, [settings.repositoryUpdatesRoot]);

  const fail = (error: unknown, fallback: string) => {
    showToast(error instanceof Error ? error.message : String(error) || fallback, {
      variant: "error",
    });
  };

  const saveToken = async () => {
    const value = tokenDraft.trim();
    if (savingToken || !value) return;
    setSavingToken(true);
    try {
      // A token that GitHub answers with an authentication failure is never
      // stored; an unreachable network proves nothing and does not block saving.
      const check = await api.repositoryUpdatesCheckToken(value);
      if (check.checked && !check.ok) {
        showToast(t("repositories.settings.tokenRejected"), { variant: "error" });
        return;
      }
      await api.setGithubToken(value);
      setTokenDraft("");
      setTokenConfigured(true);
      showToast(t("repositories.settings.tokenSaved"), { variant: "success" });
      void api.repositoryUpdatesRefresh().catch(() => undefined);
    } catch (error) {
      fail(error, t("repositories.loadFailed"));
    } finally {
      setSavingToken(false);
    }
  };

  const removeToken = async () => {
    if (savingToken) return;
    setSavingToken(true);
    try {
      await api.deleteGithubToken();
      setTokenConfigured(false);
      void api.repositoryUpdatesRefresh().catch(() => undefined);
    } catch (error) {
      fail(error, t("repositories.loadFailed"));
    } finally {
      setSavingToken(false);
    }
  };

  const commitRoot = async () => {
    const next = rootDraft.trim();
    if (next === (settings.repositoryUpdatesRoot ?? "")) return;
    try {
      await saveSettings({ repositoryUpdatesRoot: next });
      void api.repositoryUpdatesRefresh().catch(() => undefined);
    } catch (error) {
      setRootDraft(settings.repositoryUpdatesRoot ?? "");
      fail(error, t("repositories.loadFailed"));
    }
  };

  return (
    <SettingsCard
      title={t("repositories.title")}
      caption={t("repositories.subtitle")}
      description={t("repositories.tokenNote")}
    >
      <SettingsRow
        title={t("repositories.settings.tokenTitle")}
        description={t("repositories.settings.tokenDesc")}
      >
        <div className="repositories-settings-token">
          <PasswordInput
            value={tokenDraft}
            placeholder={
              tokenConfigured
                ? t("repositories.settings.tokenSet")
                : t("repositories.settings.tokenPlaceholder")
            }
            aria-label={t("repositories.settings.tokenTitle")}
            autoComplete="new-password"
            showLabel={t("settings.configSync.showPassword")}
            hideLabel={t("settings.configSync.hidePassword")}
            disabled={savingToken}
            onChange={(event) => setTokenDraft(event.target.value)}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={savingToken || !tokenDraft.trim()}
            onClick={() => void saveToken()}
          >
            {savingToken
              ? t("repositories.settings.tokenChecking")
              : t("repositories.settings.tokenSave")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={savingToken || tokenConfigured !== true}
            onClick={() => void removeToken()}
          >
            {t("repositories.settings.tokenRemove")}
          </Button>
          <span className="repositories-settings-status" role="status">
            {tokenConfigured === null
              ? t("repositories.settings.tokenChecking")
              : tokenConfigured
                ? t("repositories.settings.tokenSet")
                : t("repositories.settings.tokenUnset")}
          </span>
        </div>
      </SettingsRow>
      <SettingsRow
        title={t("repositories.settings.rootTitle")}
        description={t("repositories.settings.rootDesc")}
      >
        <Input
          value={rootDraft}
          placeholder={t("repositories.settings.rootPlaceholder")}
          aria-label={t("repositories.settings.rootTitle")}
          spellCheck={false}
          onChange={(event) => setRootDraft(event.target.value)}
          onBlur={() => void commitRoot()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </SettingsRow>
    </SettingsCard>
  );
}