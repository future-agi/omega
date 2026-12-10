import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  WorkflowEvalRunner,
  summarizeWorkflowEvalSuiteResult,
  workflowApprovalQueue,
  workflowRunAgentRuns,
  workflowRunEvidence,
  workflowRunRecord,
  type AgentSpec,
  type AgentWorkflow,
  type JsonObject
} from "./index.js";

// A `workflow` or `map` step's child runs are separate runs: their agent steps are not in the parent's
// `steps`. Evidence lists each step's child runs, and the agent-run count (evidence, eval summaries and
// the `workflow.max_agent_runs` judge) includes the agent runs the children made.

const writer: AgentSpec = { id: "writer", name: "Writer", instructions: "Write.", model: "echo" };
const runtime = () => new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools: new ToolRegistry() });

/** A child with two agent steps, and an approval between them when `approval` is set. */
function child(approval: boolean): AgentWorkflow {
  const middle = approval ? [{ id: "approve", kind: "approval" as const, config: { reason: "A person approves the review." } }] : [];
  const ids = ["in", "draft", ...middle.map((node) => node.id), "review", "out"];
  return {
    id: approval ? "draft-approve-review" : "draft-review",
    name: "Draft and review",
    entryNodeIds: ["in"],
    outputNodeId: "out",
    nodes: [
      { id: "in", kind: "input" },
      { id: "draft", kind: "agent", config: { agentId: "writer" } },
      ...middle,
      { id: "review", kind: "agent", config: { agentId: "writer" } },
      { id: "out", kind: "output", config: { inputFrom: "nodes.review.content" } }
    ],
    edges: ids.slice(1).map((id, index) => ({ id: `${ids[index]}-${id}`, source: ids[index]!, target: id }))
  };
}

/** One agent step of its own, then a `workflow` step that runs `inner`. */
function parent(inner: AgentWorkflow): AgentWorkflow {
  return {
    id: "plan-then-write",
    name: "Plan, then write",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "plan", kind: "agent", config: { agentId: "writer" } },
      { id: "write", kind: "workflow", config: { workflow: inner as unknown as JsonObject } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.write" } }
    ],
    edges: [
      { id: "input-plan", source: "input", target: "plan" },
      { id: "plan-write", source: "plan", target: "write" },
      { id: "write-final", source: "write", target: "final" }
    ]
  };
}

describe("child workflow runs in evidence and agent-run counts", () => {
  it("lists a workflow step's child run in the evidence and counts the child's agent runs", async () => {
    const workflow = parent(child(false));
    const run = await new AgentWorkflowRunner({ runtime: runtime(), agents: [writer] }).run(workflow, { input: "ship it" });
    expect(run.status).toBe("succeeded");

    // Stored and read back, as a file store does.
    const record = JSON.parse(JSON.stringify(workflowRunRecord({ workflow, input: { input: "ship it" }, run })));
    const evidence = workflowRunEvidence(record);
    const step = evidence.steps.find((item) => item.nodeId === "write");
    expect(step?.childRuns).toEqual([
      { workflowId: "draft-review", runId: expect.any(String), traceId: expect.any(String), status: "succeeded", agentRuns: 2 }
    ]);
    expect(evidence.agentRuns).toBe(3);
    expect(workflowRunAgentRuns(run)).toBe(3);
  });

  it("counts each child agent run once when the child waits and the parent is resumed", async () => {
    const workflow = parent(child(true));
    const runner = new AgentWorkflowRunner({ runtime: runtime(), agents: [writer] });
    const parked = await runner.run(workflow, { input: "ship it" });
    expect(parked.status).toBe("waiting");
    expect(workflowRunAgentRuns(parked)).toBe(2);
    const waitingStep = workflowRunEvidence(workflowRunRecord({ workflow, input: { input: "ship it" }, run: parked }))
      .steps.find((item) => item.nodeId === "write");
    expect(waitingStep?.childRuns).toEqual([
      expect.objectContaining({ status: "waiting", agentRuns: 1, checkpointId: expect.any(String) })
    ]);

    const [request] = workflowApprovalQueue([workflowRunRecord({ workflow, input: { input: "ship it" }, run: parked })]);
    const resumed = await runner.resume(
      workflow,
      { input: "ship it", metadata: { workflowApprovals: { [request!.approvalId]: true } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    expect(resumed.status).toBe("succeeded");
    expect(workflowRunAgentRuns(resumed)).toBe(3);
    expect(workflowRunEvidence(workflowRunRecord({ workflow, input: { input: "ship it" }, run: resumed })).agentRuns).toBe(3);
  });

  it("an eval's agentRuns and the workflow.max_agent_runs judge include the child's agent runs", async () => {
    const result = await new WorkflowEvalRunner({ runtime: runtime(), workflow: parent(child(false)), agents: [writer] }).runSuite({
      id: "child-agent-runs",
      name: "Child agent runs",
      passThreshold: 1,
      judges: [{ kind: "workflow.max_agent_runs", params: { max: 2 } }],
      cases: [{ id: "one", input: "ship it" }]
    });
    expect(summarizeWorkflowEvalSuiteResult(result).cases[0]).toMatchObject({ agentRuns: 3 });
    const judge = result.caseResults[0]!.judgeResults[0]!;
    expect(judge.passed).toBe(false);
    expect(judge.metadata).toMatchObject({ agentRuns: 3, max: 2 });
  });
});
