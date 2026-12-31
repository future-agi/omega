// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { StudioClient } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import type { StudioConnection } from "../connection/connection.js";
import { FrameItemAccumulator, useFrameItems, type StreamItems } from "./useFrameItems.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("FrameItemAccumulator", () => {
  it("replays 300k indexed frames without scanning the accumulated list", () => {
    const frames = 300_000;
    let keyCalls = 0;
    let sameCalls = 0;
    const accumulator = new FrameItemAccumulator<{ sequence: number }>(
      () => {
        sameCalls += 1;
        return false;
      },
      (item) => {
        keyCalls += 1;
        return item.sequence;
      },
    );

    for (let sequence = 0; sequence < frames; sequence += 1) accumulator.add({ sequence });
    for (let sequence = 0; sequence < frames; sequence += 1) accumulator.add({ sequence });

    document.body.dataset.replayedFrames = String(accumulator.items.length);
    expect(accumulator.items).toHaveLength(frames);
    expect(keyCalls).toBe(frames * 2);
    expect(sameCalls).toBe(0);
    expect(document.body.dataset.replayedFrames).toBe("300000");
  });
});

type StreamHandlers = Parameters<StudioClient["streamRunModes"]>[2];
type ReplayItem = { readonly sequence: number };

interface ReplayResult {
  readonly frames: number;
  readonly elapsedMs: number;
  readonly peakHeapDelta: number;
  readonly items: number;
  readonly state: StreamItems<ReplayItem>["state"];
  readonly lastSequence: number | undefined;
}

async function mountedReplay(frames: number): Promise<ReplayResult> {
  let handlers: StreamHandlers | undefined;
  const done = new Promise<void>(() => undefined);
  const streamRunModes = (_runId: string, _modes: readonly string[], options: StreamHandlers) => {
    handlers = options;
    return { done, close: () => undefined, lastEventId: () => undefined } as ReturnType<
      StudioClient["streamRunModes"]
    >;
  };
  const connection = {
    api: { streamRunModes },
    epoch: 0,
    gate: { kind: "ready" as const },
    hasKey: true,
    offer: undefined,
    offerRefused: undefined,
    subscribe: () => () => undefined,
    subscribeOffer: () => () => undefined,
    probe: async () => undefined,
    networkBack: () => undefined,
    networkGone: () => undefined,
    report: () => undefined,
  } as unknown as StudioConnection;
  let latest: StreamItems<ReplayItem> = { items: [], state: "idle" };
  const record = (value: StreamItems<ReplayItem>) => {
    latest = value;
  };
  function Probe(): ReturnType<typeof createElement> {
    const value = useFrameItems({
      runId: "studio-replay",
      mode: "events",
      read: (frame) => ({ sequence: frame.seq }),
      key: (item) => item.sequence,
      same: (a, b) => a.sequence === b.sequence,
    });
    useEffect(() => record(value), [value]);
    return createElement("output", { "data-items": value.items.length, "data-state": value.state });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  const before = process.memoryUsage().heapUsed;
  let peakHeap = before;
  const started = performance.now();
  try {
    await act(async () => {
      root.render(
        createElement(ConnectionProvider, { connection, children: createElement(Probe) }),
      );
      await Promise.resolve();
    });
    expect(handlers).toBeDefined();
    await act(async () => {
      for (let sequence = 0; sequence < frames; sequence += 1) {
        handlers!.onFrame({
          id: String(sequence),
          event: "events",
          data: JSON.stringify({
            mode: "events",
            runId: "studio-replay",
            seq: sequence,
            ns: [],
            data: {},
          }),
        });
        if ((sequence & 4095) === 0) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
      }
      handlers!.onFrame({ id: undefined, event: "studio.replayed", data: "{}" });
      handlers!.onFrame({ id: undefined, event: "studio.end", data: "{}" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    return {
      frames,
      elapsedMs: performance.now() - started,
      peakHeapDelta: peakHeap - before,
      items: latest.items.length,
      state: latest.state,
      lastSequence: latest.items.at(-1)?.sequence,
    };
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

describe("mounted useFrameItems replay", () => {
  it("keeps the terminal item and state when 300,000 frames are replayed", async () => {
    const result = await mountedReplay(300_000);
    expect(result.items).toBe(300_000);
    expect(result.lastSequence).toBe(299_999);
    expect(result.state).toBe("ended");
    expect(result.peakHeapDelta).toBeLessThan(300_000 * 1_024);
  }, 60_000);

  it("scales frame publication linearly", async () => {
    const small = await mountedReplay(30_000);
    const large = await mountedReplay(300_000);
    expect(large.items).toBe(300_000);
    expect(large.state).toBe("ended");
    expect(large.elapsedMs / large.frames).toBeLessThan((small.elapsedMs / small.frames) * 2);
    expect(large.peakHeapDelta).toBeLessThan(Math.max(small.peakHeapDelta * 20, 300_000 * 1_024));
  }, 60_000);
});
