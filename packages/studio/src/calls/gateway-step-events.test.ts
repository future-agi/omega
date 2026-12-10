// Mock-first r6f contract: synthetic Core events enter the real Studio executor/serializer/store/replay path.
// This does not replace or flip gateway-thrown-step.test.ts: the pinned Core still loses direct thrown evidence.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner, agentWorkflowStreamEventToJson, type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent, type AgentWorkflowStreamEventHandler, type WorkflowAgentStepHookContext, type WorkflowStepHooks
} from "@omega/core";
import {
  parseStudioModelGatewayEvent, STUDIO_MODEL_CALL_COMPONENT_SCHEMAS, STUDIO_MODEL_GATEWAY_EVENT_KIND,
  validateStudioJsonSchema, type StudioModelGatewayEvent
} from "@omega/studio-protocol";
import { workflow as supportTools } from "../../fixtures/studio-fixture/entries/support-tools.js";
import { contentLaneEvent } from "../content-lane/content-lane.js";
import { StudioRunRecorder } from "../runs/checkpoint-persistence.js";
import { runStudioAttempt } from "../runs/executor.js";
import { StudioDevStore } from "../store/dev-store.js";
import { createLaneRedaction } from "../stream/modes/lane-redaction.js";
import { followStudioRun } from "../stream/run-follow.js";

const idA = "01ARZ3NDEKTSV4RRFFQ69G5FAV", idB = "01ARZ3NDEKTSV4RRFFQ69G5FAW", idC = "01ARZ3NDEKTSV4RRFFQ69G5FAX", idD = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
const at = "2026-01-01T00:00:00.000Z";
const evidence = (requestId: string | undefined = idA, dispatched: unknown = false) => ({ dispatched, requestId, clientRequestId: "client-step-demo" });
const step = (metadata: object = {}, nodeId = "draft", attempts = 1) => ({
  nodeId, kind: "agent", status: "failed", superstep: 1, startedAt: at, endedAt: at,
  input: "synthetic", error: "synthetic failure", attempts, metadata
});
function event(kind: "workflow.step.retrying" | "workflow.step.failed", gatewayEvidence: unknown, extra: object = {}) {
  return { kind, timestamp: at, workflowId: supportTools.workflow.id, workflowRunId: "execution-step",
    traceId: "trace-step", nodeId: "draft", nodeKind: "agent", superstep: 1, attempt: 1,
    metadata: { gatewayEvidence }, error: "synthetic failure", ...extra } as unknown as AgentWorkflowStreamEvent;
}
// Core's terminal event: it is forwarded as it arrives and is never held back for a later returned result.
function failure() {
  return { kind: "workflow.failed", timestamp: at, workflowId: supportTools.workflow.id, workflowRunId: "execution-step",
    traceId: "trace-step", error: "synthetic failure" } as unknown as AgentWorkflowStreamEvent;
}
function output(steps: readonly unknown[] = []): AgentWorkflowRunOutput {
  return { id: "execution-step", workflowId: supportTools.workflow.id, traceId: "trace-step", status: "failed",
    startedAt: at, endedAt: at, supersteps: 1, output: null, steps, checkpoints: [] } as AgentWorkflowRunOutput;
}
interface ScriptContext {
  readonly onEvent: AgentWorkflowStreamEventHandler;
  readonly stepHooks?: WorkflowStepHooks;
}
type Script = (context: ScriptContext) => Promise<AgentWorkflowRunOutput>;
const parsedRows = (events: readonly unknown[]) => events.map(parseStudioModelGatewayEvent).filter((value) => value !== undefined);

