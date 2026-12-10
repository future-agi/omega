import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { StudioSseParser, type StudioSseFrame } from "@omega/studio-protocol";
import { expect, it, vi } from "vitest";
import { ActiveStudioRun, StudioRunRegistry } from "../active-runs.js";
import type { StudioRouteContext } from "../routes/route.js";
import { priorChat } from "../threads/thread-messages.js";
import { StudioOpenStreams } from "./sse-writer.js";
import { serveThreadStream } from "./thread-stream.js";

vi.mock("../threads/thread-messages.js", () => ({ priorChat: vi.fn() }));

it("puts the replay boundary after every run's stored values and before live values", async () => {
  const threadId = "active-replay";
  const registry = new StudioRunRegistry();
  const run = new ActiveStudioRun({ kind: "workflow.started", workflowRunId: "A", workflowId: "flow", traceId: "trace", timestamp: "2026-01-01T00:00:00Z" });
  run.emitJson({ kind: "workflow.checkpointed", checkpoint: { id: "cp", superstep: 1, state: { value: 1 } } });
  registry.active.set("A", run);
  const other = new ActiveStudioRun({ kind: "workflow.started", workflowRunId: "B", workflowId: "flow", traceId: "trace", timestamp: "2026-01-01T00:00:00Z" });
  other.emitJson({ kind: "workflow.checkpointed", checkpoint: { id: "other", superstep: 1, state: { value: 2 } } });
  registry.active.set("B", other);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(priorChat).mockImplementation(async (_state, _thread, runId) => {
    if (runId === "B") await gate;
    return { messages: [], scope: runId };
  });

  const frames: StudioSseFrame[] = [];
  const parser = new StudioSseParser((frame) => frames.push(frame));
  const response = Object.assign(new EventEmitter(), {
    writableLength: 0, writeHead() {}, flushHeaders() {}, end() {},
    write(text: string) { parser.push(text); return true; }
  });
  const streams = new StudioOpenStreams();
  const context = {
    req: { headers: {} }, reply: { stream: () => response },
    url: new URL(`http://127.0.0.1/studio/v1/threads/${threadId}/stream?streamMode=values`),
    state: { reads: { registry }, streams, heartbeatMs: 0, devStore: { threads: {
      get: () => ({ id: threadId }), runsOf: () => ["A", "B"], onRunLinked: () => () => undefined
    } } }
  } as unknown as StudioRouteContext;

  try {
    const opened = serveThreadStream(context, threadId);
    await nextTurn();
    expect(priorChat).toHaveBeenCalledWith(context.state, threadId, "B");
    run.emitJson({ kind: "workflow.checkpointed", checkpoint: { id: "live", superstep: 2, state: { value: 3 } } });
    await nextTurn();
    release();
    await opened;
    await nextTurn();
    expect(frames.map(({ event, id, data }) => [event, event === "studio.replayed" ? JSON.parse(data).lastEventId : id]))
      .toEqual([["values", "A:1"], ["values", "B:1"], ["studio.replayed", "B:1"], ["values", "A:2"]]);
  } finally {
    release();
    streams.closeAll();
  }
});
