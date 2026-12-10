import { describe, expect, it } from "vitest";
import {
  createAgentEndpoint,
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
  summarizeAgentOrchestrationPlan,
  summarizeAgentOrchestrationReceipt,
  type InteractionTrace
} from "./index.js";

describe("agent orchestration protocol", () => {
  it("creates a native multi-agent plan with delegated tasks, context leases, and commitments", () => {
    const operator = createAgentEndpoint({ id: "agent:operator", kind: "human", name: "Operator" });
    const planner = createAgentEndpoint({ id: "agent:planner", kind: "agent", agentId: "planner", name: "Planner" });
    const builder = createAgentEndpoint({ id: "agent:builder", kind: "agent", agentId: "builder", name: "Builder" });
    const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer", name: "Reviewer" });

    const plan = createAgentOrchestrationPlan({
      objective: "Build a native agent-to-agent orchestration slice.",
      conversationId: "conversation:orchestration",
      initiator: operator,
      createdAt: "2026-05-31T00:00:00.000Z",
      participants: [
        { endpoint: operator, role: "operator", required: true },
        { endpoint: planner, role: "integrator", required: true },
        { endpoint: builder, role: "owner", required: true },
        { endpoint: reviewer, role: "reviewer", required: true }
      ],
      workItems: [
        {
          id: "runtime-plan",
          title: "Runtime orchestration plan",
          objective: "Define the shared task and handoff envelope.",
          ownerId: "agent:planner",
          reviewerId: "agent:reviewer",
          contextRefs: ["ctx:mission"],
          memoryRefs: ["memory:team-lessons"],
          expectedEvidence: ["evidence:runtime-plan"],
          successCriteria: ["Plan includes owners, dependencies, context leases, and merge gate."]
        },
        {
          id: "eval-loop",
          title: "Eval loop",
          objective: "Attach reviewable eval evidence to the orchestration receipt.",
          ownerId: "agent:builder",
          reviewerId: "agent:reviewer",
          dependsOn: ["runtime-plan"],
          artifactRefs: ["artifact:eval-dataset"],
          expectedEvidence: ["evidence:eval-loop"],
          successCriteria: ["Receipt blocks until tests, review, merge, and learning evidence exist."]
        }
      ],
      metadata: { mission: "five-year-agent-framework" }
    });

    expect(plan.protocol).toBe("omega-agent-orchestration-plan/v0");
    expect(plan.tasks).toHaveLength(2);
    expect(plan.contextLeases).toHaveLength(2);
    expect(plan.delegationMessages.map((message) => message.intent)).toEqual(["delegation", "delegation"]);
    expect(plan.commitments).toHaveLength(2);
    expect(plan.learningLoop).toMatchObject({
      mode: "consolidation_cycle",
      cadence: "after_merge",
      memoryKinds: ["episodic", "procedural"]
    });

    const trace = createAgentOrchestrationTrace(plan);
    const receipt = createAgentOrchestrationReceipt({
      plan,
      trace,
      generatedAt: "2026-05-31T00:01:00.000Z"
    });

    expect(summarizeAgentOrchestrationPlan(plan)).toMatchObject({
      protocol: "omega-agent-orchestration-plan/v0",
      participants: 4,
      workItems: 2,
      contextLeases: 2,
      commitments: 2
    });
    expect(receipt.status).toBe("blocked");
    expect(receipt.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining([
      "work_unfinished",
      "commitment_open",
      "review_missing",
      "merge_missing"
    ]));
  });

  it("creates a ready receipt only after completion, review, integration, and memory consolidation evidence", () => {
    const { plan, trace } = readyPlanFixture();
    const completedTrace: InteractionTrace = {
      ...trace,
      events: [
        ...trace.events,
        ...createAgentOrchestrationProgressEvents({
          plan,
          workItemId: "runtime-plan",
          status: "merged",
          timestamp: "2026-05-31T00:02:00.000Z",
          evidenceRefs: ["evidence:runtime-plan"],
          reviewedById: "agent:reviewer",
          mergedById: "agent:planner",
          learnedMemoryRefs: ["memory:runtime-plan-lesson"]
        }),
        ...createAgentOrchestrationProgressEvents({
          plan,
          workItemId: "eval-loop",
          status: "merged",
          timestamp: "2026-05-31T00:03:00.000Z",
          evidenceRefs: ["evidence:eval-loop"],
          reviewedById: "agent:reviewer",
          mergedById: "agent:planner",
          learnedMemoryRefs: ["memory:eval-loop-lesson"]
        })
      ],
      endedAt: "2026-05-31T00:04:00.000Z"
    };

    const receipt = createAgentOrchestrationReceipt({
      plan,
      trace: completedTrace,
      generatedAt: "2026-05-31T00:05:00.000Z"
    });

    expect(receipt.status).toBe("ready");
    expect(receipt.issues).toEqual([]);
    expect(receipt.gates.every((gate) => gate.status === "passed")).toBe(true);
    expect(receipt.metrics).toMatchObject({
      workItemCount: 2,
      delegatedWorkItems: 2,
      completedWorkItems: 2,
      reviewedWorkItems: 2,
      mergedWorkItems: 2,
      consolidatedWorkItems: 2,
      fulfilledCommitments: 2,
      openCommitments: 0
    });
    expect(receipt.metrics.observedEvidenceRefs).toBeGreaterThanOrEqual(4);
    expect(receipt.evidenceRefs).toEqual(expect.arrayContaining([
      "evidence:runtime-plan",
      "evidence:eval-loop",
      "memory:runtime-plan-lesson",
      "memory:eval-loop-lesson"
    ]));
    expect(summarizeAgentOrchestrationReceipt(receipt)).toMatchObject({
      status: "ready",
      completedWorkItems: 2,
      reviewedWorkItems: 2,
      mergedWorkItems: 2,
      consolidatedWorkItems: 2,
      issues: 0
    });
  });

  it("blocks integration when dependent work completes before its prerequisite", () => {
    const { plan, trace } = readyPlanFixture();
    const incompleteTrace: InteractionTrace = {
      ...trace,
      events: [
        ...trace.events,
        ...createAgentOrchestrationProgressEvents({
          plan,
          workItemId: "eval-loop",
          status: "merged",
          timestamp: "2026-05-31T00:03:00.000Z",
          evidenceRefs: ["evidence:eval-loop"],
          reviewedById: "agent:reviewer",
          mergedById: "agent:planner",
          learnedMemoryRefs: ["memory:eval-loop-lesson"]
        })
      ]
    };

    const receipt = createAgentOrchestrationReceipt({
      plan,
      trace: incompleteTrace,
      generatedAt: "2026-05-31T00:05:00.000Z"
    });

    expect(receipt.status).toBe("blocked");
    expect(receipt.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "dependency_unfinished",
        workItemId: "eval-loop"
      })
    ]));
  });
});