async function record(
  script: Script, lane: "local" | "off" = "off", route: "app" | "bare" = "app", resume = false,
  previousSteps: AgentWorkflowRunOutput["steps"] = []
) {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-step-evidence-"));
  const location = path.join(dir, "studio.sqlite");
  let store = await StudioDevStore.open({ location });
  const invoke = (context: ScriptContext) => script(context);
  // Only substitute Core's planned event producer. The executor, hooks, serializer and durable recorder remain real.
  const bare = route === "bare" ? vi.spyOn(AgentWorkflowRunner.prototype, resume ? "resume" : "run")
    .mockImplementation(function (this: AgentWorkflowRunner) { return invoke(this as unknown as ScriptContext); }) : undefined;
  try {
    const recorder = new StudioRunRecorder(store.index, store.events,
      { pid: process.pid, server: "synthetic-server", attempt: "synthetic-attempt" },
      { kind: "new", runId: "historical-step-run", workflow: supportTools.workflow, input: { input: "synthetic" } }, false);
    const redact = createLaneRedaction(undefined);
    const prefixes: unknown[][] = [];
    const gatewayEvents: AgentWorkflowStreamEvent[] = [];
    const app = {
      runWorkflow: async (_workflow: unknown, _input: unknown, options: ScriptContext) => invoke(options),
      resumeWorkflow: async (_workflow: unknown, _input: unknown, options: ScriptContext) => invoke(options)
    };
    const fixture = { workflow: supportTools.workflow, ...(route === "app" ? { app } : {}) };
    const result = await runStudioAttempt(fixture as Parameters<typeof runStudioAttempt>[0], {
      input: { input: "synthetic" }, contentLane: lane === "local",
      onEvent: async (value) => {
        if (String(value.kind) === STUDIO_MODEL_GATEWAY_EVENT_KIND) gatewayEvents.push(value);
        if (value.kind === "workflow.step.failed" || value.kind === "workflow.step.retrying") {
          prefixes.push(store.events.list("historical-step-run").map((entry) => entry.event));
        }
        const wire = JSON.parse(JSON.stringify(agentWorkflowStreamEventToJson(value))) as AgentWorkflowStreamEvent;
        const kept = contentLaneEvent(wire, lane);
        if (kept !== undefined) recorder.record(redact(kept));
      }
    }, resume ? { checkpoint: { id: "checkpoint-step", phase: "failed", superstep: 1, createdAt: at,
      completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} }, previousSteps, previousCheckpoints: [] } : undefined);
    // Returned-result-only evidence must already be persisted, before the caller settles the failed run.
    const beforeSettle = store.events.list("historical-step-run").map((entry) => entry.event);
    recorder.settle(result, result.status === "succeeded" ? "succeeded" : "failed");
    store.close(); store = await StudioDevStore.open({ location });
    const events = store.events.list("historical-step-run").map((entry) => entry.event);
    const registry = { active: new Map(), failures: new Map([["historical-step-run", Error("synthetic finalization failure")]]) };
    const reads = { runs: store.runs, index: store.index, events: store.events, registry };
    const frames: Array<{ kind: string; event?: unknown }> = [];
    const follower = followStudioRun({ devStore: store, reads, calls: { contentLane: lane } } as never, "historical-step-run", 0, {
      event: (_seq, value) => { frames.push({ kind: String(value.kind), event: value }); },
      replayed: () => { frames.push({ kind: "studio.replayed" }); }, end: () => { frames.push({ kind: "studio.end" }); },
      error: () => { frames.push({ kind: "studio.error" }); }
    });
    try { await follower.ready; } finally { follower.stop(); }
    return { result, events, prefixes, frames, beforeSettle, gatewayEvents };
  } finally { bare?.mockRestore(); store.close(); rmSync(dir, { recursive: true, force: true }); }
}

async function model(context: ScriptContext) {
  const hooks = await context.stepHooks!.agentRunOptions!({ workflow: supportTools.workflow, workflowRunId: "execution-step",
    traceId: "trace-step", node: { id: "draft", kind: "agent" }, runInput: { input: "synthetic" }
  } as unknown as WorkflowAgentStepHookContext);
  return { hooks: hooks!, context: { runId: "runtime-step", model: "demo", turn: 0, agent: { instructions: "synthetic" } } };
}

