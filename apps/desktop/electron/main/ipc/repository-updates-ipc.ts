import { IPC } from "@pi-desktop/shared";
import type { RepositoryUpdatesController } from "../repository-updates";
import type { IpcRegistrar } from "./types";

export type RepositoryUpdatesIpcDependencies = {
  registrar: IpcRegistrar;
  repositoryUpdates: RepositoryUpdatesController;
};

/** Register the HoppeStudios repositories page channels. */
export function registerRepositoryUpdatesIpc({
  registrar,
  repositoryUpdates,
}: RepositoryUpdatesIpcDependencies): void {
  const { handle } = registrar;

  handle(IPC.invoke.repositoryUpdatesGetState, async () => repositoryUpdates.getState());

  handle(IPC.invoke.repositoryUpdatesRefresh, async () => repositoryUpdates.refresh());

  handle(
    IPC.invoke.repositoryUpdatesCheckToken,
    async (payload: unknown) =>
      repositoryUpdates.checkToken(
        typeof payload === "string" ? payload : String((payload as { value?: unknown })?.value ?? ""),
      ),
  );
}