// A thread stream in `values` mode reads the turns before a run when the run starts to be followed, and a run linked while another
// ends is not lost in that read: the stream stays open for it and ends after it. The follower and the run view are stand-ins.
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { StudioSseParser, type StudioSseFrame } from "@omega/studio-protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StudioRunRegistry, type ActiveStudioRun } from "../active-runs.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { readRunView } from "../threads/run-views.js";
import { followStudioRun, type StudioRunSink } from "./run-follow.js";
import { StudioOpenStreams } from "./sse-writer.js";
import { serveThreadStream } from "./thread-stream.js";

vi.mock("./run-follow.js", () => ({ followStudioRun: vi.fn() }));
vi.mock("../threads/run-views.js", () => ({ readRunView: vi.fn() }));

const THREAD = "thread-values";

function harness(runIds: string[]) {
  const registry = new StudioRunRegistry();
  const links = new Set<(id: string) => void>();
  const membership = new Set(runIds);
  const frames: StudioSseFrame[] = [];
  const emitter = new EventEmitter();
  let ended = false;
  const parser = new StudioSseParser((frame) => frames.push(frame));
  const response = Object.assign(emitter, {
    destroyed: false, writableLength: 0, writeHead() { return response; }, flushHeaders() {},
    write(text: string) { parser.push(text); return true; }, end() { ended = true; return response; },
    destroy() { response.destroyed = true; emitter.emit("close"); return response; }
  });
  Object.defineProperty(response, "writableEnded", { get: () => ended, configurable: true });
  const state = {
    reads: { registry }, heartbeatMs: 0, streams: new StudioOpenStreams(),
    devStore: {
      threads: {
        get: (id: string) => id === THREAD ? { id: THREAD } : undefined,
        runsOf: () => [...membership],
        onRunLinked: (_id: string, listener: (id: string) => void) => { links.add(listener); return () => { links.delete(listener); }; }
      },
      records: { threads: { runsOf: async () => [...membership] } },
      lineageRecords: { get: async () => undefined },
      policies: { get: () => undefined },
      runStore: { events: { count: async () => 0 } }
    }
  } as unknown as StudioServerState;
  const context = {
    req: { headers: {} }, res: response as unknown as ServerResponse, reply: { stream: () => response }, state,
    url: new URL(`http://127.0.0.1/studio/v1/threads/${THREAD}/stream?streamMode=values&untilIdle=true`), params: { threadId: THREAD }
  } as unknown as StudioRouteContext;
  const sinks = new Map<string, StudioRunSink>();
  vi.mocked(followStudioRun).mockImplementation((_state, runId, _after, sink) => {
    sinks.set(runId, sink);
    return { ready: Promise.resolve(), stop: () => undefined };
  });
  const activate = (id: string) => { registry.active.set(id, {} as unknown as ActiveStudioRun); registry.touch(id); };
  return {
    sinks, frames, open: () => serveThreadStream(context, THREAD), activate,
    link: (id: string) => { membership.add(id); for (const listener of [...links]) listener(id); },
    closed: () => ended || response.destroyed
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
beforeEach(() => { vi.mocked(followStudioRun).mockReset(); vi.mocked(readRunView).mockReset(); });

describe("thread stream in values mode", () => {
  it("follows a run linked while another ends, even while the turns before it are being read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(readRunView).mockImplementation(async (_state, id) => { await gate; return { id, threadId: THREAD, checkpoints: [], lastCheckpointId: null } as unknown as Awaited<ReturnType<typeof readRunView>>; });
    const h = harness(["before", "A"]);
    h.activate("A");
    const opened = h.open();
    await settle();
    h.sinks.get("before")!.replayed(0);
    h.sinks.get("before")!.end("succeeded");
    await settle();
    const follower = h.sinks.get("A")!;
    follower.event(1, { kind: "workflow.checkpointed", checkpoint: { id: "A-cp", state: {} } });
    follower.replayed(1);
    await settle();
    expect(vi.mocked(readRunView).mock.calls.map(([, id]) => id)).toEqual(["before"]);
    h.link("B");
    follower.end("succeeded");
    await settle();
    expect(h.closed()).toBe(false);
    expect(h.sinks.has("B")).toBe(false);
    release();
    await settle();
    expect(h.sinks.has("B")).toBe(true);
    h.sinks.get("B")!.replayed(0);
    h.sinks.get("B")!.end("succeeded");
    await opened;
    await settle();
    expect(h.frames.filter((frame) => frame.event === "studio.end").map((frame) => JSON.parse(frame.data).runId)).toEqual(["before", "A", "B"]);
    expect(h.closed()).toBe(true);
  });
});
