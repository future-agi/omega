// The loop shapes on the wire: loop edges in a graph, pass numbers on steps and events, a run's stop reason, fork
// plans' loops and the per-run step limit, each checked against core's own runs of a looping graph (functionModel,
// deterministic) and against the strict JSON Schemas the OpenAPI document carries.
import { describe, expect, it } from "vitest";
import {
  agent, agentStep, agentWorkflowStreamEventToJson, createOmega, defineWorkflow, inputStep, outputStep, planWorkflowFork, workflowEdge,
  workflowLoopEdge, type AgentWorkflowRunOutput, type AgentWorkflowStreamEvent, type WorkflowRunRecord
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { parseStudioGraph, graphFromWorkflow } from "./graph.js";
import {
  isStudioLoopDeclaration, studioLoopEdgeLabel, studioLoopPassesOf, studioPassLabel, studioRunStopReason, studioStepLimitOf,
  STUDIO_STEP_LIMIT_METADATA_KEY
} from "./loops.js";
import { runFromRecord } from "./run.js";
import { StudioProtocolError } from "./errors.js";

const document = studioOpenApiDocument();
const schema = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const until = { path: "output.content", equals: "APPROVED" };

/** The sample loop with a reviewer that approves draft `approveAt` (null: never). */
function sample(approveAt: number | null) {
  const writer = functionModel({ id: "w", respond: (request) => `Draft v${1 + Math.max(0, ...[...JSON.stringify(request.messages).matchAll(/Draft v(\d+)/g)].map((m) => Number(m[1])))}` });
  const reviewer = functionModel({ id: "r", respond: (request) => {
    const version = Math.max(0, ...[...JSON.stringify(request.messages.at(-1)).matchAll(/Draft v(\d+)/g)].map((m) => Number(m[1])));
    return approveAt !== null && version >= approveAt ? "APPROVED" : `REVISE: Draft v${version}`;
  } });
  const workflow = defineWorkflow({
    id: "loop", name: "loop",
    steps: [inputStep("brief"), agentStep("draft", agent({ id: "w", name: "W", model: "w", memory: false, instructions: "write" }),
      { input: { feedback: "{{nodes.review.content}}" } }),
    agentStep("review", agent({ id: "r", name: "R", model: "r", memory: false, instructions: "review" }), { input: { draft: "{{nodes.draft.content}}" } }),
    outputStep("publish")],
    edges: [workflowEdge("brief", "draft"), workflowEdge("draft", "review"),
      workflowLoopEdge("review", "draft", { id: "revise", label: "until approved", until, maxPasses: 3 }), workflowEdge("review", "publish", { kind: "fallback" })]
  });
  return { workflow, app: createOmega({ providers: [writer, reviewer] }) };
}

function record(run: AgentWorkflowRunOutput, workflow: ReturnType<typeof sample>["workflow"]): WorkflowRunRecord {
  return {
    id: run.id, workflowId: run.workflowId, traceId: run.traceId, status: run.status, createdAt: run.startedAt, updatedAt: run.endedAt,
    startedAt: run.startedAt, endedAt: run.endedAt, workflow: workflow.workflow, input: { input: "brief" }, run, streamEvents: []
  } as WorkflowRunRecord;
}

describe("loop edges in a graph", () => {
  it("parseStudioGraph keeps a declared loop and refuses a malformed one", () => {
    const graph = graphFromWorkflow(sample(2).workflow.workflow);
    const parsed = parseStudioGraph(JSON.parse(JSON.stringify(graph)));
    expect(parsed.edges.find((edge) => edge.id === "revise")?.loop).toEqual({ until, maxPasses: 3 });
    const broken = (loop: unknown) => ({ ...graph, edges: graph.edges.map((edge) => edge.id === "revise" ? { ...edge, loop } : edge) });
    for (const loop of [{ until }, { maxPasses: 3 }, { until, maxPasses: 0 }, { until, maxPasses: 2.5 }, { until: { path: 3 }, maxPasses: 2 }, { until, maxPasses: 2, extra: 1 }]) {
      expect(() => parseStudioGraph(broken(loop)), JSON.stringify(loop)).toThrow(/graph edges must contain only valid edge objects/);
    }
  });

  it("isStudioLoopDeclaration accepts the condition language and a ceiling from 1 to 1000", () => {
    expect(isStudioLoopDeclaration({ until: { exists: true, not: true }, maxPasses: 1 })).toBe(true);
    expect(isStudioLoopDeclaration({ until: {}, maxPasses: 1000 })).toBe(true);
    expect(isStudioLoopDeclaration({ until: {}, maxPasses: 1001 })).toBe(false);
    expect(isStudioLoopDeclaration({ until: { truthy: "yes" }, maxPasses: 2 })).toBe(false);
  });

  it("labels a loop edge the way the map draws it", () => {
    expect(studioLoopEdgeLabel({ label: "until approved", loop: { until, maxPasses: 3 } })).toBe("until approved · max 3");
    expect(studioLoopEdgeLabel({ loop: { until, maxPasses: 3 } })).toBe('until content = "APPROVED" · max 3');
    expect(studioLoopEdgeLabel({ loop: { until: { path: "output.done", exists: true }, maxPasses: 2 } })).toBe("until done exists · max 2");
    expect(studioLoopEdgeLabel({ label: "x" })).toBeUndefined();
  });
});

describe("a run of a looping graph on the wire", () => {
  it("carries pass numbers on steps and step events, and its stop reason through runFromRecord, all schema-valid", async () => {
    const { workflow, app } = sample(2);
    const events: AgentWorkflowStreamEvent[] = [];
    const run = await app.runWorkflow(workflow, "brief", { onEvent: (event) => { events.push(event); } });
    const view = runFromRecord(record(run, workflow));
    expect(view.stopReason).toEqual({
      kind: "finished", message: 'Finished: loop "revise" exit condition met at pass 2',
      loops: [{ edgeId: "revise", source: "review", target: "draft", maxPasses: 3, pass: 2, status: "exited",
        exit: { reason: "until_met", pass: 2, superstep: 4 }, message: "exit condition met at pass 2" }]
    });
    expect(validateStudioJsonSchema(schema("StudioRunStopReason"), view.stopReason, document)).toEqual([]);
    const json = events.map(agentWorkflowStreamEventToJson);
    const started = json.filter((event) => event.kind === "workflow.step.started" && event.nodeId === "review");
    expect(started.map((event) => studioPassLabel(studioLoopPassesOf(event)))).toEqual(["pass 1 of 3", "pass 2 of 3"]);
    const finished = json.filter((event) => event.kind === "workflow.step.finished" && event.nodeId === "draft");
    expect(finished.map((event) => studioLoopPassesOf(event))).toEqual([[{ edgeId: "revise", pass: 1, maxPasses: 3 }], [{ edgeId: "revise", pass: 2, maxPasses: 3 }]]);
    expect(view.steps.map((step) => studioPassLabel(studioLoopPassesOf(step)) ?? "-")).toEqual(["-", "pass 1 of 3", "pass 1 of 3", "pass 2 of 3", "pass 2 of 3", "-"]);
  });

  it("a step-limit stop reason is schema-valid and a graph without loops carries none", async () => {
    const { workflow, app } = sample(null);
    const cut = await app.runWorkflow(workflow, "brief", { maxSupersteps: 3 });
    const reason = studioRunStopReason(cut)!;
    expect(reason).toMatchObject({ kind: "step_limit", stepLimit: 3, message: 'Stopped at the step limit of 3 steps: loop "revise" in pass 2 of 3' });
    expect(validateStudioJsonSchema(schema("StudioRunStopReason"), reason, document)).toEqual([]);
    // A record whose run has the key with no value (exactOptionalPropertyTypes forbids that shape, hence the cast).
    const plain = { ...cut, stopReason: undefined } as unknown as AgentWorkflowRunOutput;
    expect("stopReason" in runFromRecord(record(plain, workflow))).toBe(false);
  });

  it("a fork plan's loops are schema-valid", async () => {
    const { workflow, app } = sample(2);
    const run = await app.runWorkflow(workflow, "brief");
    const plan = planWorkflowFork({
      source: { workflow: workflow.workflow, input: { input: "brief" }, steps: run.steps, checkpoints: run.checkpoints },
      workflow: workflow.workflow, checkpointId: run.checkpoints.find((checkpoint) => checkpoint.superstep === 2)!.id
    });
    expect(plan.loops).toHaveLength(1);
    for (const loop of plan.loops!) expect(validateStudioJsonSchema(schema("StudioForkLoopPlan"), loop, document)).toEqual([]);
    expect(plan.loops![0]!.message).toBe("in pass 2 of 3: runs at most 2 more passes (this one included)");
  });
});

describe("the per-run step limit", () => {
  it("reads metadata.studioStepLimit and refuses anything but a whole number from 1 to 10000", () => {
    expect(studioStepLimitOf(undefined)).toBeUndefined();
    expect(studioStepLimitOf({ other: 1 })).toBeUndefined();
    expect(studioStepLimitOf({ [STUDIO_STEP_LIMIT_METADATA_KEY]: 12 })).toBe(12);
    for (const bad of [0, -1, 2.5, "12", null, 10_001]) {
      let error: unknown;
      try { studioStepLimitOf({ [STUDIO_STEP_LIMIT_METADATA_KEY]: bad }); } catch (caught) { error = caught; }
      expect(error, String(bad)).toBeInstanceOf(StudioProtocolError);
      expect(error).toMatchObject({ code: "invalid_run", status: 400, details: { field: "metadata.studioStepLimit" } });
    }
  });
});