describe("r6f step evidence through the real Studio event path", () => {
  for (const route of ["bare", "app"] as const) for (const resume of [false, true]) for (const lane of ["local", "off"] as const) {
    it(`${route}/${resume ? "resume" : "run"}/${lane}: persists one row before failure and exposes it after store reopen/replay`, async () => {
      const result = await record(async ({ onEvent }) => {
        await onEvent(event("workflow.step.failed", evidence()));
        return output([step({ gatewayEvidence: evidence() })]);
      }, lane, route, resume);
      expect(result.prefixes).toHaveLength(1);
      const beforeFailure = parsedRows(result.prefixes[0]!);
      expect(beforeFailure).toHaveLength(1);
      expect(beforeFailure[0]).toMatchObject({ nodeId: "draft", metadata: { gatewayRequest: {
        executionId: "execution-step", phase: "final", evidence: {
          dispatched: false, gatewayRequestId: idA, clientRequestId: "client-step-demo"
        }
      } } });
      expect(parsedRows(result.events)).toEqual(beforeFailure);
      expect(parsedRows(result.beforeSettle)).toEqual(beforeFailure);
      const kinds = result.events.map((value) => value.kind);
      expect(kinds.indexOf("studio.model.gateway")).toBeLessThan(kinds.indexOf("workflow.step.failed"));
      expect(result.frames.filter((frame) => frame.kind === "studio.model.gateway").map((frame) => parseStudioModelGatewayEvent(frame.event)))
        .toEqual(beforeFailure);
      expect(result.frames.at(-2)?.kind).toBe("studio.replayed");
      expect(result.frames.at(-1)?.kind).toBe("studio.error");
    });
  }
  it("retrying then failed and returned result for one request emit only the first final row", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(event("workflow.step.retrying", evidence(idA, "yes")));
      await onEvent(event("workflow.step.failed", evidence(idA, true)));
      return output([step({ gatewayEvidence: evidence(idA, false) })]);
    });
    const rows = parsedRows(result.events);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata.gatewayRequest.evidence.dispatched).toBe("unknown");
    expect(result.prefixes.map((prefix) => parsedRows(prefix).length)).toEqual([1, 1]);
  });
  it("different request ids never merge, including within one node and one attempt", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(event("workflow.step.retrying", evidence(idA, true)));
      await onEvent(event("workflow.step.failed", evidence(idB, false)));
      return output();
    });
    expect(parsedRows(result.events).map((row) => row.metadata.gatewayRequest.evidence.gatewayRequestId)).toEqual([idA, idB]);
  });
  it("uses failed step-result metadata when event metadata is absent, and does not replace malformed explicit evidence", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(event("workflow.step.failed", undefined, { metadata: {}, step: step({ gatewayEvidence: evidence() }) }));
      await onEvent(event("workflow.step.failed", null, { nodeId: "other", step: step({ gatewayEvidence: evidence(idB) }, "other") }));
      return output();
    });
    const rows = parsedRows(result.events);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.metadata.gatewayRequest.evidence.gatewayRequestId).toBe(idA);
    expect(rows[1]!.metadata.gatewayRequest.evidence).toEqual({ dispatched: "unknown", gatewayRequestId: null, clientRequestId: null });
  });
  it("observes a failed result returned without an event before settle, but not succeeded results", async () => {
    const result = await record(async () => output([
      step({ gatewayEvidence: evidence() }), { ...step({ gatewayEvidence: evidence(idB) }, "done"), status: "succeeded" }
    ]));
    expect(parsedRows(result.beforeSettle)).toHaveLength(1);
    expect(parsedRows(result.events)[0]!.metadata.gatewayRequest.evidence.gatewayRequestId).toBe(idA);
  });
  it("does not attribute a carried failed resume result to a new execution", async () => {
    const prior = step({ gatewayEvidence: evidence() });
    // Core's terminal event starts the durable run row; the carried result itself must add no gateway row.
    const result = await record(async ({ onEvent }) => {
      await onEvent(failure());
      return output([JSON.parse(JSON.stringify(prior))]);
    }, "off", "app", true, [prior] as unknown as AgentWorkflowRunOutput["steps"]);
    expect(parsedRows(result.beforeSettle)).toEqual([]);
  });
  it.each([
    { dispatched: "false", requestId: "provider-not-a-ulid", clientRequestId: "bad echo", headers: "DROP", body: "DROP" },
    { dispatched: 0, requestId: idA.toLowerCase(), clientRequestId: "x".repeat(129) },
    null, [], "false"
  ])("normalizes malformed metadata and drops non-evidence fields from the gateway row (%j)", async (bad) => {
    const result = await record(async ({ onEvent }) => { await onEvent(event("workflow.step.failed", bad)); return output(); });
    const rows = parsedRows(result.events);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata.gatewayRequest.evidence).toEqual({ dispatched: "unknown", gatewayRequestId: null, clientRequestId: null });
    expect(Object.keys(rows[0]!.metadata.gatewayRequest.evidence).sort()).toEqual(["clientRequestId", "dispatched", "gatewayRequestId"]);
    expect(JSON.stringify(rows)).not.toContain("DROP");
  });
  it("anonymous observations dedupe within node/attempt but separate attempts, nodes, supersteps and nested executions", async () => {
    const anonymous = { dispatched: "unknown", clientRequestId: "client-step-demo" };
    const result = await record(async ({ onEvent }) => {
      await onEvent(event("workflow.step.retrying", { ...anonymous }));
      await onEvent(event("workflow.step.failed", { ...anonymous }));
      await onEvent(event("workflow.step.failed", { ...anonymous }, { attempt: 2 }));
      await onEvent(event("workflow.step.failed", { ...anonymous }, { nodeId: "other" }));
      await onEvent(event("workflow.step.failed", { ...anonymous }, { superstep: 2 }));
      await onEvent(event("workflow.step.failed", { ...anonymous }, { workflowRunId: "nested-execution" }));
      return output([step({ gatewayEvidence: { ...anonymous } })]);
    });
    const rows = parsedRows(result.events).map((row) => row.metadata.gatewayRequest);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((row) => row.requestKey)).size).toBe(5);
    expect(rows.every((row) => row.evidence.gatewayRequestId === null)).toBe(true);
  });
  it("keeps a stream observation's final row when later step metadata contradicts it", async () => {
    const result = await record(async (ctx) => {
      const m = await model(ctx);
      await m.hooks.onModelStreamEvent!({ kind: "model.stream.started", gatewayEvidence: evidence(idA, true) } as never, m.context as never);
      await ctx.onEvent(event("workflow.step.failed", evidence(idA, false)));
      return output();
    });
    const rows = parsedRows(result.events);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata.gatewayRequest).toMatchObject({ runtimeRunId: "runtime-step", model: "demo", turn: 0,
      evidence: { dispatched: true, gatewayRequestId: idA } });
  });
  it("keeps the step's first final when a later model observation repeats the same id", async () => {
    const result = await record(async (ctx) => {
      await ctx.onEvent(event("workflow.step.retrying", evidence(idA, false)));
      const m = await model(ctx);
      await m.hooks.onModelStreamEvent!({ kind: "model.stream.started", gatewayEvidence: evidence(idA, true) } as never, m.context as never);
      await ctx.onEvent(event("workflow.step.failed", evidence(idA, true)));
      return output();
    });
    expect(parsedRows(result.events)).toHaveLength(1);
    expect(parsedRows(result.events)[0]!.metadata.gatewayRequest.evidence.dispatched).toBe(false);
  });
  it("successful non-stream ModelResponse.gatewayEvidence persists through the existing hook before model.called", async () => {
    const result = await record(async (ctx) => {
      const m = await model(ctx);
      await m.hooks.onModelResponse!({ content: "synthetic answer", gatewayEvidence: Object.freeze(evidence(idA, true)) } as never, m.context as never);
      return { ...output(), status: "succeeded" };
    });
    const rows = parsedRows(result.events);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata.gatewayRequest).toMatchObject({ runtimeRunId: "runtime-step", model: "demo", turn: 0,
      evidence: { dispatched: true, gatewayRequestId: idA } });
    const kinds = result.events.map((value) => value.kind);
    expect(kinds.indexOf("studio.model.gateway")).toBeLessThan(kinds.indexOf("studio.model.called"));
  });
  it("keeps missing invocation identity explicitly unknown instead of borrowing the last model call", async () => {
    const result = await record(async (ctx) => {
      const m = await model(ctx);
      await m.hooks.onModelResponse!({ content: "synthetic answer", gatewayEvidence: evidence(idA, true) } as never, m.context as never);
      await ctx.onEvent(event("workflow.step.failed", evidence(idB, false)));
      return output();
    });
    const rows = parsedRows(result.events);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.metadata.gatewayRequest).toMatchObject({ runtimeRunId: null, model: null, turn: null });
    expect(rows[1]!.metadata.gatewayRequest.callId).not.toBe(rows[0]!.metadata.gatewayRequest.callId);
  });
  it("awaits durable emission before delivering the failure, even when the event consumer is asynchronous", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const app = { runWorkflow: async (_workflow: unknown, _input: unknown, options: ScriptContext) => {
      await options.onEvent(event("workflow.step.failed", evidence()));
      return output();
    } };
    const pending = runStudioAttempt({ workflow: supportTools.workflow, app } as Parameters<typeof runStudioAttempt>[0], {
      input: { input: "synthetic" }, onEvent: async (value) => {
        order.push(String(value.kind));
        if (String(value.kind) === "studio.model.gateway") await gate;
      }
    });
    try {
      for (let i = 0; i < 32; i++) await Promise.resolve();
      expect(order).toEqual(["studio.model.gateway"]);
    } finally { release(); await pending; }
    expect(order).toEqual(["studio.model.gateway", "workflow.step.failed"]);
  });
  it("serializes concurrent duplicate failure observations without duplicate rows", async () => {
    const result = await record(async ({ onEvent }) => {
      await Promise.all([onEvent(event("workflow.step.retrying", evidence())), onEvent(event("workflow.step.failed", evidence()))]);
      return output();
    });
    expect(parsedRows(result.events)).toHaveLength(1);
    expect(result.prefixes.map((prefix) => parsedRows(prefix).length)).toEqual([1, 1]);
  });
  it("does not create rows for an absent snapshot or unrelated workflow metadata", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(event("workflow.step.failed", undefined, { metadata: { dispatched: false, requestId: idA } }));
      await onEvent({ ...event("workflow.step.failed", evidence()), kind: "workflow.step.finished" });
      return output([step()]);
    });
    expect(parsedRows(result.events)).toEqual([]);
  });
});

