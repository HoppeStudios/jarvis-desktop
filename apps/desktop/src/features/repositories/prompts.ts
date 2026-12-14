import { repositoryLocalPath, type RepositoryUpdateEntry } from "@pi-desktop/shared";

/** What the user asked a fresh conversation to do with one repository. */
export type RepositoryActionKind = "update" | "install";

/** The slice of i18next the prompt builders need, kept structural on purpose. */
export type RepositoryPromptTranslator = (key: string, values: Record<string, unknown>) => string;

/** The checkout a prompt refers to: the scanner's finding when there is one. */
function repositoryCheckoutPath(entry: RepositoryUpdateEntry, root: string | null): string {
  if (entry.localPath) return entry.localPath;
  if (!root) return "";
  return repositoryLocalPath(root, entry.name);
}

/**
 * Builds the composer text for one repository action. Nothing is sent: the
 * caller drops this into a new conversation so the agent does the work with
 * full tool access while the user watches.
 */
export function buildRepositoryPrompt(
  t: RepositoryPromptTranslator,
  entry: RepositoryUpdateEntry,
  root: string | null,
  kind: RepositoryActionKind,
): string {
  const path = repositoryCheckoutPath(entry, root);
  if (kind === "install") {
    return t("repositories.installPrompt", {
      name: entry.fullName,
      url: entry.cloneUrl,
      path,
    });
  }
  return t("repositories.updatePrompt", {
    fullName: entry.fullName,
    path,
    branch: entry.defaultBranch,
  });
}