function readyPlanFixture(): { readonly plan: ReturnType<typeof createAgentOrchestrationPlan>; readonly trace: InteractionTrace } {
  const operator = createAgentEndpoint({ id: "agent:operator", kind: "human", name: "Operator" });
  const planner = createAgentEndpoint({ id: "agent:planner", kind: "agent", agentId: "planner", name: "Planner" });
  const builder = createAgentEndpoint({ id: "agent:builder", kind: "agent", agentId: "builder", name: "Builder" });
  const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer", name: "Reviewer" });
  const memorySteward = createAgentEndpoint({ id: "agent:memory", kind: "agent", agentId: "memory", name: "Memory Steward" });
  const plan = createAgentOrchestrationPlan({
    objective: "Build a native agent-to-agent orchestration slice.",
    conversationId: "conversation:orchestration",
    initiator: operator,
    createdAt: "2026-05-31T00:00:00.000Z",
    participants: [
      { endpoint: operator, role: "operator", required: true },
      { endpoint: planner, role: "integrator", required: true },
      { endpoint: builder, role: "owner", required: true },
      { endpoint: reviewer, role: "reviewer", required: true },
      { endpoint: memorySteward, role: "memory_steward" }
    ],
    workItems: [
      {
        id: "runtime-plan",
        title: "Runtime orchestration plan",
        objective: "Define the shared task and handoff envelope.",
        ownerId: "agent:planner",
        reviewerId: "agent:reviewer",
        contextRefs: ["ctx:mission"],
        expectedEvidence: ["evidence:runtime-plan"]
      },
      {
        id: "eval-loop",
        title: "Eval loop",
        objective: "Attach reviewable eval evidence to the orchestration receipt.",
        ownerId: "agent:builder",
        reviewerId: "agent:reviewer",
        dependsOn: ["runtime-plan"],
        memoryRefs: ["memory:runtime-plan-lesson"],
        expectedEvidence: ["evidence:eval-loop"]
      }
    ]
  });
  return { plan, trace: createAgentOrchestrationTrace(plan) };
}
