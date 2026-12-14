import { useEffect, useState } from "react";
import type { RepositoryUpdatesState } from "@pi-desktop/shared";
import { api } from "../lib/api";

/**
 * Live view of the HoppeStudios repositories scan: seeds from the main
 * process snapshot, then follows `repositoryUpdatesState` push events. Null
 * until the bridge answers (or forever in browser-only harnesses without a
 * preload).
 */
export function useRepositoryUpdates(): RepositoryUpdatesState | null {
  const [state, setState] = useState<RepositoryUpdatesState | null>(null);

  useEffect(() => {
    let mounted = true;
    api
      .repositoryUpdatesGetState()
      .then((snapshot) => {
        if (mounted) setState((current) => current ?? snapshot);
      })
      .catch(() => undefined);
    const off = api.onRepositoryUpdatesState((next) => setState(next));
    return () => {
      mounted = false;
      off();
    };
  }, []);

  return state;
}