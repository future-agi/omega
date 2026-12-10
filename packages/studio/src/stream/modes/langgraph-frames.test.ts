// A Python LangGraph bridge entry's stored events in stream modes: LangGraph's own payloads (adapter-bridge events.ts
// stores them) become `values`, `updates`, `messages`, `messages-tuple` and `custom` frames under LangGraph's namespace,
// and the bridge's superseded checkpoints and step results give no `values` or `updates` frame. Pure: studioModeFrames.
import { describe, expect, it } from "vitest";
import { parseStudioStreamModes, STUDIO_STREAM_MODES, type JsonObject, type StudioStreamMode } from "@omega/studio-protocol";
import { studioModeFrames } from "./frames.js";

const frames = (stored: JsonObject, modes: readonly StudioStreamMode[], subgraphs = true) =>
  studioModeFrames("run1", 3, stored, { modes, subgraphs }).map(({ mode, ns, data }) => ({ mode, ns, data }));

const CHUNK = { type: "AIMessageChunk", id: "run-1", tool_call_chunks: [] };
const METADATA = { langgraph_node: "check", langgraph_step: 2, ls_model_name: "fixture-model", tags: ["seq:step:1"] };
const PIECE: JsonObject = {
  kind: "workflow.model.stream", nodeId: "agent", nodeKind: "agent", modelStream: { kind: "model.stream.delta", text: "tok" },
  metadata: { langgraph: { ns: ["review:t1"], message: CHUNK, metadata: METADATA } }
};

