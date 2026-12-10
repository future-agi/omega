import { describe, expect, it } from "vitest";
import {
  EvalRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createRegressionSuiteFromEvalResult,
  createRegressionSuiteFromTraceEvents,
  createWorkflowRegressionSuiteFromTraceEvents,
  defineTool,
  traceEvent,
  type AgentSpec,
  type EvalSuite,
  type ModelProvider,
  type ModelResponse,
  type TraceEvent
} from "./index.js";

class SingleToolProvider implements ModelProvider {
  readonly id = "regression-tool-model";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Using the tool.",
        toolCalls: [{ id: "call_1", name: "lookup", arguments: { q: "omega" } }]
      };
    }

    return { content: "done" };
  }
}

const agent: AgentSpec = {
  id: "agent_regression",
  name: "Regression Agent",
  instructions: "Use lookup.",
  model: "regression-tool-model",
  tools: ["lookup"],
  sandbox: { mode: "none" }
};

describe("regression suites", () => {
  it("turns failed eval cases into replayable regression fixtures", async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SingleToolProvider()),
      tools: new ToolRegistry().register(
        defineTool({
          name: "lookup",
          description: "Looks up a value.",
          inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
          execute() {
            return { ok: true };
          }
        })
      )
    });
    const suite: EvalSuite = {
      id: "source-suite",
      judges: [{ id: "lookup-must-not-run", kind: "tool.not_called", params: { name: "lookup" } }],
      cases: [{ id: "bad-trajectory", input: "lookup omega" }]
    };

    const result = await new EvalRunner({ runtime, agent }).runSuite(suite);
    const regression = createRegressionSuiteFromEvalResult(result);

    expect(result.passed).toBe(false);
    expect(regression.id).toBe("source-suite-regressions");
    expect(regression.cases).toHaveLength(1);
    expect(regression.cases[0]?.input).toBe("lookup omega");
    expect(regression.cases[0]?.judges?.[0]).toMatchObject({ id: "lookup-must-not-run", kind: "tool.not_called" });
    expect(regression.cases[0]?.metadata?.sourceTraceId).toBe(result.caseResults[0]?.traceId);
  });

  it("can snapshot a selected trace into a privacy-explicit regression suite", () => {
    const events = traceFixture();
    const suite = createRegressionSuiteFromTraceEvents(events, {
      id: "trace-regression",
      input: "replay this input",
      expectedOutputContains: ["done"]
    });

    expect(suite.cases).toHaveLength(1);
    expect(suite.cases[0]?.input).toBe("replay this input");
    expect(suite.cases[0]?.judges?.map((judge) => judge.id)).toContain("tool-sequence");
    expect(suite.cases[0]?.judges?.map((judge) => judge.id)).toContain("expected-output-contains");
    expect(suite.cases[0]?.metadata?.sourceTraceId).toBe("trace_regression");
  });

  it("turns a multi-agent workflow trace into a workflow regression suite", () => {
    const events = workflowTraceFixture();
    const suite = createWorkflowRegressionSuiteFromTraceEvents(events, {
      id: "workflow-trace-regression",
      input: "review the launch plan",
      expectedOutputContains: ["approved"]
    });

    expect(suite.id).toBe("workflow-trace-regression");
    expect(suite.cases).toHaveLength(1);
    expect(suite.cases[0]?.input).toBe("review the launch plan");
    expect(suite.cases[0]?.tags).toEqual(expect.arrayContaining(["regression", "trace-replay", "multi-agent"]));
    expect(suite.cases[0]?.metadata?.sourceWorkflowId).toBe("workflow_review");
    expect(suite.cases[0]?.judges?.map((judge) => judge.id)).toEqual(expect.arrayContaining([
      "workflow-trace-shape",
      "workflow-status",
      "node-sequence",
      "agents-called",
      "agent-handoff-sequence",
      "agent-communication-policy",
      "agent-circular-delegation",
      "agent-communication-efficiency",
      "agent-communication-topology",
      "agent-coordination-quality",
      "agent-society-membership",
      "agent-society-deliberation",
      "agent-society-dissent-capture",
      "agent-society-quorum",
      "superstep-budget",
      "expected-output-contains"
    ]));
    expect(suite.cases[0]?.judges?.find((judge) => judge.id === "agents-called")).toMatchObject({
      kind: "workflow.agent.called",
      params: { agents: ["analyst", "reviewer"] }
    });
    expect(suite.cases[0]?.judges?.find((judge) => judge.id === "agent-coordination-quality")).toMatchObject({
      kind: "workflow.agent.coordination_quality",
      params: expect.objectContaining({
        minMessages: 1,
        minHandoffs: 1,
        requireTaskCoverage: false,
        maxCircularDelegationCycles: 0
      })
    });
    expect(suite.cases[0]?.judges?.find((judge) => judge.id === "agent-communication-efficiency")).toMatchObject({
      kind: "workflow.agent.communication_efficiency",
      params: {
        minUsefulInteractionRatio: 1,
        maxCommunicationEvents: 4,
        maxRedundantMessages: 0,
        maxMessagesPerUsefulInteraction: 1
      }
    });
    expect(suite.cases[0]?.judges?.find((judge) => judge.id === "agent-communication-topology")).toMatchObject({
      kind: "workflow.agent.communication_topology",
      params: expect.objectContaining({
        minPeers: 2,
        minEdges: 1,
        maxEdges: 1,
        maxFanout: 1,
        maxDisconnectedComponents: 0,
        maxDuplicateEdges: 0,
        maxEventsPerRoute: 1
      })
    });
  });

  it("preserves shared-memory lease safety as a workflow trace regression gate", () => {
    const events = sharedMemoryLeaseWorkflowTraceFixture();
    const suite = createWorkflowRegressionSuiteFromTraceEvents(events, {
      id: "workflow-shared-memory-regression",
      input: "review release evidence"
    });
    const judge = suite.cases[0]?.judges?.find((item) => item.id === "shared-memory-lease-safety");

    expect(judge).toMatchObject({
      kind: "workflow.memory.shared_lease",
      params: expect.objectContaining({
        min: 1,
        operation: "read",
        requireKnownRefs: true,
        requireBlockAttachment: true,
        allowedMemoryScopes: ["workspace"],
        blocks: [
          expect.objectContaining({
            id: "memblock_release_review",
            scope: "workspace",
            agentIds: ["reviewer"],
            readOnly: true
          })
        ]
      })
    });
  });
});

