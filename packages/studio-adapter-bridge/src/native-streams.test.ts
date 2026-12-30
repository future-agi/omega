// LangGraph's own stream parts through the bridge: the run asks for them on the content lane only, and each `native`
// frame becomes the stored event Studio's stream modes read (studio/src/stream/modes/frames.ts). Real bridge
// runner/client/store over a fake transport; the Python side is test_langgraph_stream_fidelity.py.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent, JsonObject, JsonValue, OmegaWorkflowResumeOptions } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { executeBridgeRun } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { BridgeProtocolError, parseDescription, parseFrame } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sse = (frames: readonly [string, JsonObject][]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");

function harness(framework: "langgraph" | "pydantic-ai", body: string, capabilities: JsonObject = {}) {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework, state: "native", ...capabilities }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "bridge-native-streams-")); roots.push(root);
  const requests: Record<string, unknown>[] = [];
  const client = new BridgeClient({ port: 1, token: "native-streams-test-only" }, async (_url, init) => {
    requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const threads = new BridgeThreadStore(root, entry.id);
  const events: AgentWorkflowStreamEvent[] = [];
  const context = { entry, client, threads, hidden: [], lastLine: () => "" };
  return { requests, events, run: (contentLane = true) => executeBridgeRun(
    context, bridgeWorkflow(entry), { prompt: "p" },
    { onEvent: (event) => { events.push(event); }, ...(contentLane ? {} : { studioContentLane: false }) }),
  // A run from a stored checkpoint of thread `t-1` (a replay, a fork, or a state edit with `metadata`).
  resume: (input: JsonValue, from: OmegaWorkflowResumeOptions, metadata?: JsonObject) => executeBridgeRun(
    context, bridgeWorkflow(entry), input,
    { onEvent: (event) => { events.push(event); }, sessionId: "t-1", ...(metadata === undefined ? {} : { metadata }) }, from) };
}

const CHUNK = { type: "AIMessageChunk", id: "run-1", tool_call_chunks: [] };
const METADATA = { langgraph_node: "check", langgraph_step: 1, langgraph_checkpoint_ns: "review:t1|check:t2", tags: ["seq:step:1"] };
const RUN = sse([
  ["native", { mode: "values", ns: [], data: { prompt: "p", draft: "" } }],
  ["native", { mode: "messages", ns: ["review:t1"], text: "tok", data: [CHUNK, METADATA] }],
  ["native", { mode: "custom", ns: ["review:t1"], data: { stage: "check" } }],
  ["native", { mode: "updates", ns: [], data: { draft: { draft: "d" } } }],
  ["update", { node: "draft", data: { event: "graph_update" } }],
  ["native", { mode: "values", ns: [], data: { prompt: "p", draft: "d" } }],
  ["final", { output: { prompt: "p", draft: "d" } }]
]);

it("asks a LangGraph entry for its native stream parts on both lanes (K4: shape only on the metadata-only lane)", async () => {
  const on = harness("langgraph", RUN); await on.run();
  expect(on.requests[0]).toHaveProperty("nativeStreams", true);
  // Replaces the old "content lane only" assertion: the metadata-only lane now gets content-free shape (native-content-free.test.ts).
  const off = harness("langgraph", RUN); await off.run(false);
  expect(off.requests[0]).toHaveProperty("nativeStreams", true);
  expect(off.requests[0]).toHaveProperty("contentLane", false);
  const other = harness("pydantic-ai", sse([["final", { output: "ok" }]])); await other.run();
  expect(other.requests[0]).not.toHaveProperty("nativeStreams");
});

it("stores each native part as the event its stream mode reads, with LangGraph's namespace", async () => {
  const h = harness("langgraph", RUN);
  expect((await h.run()).status).toBe("succeeded");
  const kinds = h.events.map((event) => event.kind as string);
  expect(h.events.filter((event) => (event.kind as string) === "studio.langgraph").map((event) => event.metadata)).toEqual([
    { mode: "values", ns: [], data: { prompt: "p", draft: "" } },
    { mode: "updates", ns: [], data: { draft: { draft: "d" } } },
    { mode: "values", ns: [], data: { prompt: "p", draft: "d" } }
  ]);
  // One answer per LangGraph message (its chunk id), completed before the run ends so held-back text is released with it.
  const langgraph = { ns: ["review:t1"], message: CHUNK, metadata: METADATA };
  expect(h.events.filter((event) => event.kind === "workflow.model.stream").map((event) => [event.runtimeRunId, event.modelStream, event.metadata]))
    .toEqual([["langgraph:run-1", { kind: "model.stream.delta", text: "tok" }, { langgraph }],
      ["langgraph:run-1", { kind: "model.stream.completed" }, { langgraph }]]);
  expect(h.events.find((event) => (event.kind as string) === "studio.custom")?.metadata).toEqual({ name: "langgraph", data: { stage: "check" }, ns: ["review:t1"] });
  expect(kinds.indexOf("workflow.finished")).toBeGreaterThan(kinds.lastIndexOf("workflow.model.stream"));
});

it("keeps each interleaved LangGraph message open until a root values part, then completes each once", async () => {
  const second = { ...CHUNK, id: "run-2" };
  const h = harness("langgraph", sse([
    ["native", { mode: "messages", ns: [], text: "a", data: [CHUNK, METADATA] }],
    ["native", { mode: "messages", ns: [], text: "c", data: [second, METADATA] }],
    ["native", { mode: "messages", ns: [], text: "b", data: [CHUNK, METADATA] }],
    ["native", { mode: "values", ns: ["review:t1"], data: { inner: true } }],
    ["native", { mode: "messages", ns: [], text: "d", data: [second, METADATA] }],
    ["native", { mode: "values", ns: [], data: { prompt: "p" } }],
    ["native", { mode: "messages", ns: [], text: "e", data: [{ ...CHUNK, id: "run-3" }, METADATA] }],
    ["final", { output: {} }]
  ]));
  await h.run();
  expect(h.events.filter((event) => event.kind === "workflow.model.stream" || (event.kind as string) === "studio.langgraph")
    .map((event) => [event.runtimeRunId ?? "values", event.modelStream?.kind ?? (event.metadata as JsonObject).ns])).toEqual([
    ["langgraph:run-1", "model.stream.delta"], ["langgraph:run-2", "model.stream.delta"], ["langgraph:run-1", "model.stream.delta"],
    ["values", ["review:t1"]], ["langgraph:run-2", "model.stream.delta"],
    ["langgraph:run-1", "model.stream.completed"], ["langgraph:run-2", "model.stream.completed"], ["values", []],
    ["langgraph:run-3", "model.stream.delta"], ["langgraph:run-3", "model.stream.completed"]
  ]);
});

it("marks the bridge's own step results and checkpoints when the run asked for native parts", async () => {
  const h = harness("langgraph", RUN);
  await h.run();
  const steps = h.events.filter((event) => event.kind === "workflow.step.finished");
  expect(steps.map((event) => [event.nodeId, event.metadata])).toEqual([
    ["draft", { langgraphNative: true }], ["agent", { langgraphNative: true }]
  ]);
  const checkpoints = h.events.filter((event) => event.kind === "workflow.checkpointed");
  expect(checkpoints.map((event) => event.metadata)).toEqual([{ langgraphNative: true }]);
});

it("leaves a run on the off content lane unmarked", async () => {
  const h = harness("langgraph", sse([["update", { node: "draft", data: { event: "graph_update" } }], ["final", { output: { draft: "d" } }]]));
  await h.run(false);
  expect(h.events.filter((event) => event.metadata !== undefined && Object.hasOwn(event.metadata, "langgraphNative"))).toEqual([]);
});

it("parses native frames and refuses malformed ones", () => {
  expect(parseFrame("native", { mode: "updates", ns: ["review:t1"], data: { check: {} } }))
    .toEqual({ kind: "native", mode: "updates", ns: ["review:t1"], data: { check: {} } });
  expect(parseFrame("native", { mode: "messages", ns: [], text: "t", data: [{}, {}] }))
    .toEqual({ kind: "native", mode: "messages", ns: [], text: "t", data: [{}, {}] });
  for (const body of [
    { mode: "debug", ns: [], data: {} }, { mode: "values", ns: ["review"], data: {} }, { mode: "values", ns: "review:t", data: {} },
    { mode: "values", ns: [] }, { mode: "values", ns: [], data: {}, text: "x" }, { mode: "values", ns: [], data: {}, extra: 1 },
    { mode: "messages", ns: [], text: "t", data: [{}] }, { mode: "messages", ns: [], data: [{}, {}] }, null
  ]) expect(() => parseFrame("native", body)).toThrow(BridgeProtocolError);
});

// A checkpoint of thread t-1 that maps to the SDK checkpoint `sdk-1`, as a run of the entry stored it.
function mappedFrom(extra: JsonObject = {}): OmegaWorkflowResumeOptions {
  const checkpoint: AgentWorkflowCheckpoint = {
    id: "omega-cp-1", phase: "after_superstep", superstep: 0, createdAt: new Date(0).toISOString(), completedNodeIds: [],
    scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["draft"],
    state: { input: { prompt: "p" }, bridge: { entryId: "graph", state: "native", ...extra,
      sdkCheckpoint: { threadId: "t-1", checkpointNs: "", checkpointId: "sdk-1" } } }
  };
  return { checkpoint, previousSteps: [], previousCheckpoints: [checkpoint], sessionId: "t-1" } as OmegaWorkflowResumeOptions;
}
const marked = (events: readonly AgentWorkflowStreamEvent[]) =>
  events.filter((event) => event.metadata !== undefined && Object.hasOwn(event.metadata, "langgraphNative"));
const REPLAYABLE = { checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1" };
// What a replay, fork or update-only state edit streams: the SDK checkpoint and the final state, no native parts.
const WITHOUT_NATIVE = sse([["checkpoint", { checkpointId: "sdk-2", next: [] }], ["final", { output: { prompt: "p", draft: "d" } }]]);

it("leaves a checkpoint replay's checkpoints and step results unmarked, so values and updates keep them", async () => {
  const h = harness("langgraph", WITHOUT_NATIVE, REPLAYABLE);
  expect((await h.resume(null, mappedFrom())).status).toBe("succeeded");
  expect(h.events.filter((event) => event.kind === "workflow.checkpointed").length).toBeGreaterThan(0);
  expect(marked(h.events)).toEqual([]);
});

it("leaves a fork's checkpoints and step results unmarked", async () => {
  const h = harness("langgraph", WITHOUT_NATIVE, REPLAYABLE);
  expect((await h.resume(null, mappedFrom({ studioFork: "replay" }))).status).toBe("succeeded");
  expect(marked(h.events)).toEqual([]);
});

it("leaves an update-only state edit's checkpoints and step results unmarked", async () => {
  const h = harness("langgraph", WITHOUT_NATIVE, REPLAYABLE);
  const command = { __omega_command__: { update: { draft: "edited" }, checkpoint_id: "omega-cp-1" } };
  const output = await h.resume(command, mappedFrom(), { studioBridgeStateEdit: { checkpointId: "omega-cp-1" } });
  expect(output.status).toBe("succeeded");
  expect(h.requests[0]).toHaveProperty("resume", command);
  expect(marked(h.events)).toEqual([]);
});

it("leaves a run that asked for native parts but received none unmarked", async () => {
  const h = harness("langgraph", sse([["update", { node: "draft", data: { event: "graph_update" } }], ["final", { output: { draft: "d" } }]]));
  await h.run();
  expect(h.requests[0]).toHaveProperty("nativeStreams", true);
  expect(marked(h.events)).toEqual([]);
});

it("marks a run's first checkpoint even when it arrives before the first native part", async () => {
  const h = harness("langgraph", sse([
    ["checkpoint", { checkpointId: "sdk-0", next: ["draft"] }],
    ["native", { mode: "values", ns: [], data: { prompt: "p" } }],
    ["native", { mode: "updates", ns: [], data: { draft: { draft: "d" } } }],
    ["checkpoint", { checkpointId: "sdk-1", next: [] }],
    ["final", { output: { prompt: "p", draft: "d" } }]
  ]), { checkpointReplay: "idle-root-sdk-v1" });
  await executeAt(h);
  const checkpoints = h.events.filter((event) => event.kind === "workflow.checkpointed");
  expect(checkpoints.map((event) => event.metadata)).toEqual([{ langgraphNative: true }, { langgraphNative: true }, { langgraphNative: true }]);
  // The first checkpoint is stored before the values part that follows it, as the run sent them.
  const kinds = h.events.map((event) => event.kind as string);
  expect(kinds.indexOf("workflow.checkpointed")).toBeLessThan(kinds.indexOf("studio.langgraph"));
});

it("keeps with each saved point where its messages end, and nothing for a graph that says nothing", async () => {
  const h = harness("langgraph", sse([
    ["checkpoint", { checkpointId: "sdk-0", next: ["draft"], messages: { count: 1, newest: "m1" } }],
    ["checkpoint", { checkpointId: "sdk-1", next: [] }],
    ["final", { output: { messages: [] } }]
  ]), { checkpointReplay: "idle-root-sdk-v1" });
  const output = await executeAt(h);
  const kept = output.checkpoints.filter((checkpoint) => checkpoint.phase === "after_superstep").map((checkpoint) => checkpoint.state.bridge);
  const sdkCheckpoint = (checkpointId: string) => ({ threadId: "t-1", checkpointNs: "", checkpointId });
  expect(kept).toEqual([
    expect.objectContaining({ sdkCheckpoint: sdkCheckpoint("sdk-0"), messages: { count: 1, newest: "m1" } }),
    expect.objectContaining({ sdkCheckpoint: sdkCheckpoint("sdk-1") })
  ]);
  expect(kept[1]).not.toHaveProperty("messages");
});

// A run on thread t-1 (so durable checkpoint identity is asked for and mapped).
async function executeAt(h: ReturnType<typeof harness>) {
  return h.resume({ prompt: "p" }, undefined as unknown as OmegaWorkflowResumeOptions);
}

const MESSAGE_METADATA: JsonObject = {
  langgraph_node: "draft", langgraph_step: 1, langgraph_path: ["__pregel_pull", "draft"], langgraph_triggers: ["branch:to:draft"],
  langgraph_checkpoint_ns: "draft:t1", checkpoint_ns: "draft:t1", tags: [], thread_id: "t-1",
  region_hint: "sk-test-0f9e8d7c", openai_api_key: "sk-test-0f9e8d7c", ls_provider: "fixture", lc_versions: { core: "1" }
};

it("stores only LangGraph's own position keys and ids as a model piece's metadata", async () => {
  const h = harness("langgraph", sse([["native", { mode: "messages", ns: [], text: "t", data: [CHUNK, MESSAGE_METADATA] }], ["final", { output: {} }]]));
  await h.run();
  expect(JSON.stringify(h.events)).not.toContain("sk-test");
  const piece = h.events.find((event) => event.kind === "workflow.model.stream")!;
  expect((piece.metadata as { langgraph: { metadata: JsonObject } }).langgraph.metadata).toEqual({
    langgraph_node: "draft", langgraph_step: 1, langgraph_path: ["__pregel_pull", "draft"], langgraph_triggers: ["branch:to:draft"],
    langgraph_checkpoint_ns: "draft:t1", checkpoint_ns: "draft:t1", tags: [], thread_id: "t-1"
  });
});

it("stores logprob values and token strings for the lane to mask, and never their bytes (reason: fi-security ruling row 7, owner default-on safe form)", async () => {
  const chunk = { ...CHUNK, response_metadata: { model_name: "m-1", finish_reason: "stop", raw: "LOGPROB-RAW",
    logprobs: { content: [{ token: "LOGPROB-7Q2W", logprob: -0.25, bytes: [76, 79], top_logprobs: [{ token: "LOGPROB-7Q2W", logprob: -0.25, bytes: [76] }] }] } } };
  const h = harness("langgraph", sse([["native", { mode: "messages", ns: [], text: "t", data: [chunk, METADATA] }], ["final", { output: {} }]]));
  await h.run();
  expect(JSON.stringify(h.events)).not.toContain("\"bytes\"");
  expect(JSON.stringify(h.events)).not.toContain("LOGPROB-RAW");
  const piece = h.events.find((event) => event.kind === "workflow.model.stream")!;
  expect((piece.metadata as { langgraph: { message: JsonObject } }).langgraph.message.response_metadata).toEqual({ model_name: "m-1", finish_reason: "stop",
    logprobs: { content: [{ token: "LOGPROB-7Q2W", logprob: -0.25, top_logprobs: [{ token: "LOGPROB-7Q2W", logprob: -0.25 }] }] } });
});

it("stores a truncated marker in place of a values or updates part over the size cap", async () => {
  const big = "v".repeat(300 * 1024);
  const h = harness("langgraph", sse([
    ["native", { mode: "values", ns: [], data: { history: big } }],
    ["native", { mode: "updates", ns: [], data: { draft: { history: big } } }],
    ["native", { mode: "values", ns: [], data: { small: 1 } }],
    ["final", { output: {} }]
  ]));
  await h.run();
  expect(JSON.stringify(h.events)).not.toContain("vvvvvvvvvvvvvvvv");
  expect(h.events.filter((event) => (event.kind as string) === "studio.langgraph").map((event) => event.metadata)).toEqual([
    { mode: "values", ns: [], data: { truncated: true }, truncated: true },
    { mode: "updates", ns: [], data: { truncated: true }, truncated: true },
    { mode: "values", ns: [], data: { small: 1 } }
  ]);
});

it("stores a truncated marker in place of a model piece's chunk and metadata over the size cap", async () => {
  const tags = Array.from({ length: 2000 }, (_, index) => `tag-${index}-${"x".repeat(8)}`);
  const h = harness("langgraph", sse([["native", { mode: "messages", ns: [], text: "t", data: [CHUNK, { ...METADATA, tags }] }], ["final", { output: {} }]]));
  await h.run();
  expect(JSON.stringify(h.events)).not.toContain("tag-1999");
  const piece = h.events.find((event) => event.kind === "workflow.model.stream")!;
  expect(piece.modelStream).toEqual({ kind: "model.stream.delta", text: "t" });
  expect((piece.metadata as { langgraph: JsonObject }).langgraph).toEqual({
    ns: [], message: { type: "AIMessageChunk", id: "run-1" }, metadata: { langgraph_node: "check", langgraph_step: 1 }, truncated: true
  });
});

it("stores a checkpoint unmarked when the frame after it, or the run's end, brings no native part", async () => {
  const h = harness("langgraph", sse([
    ["checkpoint", { checkpointId: "sdk-0", next: ["draft"] }],
    ["update", { node: "draft", data: { event: "graph_update" } }],
    ["checkpoint", { checkpointId: "sdk-1", next: [] }],
    ["final", { output: { draft: "d" } }]
  ]), { checkpointReplay: "idle-root-sdk-v1" });
  await executeAt(h);
  expect(h.requests[0]).toHaveProperty("nativeStreams", true);
  const checkpoints = h.events.filter((event) => event.kind === "workflow.checkpointed");
  expect(checkpoints).toHaveLength(3);
  expect(marked(h.events)).toEqual([]);
  // Each mapped checkpoint is stored before the frame that followed it.
  const kinds = h.events.map((event) => event.kind as string);
  expect(kinds.indexOf("workflow.checkpointed")).toBeLessThan(kinds.indexOf("workflow.step.finished"));
});

it("stores a chunk's identity keys and the tiered tool-call fields only, whatever else the agent process sends (reason: fi-security ruling on bridge-messages-tool-calls; string content stays in the text lane)", async () => {
  const chunk = { type: "AIMessageChunk", id: "run-1", name: "m", usage_metadata: { total_tokens: 3 }, chunk_position: "last",
    content: "CHUNKTEXT-1", additional_kwargs: { reasoning_content: "CHUNKTEXT-2" }, tool_calls: [{ name: "t", args: { q: "CHUNKTEXT-3" } }],
    lc_kwargs: { leak: "CHUNKTEXT-5" }, tool_call_chunks: [{ type: "tool_call_chunk", id: "c1", name: "t", index: 0, args: "{\"q\": \"CHUNKTEXT-4\"}", extra: "CHUNKTEXT-6" }] };
  const h = harness("langgraph", sse([["native", { mode: "messages", ns: [], text: "t", data: [chunk, METADATA] }], ["final", { output: {} }]]));
  await h.run();
  const text = JSON.stringify(h.events);
  for (const kept of ["CHUNKTEXT-2", "CHUNKTEXT-3", "CHUNKTEXT-4"]) expect(text).toContain(kept);
  for (const dropped of ["CHUNKTEXT-1", "CHUNKTEXT-5", "CHUNKTEXT-6"]) expect(text).not.toContain(dropped);
  const piece = h.events.find((event) => event.kind === "workflow.model.stream")!;
  expect((piece.metadata as { langgraph: { message: JsonObject } }).langgraph.message).toEqual({
    type: "AIMessageChunk", id: "run-1", name: "m", usage_metadata: { total_tokens: 3 }, chunk_position: "last",
    tool_call_chunks: [{ type: "tool_call_chunk", id: "c1", name: "t", index: 0, args: "{\"q\": \"CHUNKTEXT-4\"}" }],
    tool_calls: [{ name: "t", args: { q: "CHUNKTEXT-3" } }], additional_kwargs: { reasoning_content: "CHUNKTEXT-2" }
  });
});

// --- native debug parts (tasks / checkpoints / debug): capability-gated, stored as `studio.langgraph` parts of mode debug.
const DEBUG_TASK = { type: "task", step: 1, timestamp: "2026-01-01T00:00:00+00:00", payload: { id: "t1", name: "draft", input: { prompt: "p" }, triggers: ["branch:to:draft"] } };
const DEBUG_RESULT = { type: "task_result", step: 1, timestamp: "2026-01-01T00:00:01+00:00", payload: { id: "t1", name: "draft", error: null, result: [["draft", "d"]], interrupts: [] } };
const DEBUG_CHECKPOINT = { type: "checkpoint", step: 1, timestamp: "2026-01-01T00:00:02+00:00", payload: { config: { configurable: { thread_id: "t" } }, values: { draft: "d" }, metadata: { step: 1 }, next: [], tasks: [] } };
const DEBUG_RUN = sse([
  ["native", { mode: "debug", ns: [], data: DEBUG_TASK }],
  ["native", { mode: "values", ns: [], data: { prompt: "p", draft: "d" } }],
  ["native", { mode: "debug", ns: ["review:t1"], data: DEBUG_RESULT }],
  ["native", { mode: "debug", ns: [], data: DEBUG_CHECKPOINT }],
  ["final", { output: { prompt: "p", draft: "d" } }]
]);
const DEBUG_CAPABLE = { nativeStreamModes: "debug-v1" };

it("parses native debug frames and refuses malformed ones, and still refuses the other new modes", () => {
  expect(parseFrame("native", { mode: "debug", ns: ["review:t1"], data: DEBUG_TASK }))
    .toEqual({ kind: "native", mode: "debug", ns: ["review:t1"], data: DEBUG_TASK });
  for (const body of [
    { mode: "debug", ns: [], data: {} }, { mode: "debug", ns: [], data: { ...DEBUG_TASK, type: "event" } },
    { mode: "debug", ns: [], data: { ...DEBUG_TASK, payload: [] } }, { mode: "debug", ns: [], data: { ...DEBUG_TASK, extra: 1 } },
    { mode: "debug", ns: [], data: { type: "task", payload: {} } }, { mode: "debug", ns: [], data: DEBUG_TASK, text: "x" },
    { mode: "tasks", ns: [], data: DEBUG_TASK }, { mode: "checkpoints", ns: [], data: DEBUG_CHECKPOINT }, { mode: "events", ns: [], data: {} }
  ]) expect(() => parseFrame("native", body)).toThrow(BridgeProtocolError);
});

it("reads the nativeStreamModes capability like pauseMarker, any other value as absent", () => {
  const read = (extra: JsonObject) => parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework: "langgraph", state: "native", ...extra }] }).entries[0]!;
  expect(read(DEBUG_CAPABLE).nativeStreamModes).toBe("debug-v1");
  for (const value of ["debug-v2", "", 1, true, null]) expect(read({ nativeStreamModes: value }).nativeStreamModes).toBeUndefined();
  expect(read({}).nativeStreamModes).toBeUndefined();
});

