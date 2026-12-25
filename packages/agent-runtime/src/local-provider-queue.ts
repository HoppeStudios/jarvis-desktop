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

/**
 * Two separate per-endpoint FIFO queues prevent self-deadlock:
 *
 * - `delegateQueues` chains whole subagent (`Task`) runs (`runOnLocalProviderQueue`),
 *   so a fan-out of delegates drains one at a time.
 * - `requestQueues` chains individual HTTP `fetch` calls (`acquireLocalProviderSlot` /
 *   `queueLocalProviderFetch`), covering parent turns, subagent requests, compaction,
 *   summaries and one-shot completions.
 *
 * Keeping them separate is critical: a subagent running inside `delegateQueues`
 * issues HTTP requests on `requestQueues` and must never wait on its own
 * delegate completion promise.
 */
const delegateQueues = new Map<string, Promise<unknown>>();
const delegateDepths = new Map<string, number>();
const requestQueues = new Map<string, Promise<unknown>>();
const requestDepths = new Map<string, number>();

/** Whether work on a local endpoint waits for the slot or runs at once. */
export type LocalEndpointScheduling = "serial" | "simultaneous";

let scheduling: LocalEndpointScheduling = "serial";

/** App-wide choice, set once per sidecar launch (and on reuse) from the desktop setting. */
export function setLocalEndpointScheduling(value: LocalEndpointScheduling): void {
  scheduling = value === "simultaneous" ? "simultaneous" : "serial";
}

export function localEndpointScheduling(): LocalEndpointScheduling {
  return scheduling;
}

/** Subagent runs already chained onto this endpoint's delegate queue, including the running one. */
export function localProviderQueueDepth(key: string): number {
  if (scheduling === "simultaneous") return 0;
  return delegateDepths.get(key) ?? 0;
}

/**
 * Chain a subagent run behind other delegates already queued for `key`. The
 * previous run's outcome never blocks the next one; a failed or aborted run
 * simply releases the delegate slot. When scheduling is `simultaneous`, runs
 * start immediately without queueing.
 *
 * An empty queue starts `task` synchronously. Chaining onto an already
 * settled promise would push the run, and therefore its settlement, a
 * microtask later than an unqueued delegate, which is observable.
 */
export function runOnLocalProviderQueue<T>(
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  if (scheduling === "simultaneous") {
    try {
      return task();
    } catch (error) {
      return Promise.reject(error);
    }
  }
  const previous = delegateQueues.get(key);
  delegateDepths.set(key, (delegateDepths.get(key) ?? 0) + 1);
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
  delegateQueues.set(key, tail);
  void tail.then(() => {
    const left = (delegateDepths.get(key) ?? 1) - 1;
    if (left <= 0) {
      delegateDepths.delete(key);
      if (delegateQueues.get(key) === tail) delegateQueues.delete(key);
    } else {
      delegateDepths.set(key, left);
    }
  });
  return run;
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error("Request aborted"), { name: "AbortError" });
}

/**
 * Take the endpoint's HTTP request slot and hand back an idempotent release
 * function. The slot is held until the caller releases it, which for a
 * streamed request means the whole generation, not just response headers.
 *
 * Aborting `signal` while queued immediately rejects the waiter and ensures
 * the slot is released as soon as the predecessor finishes so subsequent
 * callers never stall.
 */
export function acquireLocalProviderSlot(
  key: string,
  signal?: AbortSignal | null,
): Promise<() => void> {
  const activeSignal = signal ?? undefined;
  if (activeSignal?.aborted) {
    return Promise.reject(abortError(activeSignal));
  }
  const previous = requestQueues.get(key);
  requestDepths.set(key, (requestDepths.get(key) ?? 0) + 1);
  let released = false;
  let releaseHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  const releaseOnce = () => {
    if (released) return;
    released = true;
    releaseHeld();
  };
  const entered = previous ? previous.then(() => {}) : Promise.resolve();
  const tail = entered.then(() => held).then(
    () => {},
    () => {},
  );
  requestQueues.set(key, tail);
  void tail.then(() => {
    const left = (requestDepths.get(key) ?? 1) - 1;
    if (left <= 0) {
      requestDepths.delete(key);
      if (requestQueues.get(key) === tail) requestQueues.delete(key);
    } else {
      requestDepths.set(key, left);
    }
  });
  return new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortError(activeSignal));
      void entered.then(releaseOnce);
    };
    if (activeSignal) {
      activeSignal.addEventListener("abort", onAbort, { once: true });
    }
    void entered.then(() => {
      if (activeSignal) activeSignal.removeEventListener("abort", onAbort);
      if (settled) {
        releaseOnce();
        return;
      }
      if (activeSignal?.aborted) {
        settled = true;
        reject(abortError(activeSignal));
        releaseOnce();
        return;
      }
      settled = true;
      resolve(releaseOnce);
    });
  });
}

/**
 * Hold the slot until the response body is fully consumed, cancelled, aborted
 * or fails. Wraps the body reader directly instead of piping through a
 * TransformStream so backpressure or unconsumed responses cannot leak the slot.
 */
function holdSlotUntilBodyEnds(
  response: Response,
  release: () => void,
  signal?: AbortSignal | null,
): Response {
  const body = response.body;
  if (!body) {
    release();
    return response;
  }
  const activeSignal = signal ?? undefined;
  let done = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const finish = () => {
    if (done) return;
    done = true;
    if (activeSignal) activeSignal.removeEventListener("abort", onAbort);
    release();
  };
  const onAbort = () => {
    void reader?.cancel(activeSignal?.reason).catch(() => {});
    finish();
  };
  if (activeSignal) {
    if (activeSignal.aborted) {
      void body.cancel(activeSignal.reason).catch(() => {});
      finish();
      return response;
    }
    activeSignal.addEventListener("abort", onAbort, { once: true });
  }
  const readable = new ReadableStream<Uint8Array>({
    start() {
      reader = body.getReader();
    },
    async pull(controller) {
      if (!reader) {
        finish();
        controller.close();
        return;
      }
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    cancel(reason) {
      finish();
      return reader ? reader.cancel(reason).catch(() => {}) : Promise.resolve();
    },
  });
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

export type LocalProviderQueueHooks = {
  /** Called immediately before waiting for a queued local slot. */
  onWaitStart?: () => void;
  /** Called once the wait ends (slot acquired, aborted, or failed). */
  onWaitEnd?: () => void;
};

/**
 * Wrap a provider `fetch` so its requests take the endpoint's slot. Returns
 * the input untouched for remote providers and when the setting says the
 * work may run simultaneously.
 */
export function queueLocalProviderFetch(
  provider: { baseUrl?: string } | undefined,
  fetchFn: FetchFunction | undefined,
  hooks?: LocalProviderQueueHooks,
): FetchFunction | undefined {
  if (!fetchFn || scheduling === "simultaneous") return fetchFn;
  const key = localProviderQueueKey(provider ?? {});
  if (!key) return fetchFn;
  return async (input, init) => {
    hooks?.onWaitStart?.();
    let release: () => void;
    try {
      release = await acquireLocalProviderSlot(key, init?.signal);
    } finally {
      hooks?.onWaitEnd?.();
    }
    try {
      return holdSlotUntilBodyEnds(await fetchFn(input, init), release, init?.signal);
    } catch (error) {
      release();
      throw error;
    }
  };
}

/** Test hook: drop every queue and depth counter and reset scheduling. */
export function resetLocalProviderQueues(): void {
  delegateQueues.clear();
  delegateDepths.clear();
  requestQueues.clear();
  requestDepths.clear();
  scheduling = "serial";
}