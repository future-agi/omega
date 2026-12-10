import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, agentWorkflowStreamEventToJson, type AgentWorkflow, type AgentWorkflowStreamEvent, type AgentWorkflowRunOutput } from "./workflow.js";
import { createOmega } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject } from "./types.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";

const A = "01J00000000000000000000001";
const B = "01J00000000000000000000002";
const agent: AgentSpec = { id: "r6f-step", name: "R6F step", model: "fixture", instructions: "", memory: false };
const evidence = (requestId = A) => ({ dispatched: false as const, requestId, clientRequestId: `client-${requestId}` });
function thrown(value: unknown, cause = false): Error {
  const error = Object.assign(new Error("public fixture failure, never evidence"), { gatewayEvidence: value });
  return cause ? new Error("public fixture wrapper", { cause: error }) : error;
}
function workflow(retry = 2): AgentWorkflow {
  return { id: "r6f-flow", name: "R6F flow", nodes: [{ id: "call", kind: "agent", config: { agentId: agent.id, retry: { maxAttempts: retry, backoffMs: 0 } } }], edges: [], entryNodeIds: ["call"], outputNodeId: "call" };
}
function fixture(errors: readonly unknown[], graph = workflow()) {
  const trace = new InMemoryTraceSink();
  const app = createOmega({ trace, streaming: "off" });
  let attempt = 0;
  // This is the raw runtime->step catcher seam: no stream or response hook fires.
  const run = vi.spyOn(app.runtime, "run").mockImplementation(async () => { throw errors[Math.min(attempt++, errors.length - 1)]; });
  const events: AgentWorkflowStreamEvent[] = [];
  const onEvent = (event: AgentWorkflowStreamEvent) => { events.push(event); };
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [agent], onEvent });
  return { app, run, trace, events, runner, graph, onEvent };
}
const metadata = (value: unknown): JsonObject | undefined => (value as { metadata?: JsonObject }).metadata;
function assertFailure(run: AgentWorkflowRunOutput, events: AgentWorkflowStreamEvent[], first = A, last = B) {
  expect(run.status).toBe("failed");
  const retry = events.find(event => event.kind === "workflow.step.retrying")!;
  const failed = events.find(event => event.kind === "workflow.step.failed")!;
  expect(retry.metadata).toEqual({ nextAttempt: 2, maxAttempts: 2, gatewayEvidence: evidence(first) });
  expect(failed.metadata).toEqual({ maxAttempts: 2, gatewayEvidence: evidence(last) });
  expect(metadata(failed.step)).toEqual({ gatewayEvidence: evidence(last) });
  expect(metadata(run.steps.find(step => step.nodeId === "call")!)).toEqual({ gatewayEvidence: evidence(last) });
  const serialized = JSON.parse(JSON.stringify(agentWorkflowStreamEventToJson(failed))) as JsonObject;
  expect(serialized.metadata).toEqual(failed.metadata);
  expect(metadata(serialized.step)).toEqual({ gatewayEvidence: evidence(last) });
  expect(agentWorkflowStreamEventToJson(retry).metadata).toEqual(retry.metadata);
  const checkpoint = run.checkpoints.find(checkpoint => checkpoint.phase === "failed")!;
  const saved = (checkpoint.state.steps as JsonObject[]).find(step => step.nodeId === "call")!;
  expect(saved.metadata).toEqual({ gatewayEvidence: evidence(last) });
  expect(events.find(event => event.kind === "workflow.failed")!.metadata).toEqual({ gatewayEvidence: evidence(last) });
  expect(run.metadata).toEqual({ gatewayEvidence: evidence(last) });
}
afterEach(() => { vi.restoreAllMocks(); resetKnownSecretValuesSourcesForTests(); });