it("sends nativeStreamModes [debug] only to an entry that advertises it, on the content lane with native streams", async () => {
  const on = harness("langgraph", DEBUG_RUN, DEBUG_CAPABLE); await on.run();
  expect(on.requests[0]).toHaveProperty("nativeStreams", true);
  expect(on.requests[0]).toHaveProperty("nativeStreamModes", ["debug"]);
  const older = harness("langgraph", RUN); await older.run();
  expect(older.requests[0]).not.toHaveProperty("nativeStreamModes");
  // Replaces the old "content lane only" assertion: the debug parts reach the metadata-only lane as shape only.
  const off = harness("langgraph", RUN, DEBUG_CAPABLE); await off.run(false);
  expect(off.requests[0]).toHaveProperty("nativeStreamModes", ["debug"]);
  const other = harness("pydantic-ai", sse([["final", { output: "ok" }]]), DEBUG_CAPABLE); await other.run();
  expect(other.requests[0]).not.toHaveProperty("nativeStreamModes");
});

it("stores one studio.langgraph part per native debug frame, in order, with LangGraph's namespace", async () => {
  const h = harness("langgraph", DEBUG_RUN, DEBUG_CAPABLE);
  expect((await h.run()).status).toBe("succeeded");
  const parts = h.events.filter((event) => (event.kind as string) === "studio.langgraph").map((event) => event.metadata as JsonObject);
  expect(parts.map(({ mode, ns, data }) => ({ mode, ns, data }))).toEqual([
    { mode: "debug", ns: [], data: DEBUG_TASK },
    { mode: "values", ns: [], data: { prompt: "p", draft: "d" } },
    { mode: "debug", ns: ["review:t1"], data: DEBUG_RESULT },
    { mode: "debug", ns: [], data: DEBUG_CHECKPOINT }
  ]);
});

