import { Button, cx } from "../../components/ui";
import { IconCheck, IconSearch } from "../../components/icons";
import { openHttpUrl } from "../../lib/open-http-url";
import { formatDate, monogram } from "../plugins/model";
import type { RepositoryUpdateEntry, RepositoryUpdatesState } from "@pi-desktop/shared";
import type { RepositoryActionKind } from "./prompts";

type Translate = (key: string, values?: Record<string, unknown>) => string;

interface RepositoriesPanelProps {
  state: RepositoryUpdatesState | null;
  t: Translate;
  locale: string;
  onRefresh: () => void;
  onAction: (entry: RepositoryUpdateEntry, kind: RepositoryActionKind) => void;
}

/** The action a card offers, derived from the scanner's verdict. */
function cardAction(status: RepositoryUpdateEntry["status"]): RepositoryActionKind | null {
  if (status === "outdated") return "update";
  if (status === "missing") return "install";
  return null;
}

function badgeClass(status: RepositoryUpdateEntry["status"]): string | undefined {
  if (status === "outdated") return "is-outdated";
  if (status === "missing") return "is-missing";
  return undefined;
}

export function RepositoriesPanel({
  state,
  t,
  locale,
  onRefresh,
  onAction,
}: RepositoriesPanelProps) {
  const entries = state?.entries ?? [];
  const loading = state?.loading ?? true;
  const checkedAt = state?.checkedAt ?? null;

  return (
    <div className="plugins-panel" aria-busy={loading || undefined}>
      <div className="plugins-browse-meta" aria-live="polite">
        {loading ? (
          <span className="plugins-result-count">{t("repositories.checking")}</span>
        ) : checkedAt !== null ? (
          <span className="plugins-result-count">
            {t("repositories.lastChecked", {
              time: formatDate(new Date(checkedAt).toISOString(), locale),
            })}
          </span>
        ) : (
          <span className="plugins-result-count">{t("repositories.neverChecked")}</span>
        )}
        {state && !state.root ? (
          <span className="repositories-note">{t("repositories.noRoot")}</span>
        ) : state && !state.tokenConfigured ? (
          <span className="repositories-note">{t("repositories.tokenNote")}</span>
        ) : null}
      </div>

      {state?.error ? (
        <div className="plugins-empty">
          <span className="plugins-empty-icon" aria-hidden>
            <IconSearch size={18} />
          </span>
          <p className="plugins-empty-title">{t("repositories.loadFailed")}</p>
          <div className="plugins-empty-actions">
            <Button variant="secondary" onClick={onRefresh}>
              {t("repositories.refresh")}
            </Button>
          </div>
        </div>
      ) : loading && entries.length === 0 ? (
        <div className="plugins-card-grid" aria-hidden>
          {[0, 1, 2, 3].map((index) => (
            <div key={index} className="plugins-card is-skeleton">
              <span className="plugins-skeleton-line is-short" />
              <span className="plugins-skeleton-line" />
              <span className="plugins-skeleton-line is-long" />
            </div>
          ))}
        </div>
      ) : entries.length === 0 ? (
        <div className="plugins-empty">
          <span className="plugins-empty-icon" aria-hidden>
            <IconSearch size={18} />
          </span>
          <p className="plugins-empty-title">{t("repositories.empty")}</p>
          <div className="plugins-empty-actions">
            <Button variant="secondary" onClick={onRefresh}>
              {t("repositories.refresh")}
            </Button>
          </div>
        </div>
      ) : (
        <div className={cx("plugins-card-grid", loading && "is-refreshing")} role="list">
          {entries.map((entry) => {
            const action = cardAction(entry.status);
            return (
              <article key={entry.fullName} role="listitem" className="plugins-card">
                <div className="repositories-card-body">
                  <span className="plugins-card-head">
                    <span className="plugins-card-glyph" aria-hidden>
                      {monogram(entry.name)}
                    </span>
                    <span className="plugins-card-ident">
                      <span className="plugins-card-title">
                        <span className="plugins-card-name">{entry.name}</span>
                      </span>
                      <span className="plugins-card-meta">
                        <span className="repositories-version">{entry.version}</span>
                        {entry.remoteDate ? (
                          <>
                            <span className="plugins-dot" aria-hidden>
                              ·
                            </span>
                            <span>{formatDate(entry.remoteDate, locale)}</span>
                          </>
                        ) : null}
                      </span>
                    </span>
                  </span>
                  <span className="plugins-card-desc">{entry.description}</span>
                </div>
                <div className="plugins-card-foot">
                  {entry.status === "current" ? (
                    <span className="plugins-installed-mark">
                      <IconCheck size={13} />
                      {t("repositories.status.current")}
                    </span>
                  ) : (
                    <span className={cx("repositories-badge", badgeClass(entry.status))}>
                      {t(`repositories.status.${entry.status}`)}
                    </span>
                  )}
                  <Button variant="secondary" size="sm" onClick={() => openHttpUrl(entry.url)}>
                    {t("repositories.action.open")}
                  </Button>
                  {action ? (
                    <Button variant="primary" size="sm" onClick={() => onAction(entry, action)}>
                      {t(`repositories.action.${action}`)}
                    </Button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}