// GWEV-R4-SOL-01: a step-only row has no model invocation, so its runtime id, model and turn are null (missing),
// and the protocol parser, the durable log, replay and the panels all accept exactly that.
describe("step-only rows carry null runtime id, model and turn through the real Studio event path (GWEV-R4-SOL-01)", () => {
  it("persists the row before the failure with exactly the eight protocol fields, then replays it after store reopen", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(event("workflow.step.failed", evidence()));
      return output();
    });
    const beforeFailure = parsedRows(result.prefixes[0]!);
    expect(beforeFailure).toHaveLength(1);
    const row = beforeFailure[0]!.metadata.gatewayRequest;
    expect(row).toMatchObject({ executionId: "execution-step", runtimeRunId: null, model: null, turn: null, phase: "final" });
    expect(row.callId.startsWith("step_")).toBe(true);
    expect(Object.keys(row).sort()).toEqual(["callId", "evidence", "executionId", "model", "phase", "requestKey", "runtimeRunId", "turn"]);
    expect(beforeFailure[0]!.nodeId).toBe("draft");
    expect(parsedRows(result.events)).toEqual(beforeFailure);
    const replayed = result.frames.filter((frame) => frame.kind === "studio.model.gateway").map((frame) => parseStudioModelGatewayEvent(frame.event));
    expect(replayed).toEqual(beforeFailure);
  });
  it("carries valid runtime id, model and turn from a step event, and degrades every invalid value to null", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(event("workflow.step.failed", evidence(idA), { runtimeRunId: "runtime-from-core", model: "demo", turn: 2 }));
      await onEvent(event("workflow.step.failed", evidence(idB), { runtimeRunId: "", model: 7, turn: -1 }));
      await onEvent(event("workflow.step.failed", evidence(idC), { runtimeRunId: 3, model: {}, turn: 1.5 }));
      await onEvent(event("workflow.step.failed", evidence(idD), { runtimeRunId: "bad\nid", model: "   ", turn: "0" }));
      return output();
    });
    const rows = parsedRows(result.events).map((row) => row.metadata.gatewayRequest);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ runtimeRunId: "runtime-from-core", model: "demo", turn: 2 });
    for (const row of rows.slice(1)) expect(row).toMatchObject({ runtimeRunId: null, model: null, turn: null });
  });
});