describe("LangGraph bridge payloads in stream modes", () => {
  it("values frames are the graph's channel values, under LangGraph's namespace", () => {
    expect(frames({ kind: "studio.langgraph", metadata: { mode: "values", ns: [], data: { prompt: "p" } } }, ["values", "updates"]))
      .toEqual([{ mode: "values", ns: [], data: { checkpointId: null, superstep: null, values: { prompt: "p" } } }]);
    expect(frames({ kind: "studio.langgraph", metadata: { mode: "values", ns: ["review:t1"], data: { review: "r" } } }, ["values"]))
      .toEqual([{ mode: "values", ns: ["review:t1"], data: { checkpointId: null, superstep: null, values: { review: "r" } } }]);
    expect(frames({ kind: "studio.langgraph", metadata: { mode: "values", ns: ["review:t1"], data: { review: "r" } } }, ["values"], false)).toEqual([]);
  });

  it("updates frames are each node's own update", () => {
    expect(frames({ kind: "studio.langgraph", metadata: { mode: "updates", ns: [], data: { draft: { draft: "d" } } } }, ["values", "updates"]))
      .toEqual([{ mode: "updates", ns: [], data: { draft: { draft: "d" } } }]);
  });

  it("the bridge's own checkpoints and step results give no values or updates frame once LangGraph's do", () => {
    const checkpoint = { id: "c1", phase: "finished", superstep: 0, nextNodeIds: [], completedNodeIds: ["agent"], state: { input: "p", bridge: {} } };
    const marked: JsonObject = { kind: "workflow.checkpointed", checkpoint, metadata: { langgraphNative: true } };
    expect(frames(marked, ["values"])).toEqual([]);
    expect(frames(marked, ["checkpoints"])).toHaveLength(1);
    const step: JsonObject = { kind: "workflow.step.finished", nodeId: "draft", step: { status: "succeeded", output: { event: "graph_update" } },
      metadata: { langgraphNative: true } };
    expect(frames(step, ["updates"])).toEqual([]);
    expect(frames(step, ["tasks"])).toHaveLength(1);
  });

  it("messages frames add LangGraph's chunk and metadata, with the real node", () => {
    expect(frames(PIECE, ["messages"])).toEqual([{ mode: "messages", ns: ["review:t1"], data: {
      nodeId: "check", text: "tok", model: "fixture-model", turn: 2, callId: "run-1",
      message: { ...CHUNK, content: "tok" }, metadata: METADATA
    } }]);
  });

  it("messages-tuple frames are LangGraph's [message chunk, metadata] pair", () => {
    expect(parseStudioStreamModes(new URLSearchParams("streamMode=messages-tuple"))).toEqual({ modes: ["messages-tuple"], subgraphs: true });
    expect(frames(PIECE, ["messages-tuple"])).toEqual([{ mode: "messages-tuple", ns: ["review:t1"], data: [{ ...CHUNK, content: "tok" }, METADATA] }]);
    expect(frames({ kind: "workflow.model.stream", nodeId: "talk", turn: 1, model: "m", runtimeRunId: "r1",
      modelStream: { kind: "model.stream.delta", text: "hi" } }, ["messages-tuple"]))
      .toEqual([{ mode: "messages-tuple", ns: [], data: [{ type: "AIMessageChunk", content: "hi", id: "r1" },
        { langgraph_node: "talk", langgraph_step: 1, ls_model_name: "m" }] }]);
  });

  it("custom frames carry the namespace LangGraph gave them", () => {
    expect(frames({ kind: "studio.custom", metadata: { name: "langgraph", data: { stage: "check" }, ns: ["review:t1"] } }, ["custom"]))
      .toEqual([{ mode: "custom", ns: ["review:t1"], data: { name: "langgraph", data: { stage: "check" } } }]);
    expect(frames({ kind: "studio.custom", metadata: { name: "progress", data: 1 } }, ["custom"]))
      .toEqual([{ mode: "custom", ns: null, data: { name: "progress", data: 1 } }]);
  });

  it("a model piece names its model from the chunk's response metadata when the stored metadata has no ls_model_name", () => {
    const piece: JsonObject = { ...PIECE, metadata: { langgraph: { ns: [], message: { ...CHUNK, response_metadata: { model_name: "m-1" } },
      metadata: { langgraph_node: "check", langgraph_step: 2 } } } };
    expect(frames(piece, ["messages"])[0]!.data).toMatchObject({ nodeId: "check", model: "m-1", turn: 2 });
  });

  it("a part stored truncated over the size cap gives no values or updates frame", () => {
    for (const mode of ["values", "updates"] as const) {
      const truncated: JsonObject = { kind: "studio.langgraph", metadata: { mode, ns: [], data: { truncated: true }, truncated: true } };
      expect(frames(truncated, ["values", "updates", "messages", "messages-tuple"])).toEqual([]);
    }
  });

  describe("native debug parts (tasks, checkpoints, debug)", () => {
    const TASK = { type: "task", step: 1, timestamp: "t0", payload: { id: "t1", name: "draft", input: { prompt: "p" }, triggers: ["branch:to:draft"] } };
    const RESULT = { type: "task_result", step: 1, timestamp: "t1", payload: { id: "t1", name: "draft", error: null, result: [["draft", "d"]], interrupts: [] } };
    const CHECKPOINT = { type: "checkpoint", step: 1, timestamp: "t2", payload: { config: { configurable: { thread_id: "t" } }, values: { draft: "d" }, next: [], tasks: [] } };
    const part = (data: JsonObject, ns: string[] = []): JsonObject => ({ kind: "studio.langgraph", metadata: { mode: "debug", ns, data, langgraphDebug: true } });
    const MODES: StudioStreamMode[] = ["tasks", "checkpoints", "debug"];

    it("debug is the SDK's debug part as is, under LangGraph's namespace", () => {
      expect(frames(part(TASK, ["review:t1"]), ["debug"])).toEqual([{ mode: "debug", ns: ["review:t1"], data: TASK }]);
      expect(frames(part(CHECKPOINT), ["debug"])).toEqual([{ mode: "debug", ns: [], data: CHECKPOINT }]);
    });

    it("tasks gives the payload of task and task_result parts, checkpoints that of checkpoint parts, in order", () => {
      expect(frames(part(TASK), MODES)).toEqual([
        { mode: "tasks", ns: [], data: TASK.payload }, { mode: "debug", ns: [], data: TASK }]);
      expect(frames(part(RESULT), MODES)).toEqual([
        { mode: "tasks", ns: [], data: RESULT.payload }, { mode: "debug", ns: [], data: RESULT }]);
      expect(frames(part(CHECKPOINT), MODES)).toEqual([
        { mode: "checkpoints", ns: [], data: CHECKPOINT.payload }, { mode: "debug", ns: [], data: CHECKPOINT }]);
    });

    it("a debug part gives no values, updates, messages or custom frame", () => {
      expect(frames(part(TASK), ["values", "updates", "messages", "custom", "events"]).map((frame) => frame.mode)).toEqual(["events"]);
    });

    it("events marked langgraphDebug give no Omega tasks, checkpoints or debug frame", () => {
      const started: JsonObject = { kind: "workflow.step.started", nodeId: "agent", metadata: { langgraphDebug: true } };
      const checkpoint = { id: "c1", phase: "finished", superstep: 0, nextNodeIds: [], completedNodeIds: [], state: { input: "p" } };
      const checkpointed: JsonObject = { kind: "workflow.checkpointed", checkpoint, metadata: { langgraphDebug: true } };
      const custom: JsonObject = { kind: "studio.custom", metadata: { name: "x", data: 1, langgraphDebug: true } };
      for (const event of [started, checkpointed, custom]) expect(frames(event, MODES)).toEqual([]);
      expect(frames(checkpointed, ["values"])).toHaveLength(1);
      expect(frames(custom, ["custom"])).toHaveLength(1);
    });

    it("a part stored truncated gives no frame", () => {
      const truncated: JsonObject = { kind: "studio.langgraph", metadata: { mode: "debug", ns: [], data: { truncated: true }, truncated: true, langgraphDebug: true } };
      expect(frames(truncated, MODES)).toEqual([]);
    });

    it("runs that never requested debug parts keep today's Omega shapes", () => {
      const step: JsonObject = { kind: "workflow.step.started", nodeId: "draft", superstep: 0, attempt: 1 };
      expect(frames(step, ["tasks"])).toHaveLength(1);
      expect(frames(step, ["debug"])[0]!.data).toMatchObject({ type: "task" });
      expect(frames({ kind: "studio.custom", metadata: { name: "x", data: 1 } }, ["debug"])[0]!.data).toMatchObject({ type: "event" });
    });
  });
});

