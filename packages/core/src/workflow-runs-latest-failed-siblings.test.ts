import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  workflowRunRecord,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type WorkflowRunRecord
} from "./index.js";

const workflow: AgentWorkflow = {
  id: "latest-failed-siblings",
  name: "Latest Failed Siblings",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "charge", kind: "tool", config: { tool: "charge" } },
    { id: "flaky", kind: "tool", config: { tool: "flaky" } },
    {
      id: "final",
      kind: "output",
      config: { input: { receipt: "{{nodes.charge.content.receipt}}", order: "{{nodes.flaky.content.order}}" } }
    }
  ],
  edges: [
    { id: "input-charge", source: "input", target: "charge" },
    { id: "input-flaky", source: "input", target: "flaky" },
    { id: "charge-final", source: "charge", target: "final" },
    { id: "flaky-final", source: "flaky", target: "final" }
  ]
};

const timestamp = "2026-01-01T00:00:00.000Z";
// Synthetic snapshots below exercise selection only; the regression uses real runner checkpoints.
const beforeSiblings: AgentWorkflowCheckpoint = {
  id: "before-siblings",
  phase: "after_superstep",
  superstep: 0,
  createdAt: timestamp,
  completedNodeIds: ["input"],
  scheduledNodeIds: ["input"],
  matchedEdgeIds: ["input-charge", "input-flaky"],
  nextNodeIds: ["charge", "flaky"],
  state: {}
};

function selectionRecord(
  checkpoints: readonly AgentWorkflowCheckpoint[],
  status: WorkflowRunRecord["status"] = "failed"
): WorkflowRunRecord {
  return workflowRunRecord({
    workflow,
    input: { input: "order-1" },
    run: {
      id: "selection-run",
      workflowId: workflow.id,
      traceId: "selection-trace",
      status,
      startedAt: timestamp,
      endedAt: timestamp,
      supersteps: 2,
      output: null,
      steps: [],
      checkpoints
    }
  });
}

const noFrontier: AgentWorkflowCheckpoint = {
  ...beforeSiblings,
  id: "no-frontier",
  phase: "failed",
  superstep: 1,
  completedNodeIds: ["input", "charge", "flaky"],
  scheduledNodeIds: ["input", "charge", "flaky"],
  nextNodeIds: []
};

describe("workflowRunCheckpoint latest recovery (W4-A06-1)", () => {
  it.each(["success-first", "failure-first"] as const)(
    "does not repeat a successful sibling's side effect on latest resume (%s)",
    async (order) => {
      let chargeCalls = 0;
      const flakyInputs: unknown[] = [];
      const settled: string[] = [];
      let releaseFirst: () => void = () => undefined;
      const firstSettled = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const tools = new ToolRegistry()
        .register(defineTool({
          name: "charge",
          description: "Record a synthetic non-idempotent charge.",
          inputSchema: { type: "object", properties: { input: { type: "string" } } },
          async execute() {
            if (order === "failure-first") await firstSettled;
            chargeCalls += 1;
            return { receipt: `charge-${chargeCalls}` };
          }
        }))
        .register(defineTool({
          name: "flaky",
          description: "Fail once, then return the synthetic order.",
          inputSchema: { type: "object", properties: { input: { type: "string" } } },
          async execute(input) {
            if (order === "success-first") await firstSettled;
            flakyInputs.push(input.input);
            if (flakyInputs.length === 1) throw new Error("synthetic transient failure");
            return { order: String(input.input ?? "") };
          }
        }));
      const makeRuntime = () => new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools
      });
      const input = { input: "order-1" };
      const first = await new AgentWorkflowRunner({
        runtime: makeRuntime(),
        onEvent(event) {
          // Release the other tool only at the chosen sibling's terminal step event.
          // This covers both interleavings without sleeps or a wall-clock race.
          if (event.nodeId === "charge" && event.kind === "workflow.step.finished") {
            settled.push("charge");
            if (order === "success-first") releaseFirst();
          }
          if (event.nodeId === "flaky" && event.kind === "workflow.step.failed") {
            settled.push("flaky");
            if (order === "failure-first") releaseFirst();
          }
        }
      }).run(workflow, input);

      expect(first.status).toBe("failed");
      expect(settled).toEqual(order === "success-first" ? ["charge", "flaky"] : ["flaky", "charge"]);
      expect(chargeCalls).toBe(1);
      expect(flakyInputs).toEqual(["order-1"]);
      expect(first.checkpoints.map((checkpoint) => checkpoint.phase)).toEqual(["after_superstep", "failed"]);
      expect(first.checkpoints.at(-1)).toMatchObject({
        completedNodeIds: ["input", "charge"],
        scheduledNodeIds: ["input", "charge", "flaky"],
        nextNodeIds: []
      });
      const store = new InMemoryWorkflowRunStore();
      await store.save({ workflow, input, run: first });
      const record = (await store.get(first.id))!;
      const checkpoint = workflowRunCheckpoint(record, "latest");
      // Match the CLI's default resume path, including the history bounded by its selection.
      const resumed = await new AgentWorkflowRunner({ runtime: makeRuntime() }).resume(record.workflow, record.input, {
        checkpoint,
        previousSteps: record.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
        previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
      });

      expect(resumed.status).toBe("succeeded");
      // At BASE, latest selects before-siblings and repeats the charge: this counter is 2.
      expect(chargeCalls).toBe(1);
      expect(flakyInputs).toEqual(["order-1", "order-1"]);
      expect(resumed.output).toEqual({ receipt: "charge-1", order: "order-1" });
      expect(resumed.steps.filter((step) => step.nodeId === "charge")).toHaveLength(1);
      expect(checkpoint).toBe(record.run.checkpoints.at(-1));
    }
  );

  it.each(["waiting", "after_superstep"] as const)(
    "keeps the newest %s frontier when a trailing failed checkpoint has no incomplete nodes",
    (phase) => {
      const current: AgentWorkflowCheckpoint = {
        ...beforeSiblings,
        id: "current-frontier",
        phase,
        superstep: 1,
        completedNodeIds: ["input", "charge"],
        nextNodeIds: ["flaky"]
      };
      const record = selectionRecord([beforeSiblings, current, noFrontier]);
      expect(workflowRunCheckpoint(record, "latest")).toBe(current);
      expect(workflowRunCheckpoint(record, beforeSiblings.id)).toBe(beforeSiblings);
    }
  );

  it("keeps the last-checkpoint fallback and missing-checkpoint errors", () => {
    expect(workflowRunCheckpoint(selectionRecord([noFrontier]), "latest")).toBe(noFrontier);
    expect(() => workflowRunCheckpoint(selectionRecord([]), "latest")).toThrow(
      "Workflow run has no checkpoints: selection-run"
    );
    expect(() => workflowRunCheckpoint(selectionRecord([noFrontier]), "missing")).toThrow(
      "Workflow checkpoint not found: missing"
    );
  });

  it("refuses latest on succeeded runs while preserving explicit replay", () => {
    const finished: AgentWorkflowCheckpoint = {
      ...noFrontier,
      id: "finished",
      phase: "finished"
    };
    const record = selectionRecord([beforeSiblings, finished], "succeeded");
    expect(() => workflowRunCheckpoint(record, "latest")).toThrow(
      "Workflow run selection-run already succeeded; there is nothing to resume."
    );
    expect(workflowRunCheckpoint(record, beforeSiblings.id)).toBe(beforeSiblings);
    expect(workflowRunCheckpoint(record, finished.id)).toBe(finished);
  });
});