// GWEV-R4-SOL-02: ordering contract. Evidence on a step event is recorded before the failure; evidence found only
// on the returned failed step result is appended after Core's workflow.failed. Nothing is buffered or reordered.
describe("returned-result-only evidence after workflow.failed (GWEV-R4-SOL-02)", () => {
  for (const route of ["bare", "app"] as const) for (const lane of ["local", "off"] as const) {
    it(`${route}/${lane}: the row follows workflow.failed, is durable before settle, and is visible after store reopen and replay`, async () => {
      const result = await record(async ({ onEvent }) => {
        await onEvent(failure());
        return output([step({ gatewayEvidence: evidence() })]);
      }, lane, route);
      const kinds = result.events.map((value) => value.kind);
      expect(kinds).toContain("workflow.failed");
      expect(kinds.indexOf("studio.model.gateway")).toBeGreaterThan(kinds.indexOf("workflow.failed"));
      const rows = parsedRows(result.events);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ nodeId: "draft", metadata: { gatewayRequest: {
        executionId: "execution-step", runtimeRunId: null, model: null, turn: null, phase: "final",
        evidence: { dispatched: false, gatewayRequestId: idA, clientRequestId: "client-step-demo" }
      } } });
      expect(parsedRows(result.beforeSettle)).toEqual(rows);
      const replayed = result.frames.filter((frame) => frame.kind === "studio.model.gateway").map((frame) => parseStudioModelGatewayEvent(frame.event));
      expect(replayed).toEqual(rows);
      const frameKinds = result.frames.map((frame) => frame.kind);
      expect(frameKinds).toContain("workflow.failed");
      expect(frameKinds).toContain("studio.model.gateway");
      expect(frameKinds.indexOf("studio.model.gateway")).toBeGreaterThan(frameKinds.indexOf("workflow.failed"));
      expect(frameKinds.indexOf("studio.model.gateway")).toBeLessThan(frameKinds.indexOf("studio.replayed"));
      expect(result.frames.at(-1)?.kind).toBe("studio.error");
    });
  }
  it("evidence on the step event and again on the returned result stays one row, recorded before the failure", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(event("workflow.step.failed", evidence()));
      await onEvent(failure());
      return output([step({ gatewayEvidence: evidence() })]);
    });
    const kinds = result.events.map((value) => value.kind);
    expect(parsedRows(result.events)).toHaveLength(1);
    expect(kinds.indexOf("studio.model.gateway")).toBeLessThan(kinds.indexOf("workflow.step.failed"));
    expect(kinds.indexOf("workflow.step.failed")).toBeLessThan(kinds.indexOf("workflow.failed"));
  });
});


