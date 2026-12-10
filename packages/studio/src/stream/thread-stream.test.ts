// Same-server thread lifecycle unit tests. Only this file mocks followStudioRun; the real-route
// continuation proof lives in thread-continuation.test.ts and imports no helper from this file.
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import type { JsonObject } from "@omega/core";
import { StudioSseParser, type StudioRunStatus, type StudioSseFrame } from "@omega/studio-protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StudioRunRegistry, type ActiveStudioRun } from "../active-runs.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { followStudioRun, type StudioRunFollower, type StudioRunSink } from "./run-follow.js";
import { StudioOpenStreams } from "./sse-writer.js";
import { serveThreadStream } from "./thread-stream.js";

vi.mock("./run-follow.js", () => ({ followStudioRun: vi.fn() }));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

interface Attachment {
  runId: string;
  after: number;
  sink: StudioRunSink;
  stop: ReturnType<typeof vi.fn>;
}

function harness(runIds: string[] = ["A"], lastEventId?: string, query = "") {
  const threadId = "thread-unit";
  const registry = new StudioRunRegistry();
  const touches = new Set<(id: string) => void>();
  const actualOnTouch = registry.onTouch.bind(registry);
  vi.spyOn(registry, "onTouch").mockImplementation((listener) => {
    touches.add(listener);
    const remove = actualOnTouch(listener);
    return () => { touches.delete(listener); remove(); };
  });
  const links = new Set<(id: string) => void>();
  const membership = new Map(runIds.map((id) => [id, threadId]));
  const histories = new Map<string, JsonObject[]>();
  const statuses = new Map<string, StudioRunStatus>();
  const calls: Attachment[] = [];
  const frames: StudioSseFrame[] = [];
  const emitter = new EventEmitter();
  const streams = new StudioOpenStreams();
  const parser = new StudioSseParser((frame) => frames.push(frame));
  let ended = false;
  let onWrite: (() => void) | undefined;
  const response = Object.assign(emitter, {
    destroyed: false,
    writableLength: 0,
    get writableEnded() { return ended; },
    writeHead() { return response; },
    flushHeaders() {},
    write(text: string) { parser.push(text); onWrite?.(); return true; },
    end() { ended = true; return response; },
    destroy() { response.destroyed = true; emitter.emit("close"); return response; }
  });
  // Object.assign copies accessor values; define this one as a live response property instead.
  Object.defineProperty(response, "writableEnded", { get: () => ended, configurable: true });
  const state = {
    reads: { registry }, heartbeatMs: 0, streams,
    devStore: {
      threads: {
        get: (id: string) => id === threadId ? { id: threadId } : undefined,
        runsOf: (id: string) => [...membership].filter(([, owner]) => owner === id).map(([runId]) => runId),
        linkOf: (id: string) => membership.has(id) ? { runId: id, threadId: membership.get(id) } : undefined,
        onRunLinked: (_id: string, listener: (id: string) => void) => {
          links.add(listener);
          return () => { links.delete(listener); };
        }
      },
      events: {
        count: (id: string) => histories.get(id)?.length ?? 0,
        list: (id: string, after = 0) => (histories.get(id) ?? []).map((event, index) => ({ seq: index + 1, event })).filter((item) => item.seq > after)
      },
      index: { get: (id: string) => ({ id, status: statuses.get(id) ?? "waiting" }) },
      runStore: {
        events: { count: async (id: string) => histories.get(id)?.length ?? 0 },
        index: { get: async (id: string) => ({ id, status: statuses.get(id) ?? "waiting" }) }
      }
    }
  } as unknown as StudioServerState;
  const context = {
    req: { headers: lastEventId === undefined ? {} : { "last-event-id": lastEventId } },
    res: response as unknown as ServerResponse,
    reply: { stream: () => response }, state,
    url: new URL(`http://127.0.0.1/studio/v1/threads/${threadId}/stream${query}`), params: { threadId }
  } as unknown as StudioRouteContext;
  let construct: ((call: Attachment) => Promise<void> | void) | undefined;
  vi.mocked(followStudioRun).mockImplementation((_state, runId, after, sink): StudioRunFollower => {
    const call: Attachment = { runId, after, sink, stop: vi.fn() };
    calls.push(call);
    const ready = construct?.(call);
    return { ready: ready ?? Promise.resolve(), stop: call.stop };
  });
  const replay = (call: Attachment) => {
    for (const item of state.devStore.events.list(call.runId, call.after)) call.sink.event(item.seq, item.event);
    call.sink.replayed(histories.get(call.runId)?.length ?? null);
    if (!registry.active.has(call.runId)) call.sink.end(statuses.get(call.runId) ?? "waiting");
  };
  construct = replay;
  return {
    state, registry, calls, frames, links, touches, streams, histories, statuses, replay,
    open: () => serveThreadStream(context, threadId),
    construct: (fn: typeof construct) => { construct = fn; },
    onWrite: (fn: () => void) => { onWrite = fn; },
    disconnect: () => { response.destroyed = true; emitter.emit("close"); },
    closed: () => response.destroyed || ended,
    activate: (id: string) => {
      // The thread coordinator only needs attempt identity; following is mocked in this file.
      const active = { events: [...(histories.get(id) ?? [])] } as unknown as ActiveStudioRun;
      registry.active.set(id, active);
      registry.touch(id);
      return active;
    },
    park: (id: string) => { registry.active.delete(id); registry.touch(id); },
    link: (id: string) => {
      membership.set(id, threadId);
      for (const listener of [...links]) listener(id);
    },
    ids: () => frames.filter((frame) => frame.id !== undefined).map((frame) => frame.id!),
    replayMarkers: () => frames.filter((frame) => frame.event === "studio.replayed")
  };
}

