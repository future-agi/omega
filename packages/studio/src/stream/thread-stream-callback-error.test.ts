import { EventEmitter } from "node:events";
import { StudioProtocolError, StudioSseParser, type StudioSseFrame } from "@omega/studio-protocol";
import { expect, it, vi } from "vitest";
import { StudioRunRegistry } from "../active-runs.js";
import type { StudioRouteContext } from "../routes/route.js";
import { studioModeFrames } from "./modes/frames.js";
import { followStudioRun, type StudioRunSink } from "./run-follow.js";
import { StudioOpenStreams } from "./sse-writer.js";
import { serveThreadStream } from "./thread-stream.js";

vi.mock("./run-follow.js", () => ({ followStudioRun: vi.fn() }));
vi.mock(import("./modes/frames.js"), async (importOriginal) => ({ ...await importOriginal(), studioModeFrames: vi.fn() }));
vi.mock("../threads/thread-messages.js", () => ({ priorChat: async () => ({ messages: [], scope: "A" }) }));

it.each([
  ["a fixed message for an unexpected error", new Error("checkpoint projection failed"), "the run's stream could not be read"],
  ["the message of a Studio protocol error", new StudioProtocolError("not_found", "conversation not found", 404), "conversation not found"]
])("closes the thread stream with %s when a callback fails", async (_name, fault, message) => {
  vi.mocked(studioModeFrames).mockClear();
  const frames: StudioSseFrame[] = [];
  const parser = new StudioSseParser((frame) => frames.push(frame));
  const end = vi.fn();
  const stop = vi.fn();
  const response = Object.assign(new EventEmitter(), {
    writableLength: 0, writeHead() {}, flushHeaders() {}, write(text: string) { parser.push(text); return true; }, end
  });
  const streams = new StudioOpenStreams();
  const context = {
    req: { headers: {} }, reply: { stream: () => response }, url: new URL("http://127.0.0.1/?streamMode=values"),
    state: { reads: { registry: new StudioRunRegistry() }, heartbeatMs: 0, streams,
      devStore: { threads: { get: () => ({ id: "thread" }), runsOf: () => ["A"], onRunLinked: () => () => {} } } }
  } as unknown as StudioRouteContext;
  let sink!: StudioRunSink;
  vi.mocked(followStudioRun).mockImplementation((_state, _run, _after, callbacks) => {
    sink = callbacks;
    sink.replayed(0);
    return { ready: Promise.resolve(), stop };
  });
  vi.mocked(studioModeFrames).mockImplementationOnce(() => { throw fault; });
  try {
    await serveThreadStream(context, "thread");
    sink.event(1, { kind: "workflow.checkpointed" });
    sink.event(2, { kind: "workflow.checkpointed" });
    sink.end("succeeded");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(frames.map((frame) => frame.event)).toEqual(["studio.replayed", "studio.error"]);
    expect(JSON.parse(frames[1]!.data)).toMatchObject({ runId: "A", error: message });
    expect(studioModeFrames).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
  } finally {
    streams.closeAll();
  }
});
