// What a bridged LangGraph pause resumes with (runs/executor.ts): only a resume that answers an interrupt substitutes
// the answers it gave for the run's input; Continue at a breakpoint, a fork and a replay resume with their own input. A
// stub app records what it is asked to resume with (no bridge, no Python): a worker's app gets exactly these arguments.
import { describe, expect, it } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunOutput, AgentWorkflowStepResult, JsonObject } from "@omega/core";
import { langGraphResumeValue } from "../interrupts/langgraph-pause.js";
import type { StudioWorkflowFixture } from "../server.js";
import { runStudioAttempt, type StudioResumePoint } from "./executor.js";

const workflow: AgentWorkflow = {
  id: "graph", name: "Graph", entryNodeIds: ["agent"], outputNodeId: "agent",
  nodes: [{ id: "agent", kind: "agent", config: {} }], edges: [],
  metadata: { studioAdapter: "bridge", bridgeFramework: "langgraph" }
} as unknown as AgentWorkflow;
const checkpoint = (id: string): AgentWorkflowCheckpoint => ({
  id, phase: "waiting", superstep: 0, createdAt: "2026-11-18T00:00:00.000Z", completedNodeIds: [], scheduledNodeIds: ["agent"],
  matchedEdgeIds: [], nextNodeIds: ["agent"], state: {}
});
const waitingOn = (value: unknown): AgentWorkflowStepResult[] =>
  [{ nodeId: "agent", status: "waiting", superstep: 0, waiting: { kind: "interrupt", value } } as unknown as AgentWorkflowStepResult];

function stubApp() {
  const resumed: Array<{ input: unknown; options: Record<string, unknown> }> = [];
  const output = (): AgentWorkflowRunOutput => ({
    id: "run", workflowId: workflow.id, traceId: "trace", status: "succeeded", startedAt: "2026-11-18T00:00:00.000Z",
    endedAt: "2026-11-18T00:00:01.000Z", supersteps: 1, output: null, steps: [], checkpoints: []
  } as unknown as AgentWorkflowRunOutput);
  const fixture: StudioWorkflowFixture = { workflow, app: {
    runWorkflow: async () => output(),
    resumeWorkflow: async (_definition, input, options) => { resumed.push({ input, options: options as unknown as Record<string, unknown> }); return output(); }
  } };
  return { fixture, resumed };
}

const single = (answers?: readonly string[]): StudioResumePoint => ({
  checkpoint: checkpoint("cp"), previousSteps: waitingOn({ question: "ok?" }), previousCheckpoints: [checkpoint("cp")],
  ...(answers === undefined ? {} : { answers })
});
const metadata: JsonObject = { workflowResumes: { "langgraph:cp": "the earlier answer" } };

describe("the value a bridged LangGraph pause resumes with", () => {
  it("is the run's own input for a fork or replay from a waiting checkpoint whose bag holds an answer", async () => {
    const { fixture, resumed } = stubApp();
    await runStudioAttempt(fixture, { input: { input: "the fork's input", metadata }, onEvent: () => undefined }, single());
    expect(resumed.map((call) => call.input)).toEqual(["the fork's input"]);
  });

  it("is the answer for a resume that answered the interrupt, and the worker's app gets the value, not the keys", async () => {
    const { fixture, resumed } = stubApp();
    await runStudioAttempt(fixture, { input: { input: "original", metadata }, onEvent: () => undefined }, single(["langgraph:cp"]));
    expect(resumed.map((call) => call.input)).toEqual(["the earlier answer"]);
    expect(Object.hasOwn(resumed[0]!.options, "answers")).toBe(false);
    expect(resumed[0]!.options).toMatchObject({ checkpoint: { id: "cp" } });
  });

  it("sends only the interrupts the resume answered that are still pending, never an earlier answer left in the bag", () => {
    const steps = waitingOn([{ id: "b", value: "second?" }, { id: "c", value: "third?" }]);
    const bag: JsonObject = { workflowResumes: { "langgraph:id:a": "one", "langgraph:id:b": "two", "langgraph:id:c": "stale" } };
    expect(langGraphResumeValue(workflow, steps, checkpoint("cp2"), bag, ["langgraph:id:b"]))
      .toEqual({ __omega_command__: { resume_map: { b: "two" } } });
    expect(langGraphResumeValue(workflow, steps, checkpoint("cp2"), bag, ["langgraph:id:a"])).toBeUndefined();
    expect(langGraphResumeValue(workflow, steps, checkpoint("cp2"), bag, [])).toBeUndefined();
  });
});
