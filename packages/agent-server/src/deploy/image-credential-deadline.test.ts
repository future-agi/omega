// Deterministic response stream and clocks only; no live control plane is contacted.
import { performance } from "node:perf_hooks";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import { ControlPlaneError, deployToControlPlane } from "./control-plane.js";

const BUNDLE: ProjectBundle = {
  root: "/fixed-fake-project", files: [], excluded: [], archive: Buffer.from("fixed-fake-bundle"),
  sha256: "b".repeat(64), contentSha256: "c".repeat(64)
};

// Restore spies before uninstalling the fake timers.
afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

it("a received 400 stays a refusal when the overall deadline fires during the body read", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const clock = vi.spyOn(performance, "now");
  for (const timeoutMs of [500, 1_500]) {
    clock.mockReturnValue(0);
    const cancel = vi.fn(), onStatus = vi.fn(), onAccessToken = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"error":')); }, cancel
    });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status: 400 }));
    const result = deployToControlPlane({
      baseUrl: "https://deploy.example", token: "synthetic-control-token", name: "image-fixture", bundle: BUNDLE,
      image: `registry.example/team/agent@sha256:${"a".repeat(64)}`, imageCredential: "REGISTRY_PULL",
      timeoutMs, fetch, onStatus, onAccessToken
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(body.locked).toBe(true);
    expect(vi.getTimerCount()).toBe(2);

    // Fire both timers before promise continuations: overall-first, then diagnostics-first.
    // Advancing the monotonic clock separately makes the overall deadline actually expire.
    clock.mockReturnValue(timeoutMs);
    vi.advanceTimersByTime(Math.max(timeoutMs, 1_000));
    const error = await result;
    const order = timeoutMs < 1_000 ? "overall-first" : "diagnostics-first";
    expect.soft(error, order).toBeInstanceOf(ControlPlaneError);
    expect.soft(error, order).toMatchObject({
      status: 400, timedOut: false, message: "The control plane refused the deploy (400)."
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(onStatus).not.toHaveBeenCalled();
    expect(onAccessToken).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  }
});