it("marks every event of a debug-native run langgraphDebug, including the pre-native ones, so Omega tasks/checkpoints/debug give none", async () => {
  const h = harness("langgraph", DEBUG_RUN, DEBUG_CAPABLE);
  await h.run();
  const unmarked = h.events.filter((event) => (event.kind as string) !== "studio.langgraph"
    && (event.metadata === undefined || (event.metadata as JsonObject).langgraphDebug !== true));
  expect(unmarked.map((event) => event.kind)).toEqual([]);
  // A run on an older child (no capability) is byte-identical to before: no new marker anywhere.
  const older = harness("langgraph", RUN); await older.run();
  expect(older.events.filter((event) => event.metadata !== undefined && Object.hasOwn(event.metadata, "langgraphDebug"))).toEqual([]);
});

it("stores a debug part over the size cap as a truncated marker", async () => {
  const big = { ...DEBUG_TASK, payload: { id: "t1", name: "draft", input: { text: "x".repeat(300_000) }, triggers: [] } };
  const h = harness("langgraph", sse([["native", { mode: "debug", ns: [], data: big }], ["final", { output: {} }]]), DEBUG_CAPABLE);
  await h.run();
  const part = h.events.find((event) => (event.kind as string) === "studio.langgraph")!.metadata as JsonObject;
  expect(part).toMatchObject({ mode: "debug", ns: [], data: { truncated: true }, truncated: true });
});

