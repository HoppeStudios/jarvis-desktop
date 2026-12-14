import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { RepositoryUpdateEntry } from "@pi-desktop/shared";
import { Button } from "../components/ui";
import { IconCloudDown, IconRepo } from "../components/icons";
import { api } from "../lib/api";
import {
  HOME_DRAFT_KEY,
  snapshotComposerDraft,
  writeComposerDraft,
} from "../lib/composer-draft-cache";
import { useRepositoryUpdates } from "../hooks/use-repository-updates";
import { useAppStore } from "../stores/app-store";
import { RepositoriesPanel } from "../features/repositories/RepositoriesPanel";
import {
  buildRepositoryPrompt,
  type RepositoryActionKind,
} from "../features/repositories/prompts";

export function RepositoriesPage() {
  const { t, i18n } = useTranslation();
  const state = useRepositoryUpdates();

  const refresh = useCallback(() => {
    void api.repositoryUpdatesRefresh().catch(() => undefined);
  }, []);

  /**
   * The agent does repository work, so the button never does it here: it puts
   * the instruction in the composer of a new conversation and lets the user
   * send it. Nothing is dispatched automatically.
   */
  const openAction = useCallback(
    (entry: RepositoryUpdateEntry, kind: RepositoryActionKind) => {
      const text = buildRepositoryPrompt(t, entry, state?.root ?? null, kind);
      writeComposerDraft(HOME_DRAFT_KEY, snapshotComposerDraft(text, [], HOME_DRAFT_KEY));
      void useAppStore.getState().newSession();
      requestAnimationFrame(() =>
        document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus(),
      );
    },
    [state?.root, t],
  );

  return (
    <div className="route-scroll">
      <div className="page-frame plugins-page">
        <div className="page-header plugins-page-header">
          <div className="plugins-title-block">
            <span className="plugins-title-icon" aria-hidden>
              <IconRepo size={14} />
            </span>
            <div className="plugins-title-copy">
              <h1 className="page-title">{t("repositories.title")}</h1>
            </div>
          </div>
          <div className="plugins-header-actions">
            <Button variant="primary" size="sm" onClick={refresh}>
              <IconCloudDown size={14} />
              {t("repositories.refresh")}
            </Button>
          </div>
        </div>
        <RepositoriesPanel
          state={state}
          t={t}
          locale={i18n.language}
          onRefresh={refresh}
          onAction={openAction}
        />
      </div>
    </div>
  );
}