// These observations enter the executor's real recording boundary, not a hand-written persistence fold.
function gatewayObservation(
  phase: "pending" | "final", dispatched: boolean | "unknown" = "unknown",
  requestKey = "anonymous-request", gatewayRequestId: string | null = null
): AgentWorkflowStreamEvent {
  const value: StudioModelGatewayEvent = {
    kind: STUDIO_MODEL_GATEWAY_EVENT_KIND, timestamp: at, workflowId: supportTools.workflow.id,
    workflowRunId: "execution-step", traceId: "trace-step", nodeId: "draft", nodeKind: "agent",
    metadata: { gatewayRequest: {
      requestKey, callId: "call-pending", executionId: "execution-step", runtimeRunId: "runtime-pending",
      model: "demo", turn: 0, phase, evidence: { dispatched, gatewayRequestId, clientRequestId: null }
    } }
  };
  return value as unknown as AgentWorkflowStreamEvent;
}

describe("pending to final at the recording boundary (GWEV-R5-SOL-01)", () => {
  for (const lane of ["local", "off"] as const) {
    it(`${lane}: persists the anonymous final once after pending, including concurrent duplicates and replay`, async () => {
      const result = await record(async ({ onEvent }) => {
        const pending = gatewayObservation("pending"), final = gatewayObservation("final", false);
        await Promise.all([
          onEvent(pending), onEvent(pending), onEvent(final), onEvent(final),
          onEvent(gatewayObservation("final", true)), onEvent(pending)
        ]);
        return output();
      }, lane);
      const rows = parsedRows(result.events);
      expect(rows.map((row) => row.metadata.gatewayRequest)).toEqual([
        { requestKey: "anonymous-request", callId: "call-pending", executionId: "execution-step",
          runtimeRunId: "runtime-pending", model: "demo", turn: 0, phase: "pending",
          evidence: { dispatched: "unknown", gatewayRequestId: null, clientRequestId: null } },
        { requestKey: "anonymous-request", callId: "call-pending", executionId: "execution-step",
          runtimeRunId: "runtime-pending", model: "demo", turn: 0, phase: "final",
          evidence: { dispatched: false, gatewayRequestId: null, clientRequestId: null } }
      ]);
      expect(parsedRows(result.beforeSettle)).toEqual(rows);
      expect(parsedRows(result.gatewayEvents)).toEqual(rows);
      const replayed = result.frames.filter((frame) => frame.kind === STUDIO_MODEL_GATEWAY_EVENT_KIND)
        .map((frame) => parseStudioModelGatewayEvent(frame.event));
      expect(replayed).toEqual(rows);
    });
  }
  it("does not downgrade an anonymous first final when pending or a conflicting final arrives later", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(gatewayObservation("final", false));
      await onEvent(gatewayObservation("pending"));
      await onEvent(gatewayObservation("final", true));
      await onEvent(gatewayObservation("final", false));
      return output();
    });
    const rows = parsedRows(result.events);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata.gatewayRequest).toMatchObject({ phase: "final", evidence: { dispatched: false } });
  });
  it("keeps unrelated anonymous requests independent while upgrading each pending row", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(gatewayObservation("pending", "unknown", "anonymous-a"));
      await onEvent(gatewayObservation("pending", "unknown", "anonymous-b"));
      await onEvent(gatewayObservation("final", false, "anonymous-a"));
      await onEvent(gatewayObservation("final", true, "anonymous-b"));
      return output();
    });
    expect(parsedRows(result.events).map((row) => {
      const request = row.metadata.gatewayRequest;
      return [request.requestKey, request.phase, request.evidence.dispatched];
    })).toEqual([
      ["anonymous-a", "pending", "unknown"], ["anonymous-b", "pending", "unknown"],
      ["anonymous-a", "final", false], ["anonymous-b", "final", true]
    ]);
  });
  it("keeps the first final by requestKey when an id arrives, and still deduplicates id aliases", async () => {
    const result = await record(async ({ onEvent }) => {
      await onEvent(gatewayObservation("pending"));
      await onEvent(gatewayObservation("final", false, "anonymous-request", idA));
      await onEvent(gatewayObservation("final", true, "anonymous-request", idB));
      await onEvent(gatewayObservation("final", true, "other-alias", idA));
      await onEvent(gatewayObservation("pending"));
      return output();
    });
    expect(parsedRows(result.events).map((row) => {
      const request = row.metadata.gatewayRequest;
      return [request.phase, request.evidence.dispatched, request.evidence.gatewayRequestId];
    })).toEqual([["pending", "unknown", null], ["final", false, idA]]);
  });
});

