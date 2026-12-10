// A checkpoint replay takes the per-run options an ordinary run takes: Studio's breakpoints become LangGraph
// `interruptBefore` / `interruptAfter`, and the content lane asks for LangGraph's native parts, while a state edit and its
// recovery still take none. Real bridge runner/client/store over a fake transport; the Python side is
// test_langgraph_replay_options.py.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowStreamEvent, JsonObject, JsonValue, OmegaWorkflowResumeOptions } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { executeBridgeRun } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sse = (frames: readonly [string, JsonObject][]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const REPLAYABLE = { checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1", pauseMarker: "marked-pause-v1" };

function harness(body: string, capabilities: JsonObject = REPLAYABLE) {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework: "langgraph", state: "native", interrupts: true, ...capabilities }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "bridge-replay-options-")); roots.push(root);
  const requests: { readonly url: string; readonly body: Record<string, unknown> }[] = [];
  const client = new BridgeClient({ port: 1, token: "replay-options-test-only" }, async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const context = { entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" };
  // The entry describes a native graph with one node, so Studio's breakpoints can name it.
  const base = bridgeWorkflow(entry);
  const workflow: AgentWorkflow = { ...base, metadata: { ...base.metadata, bridgeFramework: "langgraph", bridgeGraph: { nodes: [{ id: "draft" }] } } };
  const events: AgentWorkflowStreamEvent[] = [];
  return { requests, events,
    resume: (from: OmegaWorkflowResumeOptions, options: Record<string, unknown> = {}, input: JsonValue = null) => executeBridgeRun(
      context, workflow, input, { onEvent: (event) => { events.push(event); }, sessionId: "t-1", ...options }, from) };
}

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

const FINAL = sse([["checkpoint", { checkpointId: "sdk-2", next: [] }], ["final", { output: { prompt: "p", draft: "d" } }]]);
const NATIVE = sse([
  ["checkpoint", { checkpointId: "sdk-2", next: ["draft"] }],
  ["native", { mode: "values", ns: [], data: { prompt: "p", draft: "" } }],
  ["native", { mode: "updates", ns: [], data: { draft: { draft: "d" } } }],
  ["update", { node: "draft", data: { event: "graph_update" } }],
  ["checkpoint", { checkpointId: "sdk-3", next: [] }],
  ["native", { mode: "values", ns: [], data: { prompt: "p", draft: "d" } }],
  ["final", { output: { prompt: "p", draft: "d" } }]
]);

it("sends Studio's breakpoints on a checkpoint replay as interruptBefore and interruptAfter", async () => {
  const h = harness(FINAL);
  expect((await h.resume(mappedFrom(), { breakpoints: { before: ["draft"], after: ["draft"] } })).status).toBe("succeeded");
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]!.url).toContain("/threads/t-1/replay");
  expect(h.requests[0]!.body).toMatchObject({ checkpointId: "sdk-1", interruptBefore: ["draft"], interruptAfter: ["draft"] });
});

it("sends a fork's breakpoints the same way, and sends none when Studio has none", async () => {
  const forked = harness(FINAL);
  await forked.resume(mappedFrom({ studioFork: "replay" }), { breakpoints: { before: ["*"] } });
  expect(forked.requests[0]!.body).toMatchObject({ interruptBefore: "*" });
  expect(forked.requests[0]!.body).not.toHaveProperty("interruptAfter");
  const plain = harness(FINAL);
  await plain.resume(mappedFrom());
  expect(plain.requests[0]!.body).not.toHaveProperty("interruptBefore");
  expect(plain.requests[0]!.body).not.toHaveProperty("interruptAfter");
  expect(plain.requests[0]!.body).not.toHaveProperty("durability");
  expect(plain.requests[0]!.body).not.toHaveProperty("streamModes");
});

it("pauses a replay at a breakpoint the way a run pauses: the paused run is resumable", async () => {
  const h = harness(sse([["checkpoint", { checkpointId: "sdk-2", next: ["draft"] }],
    ["interrupt", { value: { breakpoint: "before", node: "draft" }, pause: "breakpoint" }]]));
  const output = await h.resume(mappedFrom(), { breakpoints: { before: ["draft"] } });
  expect(output.status).toBe("waiting");
  expect(h.events.map((event) => event.kind as string)).not.toContain("workflow.failed");
});

it("asks a replay for native parts on the content lane only, and keeps its checkpoint and step events", async () => {
  const on = harness(NATIVE);
  expect((await on.resume(mappedFrom())).status).toBe("succeeded");
  expect(on.requests[0]!.body).toHaveProperty("nativeStreams", true);
  expect(on.events.filter((event) => (event.kind as string) === "studio.langgraph").map((event) => (event.metadata as { mode: string }).mode))
    .toEqual(["values", "updates", "values"]);
  // The derived events stay: checkpoints from the SDK checkpoint frames and the step result of the node.
  expect(on.events.filter((event) => event.kind === "workflow.checkpointed").length).toBeGreaterThanOrEqual(2);
  expect(on.events.filter((event) => event.kind === "workflow.step.finished").map((event) => event.nodeId)).toEqual(["draft", "agent"]);
  const off = harness(FINAL);
  await off.resume(mappedFrom(), { studioContentLane: false });
  expect(off.requests[0]!.body).not.toHaveProperty("nativeStreams");
});

it("sends no breakpoints on an update-only state edit or its recovery, as before", async () => {
  const edit = harness(FINAL);
  const command = { __omega_command__: { update: { draft: "edited" }, checkpoint_id: "omega-cp-1" } };
  await edit.resume(mappedFrom(), { breakpoints: { before: ["draft"] }, metadata: { studioBridgeStateEdit: { checkpointId: "omega-cp-1" } } }, command);
  expect(edit.requests[0]!.body).not.toHaveProperty("interruptBefore");
});

it("the client sends the replay's per-run options and nothing else, in the same words as a run", async () => {
  const bodies: Record<string, unknown>[] = [];
  const client = new BridgeClient({ port: 1, token: "replay-options-test-only" }, async (_url, init) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(sse([["final", { output: {} }]]), { headers: { "content-type": "text/event-stream" } });
  });
  const request = { entryId: "graph", runId: "r-1", checkpointId: "sdk-1", traceparent: "", contentLane: true } as const;
  for await (const unused of client.replay("t-1", { ...request, durability: "exit", streamModes: ["debug", "tasks", "events"],
    interruptBefore: ["draft"], interruptAfter: "*", nativeStreams: true }, undefined)) void unused;
  for await (const unused of client.replay("t-1", request, undefined)) void unused;
  expect(bodies[0]).toEqual({ ...request, durability: "exit", streamModes: ["debug", "tasks", "events"], interruptBefore: ["draft"], interruptAfter: "*", nativeStreams: true });
  expect(bodies[1]).toEqual(request);
});
