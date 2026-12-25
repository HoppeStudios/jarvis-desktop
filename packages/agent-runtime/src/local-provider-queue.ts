/**
 * Single-slot local inference servers (Basalt and other loopback servers)
 * serve one request at a time, and their prefill context is evicted as soon
 * as another request arrives. Concurrent work on such a server therefore
 * thrashes the cache instead of sharing it: every switch forces a full
 * re-prefill.
 *
 * Two layers use the per-endpoint FIFO queue below:
 *
 * - `runOnLocalProviderQueue` chains a whole subagent (`Task`) run, so a
 *   fan-out of delegates drains one at a time.
 * - `queueLocalProviderFetch` chains every provider request, which covers
 *   parent turns, compaction, summaries and one-shot completions too, and
 *   therefore makes chats wait for each other instead of running at once.
 * The queue is process-wide and keyed by scheme+host+port, so two chats on
 * the same local server serialize; different endpoints never block each
 * other. Remote providers are never queued.
 */
import type { FetchFunction } from "@earendil-works/pi-ai";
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

/** Whether work on a local endpoint waits for the slot or runs at once. */
export type LocalEndpointScheduling = "serial" | "simultaneous";

let scheduling: LocalEndpointScheduling = "serial";

/** App-wide choice, set once per sidecar launch from the desktop setting. */
export function setLocalEndpointScheduling(value: LocalEndpointScheduling): void {
  scheduling = value === "simultaneous" ? "simultaneous" : "serial";
}

export function localEndpointScheduling(): LocalEndpointScheduling {
  return scheduling;
}

/**
 * Take the endpoint's slot and hand back the release function. The slot is
 * held until the caller releases it, which for a streamed request means the
 * whole generation, not just the response headers.
 */
export function acquireLocalProviderSlot(key: string): Promise<() => void> {
  const previous = queues.get(key);
  depths.set(key, (depths.get(key) ?? 0) + 1);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = previous ? previous.then(() => {}) : Promise.resolve();
  const tail = entered.then(() => held).then(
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
  return entered.then(() => release);
}

/**
 * Hold the slot until the response body is fully consumed, cancelled or
 * fails. A streamed body is piped through a transform so the caller still
 * sees a normal `Response`; `url` is restored because pi-ai reads it.
 */
function holdSlotUntilBodyEnds(response: Response, release: () => void): Response {
  const body = response.body;
  if (!body) {
    release();
    return response;
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  void body.pipeTo(writable).then(
    release,
    release,
  );
  const wrapped = new Response(readable, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  Object.defineProperty(wrapped, "url", {
    value: response.url,
    configurable: true,
  });
  return wrapped;
}

/**
 * Wrap a provider `fetch` so its requests take the endpoint's slot. Returns
 * the input untouched for remote providers and when the setting says the
 * work may run simultaneously.
 */
export function queueLocalProviderFetch(
  provider: { baseUrl?: string } | undefined,
  fetchFn: FetchFunction | undefined,
): FetchFunction | undefined {
  if (!fetchFn || scheduling === "simultaneous") return fetchFn;
  const key = localProviderQueueKey(provider ?? {});
  if (!key) return fetchFn;
  return async (input, init) => {
    const release = await acquireLocalProviderSlot(key);
    try {
      return holdSlotUntilBodyEnds(await fetchFn(input, init), release);
    } catch (error) {
      release();
      throw error;
    }
  };
}

/** Test hook: drop every queue and depth counter. */
export function resetLocalProviderQueues(): void {
  queues.clear();
  depths.clear();
}