describe("generated step gateway events match their published schema (GWEV-R5-SOL-02)", () => {
  const document = { components: { schemas: STUDIO_MODEL_CALL_COMPONENT_SCHEMAS } };
  const validate = (value: unknown) => validateStudioJsonSchema(
    { $ref: "#/components/schemas/StudioModelGatewayEvent" }, value, document
  );
  for (const source of ["workflow.step.retrying", "workflow.step.failed", "returned-result"] as const) {
    it(`${source}: validates the raw generated envelope, durable row and replay without losing request scope`, async () => {
      const anonymous = { dispatched: false, clientRequestId: "client-step-demo" };
      const result = await record(async ({ onEvent }) => {
        if (source === "returned-result") {
          return output([{ ...step({ gatewayEvidence: anonymous }, "draft", 2), superstep: 3 }]);
        }
        await onEvent(event(source, anonymous, { superstep: 3, attempt: 2 }));
        return output();
      });
      const stored = result.events.filter((value) => String(value.kind) === STUDIO_MODEL_GATEWAY_EVENT_KIND);
      const replayed = result.frames.filter((frame) => frame.kind === STUDIO_MODEL_GATEWAY_EVENT_KIND).map((frame) => frame.event);
      expect(result.gatewayEvents).toHaveLength(1);
      expect(stored).toHaveLength(1);
      expect(replayed).toHaveLength(1);
      for (const value of [result.gatewayEvents[0], stored[0], replayed[0]]) {
        // Validate the ORIGINAL generated event: parsing first would silently strip the forbidden fields.
        expect(validate(value)).toEqual([]);
        const parsed = parseStudioModelGatewayEvent(value);
        expect(parsed).toBeDefined();
        expect(parsed).toStrictEqual(value);
        expect(value).not.toHaveProperty("superstep");
        expect(value).not.toHaveProperty("attempt");
        expect(JSON.parse(parsed!.metadata.gatewayRequest.requestKey)).toEqual([
          "studio-step", "execution-step", "draft", 3, 2, [], false, "client-step-demo"
        ]);
      }
      expect(replayed).toEqual(stored);
      // Negative controls ensure the published schema, not merely the permissive parser, is exercised.
      expect(validate({ ...result.gatewayEvents[0]!, superstep: 3 }).length).toBeGreaterThan(0);
      expect(validate({ ...result.gatewayEvents[0]!, attempt: 2 }).length).toBeGreaterThan(0);
    });
  }
});