const MODEL_CALL = "studio.model.called";
const modelCalls = (events: readonly AgentWorkflowStreamEvent[]) => events.filter((event) => (event.kind as string) === MODEL_CALL)
  .map((event) => (event.metadata as { modelCall: JsonObject }).modelCall);
const message = (data: JsonObject, text = ""): [string, JsonObject] => ["native", { mode: "messages", ns: [], text, data: [data, METADATA] }];

it("records each model call of a LangGraph run once, with the tokens its message reported", async () => {
  const h = harness("langgraph", sse([
    // A streamed call: the model on its first chunk, the tokens spread over the chunks, thinking counted inside the output.
    message({ ...CHUNK, response_metadata: { model_name: "gpt-x", model_provider: "openai" } }),
    message({ ...CHUNK, usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } }, "a"),
    message({ ...CHUNK, usage_metadata: { input_tokens: 0, output_tokens: 5, total_tokens: 5, output_token_details: { reasoning: 3 } } }, "b"),
    ["native", { mode: "values", ns: [], data: {} }],
    // The same message once more, a tool's answer, and an answer a node wrote by hand: none is a new call.
    message({ type: "ai", id: "run-1", response_metadata: { model_name: "gpt-x" }, usage_metadata: { input_tokens: 10, output_tokens: 7, total_tokens: 17 } }),
    message({ type: "tool", id: "tool-1", tool_call_id: "c1" }, "42"),
    message({ type: "ai", id: "by-hand" }, "hello"),
    // A call that did not stream, and one whose provider reported no tokens.
    message({ type: "ai", id: "run-2", response_metadata: { model_name: "claude-y", model_provider: "anthropic" }, usage_metadata: { input_tokens: 4, output_tokens: 1, total_tokens: 5 } }, "ok"),
    message({ type: "ai", id: "run-3", response_metadata: { model_name: "local" } }, "ok"),
    ["final", { output: {} }]
  ]));
  expect((await h.run()).status).toBe("succeeded");
  const call = { startedAt: null, durationMs: null, costUsd: null, toolCalls: [], content: null };
  expect(modelCalls(h.events)).toEqual([
    { ...call, callId: "langgraph:run-1", model: "openai:gpt-x", turn: 0, usage: { inputTokens: 10, outputTokens: 4, reasoningTokens: 3, totalTokens: 17 } },
    { ...call, callId: "langgraph:run-2", model: "anthropic:claude-y", turn: 1, usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 } },
    { ...call, callId: "langgraph:run-3", model: "local", turn: 2, usage: null }
  ]);
});

it("records the model calls a LangGraph run made before it failed", async () => {
  const h = harness("langgraph", sse([
    message({ type: "ai", id: "run-1", response_metadata: { model_name: "gpt-x" }, usage_metadata: { input_tokens: 4, output_tokens: 1, total_tokens: 5 } }, "ok"),
    ["error", { code: "agent_failed", message: "boom" }]
  ]));
  expect((await h.run()).status).toBe("failed");
  expect(modelCalls(h.events)).toHaveLength(1);
});

it("counts no model call with the content lane off, where a message says neither its model nor its tokens", async () => {
  const h = harness("langgraph", sse([
    ["native", { mode: "messages", ns: [], text: "", data: [{ type: "AIMessageChunk", id: "run-1", bytes: 2, tool_names: [] }, { langgraph_node: "check", langgraph_step: 1 }] }],
    ["final", { output: {} }]
  ]));
  expect((await h.run(false)).status).toBe("succeeded");
  expect(h.events.some((event) => (event.kind as string) === "workflow.model.stream")).toBe(true);
  expect(modelCalls(h.events)).toEqual([]);
});
