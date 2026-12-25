import { beforeEach, describe, expect, it } from "vitest";
import {
  localProviderQueueDepth,
  localProviderQueueKey,
  resetLocalProviderQueues,
  runOnLocalProviderQueue,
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