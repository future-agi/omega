import { describe, expect, it } from "vitest";
import type { WorkflowAgentStepHookContext } from "@omega/core";
import type { StudioGatewayRequest, StudioModelCall, StudioModelDelta } from "@omega/studio-protocol";
import { modelCallRunOptions } from "./model-calls.js";
import { studioCallStepHooks } from "./step-hooks.js";

const idA = "01ARZ3NDEKTSV4RRFFQ69G5FAV", idB = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const ctx = (execution = "execution-a") => ({ workflowRunId: execution, workflow: { id: "workflow" }, traceId: "trace",
  node: { id: "draft", kind: "agent" }, runInput: { input: "prompt" } }) as unknown as WorkflowAgentStepHookContext;
const context = (runId = "runtime-a") => ({ runId, turn: 0, model: "demo", agent: { instructions: "instructions" } });
const evidence = (requestId: string | undefined = idA, dispatched: unknown = true) => ({ dispatched, requestId, clientRequestId: "client-demo-a" });
const observed = (kind: string, gatewayEvidence: unknown = evidence()) => ({ kind, content: "piece", gatewayEvidence });
function fixture(execution = "execution-a") {
  const gateway: StudioGatewayRequest[] = [], called: StudioModelCall[] = [], deltas: StudioModelDelta[] = [];
  const hooks = modelCallRunOptions(ctx(execution), {
    gateway: async (row) => { gateway.push(row); }, called: async (row) => { called.push(row); }, delta: async (row) => { deltas.push(row); }
  }, () => 0);
  const stream = async (event: object, runId?: string) => hooks.onModelStreamEvent(event as never, context(runId) as never);
  const response = async (subject: object = { content: "answer" }, runId?: string) => hooks.onModelResponse(subject as never, context(runId) as never);
  return { gateway, called, deltas, stream, response };
}