describe("R6F value-free workflow error evidence", () => {
  for (const cause of [false, true]) for (const path of ["runner", "app"] as const) {
    it(`${path}: ${cause ? "cause-chain" : "direct"} throw survives retry, failure, checkpoint, serializer and resume`, async () => {
      const f = fixture([thrown(evidence(A), cause), thrown(evidence(B), cause)]);
      const run = path === "runner"
        ? await f.runner.run(f.graph, { input: "hello" })
        : await f.app.runWorkflow(f.graph, "hello", { agents: [agent], onEvent: f.onEvent });
      assertFailure(run, f.events);
      expect(f.run).toHaveBeenCalledTimes(2);
      const checkpoint = JSON.parse(JSON.stringify(run.checkpoints.find(checkpoint => checkpoint.phase === "failed")!));
      f.events.length = 0;
      const resumed = path === "runner"
        ? await f.runner.resume(f.graph, { input: "hello" }, { checkpoint })
        : await f.app.resumeWorkflow(f.graph, "hello", { agents: [agent], onEvent: f.onEvent, checkpoint });
      assertFailure(resumed, f.events, B, B);
      expect(f.run).toHaveBeenCalledTimes(4);
    });
  }
  it.each([true, false, "unknown"] as const)("accepts only the typed dispatched value %s and excludes all extra fields", async dispatched => {
    const value = { ...evidence(), dispatched, body: "public body fixture", error: "public error fixture", key: "public key fixture" };
    const f = fixture([thrown(value)], workflow(1));
    const run = await f.runner.run(f.graph, { input: "hello" });
    const result = metadata(run.steps[0]!)!.gatewayEvidence;
    expect(result).toEqual({ ...evidence(), dispatched });
    expect(Object.isFrozen(result)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/public body|public error|public key/);
  });
  it.each(["true", "false", 1, null, undefined, {}])("invalid dispatch %j is omitted rather than coerced", async dispatched => {
    const f = fixture([thrown({ ...evidence(), dispatched })], workflow(1));
    const run = await f.runner.run(f.graph, { input: "hello" });
    expect(metadata(run.steps[0]!)).toBeUndefined();
    expect(f.events.find(event => event.kind === "workflow.step.failed")!.metadata).toEqual({ maxAttempts: 1 });
  });
  it("invalid IDs and known synthetic secret spellings are omitted, not copied or redacted into identities", async () => {
    const dispose = registerKnownSecretValuesSource(() => ["public-r6f-synthetic-secret"]);
    try {
      const f = fixture([thrown({ dispatched: "unknown", requestId: "not-a-ulid", clientRequestId: "public-r6f-synthetic-secret" })], workflow(1));
      const run = await f.runner.run(f.graph, { input: "hello" });
      expect(metadata(run.steps[0]!)).toEqual({ gatewayEvidence: { dispatched: "unknown" } });
    } finally { dispose(); }
  });
  it("uses the nearest valid carrier on a bounded cyclic cause chain without merging IDs", async () => {
    const outer = thrown({ dispatched: true });
    const inner = thrown(evidence());
    Object.defineProperty(outer, "cause", { value: inner });
    Object.defineProperty(inner, "cause", { value: outer });
    const f = fixture([outer], workflow(1));
    const run = await f.runner.run(f.graph, { input: "hello" });
    expect(metadata(run.steps[0]!)).toEqual({ gatewayEvidence: { dispatched: true } });
  });
  it("ordinary errors keep existing event metadata and do not add step metadata", async () => {
    const f = fixture([new Error("ordinary fixture")]);
    const run = await f.runner.run(f.graph, { input: "hello" });
    expect(run.status).toBe("failed");
    expect(run.steps[0]!.error).toBe("ordinary fixture");
    expect(Object.hasOwn(run.steps[0]!, "metadata")).toBe(false);
    expect(f.events.find(event => event.kind === "workflow.step.retrying")!.metadata).toEqual({ nextAttempt: 2, maxAttempts: 2 });
    const failed = f.events.find(event => event.kind === "workflow.step.failed")!;
    expect(failed.metadata).toEqual({ maxAttempts: 2 });
    expect(metadata(agentWorkflowStreamEventToJson(failed).step)).toBeUndefined();
    expect(run.metadata).toBeUndefined();
  });
  it("a throwing evidence getter cannot replace the original failure", async () => {
    const error = new Error("original fixture error");
    Object.defineProperty(error, "gatewayEvidence", { get() { throw new Error("unreadable fixture carrier"); } });
    const f = fixture([error], workflow(1));
    const run = await f.runner.run(f.graph, { input: "hello" });
    expect(run.steps[0]!.error).toBe("original fixture error");
    expect(metadata(run.steps[0]!)).toBeUndefined();
  });
  it("parallel step failures retain their own evidence and node identity", async () => {
    const graph: AgentWorkflow = { id: "parallel-r6f", name: "Parallel", entryNodeIds: ["a", "b"], nodes: ["a", "b"].map(id => ({ id, kind: "agent", config: { agentId: agent.id } })), edges: [] };
    const f = fixture([thrown(evidence(A)), thrown(evidence(B), true)], graph);
    const run = await f.runner.run(graph, { input: "hello" });
    expect(run.steps).toHaveLength(2);
    for (const [node, id] of [["a", A], ["b", B]]) {
      const failed = f.events.find(event => event.kind === "workflow.step.failed" && event.nodeId === node)!;
      expect(failed.metadata).toEqual({ maxAttempts: 1, gatewayEvidence: evidence(id) });
      expect(metadata(run.steps.find(step => step.nodeId === node)!)).toEqual({ gatewayEvidence: evidence(id) });
      expect(agentWorkflowStreamEventToJson(failed).nodeId).toBe(node);
    }
  });
  it("the outer workflow catcher retains direct evidence from a failing event observer", async () => {
    const f = fixture([new Error("not reached")], workflow(1));
    const events: AgentWorkflowStreamEvent[] = [];
    const runner = new AgentWorkflowRunner({ runtime: f.app.runtime, agents: [agent], onEvent: event => {
      if (event.kind === "workflow.step.started") throw thrown(evidence(), true);
      events.push(event);
    } });
    const run = await runner.run(f.graph, { input: "hello", metadata: { userMarker: "preserved" } });
    expect(f.run).not.toHaveBeenCalled();
    expect(run.metadata).toEqual({ userMarker: "preserved", gatewayEvidence: evidence() });
    const failed = events.find(event => event.kind === "workflow.failed")!;
    expect(agentWorkflowStreamEventToJson(failed).metadata).toEqual({ gatewayEvidence: evidence() });
  });
});
