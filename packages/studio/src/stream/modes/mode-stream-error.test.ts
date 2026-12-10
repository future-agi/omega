import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { StudioRouteContext } from "../../routes/route.js";
import { cancelStudioRunWith } from "../../runs/cancel.js";
import { followStudioRun, type StudioRunSink } from "../run-follow.js";
import { StudioOpenStreams } from "../sse-writer.js";
import { serveModeStream } from "./mode-stream.js";

vi.mock("../../runs/cancel.js", () => ({ cancelStudioRunWith: vi.fn(async () => {}) }));
vi.mock("../../runs/sqlite-run-store.js", () => ({ sqliteRunCore: () => ({ index: { get: () => ({ status: "running" }) } }) }));
vi.mock("../../threads/run-views.js", () => ({ readRunView: async () => { throw new Error("read failed"); } }));
vi.mock("../run-follow.js", () => ({ studioRunExists: async () => true, followStudioRun: vi.fn() }));

it.each(["conversation read", "follower read"])('releases the client without interrupting the run after a %s error', async (fault) => {
  vi.mocked(cancelStudioRunWith).mockClear();
  const streams = new StudioOpenStreams();
  const state = { streams, heartbeatMs: 0, reads: { registry: { active: new Map() } },
    devStore: { policies: new Map([["A", { onDisconnect: "cancel" }]]), runStore: {} } };
  const connect = async () => {
    const response = Object.assign(new EventEmitter(), { writableLength: 0, writeHead() {}, flushHeaders() {}, write: vi.fn(), end: vi.fn() });
    const context = { req: { headers: {} }, state, reply: { stream: () => response } } as unknown as StudioRouteContext;
    let sink!: StudioRunSink;
    const stop = vi.fn();
    vi.mocked(followStudioRun).mockImplementationOnce((_state, _id, _after, callbacks) => {
      sink = callbacks;
      return { ready: Promise.resolve(), stop };
    });
    await serveModeStream(context, "A", { modes: ["values"], subgraphs: false });
    return { response, sink, stop };
  };
  try {
    const first = await connect();
    if (fault === "conversation read") first.sink.event(1, { kind: "workflow.checkpointed" });
    else first.sink.error("read failed");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(first.response.write).toHaveBeenCalledWith(expect.stringContaining("event: studio.error\n"));
    expect(first.response.end).toHaveBeenCalledTimes(1);
    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(cancelStudioRunWith).not.toHaveBeenCalled();

    const next = await connect();
    next.response.emit("close");
    expect(cancelStudioRunWith).toHaveBeenCalledTimes(1);
    expect(cancelStudioRunWith).toHaveBeenCalledWith(state, "A", "interrupt");
  } finally {
    streams.closeAll();
  }
});