const event = (label: string): JsonObject => ({ kind: "workflow.step.started", nodeId: label });
beforeEach(() => { vi.mocked(followStudioRun).mockReset(); });

describe("thread stream same-server lifecycle (mock follower)", () => {
  it("R20-RED-01 reattaches the same run after an observed waiting end without a second link", async () => {
    const h = harness();
    h.histories.set("A", [event("one"), event("two")]);
    try {
      await h.open();
      expect(h.frames.slice(-2).map((frame) => frame.event)).toEqual(["studio.replayed", "studio.end"]);
      expect(JSON.parse(h.frames.at(-1)!.data)).toMatchObject({ runId: "A", status: "waiting" });
      const old = h.calls[0]!;
      h.activate("A"); // No link callback: the durable run id already belongs to this thread.
      expect(h.calls.map((call) => [call.runId, call.after])).toEqual([["A", 0], ["A", 2]]);
      expect(old.stop).toHaveBeenCalledTimes(1); // The synchronous initial end must not retain its handle.
      const current = h.calls[1]!;
      h.registry.touch("A");
      h.registry.touch("A");
      expect(h.calls).toHaveLength(2); // Repeated notifications of this attempt are not new followers.
      old.sink.event(99, event("stale"));
      old.sink.end("waiting"); // A superseded callback cannot clear the current attempt's slot.
      current.sink.event(2, event("duplicate"));
      h.histories.get("A")!.push(event("three"));
      current.sink.event(3, event("three"));
      current.sink.event(3, event("duplicate-three"));
      expect(h.ids()).toEqual(["A:1", "A:2", "A:3"]);
      expect(h.frames.filter((frame) => frame.event === "studio.end")).toHaveLength(1);
      current.sink.end("paused");
      h.park("A");

      // Many attempts, not many retained handles. Each attempt begins with the durable history and
      // advances only this run's cursor; old handles must be released before another is installed.
      for (let seq = 4; seq <= 20; seq += 1) {
        h.activate("A");
        const next = h.calls.at(-1)!;
        expect(next.after).toBe(seq - 1);
        expect(h.calls.filter((call) => call.stop.mock.calls.length === 0)).toHaveLength(1);
        h.histories.get("A")!.push(event(String(seq)));
        next.sink.event(seq, event(String(seq)));
        next.sink.end("paused");
        h.park("A");
        expect(next.stop).toHaveBeenCalledTimes(1);
      }
      expect(h.ids()).toEqual(Array.from({ length: 20 }, (_, index) => `A:${index + 1}`));
      expect(h.replayMarkers()).toHaveLength(1);
      expect(h.closed()).toBe(false);
      const count = h.calls.length;
      h.disconnect();
      expect(h.links.size).toBe(0);
      expect(h.touches.size).toBe(0);
      h.activate("A");
      expect(h.calls).toHaveLength(count);
      for (const call of h.calls) expect(call.stop).toHaveBeenCalledTimes(1);
    } finally { h.disconnect(); }
  });

  it("R20-RED-03 coalesces resume touches during initial replay without losing a completed short attempt", async () => {
    const h = harness();
    const replayGate = deferred();
    h.histories.set("A", [event("one")]);
    h.construct((call) => { h.replay(call); return h.calls.length === 1 ? replayGate.promise : undefined; });
    const opening = h.open();
    try {
      expect(h.ids()).toEqual(["A:1"]);
      h.activate("A");
      h.registry.touch("A");
      h.histories.get("A")!.push(event("two"));
      h.park("A");
      h.activate("A");
      h.registry.touch("A");
      h.histories.get("A")!.push(event("three"));
      h.park("A"); // Both short attempts ended before initial replay could finish.
      replayGate.resolve();
      await opening;
      expect(h.calls.map((call) => call.after)).toEqual([0, 1]);
      expect(h.ids()).toEqual(["A:1", "A:2", "A:3"]);
      expect(h.replayMarkers()).toHaveLength(1);
      expect(JSON.parse(h.replayMarkers()[0]!.data)).toMatchObject({ lastEventId: "A:1" });
      expect(h.frames.filter((frame) => frame.id !== undefined || frame.event === "studio.replayed")
        .map((frame) => frame.id ?? frame.event)).toEqual(["A:1", "studio.replayed", "A:2", "A:3"]);
      for (const call of h.calls) expect(call.stop).toHaveBeenCalledTimes(1);
      expect(h.closed()).toBe(false);
    } finally { replayGate.resolve(); h.disconnect(); await opening; }
  });

  it("drains a run that was active at the start of replay but finished before its follower attached", async () => {
    const h = harness(["A", "B"], undefined, "?untilIdle=afterLive");
    h.histories.set("A", [event("one")]);
    h.histories.set("B", [event("two")]);
    h.activate("B");
    const opening = h.open();
    try {
      expect(h.calls.map((call) => call.runId)).toEqual(["A"]);
      h.park("B");
      await opening;
      expect(h.ids()).toEqual(["A:1", "B:1"]);
      expect(h.closed()).toBe(true);
    } finally { h.disconnect(); }
  });

  it("fetches runs linked during replay in thread order despite a slow read", async () => {
    const h = harness();
    const slow = deferred();
    h.histories.set("A", [event("one")]);
    h.histories.set("B", [event("two")]);
    h.histories.set("C", [event("three")]);
    h.construct((call) => call.runId === "B" ? slow.promise.then(() => h.replay(call)) : h.replay(call));
    const opening = h.open();
    try {
      h.link("B");
      await Promise.resolve();
      h.link("C");
      expect(h.calls.map((call) => call.runId)).toEqual(["A", "B"]);
      slow.resolve();
      await opening;
      expect(h.ids()).toEqual(["A:1", "B:1", "C:1"]);
    } finally { slow.resolve(); h.disconnect(); await opening; }
  });

  it("delivers a live failure after its buffered event and the replay marker", async () => {
    const h = harness(["A", "B"]);
    const slow = deferred();
    h.activate("A");
    h.histories.set("A", [event("one")]);
    h.histories.set("B", [event("two")]);
    h.construct((call) => call.runId === "B" ? slow.promise.then(() => h.replay(call)) : h.replay(call));
    const opening = h.open();
    try {
      await Promise.resolve();
      h.calls[0]!.sink.event(2, event("live"));
      h.calls[0]!.sink.error("attempt failed");
      slow.resolve();
      await opening;
      expect(h.frames.filter((frame) => frame.event !== "studio.end").map((frame) => frame.id ?? frame.event))
        .toEqual(["A:1", "B:1", "studio.replayed", "A:2", "studio.error"]);
    } finally { slow.resolve(); h.disconnect(); await opening; }
  });

  it("does not advertise an unsent event ID when no stored event matches the mode", async () => {
    const h = harness(["A"], undefined, "?streamMode=custom");
    h.histories.set("A", [event("unprojected")]);
    try {
      await h.open();
      expect(h.ids()).toEqual([]);
      expect(JSON.parse(h.replayMarkers()[0]!.data)).toMatchObject({ lastEventId: null });
    } finally { h.disconnect(); }
  });

  it("R20-RED-05 a writer closed inside a synchronous follower callback stops the returned handle", async () => {
    const h = harness();
    h.histories.set("A", [event("one")]);
    h.onWrite(() => h.disconnect());
    try {
      await h.open();
      expect(h.closed()).toBe(true);
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]!.stop).toHaveBeenCalledTimes(1);
      expect(h.links.size).toBe(0);
      expect(h.touches.size).toBe(0);
      h.activate("A");
      expect(h.calls).toHaveLength(1);
    } finally { h.disconnect(); for (const call of h.calls) if (call.stop.mock.calls.length === 0) call.stop(); }
  });

  it("R20-CONTROL-01 unrelated touches are ignored and a new run joins after a terminal run", async () => {
    const h = harness();
    h.histories.set("A", [event("a")]);
    h.statuses.set("A", "succeeded");
    try {
      await h.open();
      h.activate("other-thread-run");
      h.activate("stateless-run");
      expect(h.calls.map((call) => call.runId)).toEqual(["A"]);
      expect(h.closed()).toBe(false);
      h.histories.set("B", [event("b")]);
      h.activate("B"); // First-event touch precedes the new run's link, as it does in production.
      h.link("B");
      h.registry.touch("B");
      expect(h.calls.map((call) => call.runId)).toEqual(["A", "B"]);
      expect(h.ids()).toEqual(["A:1", "B:1"]);
      expect(h.replayMarkers()).toHaveLength(1);
    } finally { h.disconnect(); }
  });

  it("R20-CONTROL-02 a known cursor replays only its per-run suffix and all later runs", async () => {
    const h = harness(["A", "B"], "A:2");
    h.histories.set("A", [event("a1"), event("a2"), event("a3")]);
    h.histories.set("B", [event("b1"), event("b2")]);
    try {
      await h.open();
      expect(h.calls.map((call) => [call.runId, call.after])).toEqual([["A", 2], ["B", 0]]);
      expect(h.ids()).toEqual(["A:3", "B:1", "B:2"]);
      expect(new Set(h.ids()).size).toBe(h.ids().length);
      expect(h.replayMarkers()).toHaveLength(1);
    } finally { h.disconnect(); }
  });

  it("R20-CONTROL-03 an unknown run-qualified cursor falls back to the first linked run", async () => {
    const h = harness(["A", "B"], "unknown:7");
    h.histories.set("A", [event("a")]);
    h.histories.set("B", [event("b")]);
    try {
      await h.open();
      expect(h.calls.map((call) => [call.runId, call.after])).toEqual([["A", 0], ["B", 0]]);
      expect(h.ids()).toEqual(["A:1", "B:1"]);
    } finally { h.disconnect(); }
  });

  it("R20-LIMIT-01 a later-run cursor skips earlier-run continuation history (not global replay parity)", async () => {
    const h = harness(["A", "B"], "B:1");
    // A:2 was appended while disconnected after the client had received B:1. The current wire
    // cursor cannot express A's older high-water mark, so this is an explicit limitation, not lossless replay.
    h.histories.set("A", [event("a-before"), event("a-continuation-while-disconnected")]);
    h.histories.set("B", [event("b-before"), event("b-after")]);
    try {
      await h.open();
      expect(h.calls.map((call) => [call.runId, call.after])).toEqual([["B", 1]]);
      expect(h.ids()).toEqual(["B:2"]);
    } finally { h.disconnect(); }
  });

  it("A7-a0.1 a disconnect while the skipped prefix's cursor is read ends the stream quietly", async () => {
    // Two runs in the skipped prefix: the second cursor is read after the client already left.
    const h = harness(["A", "C", "B"], "B:1");
    h.histories.set("A", [event("a-before")]);
    h.histories.set("C", [event("c-before")]);
    h.histories.set("B", [event("b-before"), event("b-after")]);
    // The run store answers on a later tick, as one over a network database does; the client leaves meanwhile.
    const runStore = (h.state.devStore as unknown as { runStore: { events: { count: (id: string) => Promise<number> } } }).runStore;
    runStore.events.count = async (id: string) => {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      h.disconnect();
      return h.histories.get(id)?.length ?? 0;
    };
    await expect(h.open()).resolves.toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  it("R20-CONTROL-04 malformed thread cursors fail before opening a follower", async () => {
    const h = harness(["A"], "not-a-run-qualified-cursor");
    try {
      await expect(h.open()).rejects.toMatchObject({ code: "invalid_request" });
      expect(h.calls).toHaveLength(0);
      expect(h.frames).toHaveLength(0);
    } finally { h.disconnect(); }
  });

  it("R20-CONTROL-05 disconnect during replay unsubscribes and cannot attach queued work", async () => {
    const h = harness();
    const gate = deferred();
    h.construct(() => gate.promise);
    const opening = h.open();
    try {
      h.link("B");
      h.activate("A");
      h.disconnect();
      expect(h.links.size).toBe(0);
      expect(h.touches.size).toBe(0);
      expect(h.calls[0]!.stop).toHaveBeenCalledTimes(1);
      h.link("C");
      h.activate("A");
      gate.resolve();
      await opening;
      expect(h.calls).toHaveLength(1);
      expect(h.replayMarkers()).toHaveLength(0);
    } finally { gate.resolve(); h.disconnect(); await opening; }
  });

  it("R20-CONTROL-06 server close stops live handles and removes both observer kinds", async () => {
    const h = harness(["A", "B"]);
    h.activate("A");
    h.activate("B");
    try {
      await h.open();
      h.streams.closeAll();
      expect(h.closed()).toBe(true);
      expect(h.links.size).toBe(0);
      expect(h.touches.size).toBe(0);
      for (const call of h.calls) expect(call.stop).toHaveBeenCalledTimes(1);
      h.activate("A");
      h.link("C");
      expect(h.calls).toHaveLength(2);
    } finally { h.disconnect(); }
  });

  it("R20-RED-06 a queued later run does not hold back the replay marker or a resumed earlier run", async () => {
    const h = harness(["A", "B"]);
    const queued = deferred();
    h.histories.set("A", [event("one")]);
    h.statuses.set("B", "queued");
    h.construct((call) => {
      if (call.runId !== "B") { h.replay(call); return undefined; }
      call.sink.replayed(null); // B's stored part is empty; its follower stays not-ready while B is queued.
      return queued.promise;
    });
    const opening = h.open();
    try {
      await vi.waitFor(() => expect(h.replayMarkers()).toHaveLength(1));
      h.activate("A"); // A local resume of A while B is still queued behind it.
      expect(h.calls.map((call) => [call.runId, call.after])).toEqual([["A", 0], ["B", 0], ["A", 1]]);
      h.calls[2]!.sink.event(2, event("two"));
      expect(h.ids()).toEqual(["A:1", "A:2"]);
      expect(h.calls[1]!.stop).not.toHaveBeenCalled();
      expect(h.closed()).toBe(false);
    } finally { queued.resolve(); h.disconnect(); await opening; }
  });
});