describe("a bridge run's live task status in stream modes", () => {
  const nested = (event: JsonObject, tagged: boolean): JsonObject => ({
    kind: "studio.subgraph",
    metadata: { ns: ["review[0]"], event, ...(tagged ? { source: "langgraph-task-status", langgraph: { checkpointNs: "review:t1", taskId: "t2" } } : {}) }
  });
  const EVENTS: JsonObject[] = [
    { kind: "workflow.started", workflowRunId: "r:lg:1", parentWorkflowRunId: "r", parentNodeId: "review", itemIndex: 0 },
    { kind: "workflow.step.started", workflowRunId: "r:lg:1", nodeId: "plan", superstep: 0 },
    { kind: "workflow.step.finished", workflowRunId: "r:lg:1", nodeId: "plan", superstep: 0 },
    { kind: "workflow.step.waiting", workflowRunId: "r:lg:1", nodeId: "ask", superstep: 0 },
    { kind: "workflow.step.failed", workflowRunId: "r:lg:1", nodeId: "ask", superstep: 0, error: "The node failed." },
    { kind: "workflow.checkpointed", workflowRunId: "r:lg:1", checkpointId: "r:lg:1@pause", completedNodeIds: ["plan"] },
    { kind: "workflow.failed", workflowRunId: "r:lg:1", error: "The run was cancelled." }
  ];

  it("S1 gives no frame in any mode, with or without subgraphs, while LangGraph's own parts are unchanged", () => {
    for (const event of EVENTS) {
      for (const subgraphs of [true, false]) {
        expect(frames(nested(event, true), STUDIO_STREAM_MODES, subgraphs), JSON.stringify(event)).toEqual([]);
      }
    }
    const part: JsonObject = { kind: "studio.langgraph", metadata: { mode: "updates", ns: ["review:t1"], data: { plan: { x: 1 } } } };
    expect(frames(part, ["updates"])).toEqual([{ mode: "updates", ns: ["review:t1"], data: { plan: { x: 1 } } }]);
  });

  it("the same nested event without the status source still gives its frames (a native Omega Agents subgraph)", () => {
    const step = EVENTS[2]!;
    expect(frames(nested(step, false), ["tasks"]).length).toBeGreaterThan(0);
    expect(frames(nested(step, false), ["tasks"], false)).toEqual([]);
  });
});