function traceFixture(): TraceEvent[] {
  const traceId = "trace_regression";
  const runId = "run_regression";
  return [
    traceEvent(traceId, runId, "run.started", { agentId: "agent_regression", sessionId: "session_regression" }),
    traceEvent(traceId, runId, "model.requested", { model: "echo", turn: 0 }),
    traceEvent(traceId, runId, "model.responded", { turn: 0, hasToolCalls: true, hasHandoff: false }),
    traceEvent(traceId, runId, "tool.started", { name: "lookup", callId: "call_1" }),
    traceEvent(traceId, runId, "tool.finished", { name: "lookup", callId: "call_1", ok: true }),
    traceEvent(traceId, runId, "run.finished", { toolResults: 1, learningItems: 0, memoriesWritten: 0 })
  ];
}

function workflowTraceFixture(): TraceEvent[] {
  const traceId = "trace_workflow_regression";
  const workflowRunId = "workflow_run_regression";
  return [
    traceEvent(traceId, workflowRunId, "workflow.started", { workflowId: "workflow_review", entryNodeIds: ["input"] }),
    traceEvent(traceId, workflowRunId, "workflow.step.started", { workflowId: "workflow_review", nodeId: "input", kind: "input", superstep: 0 }),
    traceEvent(traceId, workflowRunId, "workflow.step.finished", { workflowId: "workflow_review", nodeId: "input", kind: "input", superstep: 0 }),
    traceEvent(traceId, workflowRunId, "workflow.step.started", { workflowId: "workflow_review", nodeId: "draft", kind: "agent", superstep: 1 }),
    traceEvent("trace_analyst", "run_analyst", "run.started", { agentId: "analyst", sessionId: "workflow-regression" }),
    traceEvent("trace_analyst", "run_analyst", "run.finished", { toolResults: 0, learningItems: 0, memoriesWritten: 0 }),
    traceEvent(traceId, workflowRunId, "workflow.step.finished", {
      workflowId: "workflow_review",
      nodeId: "draft",
      kind: "agent",
      superstep: 1,
      agentId: "analyst",
      runtimeRunId: "run_analyst",
      runtimeTraceId: "trace_analyst"
    }),
    traceEvent(traceId, workflowRunId, "workflow.step.started", { workflowId: "workflow_review", nodeId: "review", kind: "agent", superstep: 2 }),
    traceEvent("trace_reviewer", "run_reviewer", "run.started", { agentId: "reviewer", sessionId: "workflow-regression" }),
    traceEvent("trace_reviewer", "run_reviewer", "run.finished", { toolResults: 0, learningItems: 0, memoriesWritten: 0 }),
    traceEvent(traceId, workflowRunId, "workflow.step.finished", {
      workflowId: "workflow_review",
      nodeId: "review",
      kind: "agent",
      superstep: 2,
      agentId: "reviewer",
      runtimeRunId: "run_reviewer",
      runtimeTraceId: "trace_reviewer"
    }),
    traceEvent(traceId, workflowRunId, "agent.message.sent", {
      message: {
        id: "msg_draft_review",
        from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
        to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
        intent: "handoff",
        content: "Please review the launch plan.",
        timestamp: "2026-05-24T00:00:00.000Z"
      }
    }),
    traceEvent(traceId, workflowRunId, "workflow.step.started", { workflowId: "workflow_review", nodeId: "final", kind: "output", superstep: 3 }),
    traceEvent(traceId, workflowRunId, "workflow.step.finished", { workflowId: "workflow_review", nodeId: "final", kind: "output", superstep: 3 }),
    traceEvent(traceId, workflowRunId, "agent.society.formed", {
      society: {
        id: "society_review",
        purpose: "Review launch plan with dissent capture.",
        members: [
          { endpoint: { id: "agent:analyst", kind: "agent", agentId: "analyst" }, role: "owner" },
          { endpoint: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" }, role: "reviewer" }
        ],
        createdAt: "2026-05-24T00:00:00.000Z"
      }
    }),
    traceEvent(traceId, workflowRunId, "agent.society.deliberation", {
      deliberation: {
        id: "delib_launch_risk",
        societyId: "society_review",
        topicId: "launch",
        from: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
        stance: "concern",
        statement: "Rollback evidence should be preserved.",
        timestamp: "2026-05-24T00:00:01.000Z"
      }
    }),
    traceEvent(traceId, workflowRunId, "agent.society.decision", {
      decision: {
        id: "decision_launch",
        societyId: "society_review",
        topicId: "launch",
        question: "Approve launch plan?",
        status: "approved",
        quorum: 2,
        participantCount: 2,
        eligibleCount: 2,
        dissentRefs: ["delib_launch_risk"],
        timestamp: "2026-05-24T00:00:02.000Z"
      }
    }),
    traceEvent(traceId, workflowRunId, "workflow.finished", { workflowId: "workflow_review", status: "succeeded", steps: 4 })
  ];
}

function sharedMemoryLeaseWorkflowTraceFixture(): TraceEvent[] {
  const traceId = "trace_workflow_shared_memory";
  const workflowRunId = "workflow_run_shared_memory";
  return [
    traceEvent(traceId, workflowRunId, "workflow.started", { workflowId: "workflow_shared_memory", entryNodeIds: ["input"] }),
    traceEvent(traceId, workflowRunId, "memory.recalled", {
      count: 0,
      blockCount: 1,
      blockIds: ["memblock_release_review"],
      contextPack: {
        query: "release evidence",
        totalEstimatedTokens: 48,
        tokenBudget: 512,
        omitted: 0,
        blocks: [
          {
            blockId: "memblock_release_review",
            label: "Release review packet",
            scope: "workspace",
            workspaceId: "workspace_release",
            agentIds: ["reviewer"],
            readOnly: true,
            version: 3,
            tags: ["release", "evidence"]
          }
        ],
        entries: []
      }
    }),
    traceEvent(traceId, workflowRunId, "agent.context_lease.created", {
      contextLease: {
        id: "lease_release_review",
        issuer: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
        holder: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
        refs: [{ kind: "memory", id: "memblock_release_review" }],
        permissions: ["read", "cite"],
        scope: "workspace:release",
        expiresAt: "2100-01-01T00:00:00.000Z",
        createdAt: "2026-05-30T00:00:00.000Z"
      }
    }),
    traceEvent(traceId, workflowRunId, "workflow.finished", { workflowId: "workflow_shared_memory", status: "succeeded", steps: 1 })
  ];
}
