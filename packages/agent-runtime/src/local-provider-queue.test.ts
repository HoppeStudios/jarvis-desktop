import { beforeEach, describe, expect, it } from "vitest";
import {
  acquireLocalProviderSlot,
  localEndpointScheduling,
  localProviderQueueDepth,
  localProviderQueueKey,
  queueLocalProviderFetch,
  resetLocalProviderQueues,
  runOnLocalProviderQueue,
  setLocalEndpointScheduling,
} from "./local-provider-queue.js";

/** Let queued microtasks and timer callbacks run. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => resetLocalProviderQueues());

describe("localProviderQueueKey", () => {
  it("keys loopback endpoints by scheme, host and port", () => {
    expect(localProviderQueueKey({ baseUrl: "http://127.0.0.1:8081/v1" })).toBe(
      "http://127.0.0.1:8081",
    );
    expect(localProviderQueueKey({ baseUrl: "http://localhost:11434/v1" })).toBe(
      "http://localhost:11434",
    );
    expect(localProviderQueueKey({ baseUrl: "http://[::1]:8081/v1" })).toBe(
      "http://::1:8081",
    );
    expect(localProviderQueueKey({ baseUrl: "http://0.0.0.0:8081" })).toBe(
      "http://0.0.0.0:8081",
    );
  });

  it("defaults the port from the scheme when the URL omits it", () => {
    expect(localProviderQueueKey({ baseUrl: "http://127.0.0.1/v1" })).toBe(
      "http://127.0.0.1:80",
    );
    expect(localProviderQueueKey({ baseUrl: "https://localhost/v1" })).toBe(
      "https://localhost:443",
    );
  });

  it("drops path, query and route differences: the slot belongs to the server", () => {
    expect(
      localProviderQueueKey({ baseUrl: "http://127.0.0.1:8081/v1/chat?a=b" }),
    ).toBe(localProviderQueueKey({ baseUrl: "http://127.0.0.1:8081/other" }));
  });

  it("returns undefined for remote, missing or invalid endpoints", () => {
    expect(
      localProviderQueueKey({ baseUrl: "https://api.example.com/v1" }),
    ).toBeUndefined();
    expect(localProviderQueueKey({ baseUrl: undefined })).toBeUndefined();
    expect(localProviderQueueKey({ baseUrl: "   " })).toBeUndefined();
    expect(localProviderQueueKey({ baseUrl: "not a url" })).toBeUndefined();
    expect(localProviderQueueKey({ baseUrl: "ws://127.0.0.1:8081" })).toBeUndefined();
  });
});

describe("runOnLocalProviderQueue", () => {
  it("runs chained tasks in FIFO order, one at a time", async () => {
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = runOnLocalProviderQueue("key", async () => {
      order.push("first-start");
      await firstGate;
      order.push("first-end");
    });
    const second = runOnLocalProviderQueue("key", async () => {
      order.push("second-start");
    });
    await tick();
    expect(order).toEqual(["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second-start"]);
  });

  it("releases the slot when a task rejects", async () => {
    const order: string[] = [];
    const failing = runOnLocalProviderQueue("key", async () => {
      throw new Error("boom");
    });
    const next = runOnLocalProviderQueue("key", async () => {
      order.push("next");
    });
    await expect(failing).rejects.toThrow("boom");
    await next;
    expect(order).toEqual(["next"]);
    await tick();
    expect(localProviderQueueDepth("key")).toBe(0);
  });

  it("tracks depth while queued and clears it when drained", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = runOnLocalProviderQueue("key", () => gate);
    const second = runOnLocalProviderQueue("key", async () => {});
    expect(localProviderQueueDepth("key")).toBe(2);
    release();
    await Promise.all([first, second]);
    await tick();
    expect(localProviderQueueDepth("key")).toBe(0);
  });

  it("does not let one endpoint block a different endpoint", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocked = runOnLocalProviderQueue("http://127.0.0.1:8081", () => gate);
    const other = runOnLocalProviderQueue("http://127.0.0.1:11434", async () => {});
    await other;
    release();
    await blocked;
  });

  it("returns the task outcome to the caller", async () => {
    await expect(
      runOnLocalProviderQueue("key", async () => 42),
    ).resolves.toBe(42);
  });
});

describe("delegate and HTTP request queue isolation & safety", () => {
  const endpoint = "http://127.0.0.1:8081/v1";
  const key = "http://127.0.0.1:8081";

  it("lets a subagent running inside runOnLocalProviderQueue issue queued HTTP fetches without deadlocking", async () => {
    const order: string[] = [];
    const fetchFn = queueLocalProviderFetch(
      { baseUrl: endpoint },
      async (input) => {
        order.push(`fetch:${String(input)}`);
        return new Response(`ok:${String(input)}`, { status: 200 });
      },
    )!;

    // A concurrent parent HTTP request occupies the HTTP slot briefly while the subagent starts.
    let releaseParent!: () => void;
    const parentGate = new Promise<void>((resolve) => { releaseParent = resolve; });
    const parentReq = fetchFn("parent-1").then(async (res) => {
      await parentGate;
      return res.text();
    });

    const subagentResult = runOnLocalProviderQueue(key, async () => {
      order.push("subagent-start");
      const r1 = await fetchFn("sub-1");
      const t1 = await r1.text();
      const r2 = await fetchFn("sub-2");
      const t2 = await r2.text();
      order.push("subagent-end");
      return [t1, t2];
    });

    await tick();
    releaseParent();
    expect(await parentReq).toBe("ok:parent-1");
    expect(await subagentResult).toEqual(["ok:sub-1", "ok:sub-2"]);
    expect(order).toEqual(["subagent-start", "fetch:parent-1", "fetch:sub-1", "fetch:sub-2", "subagent-end"]);
  });

  it("serializes concurrent queued HTTP fetches until the streamed body ends", async () => {
    const order: string[] = [];
    let pushSecondChunk!: () => void;
    const fetchFn = queueLocalProviderFetch(
      { baseUrl: endpoint },
      async (input) => {
        order.push(`start:${String(input)}`);
        if (input === "first") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("a"));
              pushSecondChunk = () => {
                controller.enqueue(new TextEncoder().encode("b"));
                controller.close();
              };
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response("second", { status: 200 });
      },
    )!;

    const r1Promise = fetchFn("first");
    const r2Promise = fetchFn("second");
    const r1 = await r1Promise;
    const reader = r1.body!.getReader();
    await reader.read(); // "a"
    await tick();
    expect(order).toEqual(["start:first"]);

    pushSecondChunk();
    while (!(await reader.read()).done) { /* drain */ }

    const r2 = await r2Promise;
    expect(await r2.text()).toBe("second");
    expect(order).toEqual(["start:first", "start:second"]);
  });

  it("rejects immediately when aborted while waiting and unblocks subsequent callers", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const release = await acquireLocalProviderSlot(key);
    releaseFirst = release;

    const abortController = new AbortController();
    const hooksEvents: string[] = [];
    const fetchFn = queueLocalProviderFetch(
      { baseUrl: endpoint },
      async (input) => {
        order.push(String(input));
        return new Response("ok", { status: 200 });
      },
      {
        onWaitStart: () => hooksEvents.push("start"),
        onWaitEnd: () => hooksEvents.push("end"),
      },
    )!;

    const abortedWait = fetchFn("aborted", { signal: abortController.signal });
    const nextWait = fetchFn("next");
    await tick();
    abortController.abort(new Error("Cancelled while queued"));
    await expect(abortedWait).rejects.toThrow("Cancelled while queued");
    expect(hooksEvents).toEqual(["start", "start", "end"]);

    releaseFirst();
    const res = await nextWait;
    expect(await res.text()).toBe("ok");
    expect(order).toEqual(["next"]);
    expect(hooksEvents).toEqual(["start", "start", "end", "end"]);
  });

  it("releases the slot immediately when a streamed response body is cancelled", async () => {
    const fetchFn = queueLocalProviderFetch(
      { baseUrl: endpoint },
      async (input) => {
        if (input === "streaming") {
          const endless = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("chunk"));
            },
          });
          return new Response(endless, { status: 200 });
        }
        return new Response("after-cancel", { status: 200 });
      },
    )!;

    const r1 = await fetchFn("streaming");
    const r2Promise = fetchFn("after");
    await tick();
    await r1.body!.cancel();
    const r2 = await r2Promise;
    expect(await r2.text()).toBe("after-cancel");
  });

  it("bypasses both delegate and request queues when scheduling is simultaneous", async () => {
    setLocalEndpointScheduling("simultaneous");
    expect(localEndpointScheduling()).toBe("simultaneous");

    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const d1 = runOnLocalProviderQueue(key, async () => {
      order.push("d1");
      await gate;
    });
    const d2 = runOnLocalProviderQueue(key, async () => {
      order.push("d2");
    });
    expect(localProviderQueueDepth(key)).toBe(0);
    await d2;
    expect(order).toEqual(["d1", "d2"]);
    releaseFirst();
    await d1;

    const rawFetch = async () => new Response("ok", { status: 200 });
    expect(queueLocalProviderFetch({ baseUrl: endpoint }, rawFetch)).toBe(rawFetch);
  });
});