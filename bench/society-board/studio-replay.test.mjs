import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { register } from "tsx/esm/api";
import { buildEvents } from "./run-bench.mjs";

register();

const FRAME_COUNT = 300_000;
const SMALL_FRAME_COUNT = 30_000;

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://studio-replay.test/",
  });
  const names = ["window", "document", "navigator", "HTMLElement", "Node"];
  const previous = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  const setGlobal = (name, value) =>
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  setGlobal("window", dom.window);
  setGlobal("document", dom.window.document);
  setGlobal("navigator", dom.window.navigator);
  setGlobal("HTMLElement", dom.window.HTMLElement);
  setGlobal("Node", dom.window.Node);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return () => {
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, descriptor);
    }
  };
}

async function runReplay(events, modules) {
  const frames = events.length;
  const { act, createElement, useEffect } = modules.react;
  const { createRoot } = modules.dom;
  const { ConnectionProvider } = modules.provider;
  const { useFrameItems } = modules.hook;
  const board = new modules.board.SocietyBoardModel({
    clock: () => Date.parse("2026-01-01T00:00:00.000Z") + frames + 1,
    lineCap: 12,
  });
  let handlers;
  const streamRunModes = (_runId, _modes, options) => {
    handlers = options;
    return {
      done: new Promise(() => undefined),
      close() {},
      lastEventId() {
        return undefined;
      },
    };
  };
  const connection = {
    api: { streamRunModes },
    epoch: 0,
    gate: { kind: "ready" },
    hasKey: true,
    offer: undefined,
    offerRefused: undefined,
    subscribe() {
      return () => undefined;
    },
    subscribeOffer() {
      return () => undefined;
    },
    probe: async () => undefined,
    networkBack() {},
    networkGone() {},
    report() {},
  };
  let latest;
  function Probe() {
    const value = useFrameItems({
      runId: "studio-replay",
      mode: "events",
      read: (frame) => {
        board.apply(frame.data);
        return { sequence: frame.seq };
      },
      key: (item) => item.sequence,
      same: (a, b) => a.sequence === b.sequence,
    });
    useEffect(() => {
      latest = value;
    }, [value]);
    return createElement("output", { "data-items": value.items.length, "data-state": value.state });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const beforeHeap = process.memoryUsage().heapUsed;
  let peakHeap = beforeHeap;
  const started = performance.now();
  try {
    await act(async () => {
      root.render(createElement(ConnectionProvider, { connection }, createElement(Probe)));
      await Promise.resolve();
    });
    assert.ok(handlers, "the mounted hook must subscribe to the replay stream");
    await act(async () => {
      for (let sequence = 0; sequence < frames; sequence += 1) {
        handlers.onFrame({
          id: String(sequence),
          event: "events",
          data: JSON.stringify({
            mode: "events",
            runId: "studio-replay",
            seq: sequence,
            ns: [],
            data: events[sequence],
          }),
        });
        if ((sequence & 4095) === 0) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
      }
      handlers.onFrame({ id: undefined, event: "studio.replayed", data: "{}" });
      handlers.onFrame({ id: undefined, event: "studio.end", data: "{}" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    const output = host.querySelector("output");
    return {
      frames,
      elapsedMs: performance.now() - started,
      peakHeapDelta: peakHeap - beforeHeap,
      items: Number(output?.dataset.items ?? latest?.items.length ?? 0),
      state: output?.dataset.state ?? latest?.state,
      lastSequence: latest?.items.at(-1)?.sequence,
      members: board.members.size,
      failed: board.view({ rows: 40 }).totals.failed,
      maxMemberLines: Math.max(...[...board.members.values()].map((member) => member.lines.length)),
    };
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

test(
  "mounted Studio replay of 300,000 frames is linear and terminal-safe",
  async () => {
    const restore = installDom();
    try {
      const react = await import(
        pathToFileURL(path.resolve("packages/studio-ui/node_modules/react/index.js")).href
      );
      const dom = await import(
        pathToFileURL(path.resolve("packages/studio-ui/node_modules/react-dom/client.js")).href
      );
      globalThis.React = react;
      const provider = await import(
        "../../packages/studio-ui/src/connection/ConnectionProvider.tsx"
      );
      const hook = await import("../../packages/studio-ui/src/tree/useFrameItems.ts");
      const board = await import(
        pathToFileURL(path.resolve("packages/studio-protocol/dist/society-board.js")).href
      );
      const modules = { react, dom, provider, hook, board };
      const small = await runReplay(buildEvents(SMALL_FRAME_COUNT / 60), modules);
      const large = await runReplay(buildEvents(FRAME_COUNT / 60), modules);
      assert.equal(large.items, FRAME_COUNT);
      assert.equal(large.lastSequence, FRAME_COUNT - 1);
      assert.equal(large.state, "ended");
      assert.equal(large.members, 5_000);
      assert.equal(large.failed, 500);
      assert.ok(large.maxMemberLines <= 12);
      assert.ok(
        large.elapsedMs / large.frames < (small.elapsedMs / small.frames) * 2,
        `replay cost grew from ${small.elapsedMs / small.frames}ms/frame to ${large.elapsedMs / large.frames}ms/frame`,
      );
      assert.ok(
        large.peakHeapDelta < 256 * 1024 * 1024,
        `peak heap delta ${large.peakHeapDelta} exceeded bound`,
      );
      process.stdout.write(`${JSON.stringify({ small, large })}\n`);
    } finally {
      restore();
    }
  },
  { timeout: 120_000 },
);