describe("request-scoped r6d evidence", () => {
  it("awaits the step-hook queue for stream-start evidence before consuming the first body byte", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hooks = studioCallStepHooks({ toolOf: () => undefined, emit: async (event) => {
      order.push(String(event.kind)); if (String(event.kind) === "studio.model.gateway") await gate;
    } }).agentRunOptions!(ctx());
    let bodyConsumed = false;
    const pending = Promise.resolve(hooks.onModelStreamEvent!(observed("model.stream.started") as never, context() as never))
      .then(() => { bodyConsumed = true; });
    // Drain queued microtasks without timers or running any provider.
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(order).toEqual(["studio.model.gateway"]); expect(bodyConsumed).toBe(false);
    release(); await pending;
    await hooks.onModelStreamEvent!({ kind: "model.stream.delta", content: "piece" } as never, context() as never);
    await hooks.onModelResponse!({ content: "answer" } as never, context() as never);
    expect(order).toEqual(["studio.model.gateway", "studio.model.delta", "studio.model.called"]);
  });
  it.each(["model.stream.failed", "model.stream.retracted", "cancel", "partial-stop"])("retains stream-start evidence through %s without completion", async (ending) => {
    const f = fixture();
    await f.stream(observed("model.stream.started"));
    await f.stream({ kind: "model.stream.delta", content: "partial" });
    await f.stream({ kind: ending.startsWith("model.") ? ending : "model.stream.failed" });
    expect(f.gateway).toHaveLength(1);
    expect(f.gateway[0]).toMatchObject({ phase: "final", evidence: { dispatched: true, gatewayRequestId: idA } });
    expect(f.called).toEqual([]); expect(f.deltas).toEqual([]);
  });
  it("different gateway request ids never merge, even under the same legacy call identity", async () => {
    const f = fixture();
    await Promise.all([f.stream(observed("model.stream.started")), f.stream(observed("model.stream.started", evidence(idB, false)))]);
    expect(f.gateway.map((row) => row.evidence.gatewayRequestId)).toEqual([idA, idB]);
    expect(new Set(f.gateway.map((row) => row.requestKey)).size).toBe(2);
    await f.response(observed("response", evidence(idB, false)));
    expect(f.called[0]!.gatewayRequests!.map((row) => row.evidence.gatewayRequestId)).toEqual([idB]);
  });
  it("first final wins by gateway id, including unknown; duplicate stream and response observations are idempotent", async () => {
    const f = fixture();
    await f.stream({ kind: "model.stream.started" }); expect(f.gateway).toEqual([]);
    await f.stream(observed("model.stream.started", evidence(idA, "yes")));
    await f.stream(observed("model.stream.started", evidence(idA, false)));
    await f.response(observed("response"));
    expect(f.gateway).toHaveLength(1);
    expect(f.called[0]!.gatewayRequests![0]!.evidence.dispatched).toBe("unknown");
  });
  it("without request ids allocates per-call observation ordinals, never value-deduplicates or overwrites", async () => {
    const f = fixture();
    const first = observed("model.stream.started", { dispatched: false });
    await f.stream(first); await f.stream(first);
    await f.stream(observed("model.stream.started", { dispatched: true }));
    await f.stream(observed("model.stream.started", { dispatched: false }));
    expect(f.gateway).toHaveLength(3);
    expect(f.gateway.map((row) => row.evidence.dispatched)).toEqual([false, true, false]);
    expect(f.gateway.map((row) => JSON.parse(row.requestKey).at(-1))).toEqual([1, 2, 3]);
    expect(f.gateway.every((row) => row.callId === "model_runtime-a_0")).toBe(true);
    const copy = f.gateway[0]!;
    await f.response();
    await f.stream(first); // Another Studio call must not reuse the prior call's anonymous identity.
    expect(f.gateway).toHaveLength(4); expect(f.gateway[0]).toBe(copy);
    expect(f.gateway[3]!.callId).toBe("model_runtime-a_0_2");
  });
  it("scopes anonymous rows across handoffs, Continue and user-started retries", async () => {
    const f = fixture(), continued = fixture("execution-continue"), retried = fixture("execution-retry");
    await f.stream(observed("model.stream.started", { dispatched: true }));
    await f.stream(observed("model.stream.started", { dispatched: true }), "handoff");
    await continued.stream(observed("model.stream.started", { dispatched: true }));
    await retried.stream(observed("model.stream.started", { dispatched: true }));
    expect(new Set([...f.gateway, ...continued.gateway, ...retried.gateway].map((row) => row.requestKey)).size).toBe(4);
  });
  it("reads a thrown refusal-like error and bounded cause chain delivered in a failed stream event", async () => {
    const f = fixture();
    try { throw Object.assign(new Error("refused"), { name: "OneKeyGatewayRefusalError", gatewayEvidence: evidence(idA, false) }); }
    catch (error) { await f.stream({ kind: "model.stream.failed", error: { cause: error } }); }
    expect(f.gateway[0]!.evidence).toEqual({ dispatched: false, gatewayRequestId: idA, clientRequestId: "client-demo-a" });
    expect(f.called).toEqual([]);
  });
  it("owned deltas remain separate; a failure without evidence clears that context's buffers, not evidence", async () => {
    const f = fixture();
    await f.stream(observed("model.stream.delta"));
    await f.stream(observed("model.stream.delta", evidence(idB)), "handoff");
    await f.stream({ kind: "model.stream.failed" }, "handoff");
    await f.response(observed("response"));
    expect(f.deltas).toHaveLength(1);
    expect(f.deltas[0]).toMatchObject({ callId: f.gateway[0]!.callId, requestKey: f.gateway[0]!.requestKey, text: "piece" });
    expect(f.gateway).toHaveLength(2);
  });
  it("legacy completions retain their ids and never borrow a previous same-turn snapshot", async () => {
    const f = fixture();
    await f.stream(observed("model.stream.started"));
    await f.response(); await f.response();
    expect(f.called.map((row) => row.callId)).toEqual(["model_runtime-a_0", "model_runtime-a_0_2"]);
    expect(f.called.every((row) => row.gatewayRequests === undefined)).toBe(true);
  });
});
