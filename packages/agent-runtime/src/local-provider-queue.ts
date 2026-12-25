/**
 * Single-slot local inference servers (Basalt and other loopback servers)
 * serve one request at a time, and their prefill context is evicted as soon
 * as another request arrives. Concurrent subagents on such a server therefore
 * thrash the cache instead of sharing it: every switch forces a full re-prefill.
 *
 * When a subagent's resolved provider points at a loopback endpoint, the
 * `Task` handler chains its run onto a per-endpoint FIFO queue so one delegate
 * finishes before the next starts. Remote providers keep their parallel
 * fan-out. The queue is process-wide and keyed by scheme+host+port, so two
 * chats delegating to the same local server also serialize; different
 * endpoints never block each other.
 */

import type { RuntimeProviderConfig } from "./provider-binding.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

/**
 * The queue key for a provider's endpoint, or `undefined` when the provider
 * does not point at a loopback host. The path and query are dropped: the slot
 * belongs to the server, not to one route on it.
 */
export function localProviderQueueKey(
  provider: Pick<RuntimeProviderConfig, "baseUrl">,
): string | undefined {
  const base = provider.baseUrl?.trim();
  if (!base) return undefined;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!LOOPBACK_HOSTS.has(host)) return undefined;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${host}:${port}`;
}

const queues = new Map<string, Promise<unknown>>();
const depths = new Map<string, number>();

/** Runs already chained onto this endpoint's queue, including the running one. */
export function localProviderQueueDepth(key: string): number {
  return depths.get(key) ?? 0;
}

/**
 * Chain `task` behind everything already queued for `key`. The previous run's
 * outcome never blocks the next one; a failed or aborted run simply releases
 * the slot.
 *
 * An empty queue starts `task` synchronously. Chaining onto an already
 * settled promise would push the run, and therefore its settlement, a
 * microtask later than an unqueued delegate, which is observable.
 */
export function runOnLocalProviderQueue<T>(
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(key);
  depths.set(key, (depths.get(key) ?? 0) + 1);
  let run: Promise<T>;
  if (previous) {
    run = previous.then(task);
  } else {
    try {
      run = task();
    } catch (error) {
      run = Promise.reject(error);
    }
  }
  const tail = run.then(
    () => {},
    () => {},
  );
  queues.set(key, tail);
  void tail.then(() => {
    const left = (depths.get(key) ?? 1) - 1;
    if (left <= 0) {
      depths.delete(key);
      if (queues.get(key) === tail) queues.delete(key);
    } else {
      depths.set(key, left);
    }
  });
  return run;
}

/** Test hook: drop every queue and depth counter. */
export function resetLocalProviderQueues(): void {
  queues.clear();
  depths.clear();
}