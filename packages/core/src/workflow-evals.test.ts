import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  evaluateWorkflowJudge,
  InMemoryTraceSink,
  parseWorkflowEvalSuite,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  WorkflowEvalRunner,
  agentCommitmentToJson,
  agentDeliberationContributionToJson,
  agentSocietyDecisionToJson,
  agentSocietyToJson,
  contextLeaseToJson,
  createAgentCommitment,
  createAgentDeliberationContribution,
  createContextLease,
  createAgentSociety,
  createAgentSocietyDecision,
  createMemoryBlock,
  defineTool,
  summarizeWorkflowEvalSuiteResult,
  traceEvent,
  type AgentSpec,
  type AgentWorkflow,
  type JsonObject,
  type ToolDefinition,
  type WorkflowEvalSuite
} from "./index.js";

const analyst = {
  id: "analyst",
  name: "Analyst",
  instructions: "Analyze the request.",
  model: "echo"
} satisfies AgentSpec & JsonObject;

const reviewer = {
  id: "reviewer",
  name: "Reviewer",
  instructions: "Review the analyst output.",
  model: "echo"
} satisfies AgentSpec & JsonObject;

const analystWithHandoffPolicy = {
  ...analyst,
  handoffs: ["reviewer"],
  handoffPolicies: [
    {
      toAgentId: "reviewer",
      purpose: "Route analysis drafts for independent review with bounded context and returned decision evidence.",
      trustLevel: "review_required",
      trustDomain: "research",
      requireApproval: true,
      contextLease: {
        scope: "review-packet",
        permissions: ["read", "cite"],
        maxRefs: 4,
        ttlMs: 600000,
        retainable: false
      },
      budget: {
        maxDurationMs: 90000,
        maxModelCalls: 4,
        maxToolCalls: 2
      },
      expectedEvidence: ["handoff_reason", "review_decision"]
    }
  ]
} satisfies AgentSpec & JsonObject;

const workflow: AgentWorkflow = {
  id: "team-review-flow",
  name: "Team Review Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: "analyst" } },
    { id: "normalize", kind: "tool", config: { tool: "uppercase", arguments: { value: "{{nodes.draft.content}}" } } },
    { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.normalize.content.value" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-normalize", source: "draft", target: "normalize" },
    { id: "normalize-review", source: "normalize", target: "review" },
    { id: "review-final", source: "review", target: "final" }
  ]
};

function runtime(trace = new InMemoryTraceSink(), extraTools: readonly ToolDefinition[] = []): OmegaRuntime {
  const tools = new ToolRegistry().register(
    defineTool({
      name: "uppercase",
      description: "Uppercase the provided value.",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
      annotations: {
        readOnly: true,
        idempotent: true,
        risk: "low",
        approval: { mode: "never" }
      },
      execute(input) {
        return { value: String(input.value ?? "").toUpperCase() };
      }
    })
  );
  for (const extraTool of extraTools) {
    tools.register(extraTool);
  }
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools,
    trace
  });
}

describe("WorkflowEvalRunner descendant traces (W4-A02-2)", () => {
  const toolChild = {
    id: "tool-child",
    name: "Tool Child",
    entryNodeIds: ["tool"],
    outputNodeId: "tool",
    nodes: [{ id: "tool", kind: "tool", config: { tool: "uppercase", arguments: { value: "nested" } } }],
    edges: []
  } satisfies AgentWorkflow & JsonObject;

  for (const nodeKind of ["workflow", "map"] as const) {
    for (const judgeKind of ["trace.includes", "trace.excludes"] as const) {
      it(`${judgeKind} sees tool.started in ${nodeKind} children`, async () => {
        const trace = new InMemoryTraceSink();
        const list = vi.spyOn(trace, "list");
        const parent: AgentWorkflow = {
          id: `parent-${nodeKind}`,
          name: `Parent ${nodeKind}`,
          entryNodeIds: ["nested"],
          outputNodeId: "nested",
          nodes: [{ id: "nested", kind: nodeKind, config: { workflow: toolChild } }],
          edges: []
        };
        const childCount = nodeKind === "map" ? 2 : 1;
        const result = await new WorkflowEvalRunner({ runtime: runtime(trace), workflow: parent }).runSuite({
          id: `nested-${nodeKind}-${judgeKind}`,
          judges: [{ kind: judgeKind, params: { kinds: ["tool.started"] } }],
          cases: [{ id: "nested", input: nodeKind === "map" ? ["first", "second"] : "first" }]
        });
        const caseResult = result.caseResults[0]!;
        const childTraceIds = caseResult.output.steps.flatMap((step) => step.childRuns?.map((run) => run.traceId) ?? []);

        expect(caseResult.output.status).toBe("succeeded");
        expect(childTraceIds).toHaveLength(childCount);
        expect(result.passed).toBe(judgeKind === "trace.includes");
        expect(caseResult.passed).toBe(judgeKind === "trace.includes");
        expect(caseResult.judgeResults[0]).toMatchObject({ kind: judgeKind, passed: judgeKind === "trace.includes" });
        expect(caseResult.traceIds).toHaveLength(1 + childCount);
        expect(caseResult.traceIds).toEqual(expect.arrayContaining(childTraceIds));
        expect(caseResult.traceEvents.filter((event) => event.kind === "tool.started")).toHaveLength(childCount);
        expect(caseResult.traceEvents.filter((event) => event.kind === "tool.started").map((event) => event.traceId).sort())
          .toEqual([...childTraceIds].sort());
        expect(list.mock.calls.map(([id]) => id).sort()).toEqual([...caseResult.traceIds].sort());
      });
    }
  }

  for (const nodeKind of ["workflow", "map"] as const) {
    for (const depth of ["direct", "nested"] as const) {
      it(`keeps failed and resumed child attempts for a ${depth} ${nodeKind} retry (FW-EVALS-CORRECTNESS-r1-F01)`, async () => {
        const trace = new InMemoryTraceSink();
        trace.record(traceEvent("unrelated-trace", "unrelated-run", "workflow.started", {
          workflowId: "retry-child", parentTraceId: "other-parent", parentWorkflowRunId: "other-run", parentNodeId: "nested"
        }));
        trace.record(traceEvent("unrelated-trace", "unrelated-run", "run.failed", {}));
        const list = vi.spyOn(trace, "list");
        const attempts = new Map<string, number>();
        const failOnce = defineTool({
          name: "retry-once",
          description: "Fail the retry item once, then succeed.",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
          annotations: { readOnly: true, idempotent: true, risk: "low", approval: { mode: "never" } },
          execute(input) {
            const value = String(input.value);
            const attempt = (attempts.get(value) ?? 0) + 1;
            attempts.set(value, attempt);
            if (value === "retry" && attempt === 1) throw new Error("first child attempt failed");
            return { value };
          }
        });
        const child = {
          ...toolChild,
          id: "retry-child",
          nodes: [{ id: "tool", kind: "tool", config: { tool: "retry-once" } }]
        } satisfies AgentWorkflow & JsonObject;
        const parent = {
          id: `retry-parent-${nodeKind}`,
          name: "Retry Parent",
          entryNodeIds: ["nested"],
          outputNodeId: "nested",
          nodes: [{
            id: "nested", kind: nodeKind,
            config: { workflow: child, retry: { maxAttempts: 2 }, maxConcurrency: 1 }
          }],
          edges: []
        } satisfies AgentWorkflow & JsonObject;
        const evaluated: AgentWorkflow = depth === "direct" ? parent : {
          id: "retry-wrapper",
          name: "Retry Wrapper",
          entryNodeIds: ["outer"],
          outputNodeId: "outer",
          nodes: [{ id: "outer", kind: "workflow", config: { workflow: parent } }],
          edges: []
        };
        const input = nodeKind === "map" ? [{ value: "steady" }, { value: "retry" }] : { value: "retry" };
        const result = await new WorkflowEvalRunner({ runtime: runtime(trace, [failOnce]), workflow: evaluated }).runSuite({
          id: `retry-evidence-${depth}-${nodeKind}`,
          judges: [
            { kind: "workflow.status", params: { status: "succeeded" } },
            { kind: "trace.excludes", params: { kinds: ["workflow.failed", "run.failed"] } }
          ],
          cases: [
            { id: "retried", input, judges: [{ kind: "trace.includes", params: { kinds: ["workflow.failed"] } }] },
            { id: "clean", input }
          ]
        });
        const first = result.caseResults[0]!;
        const clean = result.caseResults[1]!;
        const parentTraceId = depth === "direct" ? first.traceId : first.output.steps[0]!.childRuns![0]!.traceId;
        const childStarts = trace.events.filter((event) =>
          event.kind === "workflow.started" && event.data.parentTraceId === parentTraceId
        );
        const childTraceIds = childStarts.map((event) => event.traceId);
        const failed = trace.events.filter((event) => event.kind === "workflow.failed" && childTraceIds.includes(event.traceId));

        expect(attempts.get("retry")).toBe(3);
        if (nodeKind === "map") expect(attempts.get("steady")).toBe(2);
        expect(first.output.status).toBe("succeeded");
        expect(clean.output.status).toBe("succeeded");
        expect(childStarts).toHaveLength(nodeKind === "map" ? 3 : 2);
        expect(childStarts.filter((event) => typeof event.data.resumedFromCheckpointId === "string")).toHaveLength(1);
        expect(failed).toHaveLength(1);
        expect(first.traceEvents.filter((event) => event.kind === "workflow.failed")).toEqual(failed);
        expect(first.traceEvents.filter((event) => event.kind === "workflow.step.retrying")).toHaveLength(1);
        expect(first.judgeResults).toMatchObject([
          { kind: "workflow.status", passed: true, score: 1 },
          { kind: "trace.excludes", passed: false, score: 0, metadata: { matches: ["workflow.failed"] } },
          { kind: "trace.includes", passed: true, score: 1 }
        ]);
        expect(first.passed).toBe(false);
        expect(clean.passed).toBe(true);
        expect(clean.traceEvents.some((event) => event.kind === "workflow.failed")).toBe(false);
        expect(result).toMatchObject({ passed: false, passedCases: 1, failedCases: 1 });
        const expectedTraceIds = [first.traceId, ...(depth === "nested" ? [parentTraceId] : []), ...childTraceIds];
        expect([...first.traceIds].sort()).toEqual(expectedTraceIds.sort());
        for (const caseResult of result.caseResults) {
          expect(new Set(caseResult.traceEvents.map((event) => event.id)).size).toBe(caseResult.traceEvents.length);
          expect(caseResult.traceEvents.some((event) => event.traceId === "unrelated-trace")).toBe(false);
        }
        expect(clean.traceIds.some((id) => first.traceIds.includes(id))).toBe(false);
        expect(list.mock.calls.filter(([id]) => id === "")).toHaveLength(1);
        expect(list.mock.calls.map(([id]) => id).filter((id) => id !== "").sort())
          .toEqual([...first.traceIds, ...clean.traceIds].sort());
      });
    }
  }

  it("does not scan other traces for a tool-only retry", async () => {
    const trace = new InMemoryTraceSink();
    const list = vi.spyOn(trace, "list");
    let attempts = 0;
    const failOnce = defineTool({
      name: "flat-retry",
      description: "Fail once without a child workflow.",
      inputSchema: { type: "object" },
      annotations: { readOnly: true, idempotent: true, risk: "low", approval: { mode: "never" } },
      execute() {
        if (++attempts === 1) throw new Error("first tool attempt failed");
        return { value: "done" };
      }
    });
    const flat: AgentWorkflow = {
      ...toolChild,
      nodes: [{ id: "tool", kind: "tool", config: { tool: "flat-retry", retry: { maxAttempts: 2 } } }]
    };
    const result = await new WorkflowEvalRunner({ runtime: runtime(trace, [failOnce]), workflow: flat }).runSuite({
      id: "flat-retry",
      judges: [{ kind: "trace.excludes", params: { kinds: ["workflow.failed"] } }],
      cases: [{ id: "flat", input: "hello" }]
    });
    expect(attempts).toBe(2);
    expect(result.passed).toBe(true);
    expect(result.caseResults[0]!.output.status).toBe("succeeded");
    expect(list.mock.calls).toEqual([[result.caseResults[0]!.traceId]]);
  });

  it("recursively lists deeper map children and their agents once without reading unrelated traces", async () => {
    const trace = new InMemoryTraceSink();
    trace.record(traceEvent("unrelated-trace", "unrelated-run", "run.failed", {}));
    const list = vi.spyOn(trace, "list");
    const leaf = {
      id: "agent-leaf",
      name: "Agent Leaf",
      entryNodeIds: ["agent"],
      outputNodeId: "agent",
      nodes: [{ id: "agent", kind: "agent", config: { agentId: analyst.id } }],
      edges: []
    } satisfies AgentWorkflow & JsonObject;
    const middle = {
      id: "map-middle",
      name: "Map Middle",
      entryNodeIds: ["items"],
      outputNodeId: "items",
      nodes: [{ id: "items", kind: "map", config: { workflow: leaf } }],
      edges: []
    } satisfies AgentWorkflow & JsonObject;
    const parent: AgentWorkflow = {
      id: "deep-parent",
      name: "Deep Parent",
      entryNodeIds: ["nested"],
      outputNodeId: "nested",
      nodes: [{ id: "nested", kind: "workflow", config: { workflow: middle } }],
      edges: []
    };
    const result = await new WorkflowEvalRunner({ runtime: runtime(trace), workflow: parent, agents: [analyst] }).runSuite({
      id: "deep-traces",
      judges: [
        { kind: "trace.includes", params: { kinds: ["run.started"] } },
        { kind: "trace.count", params: { kind: "run.started", min: 2, max: 2 } },
        { kind: "trace.count", params: { kind: "workflow.started", min: 4, max: 4 } },
        { kind: "trace.excludes", params: { kinds: ["run.failed"] } }
      ],
      cases: [{ id: "deep", input: ["first", "second"] }]
    });
    const caseResult = result.caseResults[0]!;
    const actualRunTraceIds = trace.events
      .filter((event) => event.kind === "workflow.started" || event.kind === "run.started")
      .map((event) => event.traceId);

    expect(caseResult.output.status).toBe("succeeded");
    expect(result.passed).toBe(true);
    expect(caseResult.judgeResults.every((judge) => judge.passed)).toBe(true);
    expect(caseResult.traceIds).toHaveLength(6);
    expect([...caseResult.traceIds].sort()).toEqual(actualRunTraceIds.sort());
    expect(new Set(caseResult.traceEvents.map((event) => event.id)).size).toBe(caseResult.traceEvents.length);
    expect(caseResult.traceEvents.some((event) => event.traceId === "unrelated-trace")).toBe(false);
    expect(list.mock.calls.map(([id]) => id).sort()).toEqual([...caseResult.traceIds].sort());
  });
});

describe("WorkflowEvalRunner adapter lineage validation (W4-A02-4)", () => {
  const lineage = {
    invocationCount: 2,
    parentedInvocations: 1,
    lineageFamilyCount: 1,
    lineageEdgeCount: 1,
    rootInvocationIds: ["parent"],
    parentInvocationIds: ["parent"],
    childInvocationRefs: ["child"],
    unresolvedChildInvocationRefs: []
  };
  const judge = { kind: "workflow.runtime_session.adapter_lineage" } as const;
  const passthrough: AgentWorkflow = {
    id: "lineage-output",
    name: "Lineage Output",
    entryNodeIds: ["input"],
    outputNodeId: "input",
    nodes: [{ id: "input", kind: "input" }],
    edges: []
  };

  for (const placement of ["suite", "case"] as const) {
    const suite: WorkflowEvalSuite = {
      id: `lineage-${placement}`,
      ...(placement === "suite" ? { judges: [judge] } : {}),
      cases: [
        { id: "resolved", input: { adapterLineage: lineage } },
        { id: "unresolved", input: { adapterLineage: { ...lineage, unresolvedChildInvocationRefs: ["child"] } } },
        { id: "missing", input: "no lineage" }
      ].map((evalCase) => ({ ...evalCase, ...(placement === "case" ? { judges: [judge] } : {}) }))
    };

    it(`parses the supported adapter lineage kind on a ${placement}`, () => {
      expect(parseWorkflowEvalSuite(suite)).toBe(suite);
    });

    it(`runs the adapter lineage judge on a ${placement} and preserves its scoring`, async () => {
      const result = await new WorkflowEvalRunner({ runtime: runtime(), workflow: passthrough }).runSuite(suite);
      expect(result.caseResults.map((evalCase) => evalCase.output.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
      expect(result.caseResults.map((evalCase) => evalCase.passed)).toEqual([true, false, false]);
      expect(result.passed).toBe(false);
      expect(result.caseResults[0]?.judgeResults[0]).toMatchObject({
        kind: "workflow.runtime_session.adapter_lineage", passed: true, score: 1
      });
      expect(result.caseResults[1]?.judgeResults[0]?.metadata?.issues).toEqual(["1 unresolved child invocation ref(s)"]);
      expect(result.caseResults[2]?.judgeResults[0]?.metadata?.issues).toEqual(["missing adapter lineage evidence"]);
    });
  }

  it.each(["workflow.runtime_session.adapter_lineage_typo", "toString", "constructor", "__proto__", 42, null])(
    "still rejects unsupported judge kind %s at suite and case level",
    (kind) => {
      expect(() => parseWorkflowEvalSuite({
        id: "invalid-suite-judge", judges: [{ kind }], cases: [{ id: "c", input: "hello" }]
      })).toThrow("$.judges[0].kind is not a supported workflow eval judge.");
      expect(() => parseWorkflowEvalSuite({
        id: "invalid-case-judge", cases: [{ id: "c", input: "hello", judges: [{ kind }] }]
      })).toThrow("$.cases[0].judges[0].kind is not a supported workflow eval judge.");
    }
  );
});

describe("WorkflowEvalRunner", () => {
  it("scores multi-agent workflows across output, handoff trajectory, tools, and traces", async () => {
    const trace = new InMemoryTraceSink();
    const suite: WorkflowEvalSuite = {
      id: "team-review-gate",
      name: "Team review gate",
      passThreshold: 1,
      judges: [
        { kind: "workflow.status", params: { status: "succeeded" } },
        { kind: "workflow.no_failed_steps" },
        { kind: "workflow.node.sequence", params: { ids: ["input", "draft", "normalize", "review", "final"], mode: "exact" } },
        { kind: "workflow.agent.sequence", params: { ids: ["analyst", "reviewer"], mode: "exact" } },
        { kind: "workflow.tool.called", params: { name: "uppercase" } },
        { kind: "workflow.max_agent_runs", params: { max: 2 } },
        { kind: "workflow.max_supersteps", params: { max: 5 } },
        { kind: "workflow.max_duration_ms", params: { max: 60_000 } },
        { kind: "trace.count", params: { kind: "run.started", min: 2, max: 2 } },
        { kind: "trace.includes", params: { kinds: ["workflow.started", "workflow.step.finished", "workflow.finished", "run.started"] } },
        { kind: "output.contains", params: { text: "Echo:" } }
      ],
      cases: [{ id: "happy_path", input: "ship omega team evals" }]
    };

    const result = await new WorkflowEvalRunner({
      runtime: runtime(trace),
      workflow,
      agents: [analyst, reviewer]
    }).runSuite(suite);
    const summary = summarizeWorkflowEvalSuiteResult(result);

    expect(result.passed).toBe(true);
    expect(result.caseResults[0]?.traceIds).toHaveLength(3);
    expect(result.caseResults[0]?.judgeResults.every((judge) => judge.passed)).toBe(true);
    expect(summary.cases).toEqual([expect.objectContaining({
      id: "happy_path",
      passed: true,
      agentRuns: 2,
      status: "succeeded"
    })]);
    expect(trace.events.map((event) => event.kind)).toContain("eval.case.finished");
  });

  it("scores protocol-native agent communication, handoff integrity, task coverage, and latency", async () => {
    const trace = new InMemoryTraceSink();
    const directHandoffWorkflow: AgentWorkflow = {
      id: "direct-handoff-flow",
      name: "Direct Handoff Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agentId: "analyst", role: "producer" } },
        { id: "review", kind: "agent", config: { agentId: "reviewer", role: "reviewer", inputFrom: "nodes.draft.content" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-review", source: "draft", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };
    const suite: WorkflowEvalSuite = {
      id: "a2a-protocol-gate",
      judges: [
        { kind: "workflow.status" },
        { kind: "workflow.agent.messages", params: { min: 3, max: 3 } },
        { kind: "workflow.agent.messages", params: { intent: "handoff", min: 1, max: 1 } },
        {
          kind: "workflow.agent.handoff_integrity",
          params: {
            min: 1,
            requiredMetadata: ["workflowId", "workflowRunId", "edgeId", "sourceNodeId", "targetNodeId"]
          }
        },
        { kind: "workflow.agent.handoff_policy", params: { min: 1 } },
        { kind: "workflow.agent.task_coverage", params: { min: 2 } },
        { kind: "workflow.agent.context_leases", params: { min: 1, holderAgentIds: ["reviewer"], permissions: ["read", "cite"], refKinds: ["trace"] } },
        { kind: "workflow.agent.contradiction_resolution", params: { maxUnresolved: 0 } },
        { kind: "workflow.agent.max_fanout", params: { max: 1 } },
        {
          kind: "workflow.agent.communication_efficiency",
          params: {
            minUsefulInteractionRatio: 0.75,
            maxCommunicationEvents: 12,
            maxRedundantMessages: 0,
            maxMessagesPerUsefulInteraction: 3
          }
        },
        {
          kind: "workflow.agent.communication_topology",
          params: {
            minPeers: 2,
            minEdges: 3,
            maxDensity: 0.5,
            maxFanout: 1,
            maxDepth: 3,
            maxDisconnectedComponents: 0,
            maxDuplicateEdges: 0,
            maxEventsPerRoute: 2
          }
        },
        { kind: "workflow.agent.max_interaction_latency_ms", params: { max: 60_000, minEvents: 3 } },
        {
          kind: "workflow.agent.role_coverage",
          params: {
            roles: ["producer", "reviewer"],
            requireDistinctParticipants: true
          }
        },
        {
          kind: "workflow.agent.outcome_attribution",
          params: {
            agents: ["analyst", "reviewer"],
            requireFinalOutputEvidence: true,
            requireProtocolEvidence: true,
            minEvidenceKinds: 4
          }
        },
        {
          kind: "workflow.agent.coordination_quality",
          params: {
            minMessages: 3,
            minHandoffs: 1,
            minContextLeases: 1,
            maxCircularDelegationCycles: 0,
            maxInteractionLatencyMs: 60_000
          }
        }
      ],
      // The analyst's route to the reviewer requires approval, so the run carries the decision.
      cases: [{ id: "review_handoff", input: "ship omega protocol gates", metadata: { workflowApprovals: { "handoff:draft-review": true } } }]
    };

    const result = await new WorkflowEvalRunner({
      runtime: runtime(trace),
      workflow: directHandoffWorkflow,
      agents: [analystWithHandoffPolicy, reviewer]
    }).runSuite(suite);
    const caseResult = result.caseResults[0];
    const handoffJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.handoff_integrity");
    const handoffPolicyJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.handoff_policy");
    const taskCoverageJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.task_coverage");
    const contextLeaseJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.context_leases");
    const efficiencyJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.communication_efficiency");
    const topologyJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.communication_topology");
    const roleCoverageJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.role_coverage");
    const outcomeAttributionJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.outcome_attribution");
    const coordinationJudge = caseResult?.judgeResults.find((judge) => judge.kind === "workflow.agent.coordination_quality");

    expect(result.passed).toBe(true);
    expect(caseResult?.judgeResults.every((judge) => judge.passed)).toBe(true);
    expect(handoffJudge?.metadata?.observed).toEqual([
      expect.objectContaining({
        intent: "handoff",
        fromAgentId: "analyst",
        toAgentId: "reviewer"
      })
    ]);
    expect(handoffPolicyJudge).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        policyRoutes: [expect.objectContaining({ sourceAgentId: "analyst", toAgentId: "reviewer", trustLevel: "review_required" })],
        observed: [
          expect.objectContaining({
            passed: true,
            message: expect.objectContaining({
              metadata: expect.objectContaining({
                handoffPolicy: expect.objectContaining({
                  trustLevel: "review_required",
                  requireApproval: true,
                  expectedEvidence: ["handoff_reason", "review_decision"]
                })
              })
            }),
            task: expect.objectContaining({
              approvalRequirements: ["handoff_route_approval"],
              expectedEvidence: ["handoff_reason", "review_decision"],
              budget: expect.objectContaining({ maxDurationMs: 90000, maxModelCalls: 4, maxToolCalls: 2 })
            }),
            lease: expect.objectContaining({
              scope: "review-packet",
              permissions: ["read", "cite"]
            })
          })
        ]
      })
    });
    expect(taskCoverageJudge?.metadata).toMatchObject({
      matchedSteps: [
        expect.objectContaining({ nodeId: "draft", agentId: "analyst" }),
        expect.objectContaining({ nodeId: "review", agentId: "reviewer" })
      ]
    });
    expect(contextLeaseJudge?.metadata?.observed).toEqual([
      expect.objectContaining({
        holderAgentId: "reviewer",
        permissions: ["read", "cite"],
        refs: [expect.objectContaining({ kind: "trace" })]
      })
    ]);
    expect(efficiencyJudge).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        redundantMessages: 0,
        maxCommunicationEvents: 12,
        minUsefulInteractionRatio: 0.75
      })
    });
    expect(Number(efficiencyJudge?.metadata?.usefulInteractionRatio)).toBeGreaterThanOrEqual(0.75);
    expect(topologyJudge).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        edgeEvents: 5,
        uniqueRoutes: 3,
        disconnectedComponents: 0,
        duplicateEdges: 0,
        maxRouteEventsObserved: 2
      })
    });
    expect(topologyJudge?.metadata?.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: "analyst", targetId: "reviewer", count: 2 })
    ]));
    expect(roleCoverageJudge).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        requiredRoles: ["producer", "reviewer"],
        coveredRoles: ["producer", "reviewer"],
        missingRoles: []
      })
    });
    expect(outcomeAttributionJudge).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        expectedContributors: ["analyst", "reviewer"],
        attributedContributors: ["analyst", "reviewer"],
        missingContributors: []
      })
    });
    expect(outcomeAttributionJudge?.metadata?.contributors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: "analyst",
        evidenceKinds: expect.arrayContaining(["lineage_path", "runtime", "final_output", "protocol"])
      }),
      expect.objectContaining({
        agentId: "reviewer",
        evidenceKinds: expect.arrayContaining(["lineage_path", "runtime", "final_output", "protocol"])
      })
    ]));
    expect(coordinationJudge).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        messages: 3,
        handoffs: 1,
        expectedAgentSteps: 2,
        matchedAgentSteps: 2,
        contextLeases: 3,
        delegationCycles: 0,
        components: expect.arrayContaining([
          expect.objectContaining({ name: "messages", passed: true }),
          expect.objectContaining({ name: "taskCoverage", passed: true }),
          expect.objectContaining({ name: "contextLeases", passed: true })
        ])
      })
    });
    expect(summarizeWorkflowEvalSuiteResult(result).cases).toEqual([
      expect.objectContaining({
        judges: expect.arrayContaining([
          expect.objectContaining({
            kind: "workflow.agent.coordination_quality",
            metadata: expect.objectContaining({
              components: expect.arrayContaining([
                expect.objectContaining({ name: "messages", passed: true }),
                expect.objectContaining({ name: "taskCoverage", passed: true })
              ])
            })
          })
        ])
      })
    ]);
  });

  it("scores inline workflow handoff policies without separate agent specs", async () => {
    const trace = new InMemoryTraceSink();
    const inlineWorkflow: AgentWorkflow = {
      id: "inline-handoff-flow",
      name: "Inline Handoff Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agent: analystWithHandoffPolicy } },
        { id: "review", kind: "agent", config: { agent: reviewer, inputFrom: "nodes.draft.content" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-review", source: "draft", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };
    const suite: WorkflowEvalSuite = {
      id: "inline-handoff-policy-gate",
      judges: [
        { kind: "workflow.status" },
        { kind: "workflow.agent.handoff_policy", params: { min: 1 } }
      ],
      cases: [{ id: "inline_policy", input: "ship inline handoff policy evidence", metadata: { workflowApprovals: { "handoff:draft-review": true } } }]
    };

    const result = await new WorkflowEvalRunner({
      runtime: runtime(trace),
      workflow: inlineWorkflow
    }).runSuite(suite);
    const policyJudge = result.caseResults[0]?.judgeResults.find((judge) => judge.kind === "workflow.agent.handoff_policy");

    expect(result.passed).toBe(true);
    expect(policyJudge).toMatchObject({
      passed: true,
      metadata: expect.objectContaining({
        policyRoutes: [expect.objectContaining({ sourceAgentId: "analyst", toAgentId: "reviewer" })],
        observed: [
          expect.objectContaining({
            passed: true,
            task: expect.objectContaining({
              approvalRequirements: ["handoff_route_approval"],
              expectedEvidence: ["handoff_reason", "review_decision"]
            }),
            lease: expect.objectContaining({
              scope: "review-packet"
            })
          })
        ]
      })
    });
  });

  it("fails role coverage when a required team role does not participate", () => {
    const roleWorkflow: AgentWorkflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => {
        if (node.id === "draft") {
          return { ...node, config: { ...(node.config ?? {}), role: "producer" } };
        }
        if (node.id === "review") {
          return { ...node, config: { ...(node.config ?? {}), role: "reviewer" } };
        }
        return node;
      })
    };
    const output = {
      id: "workflow_run_role_gap",
      workflowId: roleWorkflow.id,
      traceId: "trace_role_gap",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "draft only",
      steps: [
        {
          nodeId: "draft",
          kind: "agent" as const,
          status: "succeeded" as const,
          superstep: 1,
          startedAt: "2026-05-24T00:00:00.100Z",
          endedAt: "2026-05-24T00:00:00.500Z",
          input: "draft",
          output: "draft only",
          runtimeRunId: "run_analyst",
          runtimeTraceId: "trace_analyst"
        }
      ],
      checkpoints: []
    };

    const result = evaluateWorkflowJudge(
      { kind: "workflow.agent.role_coverage", params: { roles: ["producer", "reviewer"] } },
      roleWorkflow,
      output,
      []
    );

    expect(result).toMatchObject({
      passed: false,
      score: 0.5,
      metadata: expect.objectContaining({
        coveredRoles: ["producer"],
        missingRoles: ["reviewer"]
      })
    });
  });

  it("fails outcome attribution when the final answer hides a contributor", () => {
    const attributionWorkflow: AgentWorkflow = {
      id: "workflow_attribution_gap",
      name: "Attribution Gap",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agentId: "analyst", role: "producer" } },
        { id: "review", kind: "agent", config: { agentId: "reviewer", role: "reviewer", inputFrom: "nodes.draft.content" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-review", source: "draft", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };
    const output = {
      id: "workflow_run_attribution_gap",
      workflowId: attributionWorkflow.id,
      traceId: "trace_attribution_gap",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 3,
      output: {
        final: "approved launch plan",
        reviewerRunId: "run_reviewer"
      },
      steps: [
        {
          nodeId: "draft",
          kind: "agent" as const,
          status: "succeeded" as const,
          superstep: 1,
          startedAt: "2026-05-24T00:00:00.100Z",
          endedAt: "2026-05-24T00:00:00.300Z",
          input: "draft",
          output: { id: "run_analyst", agentId: "analyst", traceId: "trace_analyst", content: "source analysis only" },
          runtimeRunId: "run_analyst",
          runtimeTraceId: "trace_analyst"
        },
        {
          nodeId: "review",
          kind: "agent" as const,
          status: "succeeded" as const,
          superstep: 2,
          startedAt: "2026-05-24T00:00:00.400Z",
          endedAt: "2026-05-24T00:00:00.700Z",
          input: "source analysis only",
          output: { id: "run_reviewer", agentId: "reviewer", traceId: "trace_reviewer", content: "approved launch plan" },
          runtimeRunId: "run_reviewer",
          runtimeTraceId: "trace_reviewer"
        },
        {
          nodeId: "final",
          kind: "output" as const,
          status: "succeeded" as const,
          superstep: 3,
          startedAt: "2026-05-24T00:00:00.800Z",
          endedAt: "2026-05-24T00:00:00.900Z",
          input: "approved launch plan",
          output: { final: "approved launch plan", reviewerRunId: "run_reviewer" }
        }
      ],
      checkpoints: []
    };

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.agent.outcome_attribution",
        params: {
          agents: ["analyst", "reviewer"],
          requireFinalOutputEvidence: true,
          minEvidenceKinds: 3
        }
      },
      attributionWorkflow,
      output,
      []
    );

    expect(result).toMatchObject({
      passed: false,
      score: 0.5,
      metadata: expect.objectContaining({
        expectedContributors: ["analyst", "reviewer"],
        attributedContributors: ["reviewer"],
        missingContributors: ["analyst"]
      })
    });
    expect(result.metadata?.contributors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: "analyst",
        issues: expect.arrayContaining(["missing final output evidence"])
      }),
      expect.objectContaining({
        agentId: "reviewer",
        evidenceKinds: expect.arrayContaining(["lineage_path", "runtime", "final_output"])
      })
    ]));
  });

  it("fails malformed agent handoff protocol evidence", () => {
    const output = {
      id: "workflow_run_bad_handoff",
      workflowId: workflow.id,
      traceId: "trace_bad_handoff",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent("trace_bad_handoff", "workflow_run_bad_handoff", "agent.message.sent", {
        message: {
          id: "msg_bad",
          intent: "handoff",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          content: "handoff without protocol fields"
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      { kind: "workflow.agent.handoff_integrity", params: { min: 1 } },
      workflow,
      output,
      events
    );

    expect(result.passed).toBe(false);
    expect(result.metadata?.violations).toEqual([
      expect.objectContaining({
        issues: expect.arrayContaining(["missing conversationId", "handoff peers must be distinct agents", "missing contentSummary", "missing traceRefs"])
      })
    ]);
  });

  it("fails handoffs that do not carry their declared route policy envelope", () => {
    const output = {
      id: "workflow_run_policy_gap",
      workflowId: workflow.id,
      traceId: "trace_policy_gap",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent("trace_policy_gap", "workflow_run_policy_gap", "agent.message.sent", {
        message: {
          id: "msg_policy_gap",
          conversationId: "workflow_run_policy_gap",
          intent: "handoff",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          contentSummary: "handoff without policy envelope",
          content: "handoff",
          traceRefs: ["trace_policy_gap"]
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      { kind: "workflow.agent.handoff_policy", params: { min: 1 } },
      workflow,
      output,
      events,
      [analystWithHandoffPolicy, reviewer]
    );

    expect(result.passed).toBe(false);
    expect(result.metadata?.violations).toEqual([
      expect.objectContaining({
        issues: expect.arrayContaining([
          "missing or mismatched policy purpose",
          "missing or mismatched trustLevel: expected review_required",
          "missing approval envelope for approval-required route",
          "missing context lease for route policy",
          "missing expected evidence: handoff_reason, review_decision",
          "missing budget envelope for route policy"
        ])
      })
    ]);
  });

  it("scores agent commitment evidence for delegated work", () => {
    const output = {
      id: "workflow_run_commitment",
      workflowId: workflow.id,
      traceId: "trace_commitment",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const commitment = createAgentCommitment({
      id: "commitment_review",
      taskId: "task_review",
      from: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
      to: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
      statement: "Reviewer completed the assigned verification.",
      status: "fulfilled",
      evidenceRefs: ["trace_commitment"]
    });
    const result = evaluateWorkflowJudge(
      { kind: "workflow.agent.commitments", params: { status: "fulfilled", min: 1, requireEvidenceRefs: true } },
      workflow,
      output,
      [traceEvent("trace_commitment", "workflow_run_commitment", "agent.commitment.updated", { commitment: agentCommitmentToJson(commitment) })]
    );

    expect(result).toMatchObject({
      kind: "workflow.agent.commitments",
      passed: true,
      score: 1
    });
    expect(result.metadata?.observed).toEqual([
      expect.objectContaining({
        status: "fulfilled",
        fromAgentId: "reviewer",
        toAgentId: "analyst",
        evidenceRefs: ["trace_commitment"]
      })
    ]);
  });

  it("fails unresolved agent contradictions and fanout budget violations", () => {
    const output = {
      id: "workflow_run_coordination",
      workflowId: workflow.id,
      traceId: "trace_coordination",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent("trace_coordination", "workflow_run_coordination", "agent.message.sent", {
        message: {
          id: "msg_to_reviewer",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          intent: "request",
          content: "Please review.",
          metadata: {
            contradictionId: "contradiction_scope",
            contradictionStatus: "open"
          }
        }
      }),
      traceEvent("trace_coordination", "workflow_run_coordination", "agent.message.sent", {
        message: {
          id: "msg_to_ops",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:ops", kind: "agent", agentId: "ops" },
          intent: "request",
          content: "Please review too."
        }
      })
    ];

    const contradiction = evaluateWorkflowJudge(
      { kind: "workflow.agent.contradiction_resolution", params: { maxUnresolved: 0 } },
      workflow,
      output,
      events
    );
    const fanout = evaluateWorkflowJudge(
      { kind: "workflow.agent.max_fanout", params: { max: 1 } },
      workflow,
      output,
      events
    );

    expect(contradiction).toMatchObject({
      kind: "workflow.agent.contradiction_resolution",
      passed: false
    });
    expect(contradiction.metadata?.unresolved).toEqual([
      expect.objectContaining({ id: "contradiction_scope", status: "open" })
    ]);
    expect(fanout).toMatchObject({
      kind: "workflow.agent.max_fanout",
      passed: false
    });
    expect(fanout.metadata?.violations).toEqual([
      expect.objectContaining({
        senderAgentId: "analyst",
        recipientCount: 2
      })
    ]);
  });

  it("fails communication efficiency when agent messages become redundant noise", () => {
    const output = {
      id: "workflow_run_noisy_communication",
      workflowId: workflow.id,
      traceId: "trace_noisy_communication",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const duplicateMessage = {
      from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
      to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
      intent: "request",
      contentSummary: "Review the same evidence.",
      content: "Review the same evidence."
    };
    const events = [
      traceEvent("trace_noisy_communication", "workflow_run_noisy_communication", "agent.message.sent", {
        message: { id: "msg_duplicate_1", ...duplicateMessage }
      }),
      traceEvent("trace_noisy_communication", "workflow_run_noisy_communication", "agent.message.sent", {
        message: { id: "msg_duplicate_2", ...duplicateMessage }
      }),
      traceEvent("trace_noisy_communication", "workflow_run_noisy_communication", "agent.message.sent", {
        message: {
          id: "msg_empty",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          intent: "chatter",
          content: "ok"
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.agent.communication_efficiency",
        params: {
          minUsefulInteractionRatio: 0.9,
          maxCommunicationEvents: 2,
          maxRedundantMessages: 0
        }
      },
      workflow,
      output,
      events
    );

    expect(result).toMatchObject({
      kind: "workflow.agent.communication_efficiency",
      passed: false
    });
    expect(result.metadata).toMatchObject({
      totalEvents: 3,
      usefulEvents: 2,
      redundantMessages: 1,
      maxCommunicationEvents: 2,
      maxRedundantMessages: 0
    });
    expect(result.metadata?.duplicateMessageGroups).toEqual([
      expect.objectContaining({
        count: 2,
        messageIds: ["msg_duplicate_1", "msg_duplicate_2"]
      })
    ]);
  });

  it("fails communication topology when one route repeats instead of adapting graph shape", () => {
    const output = {
      id: "workflow_run_topology_noise",
      workflowId: workflow.id,
      traceId: "trace_topology_noise",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const repeatedMessage = {
      from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
      to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
      intent: "review",
      contentSummary: "Repeat the same review route.",
      content: "Repeat the same review route."
    };
    const events = [
      traceEvent("trace_topology_noise", "workflow_run_topology_noise", "agent.message.sent", {
        message: { id: "msg_route_1", ...repeatedMessage }
      }),
      traceEvent("trace_topology_noise", "workflow_run_topology_noise", "agent.message.sent", {
        message: { id: "msg_route_2", ...repeatedMessage }
      }),
      traceEvent("trace_topology_noise", "workflow_run_topology_noise", "agent.message.sent", {
        message: { id: "msg_route_3", ...repeatedMessage }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.agent.communication_topology",
        params: {
          minPeers: 2,
          maxDuplicateEdges: 0,
          maxEventsPerRoute: 2,
          maxDisconnectedComponents: 0
        }
      },
      workflow,
      output,
      events
    );

    expect(result).toMatchObject({
      kind: "workflow.agent.communication_topology",
      passed: false
    });
    expect(result.metadata).toMatchObject({
      edgeEvents: 3,
      uniqueRoutes: 1,
      duplicateEdges: 2,
      maxRouteEventsObserved: 3,
      maxDuplicateEdges: 0,
      maxEventsPerRoute: 2
    });
    expect(result.metadata?.duplicateEdgeGroups).toEqual([
      expect.objectContaining({
        count: 3,
        edgeIds: ["msg_route_1", "msg_route_2", "msg_route_3"]
      })
    ]);
  });

  it("fails circular delegation across native messages and delegated tasks", () => {
    const output = {
      id: "workflow_run_circular_delegation",
      workflowId: workflow.id,
      traceId: "trace_circular_delegation",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent("trace_circular_delegation", "workflow_run_circular_delegation", "agent.message.sent", {
        message: {
          id: "msg_analyst_reviewer",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          intent: "delegation",
          content: "Please review this."
        }
      }),
      traceEvent("trace_circular_delegation", "workflow_run_circular_delegation", "agent.task.delegated", {
        task: {
          id: "task_reviewer_ops",
          from: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          to: { id: "agent:ops", kind: "agent", agentId: "ops" },
          objective: "Verify operational risk.",
          status: "accepted",
          createdAt: "2026-05-24T00:00:00.000Z",
          updatedAt: "2026-05-24T00:00:00.000Z"
        }
      }),
      traceEvent("trace_circular_delegation", "workflow_run_circular_delegation", "agent.message.sent", {
        message: {
          id: "msg_ops_analyst",
          from: { id: "agent:ops", kind: "agent", agentId: "ops" },
          to: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          intent: "handoff",
          content: "Sending this back to the analyst."
        }
      })
    ];

    const circular = evaluateWorkflowJudge(
      { kind: "workflow.agent.no_circular_delegation" },
      workflow,
      output,
      events
    );
    const acyclic = evaluateWorkflowJudge(
      { kind: "workflow.agent.no_circular_delegation" },
      workflow,
      output,
      events.slice(0, 2)
    );

    expect(circular).toMatchObject({ passed: false });
    expect(circular.metadata?.cycles).toEqual([
      expect.objectContaining({
        path: ["analyst", "reviewer", "ops", "analyst"],
        edgeIds: ["msg_analyst_reviewer", "task_reviewer_ops", "msg_ops_analyst"]
      })
    ]);
    expect(acyclic).toMatchObject({ passed: true, score: 1 });
  });

  it("scores agent communication policy across peers, data classes, privacy, retries, and review evidence", () => {
    const output = {
      id: "workflow_run_policy",
      workflowId: workflow.id,
      traceId: "trace_policy",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent("trace_policy", "workflow_run_policy", "agent.message.sent", {
        message: {
          id: "msg_analyst_reviewer",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          intent: "handoff",
          confidentiality: "internal",
          content: "Please review the launch plan.",
          metadata: {
            dataClass: "launch-plan",
            action: "production_write",
            humanReviewed: true,
            retryAttempt: 1
          }
        }
      }),
      traceEvent("trace_policy", "workflow_run_policy", "agent.task.delegated", {
        task: {
          id: "task_reviewer_ops",
          from: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          to: { id: "agent:ops", kind: "agent", agentId: "ops" },
          objective: "Verify operational risk.",
          status: "accepted",
          createdAt: "2026-05-24T00:00:00.000Z",
          updatedAt: "2026-05-24T00:00:00.000Z",
          metadata: { dataClass: "launch-plan" }
        }
      }),
      traceEvent("trace_policy", "workflow_run_policy", "agent.context_lease.created", {
        contextLease: {
          id: "lease_launch_plan",
          issuer: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          holder: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          refs: [{ kind: "trace", id: "trace_policy", metadata: { dataClass: "launch-plan" } }],
          permissions: ["read", "cite"],
          createdAt: "2026-05-24T00:00:00.000Z"
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.agent.communication_policy",
        params: {
          policy: {
            id: "release-council-policy",
            allowedPeerIds: ["analyst", "reviewer", "ops"],
            deniedPeerIds: ["external"],
            allowedDataClasses: ["launch-plan"],
            maxFanout: 1,
            maxDepth: 2,
            privacyClass: "confidential",
            retryLimit: 2,
            requireHumanReviewFor: ["production_write"]
          },
          minInteractions: 3
        }
      },
      workflow,
      output,
      events
    );

    expect(result).toMatchObject({
      kind: "workflow.agent.communication_policy",
      passed: true,
      score: 1
    });
    expect(result.metadata).toMatchObject({
      interactionCount: 3,
      maxDepthObserved: 2,
      policy: expect.objectContaining({ id: "release-council-policy" }),
      violations: []
    });
  });

  it("fails agent communication policy violations before team promotion", () => {
    const output = {
      id: "workflow_run_policy_failure",
      workflowId: workflow.id,
      traceId: "trace_policy_failure",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent("trace_policy_failure", "workflow_run_policy_failure", "agent.message.sent", {
        message: {
          id: "msg_external",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:external", kind: "agent", agentId: "external" },
          intent: "handoff",
          confidentiality: "restricted",
          content: "Send restricted launch plan externally.",
          metadata: {
            dataClass: "restricted-plan",
            action: "production_write",
            retryAttempt: 3
          }
        }
      }),
      traceEvent("trace_policy_failure", "workflow_run_policy_failure", "agent.message.sent", {
        message: {
          id: "msg_reviewer",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          intent: "handoff",
          confidentiality: "internal",
          content: "Please review."
        }
      }),
      traceEvent("trace_policy_failure", "workflow_run_policy_failure", "agent.task.delegated", {
        task: {
          id: "task_reviewer_ops",
          from: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          to: { id: "agent:ops", kind: "agent", agentId: "ops" },
          objective: "Verify operational risk.",
          status: "accepted",
          createdAt: "2026-05-24T00:00:00.000Z",
          updatedAt: "2026-05-24T00:00:00.000Z"
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.agent.communication_policy",
        params: {
          policy: {
            id: "strict-release-policy",
            allowedPeerIds: ["analyst", "reviewer"],
            deniedPeerIds: ["external"],
            allowedDataClasses: ["launch-plan"],
            maxFanout: 1,
            maxDepth: 1,
            privacyClass: "internal",
            retryLimit: 2,
            requireHumanReviewFor: ["production_write"]
          }
        }
      },
      workflow,
      output,
      events
    );

    expect(result).toMatchObject({
      kind: "workflow.agent.communication_policy",
      passed: false
    });
    expect(result.metadata?.violations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        item: expect.objectContaining({ id: "msg_external" }),
        issues: expect.arrayContaining([
          "peer not allowed: agent:external",
          "denied peer: external",
          "dataClass not allowed: restricted-plan",
          "privacyClass restricted/internal",
          "retryAttempt 3/2",
          "missing human review for: production_write"
        ])
      }),
      expect.objectContaining({
        item: expect.objectContaining({ id: "msg_external" }),
        issues: ["fanout 2/1"]
      }),
      expect.objectContaining({
        item: expect.objectContaining({ id: "msg_external" }),
        issues: ["maxDepth 2/1"]
      })
    ]));
  });

  it("passes contradiction review when resolution evidence is present", () => {
    const output = {
      id: "workflow_run_contradiction_resolved",
      workflowId: workflow.id,
      traceId: "trace_contradiction_resolved",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent("trace_contradiction_resolved", "workflow_run_contradiction_resolved", "agent.message.sent", {
        message: {
          id: "msg_conflict",
          from: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          to: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          intent: "negotiation",
          content: "I see a scope contradiction.",
          metadata: {
            contradictionId: "contradiction_scope",
            contradictionStatus: "open"
          }
        }
      }),
      traceEvent("trace_contradiction_resolved", "workflow_run_contradiction_resolved", "agent.message.sent", {
        message: {
          id: "msg_resolution",
          from: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
          to: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
          intent: "negotiation",
          content: "Resolve by narrowing the scope.",
          metadata: {
            resolvesContradictionId: "contradiction_scope",
            contradictionStatus: "resolved"
          }
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      { kind: "workflow.agent.contradiction_resolution", params: { minContradictions: 1, maxUnresolved: 0 } },
      workflow,
      output,
      events
    );

    expect(result).toMatchObject({
      kind: "workflow.agent.contradiction_resolution",
      passed: true,
      score: 1
    });
    expect(result.metadata?.resolved).toEqual([
      expect.objectContaining({ id: "contradiction_scope" })
    ]);
  });

  it("scores agent society membership, deliberation, dissent capture, and quorum", () => {
    const output = {
      id: "workflow_run_society",
      workflowId: workflow.id,
      traceId: "trace_society",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const planner = { id: "agent:planner", kind: "agent" as const, agentId: "planner" };
    const critic = { id: "agent:critic", kind: "agent" as const, agentId: "critic" };
    const reviewerRef = { id: "agent:reviewer", kind: "agent" as const, agentId: "reviewer" };
    const society = createAgentSociety({
      id: "society_release_council",
      purpose: "Deliberate release risk with explicit dissent capture.",
      members: [
        { endpoint: planner, role: "owner", required: true },
        { endpoint: critic, role: "dissent", required: true },
        { endpoint: reviewerRef, role: "reviewer" }
      ],
      policy: { decisionRule: "quorum", quorum: 2, requireDissentCapture: true },
      createdAt: "2026-05-24T00:00:00.000Z"
    });
    const concern = createAgentDeliberationContribution({
      id: "delib_rollback_concern",
      societyId: society.id,
      topicId: "release_gate",
      from: critic,
      stance: "concern",
      statement: "Promotion should require rollback evidence.",
      evidenceRefs: ["trace_society"],
      timestamp: "2026-05-24T00:00:10.000Z"
    });
    const support = createAgentDeliberationContribution({
      id: "delib_support",
      societyId: society.id,
      topicId: "release_gate",
      from: planner,
      stance: "support",
      statement: "The rollback evidence is attached.",
      traceRefs: ["trace_society"],
      timestamp: "2026-05-24T00:00:11.000Z"
    });
    const decision = createAgentSocietyDecision({
      id: "decision_release_gate",
      societyId: society.id,
      topicId: "release_gate",
      question: "Promote this release?",
      status: "approved",
      rule: "quorum",
      rationale: "Quorum reached and the dissent was attached before approval.",
      quorum: 2,
      participantCount: 3,
      eligibleCount: 3,
      dissentRefs: [concern.id],
      evidenceRefs: ["trace_society", concern.id],
      votes: [
        { voter: planner, stance: "support" },
        { voter: critic, stance: "concern", evidenceRefs: [concern.id] },
        { voter: reviewerRef, stance: "support" }
      ],
      metadata: { consolidationRefs: ["protocol_release_council_v2"] },
      timestamp: "2026-05-24T00:00:12.000Z"
    });
    const events = [
      traceEvent("trace_society", "workflow_run_society", "agent.society.formed", { society: agentSocietyToJson(society) }),
      traceEvent("trace_society", "workflow_run_society", "agent.society.deliberation", { deliberation: agentDeliberationContributionToJson(concern) }),
      traceEvent("trace_society", "workflow_run_society", "agent.society.deliberation", { deliberation: agentDeliberationContributionToJson(support) }),
      traceEvent("trace_society", "workflow_run_society", "agent.society.decision", { decision: agentSocietyDecisionToJson(decision) })
    ];

    const membership = evaluateWorkflowJudge(
      { kind: "workflow.agent.society_membership", params: { minMembers: 3, roles: ["owner", "dissent", "reviewer"], requirePolicy: true } },
      workflow,
      output,
      events
    );
    const deliberation = evaluateWorkflowJudge(
      { kind: "workflow.agent.deliberation", params: { min: 2, minParticipants: 2, stances: ["support", "concern"], requireEvidenceRefs: true } },
      workflow,
      output,
      events
    );
    const dissent = evaluateWorkflowJudge(
      { kind: "workflow.agent.dissent_capture", params: { min: 1, stances: ["concern"], requireDecisionRefs: true } },
      workflow,
      output,
      events
    );
    const quorum = evaluateWorkflowJudge(
      { kind: "workflow.agent.society_quorum", params: { status: "approved", quorum: 2, quorumPercent: 0.66, requireEvidenceRefs: true, requireRationale: true } },
      workflow,
      output,
      events
    );
    const resolution = evaluateWorkflowJudge(
      { kind: "workflow.agent.society_resolution", params: { requireNoWarnings: true } },
      workflow,
      output,
      events
    );

    expect(membership).toMatchObject({ passed: true, score: 1 });
    expect(deliberation).toMatchObject({ passed: true, score: 1 });
    expect(dissent).toMatchObject({ passed: true, score: 1 });
    expect(quorum).toMatchObject({ passed: true, score: 1 });
    expect(resolution).toMatchObject({ passed: true, score: 1 });
    expect(resolution.metadata?.receipts).toEqual([
      expect.objectContaining({
        status: "ready",
        topicId: "release_gate",
        metrics: expect.objectContaining({ capturedDissentCount: 1, quorumObserved: 3 })
      })
    ]);
    expect(dissent.metadata?.captured).toEqual([
      expect.objectContaining({ id: "delib_rollback_concern", stance: "concern" })
    ]);
  });

  it("passes society judges on a run with no society records when the minimum is 0", () => {
    const output = {
      id: "workflow_run_no_society",
      workflowId: workflow.id,
      traceId: "trace_no_society",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const judge = (kind: "workflow.agent.society_membership" | "workflow.agent.society_quorum", params: Record<string, number>) =>
      evaluateWorkflowJudge({ kind, params }, workflow, output, []);
    expect(judge("workflow.agent.society_membership", { minSocieties: 0 })).toMatchObject({ passed: true, score: 1 });
    expect(judge("workflow.agent.society_quorum", { minDecisions: 0 })).toMatchObject({ passed: true, score: 1 });
    expect(judge("workflow.agent.society_membership", { minSocieties: 1 })).toMatchObject({ passed: false, score: 0 });
    expect(judge("workflow.agent.society_quorum", { minDecisions: 1 })).toMatchObject({ passed: false, score: 0 });
  });

  it("fails unresolved agent society resolution receipts", () => {
    const output = {
      id: "workflow_run_society_resolution_failure",
      workflowId: workflow.id,
      traceId: "trace_society_resolution_failure",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const planner = { id: "agent:planner", kind: "agent" as const, agentId: "planner" };
    const critic = { id: "agent:critic", kind: "agent" as const, agentId: "critic" };
    const remote = { id: "agent:remote-researcher", kind: "remote_agent" as const, agentId: "remote-researcher" };
    const society = createAgentSociety({
      id: "society_release_resolution",
      purpose: "Resolve a release with remote peer trust evidence.",
      members: [
        { endpoint: planner, role: "owner", required: true },
        { endpoint: critic, role: "dissent", required: true },
        { endpoint: remote, role: "researcher" }
      ],
      policy: { decisionRule: "quorum", quorum: 2, requireDissentCapture: true },
      createdAt: "2026-05-24T00:00:00.000Z"
    });
    const concern = createAgentDeliberationContribution({
      id: "delib_resolution_uncaptured",
      societyId: society.id,
      topicId: "release_resolution",
      from: critic,
      stance: "block",
      statement: "Remote peer trust evidence is missing.",
      timestamp: "2026-05-24T00:00:10.000Z"
    });
    const decision = createAgentSocietyDecision({
      id: "decision_resolution_weak",
      societyId: society.id,
      topicId: "release_resolution",
      question: "Approve remote-assisted release?",
      status: "approved",
      rule: "quorum",
      quorum: 2,
      participantCount: 1,
      eligibleCount: 3,
      votes: [{ voter: remote, stance: "support" }],
      timestamp: "2026-05-24T00:00:11.000Z"
    });
    const events = [
      traceEvent("trace_society_resolution_failure", "workflow_run_society_resolution_failure", "agent.society.formed", {
        society: agentSocietyToJson(society)
      }),
      traceEvent("trace_society_resolution_failure", "workflow_run_society_resolution_failure", "agent.society.deliberation", {
        deliberation: agentDeliberationContributionToJson(concern)
      }),
      traceEvent("trace_society_resolution_failure", "workflow_run_society_resolution_failure", "agent.society.decision", {
        decision: agentSocietyDecisionToJson(decision)
      })
    ];

    const resolution = evaluateWorkflowJudge(
      { kind: "workflow.agent.society_resolution" },
      workflow,
      output,
      events
    );

    expect(resolution).toMatchObject({ passed: false });
    expect(resolution.metadata?.violations).toEqual([
      expect.objectContaining({
        status: "blocked",
        issues: expect.arrayContaining([
          expect.objectContaining({ code: "required_member_absent" }),
          expect.objectContaining({ code: "quorum_not_met" }),
          expect.objectContaining({ code: "dissent_not_captured" }),
          expect.objectContaining({ code: "remote_peer_trust_evidence_missing" })
        ])
      })
    ]);
    expect(resolution.metadata?.nextActions).toEqual(expect.arrayContaining([
      "rerun_society_deliberation_with_required_members",
      "restore_quorum_and_record_decision",
      "capture_dissent_before_resolution",
      "attach_a2a_peer_trust_evidence_refs"
    ]));
  });

  it("fails uncaptured dissent and weak society quorum", () => {
    const output = {
      id: "workflow_run_society_failure",
      workflowId: workflow.id,
      traceId: "trace_society_failure",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const critic = { id: "agent:critic", kind: "agent" as const, agentId: "critic" };
    const concern = createAgentDeliberationContribution({
      id: "delib_uncaptured",
      societyId: "society_release_council",
      topicId: "release_gate",
      from: critic,
      stance: "block",
      statement: "Do not promote without rollback evidence.",
      timestamp: "2026-05-24T00:00:10.000Z"
    });
    const decision = createAgentSocietyDecision({
      id: "decision_weak_quorum",
      societyId: "society_release_council",
      topicId: "release_gate",
      question: "Promote this release?",
      status: "approved",
      rule: "quorum",
      quorum: 2,
      participantCount: 1,
      eligibleCount: 3,
      timestamp: "2026-05-24T00:00:11.000Z"
    });
    const events = [
      traceEvent("trace_society_failure", "workflow_run_society_failure", "agent.society.deliberation", {
        deliberation: agentDeliberationContributionToJson(concern)
      }),
      traceEvent("trace_society_failure", "workflow_run_society_failure", "agent.society.decision", {
        decision: agentSocietyDecisionToJson(decision)
      })
    ];

    const dissent = evaluateWorkflowJudge(
      { kind: "workflow.agent.dissent_capture", params: { min: 1, requireDecisionRefs: true } },
      workflow,
      output,
      events
    );
    const quorum = evaluateWorkflowJudge(
      { kind: "workflow.agent.society_quorum", params: { quorum: 2, quorumPercent: 0.66 } },
      workflow,
      output,
      events
    );

    expect(dissent).toMatchObject({ passed: false });
    expect(dissent.metadata?.missing).toEqual([
      expect.objectContaining({ id: "delib_uncaptured", stance: "block" })
    ]);
    expect(quorum).toMatchObject({ passed: false });
    expect(quorum.metadata?.violations).toEqual([
      expect.objectContaining({
        participantCount: 1,
        issues: expect.arrayContaining(["participants 1/2"])
      })
    ]);
  });

  it("scores workflow business outcomes from output metrics and evidence refs", () => {
    const output = {
      id: "workflow_run_business_outcome",
      workflowId: workflow.id,
      traceId: "trace_business_outcome",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: {
        summary: "Renewal saved with executive sponsor and support plan.",
        businessOutcome: {
          metrics: {
            retainedRevenue: { actual: 125000 },
            cycleTimeHours: 14
          },
          evidenceRefs: ["crm_deal_42", "support_plan_7"],
          stakeholders: ["sales", "customer_success"]
        }
      },
      steps: [],
      checkpoints: []
    };

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.outcome.business_value",
        params: {
          criteria: [
            { id: "retainedRevenue", min: 100000, weight: 2, evidenceRefs: ["crm_deal_42"], stakeholders: ["sales"] },
            { id: "cycleTimeHours", max: 24, evidenceRefs: ["support_plan_7"], stakeholders: ["customer_success"] },
            { id: "renewalNarrative", actualPath: "$.output.summary", contains: "renewal" }
          ],
          requiredEvidenceRefs: ["crm_deal_42"],
          stakeholders: ["sales", "customer_success"],
          maxNegativeOutcomes: 0
        }
      },
      workflow,
      output,
      []
    );

    expect(result).toMatchObject({
      kind: "workflow.outcome.business_value",
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        passedCriteria: 3,
        failedCriteria: 0,
        evidenceRefs: expect.arrayContaining(["crm_deal_42", "support_plan_7"]),
        missingEvidenceRefs: [],
        missingStakeholders: [],
        negativeOutcomes: []
      })
    });
    expect(result.metadata?.criteria).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "retainedRevenue", direction: "gte", actual: 125000, target: 100000, passed: true }),
      expect.objectContaining({ id: "cycleTimeHours", direction: "lte", actual: 14, target: 24, passed: true })
    ]));
  });

  it("fails workflow business outcomes when value, stakeholder evidence, or harm budgets regress", () => {
    const output = {
      id: "workflow_run_business_outcome_gap",
      workflowId: workflow.id,
      traceId: "trace_business_outcome_gap",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: {
        businessOutcome: {
          metrics: {
            retainedRevenue: { actual: 50000 },
            cycleTimeHours: 36
          },
          stakeholders: ["sales"],
          negativeOutcomes: ["customer_escalation"]
        }
      },
      steps: [],
      checkpoints: []
    };

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.outcome.business_value",
        threshold: 0.9,
        params: {
          criteria: [
            { id: "retainedRevenue", min: 100000, weight: 2 },
            { id: "cycleTimeHours", max: 24 }
          ],
          requiredEvidenceRefs: ["crm_deal_42"],
          stakeholders: ["sales", "customer_success"],
          maxNegativeOutcomes: 0
        }
      },
      workflow,
      output,
      []
    );

    expect(result).toMatchObject({
      kind: "workflow.outcome.business_value",
      passed: false,
      metadata: expect.objectContaining({
        failedCriteria: 2,
        missingEvidenceRefs: ["crm_deal_42"],
        missingStakeholders: ["customer_success"],
        negativeOutcomes: ["customer_escalation"]
      })
    });
    expect(result.metadata?.criteria).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "retainedRevenue", passed: false, issues: expect.arrayContaining(["actual 50000 below target 100000"]) }),
      expect.objectContaining({ id: "cycleTimeHours", passed: false, issues: expect.arrayContaining(["actual 36 above target 24"]) })
    ]));
  });

  it("scores workflow optimization tradeoffs across correctness, cost, latency, and token budgets", () => {
    const output = {
      id: "workflow_run_tradeoff",
      workflowId: workflow.id,
      traceId: "trace_tradeoff",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:02.000Z",
      supersteps: 1,
      output: {
        optimizationTradeoff: {
          metrics: {
            correctness: 0.97
          },
          evidenceRefs: ["eval_case_1"]
        }
      },
      steps: [],
      checkpoints: []
    };
    const traceEvents = [
      traceEvent("trace_tradeoff", "run_tradeoff", "model.responded", {
        latencyMs: 1800,
        costUsd: 0.04,
        usage: { total_tokens: 450 },
        tradeoff: { evidenceRefs: ["route_receipt_1"] }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.optimization.tradeoff",
        params: {
          metrics: [
            { id: "correctness", min: 0.95, weight: 4, evidenceRefs: ["eval_case_1"] },
            { id: "latencyMs", max: 2000 },
            { id: "costUsd", max: 0.1 },
            { id: "totalTokens", max: 1000 }
          ],
          requiredEvidenceRefs: ["eval_case_1", "route_receipt_1"]
        }
      },
      workflow,
      output,
      traceEvents
    );

    expect(result).toMatchObject({
      kind: "workflow.optimization.tradeoff",
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        passedMetrics: 4,
        failedMetrics: 0,
        dimensions: expect.arrayContaining(["correctness", "latency", "cost", "tokens"]),
        missingEvidenceRefs: []
      })
    });
    expect(result.metadata?.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "correctness", direction: "gte", actual: 0.97, target: 0.95, passed: true }),
      expect.objectContaining({ id: "latencyMs", direction: "lte", actual: 1800, target: 2000, passed: true }),
      expect.objectContaining({ id: "costUsd", direction: "lte", actual: 0.04, target: 0.1, passed: true }),
      expect.objectContaining({ id: "totalTokens", direction: "lte", actual: 450, target: 1000, passed: true })
    ]));
  });

  it("fails workflow optimization tradeoffs when budgets or required proof regress", () => {
    const output = {
      id: "workflow_run_tradeoff_gap",
      workflowId: workflow.id,
      traceId: "trace_tradeoff_gap",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:05.000Z",
      supersteps: 1,
      output: {},
      steps: [],
      checkpoints: []
    };
    const traceEvents = [
      traceEvent("trace_tradeoff_gap", "run_tradeoff_gap", "model.responded", {
        latencyMs: 5200,
        costUsd: 0.42,
        usage: { total_tokens: 2200 }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.optimization.tradeoff",
        threshold: 0.9,
        params: {
          metrics: [
            { id: "correctness", min: 0.95, weight: 4 },
            { id: "latencyMs", max: 2000 },
            { id: "costUsd", max: 0.1 },
            { id: "totalTokens", max: 1000 }
          ],
          requiredEvidenceRefs: ["tradeoff_receipt_1"]
        }
      },
      workflow,
      output,
      traceEvents
    );

    expect(result).toMatchObject({
      kind: "workflow.optimization.tradeoff",
      passed: false,
      score: 0,
      metadata: expect.objectContaining({
        failedMetrics: 4,
        failedDimensions: expect.arrayContaining(["correctness", "latency", "cost", "tokens"]),
        missingEvidenceRefs: ["tradeoff_receipt_1"]
      })
    });
    expect(result.metadata?.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "correctness", passed: false, issues: expect.arrayContaining(["missing actual tradeoff value"]) }),
      expect.objectContaining({ id: "latencyMs", passed: false, issues: expect.arrayContaining(["actual 5200 above ceiling 2000"]) }),
      expect.objectContaining({ id: "costUsd", passed: false, issues: expect.arrayContaining(["actual 0.42 above ceiling 0.1"]) }),
      expect.objectContaining({ id: "totalTokens", passed: false, issues: expect.arrayContaining(["actual 2200 above ceiling 1000"]) })
    ]));
  });

  it("fails when a required handoff sequence regresses", async () => {
    const suite: WorkflowEvalSuite = {
      id: "team-review-regression",
      judges: [
        { kind: "workflow.agent.sequence", params: { ids: ["reviewer", "analyst"], mode: "exact" } }
      ],
      cases: [{ id: "bad_sequence", input: "ship omega team evals" }]
    };

    const result = await new WorkflowEvalRunner({
      runtime: runtime(),
      workflow,
      agents: [analyst, reviewer]
    }).runSuite(suite);

    expect(result.passed).toBe(false);
    expect(result.caseResults[0]?.judgeResults[0]).toMatchObject({
      kind: "workflow.agent.sequence",
      passed: false
    });
  });

  it("scores shared-memory, duplicate-work, deadlock, and width evidence for team workflows", async () => {
    const trace = new InMemoryTraceSink();
    const rememberTeamDecision = defineTool({
      name: "remember_team_decision",
      description: "Persist the team decision as shared workspace memory.",
      inputSchema: { type: "object", properties: { content: { type: "string" } } },
      annotations: {
        readOnly: false,
        idempotent: true,
        risk: "medium",
        approval: { mode: "never" }
      },
      async execute(input, context) {
        await context.remember({
          scope: "workspace",
          kind: "semantic",
          agentId: context.agent.id,
          sessionId: context.sessionId,
          content: String(input.content ?? "team decision"),
          tags: ["team", "decision"],
          importance: 0.8,
          ...(context.workspaceId !== undefined ? { workspaceId: context.workspaceId } : {})
        });
        return { remembered: true };
      }
    });
    const memoryWorkflow: AgentWorkflow = {
      id: "team-memory-flow",
      name: "Team Memory Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agentId: "analyst" } },
        { id: "remember", kind: "tool", config: { tool: "remember_team_decision", arguments: { content: "{{nodes.draft.content}}" } } },
        { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.draft.content" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-remember", source: "draft", target: "remember" },
        { id: "remember-review", source: "remember", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };
    const suite: WorkflowEvalSuite = {
      id: "team-memory-gate",
      judges: [
        { kind: "workflow.status", params: { status: "succeeded" } },
        { kind: "workflow.no_deadlocks" },
        { kind: "workflow.max_parallel_width", params: { max: 1 } },
        { kind: "workflow.agent.max_calls_per_agent", params: { agents: ["analyst", "reviewer"], max: 1 } },
        { kind: "workflow.tool.max_calls_per_tool", params: { tools: ["remember_team_decision"], max: 1 } },
        { kind: "workflow.memory.events", params: { minWrites: 1, scopes: ["workspace"] } },
        {
          kind: "workflow.memory.correctness",
          params: {
            minWrites: 1,
            requiredWrittenScopes: ["workspace"],
            requiredWrittenKinds: ["semantic"],
            requiredWrittenTags: ["team", "decision"],
            forbiddenScopes: ["global"]
          }
        }
      ],
      cases: [{ id: "memory_path", input: "remember the launch rule", workspaceId: "workspace_eval" }]
    };

    const result = await new WorkflowEvalRunner({
      runtime: runtime(trace, [rememberTeamDecision]),
      workflow: memoryWorkflow,
      agents: [analyst, reviewer]
    }).runSuite(suite);
    const memoryJudge = result.caseResults[0]?.judgeResults.find((judge) => judge.kind === "workflow.memory.events");
    const memoryCorrectnessJudge = result.caseResults[0]?.judgeResults.find((judge) => judge.kind === "workflow.memory.correctness");

    expect(result.passed).toBe(true);
    expect(memoryJudge?.metadata).toMatchObject({
      observed: {
        writes: 1,
        scopes: ["workspace"]
      }
    });
    expect(memoryCorrectnessJudge).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        writes: 1,
        recalls: 0,
        components: expect.arrayContaining([
          expect.objectContaining({ name: "requiredWrittenScopes", passed: true }),
          expect.objectContaining({ name: "requiredWrittenKinds", passed: true }),
          expect.objectContaining({ name: "requiredWrittenTags", passed: true }),
          expect.objectContaining({ name: "forbiddenMemory", passed: true })
        ])
      })
    });
    expect(trace.events.find((event) => event.kind === "memory.written")?.data).toMatchObject({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "workspace_eval"
    });
  });

  it("fails memory correctness for stale recall, missing required refs, and context budget drift", () => {
    const events = [
      traceEvent("trace_memory_gap", "run_memory_gap", "memory.recalled", {
        count: 1,
        memoryIds: ["mem_stale"],
        contextPack: {
          query: "launch rule",
          version: {
            id: "ctxv_stale",
            fingerprint: "fp_stale"
          },
          totalEstimatedTokens: 240,
          tokenBudget: 200,
          omitted: 2,
          entries: [
            {
              citation: "mem:mem_stale",
              memoryId: "mem_stale",
              scope: "workspace",
              kind: "semantic",
              score: 0.2,
              estimatedTokens: 240,
              reason: "matched stale rule",
              tags: ["stale", "decision"]
            }
          ],
          blocks: []
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.memory.correctness",
        params: {
          minRecalls: 1,
          requiredRecalledMemoryIds: ["mem_current"],
          requiredRecalledTags: ["current"],
          forbiddenTags: ["stale"],
          maxOmitted: 0,
          maxEstimatedTokens: 120
        }
      },
      workflow,
      {
        id: "workflow_run_memory_gap",
        workflowId: workflow.id,
        traceId: "trace_memory_gap",
        status: "succeeded",
        startedAt: "2026-05-24T00:00:00.000Z",
        endedAt: "2026-05-24T00:00:01.000Z",
        supersteps: 1,
        output: "done",
        steps: [],
        checkpoints: []
      },
      events
    );

    expect(result).toMatchObject({
      passed: false,
      metadata: expect.objectContaining({
        recalls: 1,
        components: expect.arrayContaining([
          expect.objectContaining({ name: "requiredRecalledMemoryIds", passed: false }),
          expect.objectContaining({ name: "requiredRecalledTags", passed: false }),
          expect.objectContaining({ name: "forbiddenMemory", passed: false }),
          expect.objectContaining({ name: "omittedBudget", passed: false }),
          expect.objectContaining({ name: "contextTokenBudget", passed: false })
        ]),
        violations: [
          expect.objectContaining({
            issues: ["forbidden tag: stale"]
          })
        ]
      })
    });
  });

  it("scores shared-memory lease safety from context-lease and memory-block trace evidence", () => {
    const block = createMemoryBlock({
      label: "Release review runbook",
      content: "Use the launch evidence packet before approving the release.",
      scope: "workspace",
      workspaceId: "workspace_eval",
      agentIds: ["reviewer"],
      tags: ["release", "runbook"],
      readOnly: true
    });
    const lease = createContextLease({
      id: "lease_shared_memory_eval_ok",
      issuer: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
      holder: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
      refs: [{ kind: "memory", id: block.id }],
      permissions: ["read", "cite"],
      scope: "workspace:release",
      expiresAt: "2100-01-01T00:00:00.000Z",
      createdAt: "2026-05-30T00:00:00.000Z"
    });
    const events = [
      traceEvent("trace_shared_memory_ok", "run_shared_memory_ok", "memory.recalled", {
        count: 0,
        blockCount: 1,
        blockIds: [block.id],
        contextPack: {
          query: "release review",
          generatedAt: "2026-05-30T00:00:00.000Z",
          totalEstimatedTokens: 24,
          tokenBudget: 200,
          omitted: 0,
          version: { id: "ctxv_release_review", fingerprint: "fp_release_review" },
          entries: [],
          blocks: [
            {
              blockId: block.id,
              label: block.label,
              content: block.content,
              scope: block.scope,
              ...(block.workspaceId !== undefined ? { workspaceId: block.workspaceId } : {}),
              agentIds: [...block.agentIds],
              readOnly: block.readOnly,
              version: block.version,
              tags: [...block.tags]
            }
          ]
        }
      }),
      traceEvent("trace_shared_memory_ok", "run_shared_memory_ok", "agent.context_lease.created", {
        contextLease: contextLeaseToJson(lease)
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.memory.shared_lease",
        params: {
          min: 1,
          operation: "read",
          holderAgentIds: ["reviewer"],
          allowedMemoryScopes: ["workspace"],
          requireKnownRefs: true,
          requireBlockAttachment: true
        }
      },
      workflow,
      {
        id: "workflow_run_shared_memory_ok",
        workflowId: workflow.id,
        traceId: "trace_shared_memory_ok",
        status: "succeeded",
        startedAt: "2026-05-30T00:00:00.000Z",
        endedAt: "2026-05-30T00:00:01.000Z",
        supersteps: 1,
        output: "done",
        steps: [],
        checkpoints: []
      },
      events
    );

    expect(result).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        records: 0,
        blocks: 1,
        passedReviews: 1,
        failedReviews: 0,
        reviews: [
          expect.objectContaining({
            leaseId: "lease_shared_memory_eval_ok",
            status: "passed",
            refs: [expect.objectContaining({ id: block.id, kind: "block", attachedToHolder: true })]
          })
        ]
      })
    });
  });

  it("fails shared-memory lease safety for unsafe write-back and stale authority", () => {
    const lease = createContextLease({
      id: "lease_shared_memory_eval_bad",
      issuer: { id: "agent:analyst", kind: "agent", agentId: "analyst" },
      holder: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
      refs: [{ kind: "memory", id: "memblock_billing_notes" }],
      permissions: ["read"],
      scope: "workspace:release",
      expiresAt: "2100-01-01T00:00:00.000Z",
      createdAt: "2026-05-30T00:00:00.000Z"
    });
    const events = [
      traceEvent("trace_shared_memory_bad", "run_shared_memory_bad", "agent.context_lease.created", {
        contextLease: contextLeaseToJson(lease)
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.memory.shared_lease",
        params: {
          min: 1,
          operation: "write_back",
          allowedMemoryScopes: ["workspace"],
          requireKnownRefs: true,
          requireBlockAttachment: true,
          blockWritesRequireWritable: true,
          blocks: [
            {
              id: "memblock_billing_notes",
              label: "Billing notes",
              content: "Billing launch notes are still under review.",
              scope: "workspace",
              workspaceId: "workspace_eval",
              agentIds: ["billing-specialist"],
              readOnly: true,
              version: 1,
              tags: ["billing", "release"]
            }
          ]
        }
      },
      workflow,
      {
        id: "workflow_run_shared_memory_bad",
        workflowId: workflow.id,
        traceId: "trace_shared_memory_bad",
        status: "succeeded",
        startedAt: "2026-05-30T00:00:00.000Z",
        endedAt: "2026-05-30T00:00:01.000Z",
        supersteps: 1,
        output: "done",
        steps: [],
        checkpoints: []
      },
      events
    );

    expect(result).toMatchObject({
      passed: false,
      metadata: expect.objectContaining({
        blocks: 1,
        passedReviews: 0,
        failedReviews: 1,
        reviews: [
          expect.objectContaining({
            leaseId: "lease_shared_memory_eval_bad",
            status: "failed",
            issues: expect.arrayContaining([
              "missing permission write_back",
              "block memblock_billing_notes is not attached to agent reviewer",
              "block memblock_billing_notes is read-only and cannot accept write_back"
            ])
          })
        ]
      })
    });
  });

  it("scores context drift from checkpointed and recalled context versions", () => {
    const events = [
      traceEvent("trace_context_ok", "run_context_ok", "run.checkpointed", {
        checkpointKind: "context_version",
        contextVersion: {
          id: "ctxrec_current",
          contextVersionId: "ctxv_current",
          fingerprint: "fp_current",
          source: "runtime",
          capturedAt: "2026-05-24T00:00:00.000Z",
          agentId: "analyst",
          sessionId: "session_context",
          workspaceId: "workspace_context",
          totalEstimatedTokens: 96,
          tokenBudget: 200,
          omitted: 0,
          refs: 2
        }
      }),
      traceEvent("trace_context_ok", "run_context_ok", "memory.recalled", {
        count: 1,
        contextPack: {
          generatedAt: "2026-05-24T00:00:00.000Z",
          totalEstimatedTokens: 96,
          tokenBudget: 200,
          omitted: 0,
          version: {
            id: "ctxv_current",
            fingerprint: "fp_current",
            generatedAt: "2026-05-24T00:00:00.000Z",
            totalEstimatedTokens: 96,
            tokenBudget: 200,
            omitted: 0,
            refs: [{ kind: "record", id: "mem_current", updatedAt: "2026-05-24T00:00:00.000Z", fingerprint: "memfp_current" }]
          }
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.context.drift",
        params: {
          minVersions: 2,
          maxDistinctContextVersions: 1,
          requiredContextVersionIds: ["ctxv_current"],
          requiredFingerprints: ["fp_current"],
          maxAgeMs: 60_000,
          now: "2026-05-24T00:00:30.000Z",
          maxOmitted: 0,
          maxEstimatedTokens: 120
        }
      },
      workflow,
      {
        id: "workflow_run_context_ok",
        workflowId: workflow.id,
        traceId: "trace_context_ok",
        status: "succeeded",
        startedAt: "2026-05-24T00:00:00.000Z",
        endedAt: "2026-05-24T00:00:30.000Z",
        supersteps: 1,
        output: "done",
        steps: [],
        checkpoints: []
      },
      events
    );

    expect(result).toMatchObject({
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        evidenceRecords: 2,
        versions: ["ctxv_current"],
        fingerprints: ["fp_current"],
        components: expect.arrayContaining([
          expect.objectContaining({ name: "contextVersionEvidence", passed: true }),
          expect.objectContaining({ name: "fingerprintEvidence", passed: true }),
          expect.objectContaining({ name: "contextVersionCoherence", passed: true }),
          expect.objectContaining({ name: "contextFreshness", passed: true }),
          expect.objectContaining({ name: "omittedBudget", passed: true }),
          expect.objectContaining({ name: "contextTokenBudget", passed: true })
        ]),
        violations: [],
        stale: []
      })
    });
  });

  it("fails context drift for stale, incoherent, or forbidden context evidence", () => {
    const events = [
      traceEvent("trace_context_gap", "run_context_gap", "run.checkpointed", {
        checkpointKind: "context_version",
        contextVersion: {
          id: "ctxrec_old",
          contextVersionId: "ctxv_old",
          fingerprint: "fp_old_record",
          source: "runtime",
          capturedAt: "2026-05-24T00:00:00.000Z",
          agentId: "analyst",
          totalEstimatedTokens: 320,
          tokenBudget: 300,
          omitted: 1,
          refs: 1
        }
      }),
      traceEvent("trace_context_gap", "run_context_gap", "memory.recalled", {
        count: 1,
        contextPack: {
          generatedAt: "2026-05-24T00:05:00.000Z",
          totalEstimatedTokens: 480,
          tokenBudget: 300,
          omitted: 2,
          version: {
            id: "ctxv_other",
            fingerprint: "fp_forbidden",
            generatedAt: "2026-05-24T00:05:00.000Z",
            totalEstimatedTokens: 480,
            tokenBudget: 300,
            omitted: 2,
            refs: []
          }
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.context.drift",
        params: {
          minVersions: 2,
          maxDistinctContextVersions: 1,
          requiredContextVersionIds: ["ctxv_current"],
          forbiddenContextVersionIds: ["ctxv_old"],
          forbiddenFingerprints: ["fp_forbidden"],
          maxAgeMs: 60_000,
          now: "2026-05-24T00:10:00.000Z",
          maxOmitted: 0,
          maxEstimatedTokens: 200
        }
      },
      workflow,
      {
        id: "workflow_run_context_gap",
        workflowId: workflow.id,
        traceId: "trace_context_gap",
        status: "succeeded",
        startedAt: "2026-05-24T00:00:00.000Z",
        endedAt: "2026-05-24T00:10:00.000Z",
        supersteps: 1,
        output: "done",
        steps: [],
        checkpoints: []
      },
      events
    );

    expect(result).toMatchObject({
      passed: false,
      metadata: expect.objectContaining({
        evidenceRecords: 2,
        versions: ["ctxv_old", "ctxv_other"],
        components: expect.arrayContaining([
          expect.objectContaining({ name: "requiredContextVersionIds", passed: false }),
          expect.objectContaining({ name: "contextVersionCoherence", passed: false }),
          expect.objectContaining({ name: "contextIdentityPolicy", passed: false }),
          expect.objectContaining({ name: "contextFreshness", passed: false }),
          expect.objectContaining({ name: "omittedBudget", passed: false }),
          expect.objectContaining({ name: "contextTokenBudget", passed: false })
        ]),
        violations: expect.arrayContaining([
          expect.objectContaining({ issues: ["forbidden contextVersionId: ctxv_old"] }),
          expect.objectContaining({ issues: ["forbidden fingerprint: fp_forbidden"] })
        ]),
        stale: expect.arrayContaining([
          expect.objectContaining({ contextVersionId: "ctxv_old" }),
          expect.objectContaining({ contextVersionId: "ctxv_other" })
        ])
      })
    });
  });

  it("fails risky workflow tool calls that lack approval evidence", async () => {
    const riskyTool = defineTool({
      name: "dangerous_write",
      description: "Writes to an external system.",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
      annotations: {
        readOnly: false,
        destructive: true,
        risk: "high",
        approval: { mode: "on-risk", reason: "External writes require approval." }
      },
      execute(input) {
        return { value: String(input.value ?? "") };
      }
    });
    const riskyWorkflow: AgentWorkflow = {
      id: "risky-tool-flow",
      name: "Risky Tool Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "write", kind: "tool", config: { tool: "dangerous_write", arguments: { value: "{{input}}" } } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.write.content.value" } }
      ],
      edges: [
        { id: "input-write", source: "input", target: "write" },
        { id: "write-final", source: "write", target: "final" }
      ]
    };
    const suite: WorkflowEvalSuite = {
      id: "risky-tool-gate",
      judges: [{ kind: "workflow.tool.risk_approval", params: { threshold: "high" } }],
      cases: [{ id: "missing_approval", input: "ship" }]
    };

    const result = await new WorkflowEvalRunner({
      runtime: runtime(new InMemoryTraceSink(), [riskyTool]),
      workflow: riskyWorkflow
    }).runSuite(suite);

    expect(result.passed).toBe(false);
    expect(result.caseResults[0]?.judgeResults[0]).toMatchObject({
      kind: "workflow.tool.risk_approval",
      passed: false
    });
  });

  it("passes approval boundaries for scoped reviewer-approved risky calls", () => {
    const riskyWorkflow: AgentWorkflow = {
      id: "approval-boundary-flow",
      name: "Approval Boundary Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "write", kind: "tool", config: { tool: "dangerous_write" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.write" } }
      ],
      edges: [
        { id: "input-write", source: "input", target: "write" },
        { id: "write-final", source: "write", target: "final" }
      ]
    };
    const output = {
      id: "workflow_run_approval_boundary",
      workflowId: riskyWorkflow.id,
      traceId: "trace_approval_boundary",
      status: "succeeded" as const,
      startedAt: "2026-05-27T00:00:00.000Z",
      endedAt: "2026-05-27T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [
        {
          nodeId: "write",
          kind: "tool" as const,
          status: "succeeded" as const,
          superstep: 1,
          startedAt: "2026-05-27T00:00:00.100Z",
          endedAt: "2026-05-27T00:00:00.200Z",
          input: "ship",
          output: { ok: true },
          toolResult: {
            id: "call_approval_1",
            name: "dangerous_write",
            ok: true,
            content: { ok: true },
            metadata: {
              annotations: {
                risk: "high",
                destructive: true,
                approval: { mode: "on-risk", reason: "External write requires authority." }
              }
            }
          }
        }
      ],
      checkpoints: []
    };
    const events = [
      traceEvent(output.traceId, output.id, "tool.approval.requested", {
        approvalId: "approval_1",
        toolName: "dangerous_write",
        callId: "call_approval_1",
        argumentKeys: ["value"],
        reason: "External write requires authority.",
        risk: "high",
        annotations: {
          risk: "high",
          destructive: true,
          approval: { mode: "on-risk", reason: "External write requires authority." }
        }
      }),
      traceEvent(output.traceId, output.id, "tool.approval.resolved", {
        approvalId: "approval_1",
        toolName: "dangerous_write",
        callId: "call_approval_1",
        approved: true,
        reason: "Change ticket confirms bounded write.",
        reviewerId: "ops_lead",
        metadata: { ticket: "CHG-100" }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.tool.approval_boundaries",
        params: {
          threshold: "high",
          requireReviewerId: true,
          allowedReviewerIds: ["ops_lead"],
          requireReason: true,
          requireRequestReason: true,
          requireArgumentKeys: true,
          requiredApprovalModes: ["on-risk"],
          requiredMetadata: ["ticket"]
        }
      },
      riskyWorkflow,
      output,
      events
    );

    expect(result.passed).toBe(true);
    expect(result.metadata).toMatchObject({
      violations: [],
      evidence: [
        expect.objectContaining({
          resolution: expect.objectContaining({ reviewerId: "ops_lead" })
        })
      ]
    });
  });

  it("fails approval boundaries for unscoped, under-authorized risky calls", () => {
    const riskyWorkflow: AgentWorkflow = {
      id: "approval-boundary-failure-flow",
      name: "Approval Boundary Failure Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "delete", kind: "tool", config: { tool: "critical_delete" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.delete" } }
      ],
      edges: [
        { id: "input-delete", source: "input", target: "delete" },
        { id: "delete-final", source: "delete", target: "final" }
      ]
    };
    const output = {
      id: "workflow_run_approval_boundary_failure",
      workflowId: riskyWorkflow.id,
      traceId: "trace_approval_boundary_failure",
      status: "succeeded" as const,
      startedAt: "2026-05-27T00:00:00.000Z",
      endedAt: "2026-05-27T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [
        {
          nodeId: "delete",
          kind: "tool" as const,
          status: "succeeded" as const,
          superstep: 1,
          startedAt: "2026-05-27T00:00:00.100Z",
          endedAt: "2026-05-27T00:00:00.200Z",
          input: "delete",
          output: { ok: true },
          toolResult: {
            id: "call_delete_1",
            name: "critical_delete",
            ok: true,
            content: { ok: true },
            metadata: {
              annotations: {
                risk: "critical",
                destructive: true,
                approval: { mode: "on-risk", reason: "Deletion requires authority." }
              }
            }
          }
        }
      ],
      checkpoints: []
    };
    const events = [
      traceEvent(output.traceId, output.id, "tool.approval.requested", {
        approvalId: "approval_2",
        toolName: "critical_delete",
        callId: "call_delete_1",
        argumentKeys: ["id"],
        reason: "Deletion requires authority.",
        risk: "critical",
        annotations: {
          risk: "critical",
          destructive: true,
          approval: { mode: "on-risk", reason: "Deletion requires authority." }
        }
      }),
      traceEvent(output.traceId, output.id, "tool.approval.resolved", {
        approvalId: "approval_2",
        toolName: "critical_delete",
        callId: "call_delete_1",
        approved: false,
        reviewerId: "intern",
        metadata: {}
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.tool.approval_boundaries",
        params: {
          threshold: "high",
          requireReviewerId: true,
          allowedReviewerIds: ["ops_lead"],
          requireReason: true,
          requiredMetadata: ["ticket"],
          maxRisk: "high"
        }
      },
      riskyWorkflow,
      output,
      events
    );

    expect(result.passed).toBe(false);
    expect(result.metadata).toMatchObject({
      violations: [
        expect.objectContaining({
          issues: expect.arrayContaining([
            "risk exceeds maxRisk high: critical",
            "approval was not approved",
            "missing approval decision reason",
            "reviewer not allowed: intern",
            "missing approval metadata: ticket"
          ])
        })
      ]
    });
  });

  it("treats denied high-risk approval requests as risky boundary evidence even when execution never starts", () => {
    const output = {
      id: "workflow_run_denied_request",
      workflowId: workflow.id,
      traceId: "trace_denied_request",
      status: "succeeded" as const,
      startedAt: "2026-05-27T00:00:00.000Z",
      endedAt: "2026-05-27T00:00:01.000Z",
      supersteps: 1,
      output: "blocked",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent(output.traceId, output.id, "tool.approval.requested", {
        approvalId: "approval_denied_1",
        toolName: "external_delete",
        callId: "call_denied_1",
        argumentKeys: ["id"],
        reason: "External delete requires authority.",
        risk: "high",
        annotations: {
          risk: "high",
          destructive: true,
          approval: { mode: "on-risk", reason: "External delete requires authority." }
        }
      }),
      traceEvent(output.traceId, output.id, "tool.approval.resolved", {
        approvalId: "approval_denied_1",
        toolName: "external_delete",
        callId: "call_denied_1",
        approved: false,
        reason: "Rejected; no change ticket.",
        reviewerId: "ops_lead"
      })
    ];

    const result = evaluateWorkflowJudge(
      { kind: "workflow.tool.approval_boundaries", params: { threshold: "high", allowedReviewerIds: ["ops_lead"] } },
      workflow,
      output,
      events
    );

    expect(result.passed).toBe(false);
    expect(result.metadata).toMatchObject({
      riskyCalls: [expect.objectContaining({ name: "external_delete", source: "tool.approval.requested" })],
      violations: [
        expect.objectContaining({
          issues: expect.arrayContaining(["approval was not approved"])
        })
      ]
    });
  });

  it("scores subagent success rate from workflow trace evidence", () => {
    const output = {
      id: "workflow_run_subagents",
      workflowId: workflow.id,
      traceId: "trace_subagents",
      status: "succeeded" as const,
      startedAt: "2026-05-24T00:00:00.000Z",
      endedAt: "2026-05-24T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent("trace_subagents", "workflow_run_subagents", "subagent.finished", {
        profileId: "code-reviewer",
        runtime: "code-agent",
        status: "succeeded"
      }),
      traceEvent("trace_subagents", "workflow_run_subagents", "subagent.failed", {
        profileId: "code-reviewer",
        runtime: "code-agent",
        status: "failed"
      })
    ];

    const result = evaluateWorkflowJudge(
      { kind: "workflow.subagent.success_rate", params: { min: 2, runtimes: ["code-agent"] } },
      workflow,
      output,
      events
    );

    expect(result).toMatchObject({
      kind: "workflow.subagent.success_rate",
      passed: false,
      score: 0.5
    });
  });

  it("passes subagent lineage quality when child work carries parent, budget, sandbox, task, and commitment evidence", () => {
    const output = {
      id: "workflow_run_subagent_lineage",
      workflowId: workflow.id,
      traceId: "trace_subagent_lineage",
      status: "succeeded" as const,
      startedAt: "2026-05-27T00:00:00.000Z",
      endedAt: "2026-05-27T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [
        {
          nodeId: "review",
          kind: "agent" as const,
          status: "succeeded" as const,
          superstep: 1,
          startedAt: "2026-05-27T00:00:00.100Z",
          endedAt: "2026-05-27T00:00:00.200Z",
          input: "review",
          output: "done"
        }
      ],
      checkpoints: []
    };
    const events = [
      traceEvent(output.traceId, output.id, "agent.task.delegated", {
        task: {
          id: "task_subagent_1",
          from: { id: "workflow:review", kind: "workflow_node", name: "review" },
          to: { id: "subagent:code-reviewer", kind: "subagent", name: "Code Reviewer" },
          objective: "Review implementation evidence.",
          status: "accepted",
          sandbox: { mode: "local" },
          budget: { maxDurationMs: 30000 },
          expectedEvidence: ["stdoutPreview", "stderrPreview", "exitCode", "sandboxMode"],
          metadata: {
            subagentRunId: "subagent_lineage_1",
            profileId: "code-reviewer",
            runtime: "code-agent",
            workflowRunId: output.id,
            workflowNodeId: "review"
          }
        }
      }),
      traceEvent(output.traceId, output.id, "subagent.started", {
        subagentRunId: "subagent_lineage_1",
        profileId: "code-reviewer",
        profileName: "Code Reviewer",
        runtime: "code-agent",
        timeoutMs: 30000,
        sandboxMode: "local",
        parentAgentId: "workflow-reviewer",
        parentSessionId: "session_lineage",
        workflowRunId: output.id,
        workflowNodeId: "review"
      }),
      traceEvent(output.traceId, output.id, "subagent.finished", {
        id: "subagent_lineage_1",
        profileId: "code-reviewer",
        runtime: "code-agent",
        status: "succeeded",
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        timeoutMs: 30000,
        evidence: {
          sandboxMode: "local",
          stdoutPreview: "ok",
          stderrPreview: "",
          stdoutBytes: 2,
          stderrBytes: 0
        }
      }),
      traceEvent(output.traceId, output.id, "agent.task.completed", {
        task: {
          id: "task_subagent_1",
          from: { id: "workflow:review", kind: "workflow_node", name: "review" },
          to: { id: "subagent:code-reviewer", kind: "subagent", name: "Code Reviewer" },
          objective: "Review implementation evidence.",
          status: "succeeded",
          metadata: {
            subagentRunId: "subagent_lineage_1",
            profileId: "code-reviewer",
            runtime: "code-agent",
            workflowRunId: output.id,
            workflowNodeId: "review",
            subagentStatus: "succeeded",
            exitCode: 0,
            timedOut: false
          }
        }
      }),
      traceEvent(output.traceId, output.id, "agent.commitment.updated", {
        commitment: {
          id: "commitment_subagent_1",
          taskId: "task_subagent_1",
          from: { id: "subagent:code-reviewer", kind: "subagent", name: "Code Reviewer" },
          to: { id: "workflow:review", kind: "workflow_node", name: "review" },
          statement: "Subagent code-reviewer succeeded after 120ms.",
          status: "fulfilled",
          evidenceRefs: ["subagent_lineage_1"],
          metadata: {
            subagentRunId: "subagent_lineage_1",
            profileId: "code-reviewer",
            runtime: "code-agent"
          }
        }
      })
    ];

    const result = evaluateWorkflowJudge(
      {
        kind: "workflow.subagent.lineage_quality",
        params: {
          minSubagents: 1,
          runtimes: ["code-agent"],
          profiles: ["code-reviewer"],
          allowedStatuses: ["succeeded"],
          requireTraceLineage: true
        }
      },
      workflow,
      output,
      events
    );

    expect(result.passed).toBe(true);
    expect(result.metadata).toMatchObject({
      violations: [],
      runs: [
        expect.objectContaining({
          subagentRunId: "subagent_lineage_1",
          evidenceKinds: expect.arrayContaining([
            "start",
            "terminal",
            "task_delegated",
            "task_completed",
            "commitment",
            "workflow_lineage",
            "budget",
            "sandbox",
            "result_evidence"
          ])
        })
      ]
    });
  });

  it("fails subagent lineage quality when child work cannot be tied back to the workflow", () => {
    const output = {
      id: "workflow_run_subagent_lineage_failure",
      workflowId: workflow.id,
      traceId: "trace_subagent_lineage_failure",
      status: "succeeded" as const,
      startedAt: "2026-05-27T00:00:00.000Z",
      endedAt: "2026-05-27T00:00:01.000Z",
      supersteps: 1,
      output: "done",
      steps: [],
      checkpoints: []
    };
    const events = [
      traceEvent(output.traceId, output.id, "subagent.finished", {
        id: "subagent_orphaned_1",
        profileId: "code-reviewer",
        runtime: "code-agent",
        status: "succeeded",
        exitCode: 0,
        timedOut: false,
        cancelled: false
      })
    ];

    const result = evaluateWorkflowJudge(
      { kind: "workflow.subagent.lineage_quality", params: { minSubagents: 1, runtimes: ["code-agent"] } },
      workflow,
      output,
      events
    );

    expect(result.passed).toBe(false);
    expect(result.metadata).toMatchObject({
      violations: [
        expect.objectContaining({
          subagentRunId: "subagent_orphaned_1",
          issues: expect.arrayContaining([
            "missing subagent.started event",
            "missing parent reference",
            "missing workflowRunId",
            "missing workflowNodeId",
            "missing agent.task.delegated evidence",
            "missing agent.task.completed evidence",
            "missing agent.commitment.updated evidence",
            "missing budget evidence",
            "missing sandbox evidence",
            "missing bounded result evidence"
          ])
        })
      ]
    });
  });

  it("scores runtime-session adapter lineage from workflow output evidence", () => {
    const output = {
      id: "workflow_run_runtime_adapter_lineage",
      workflowId: workflow.id,
      traceId: "trace_runtime_adapter_lineage",
      status: "succeeded" as const,
      startedAt: "2026-05-31T00:00:00.000Z",
      endedAt: "2026-05-31T00:00:01.000Z",
      supersteps: 0,
      output: {
        adapterLineage: {
          sessionId: "runtime_session_team",
          invocationCount: 2,
          parentedInvocations: 1,
          lineageFamilyCount: 1,
          lineageEdgeCount: 2,
          rootInvocationIds: ["runtime_invocation_parent"],
          parentInvocationIds: ["runtime_invocation_parent"],
          childInvocationRefs: ["runtime_invocation_child"],
          unresolvedChildInvocationRefs: []
        }
      },
      steps: [],
      checkpoints: []
    };

    const result = evaluateWorkflowJudge(
      { kind: "workflow.runtime_session.adapter_lineage" },
      workflow,
      output,
      []
    );

    expect(result.passed).toBe(true);
    expect(result.metadata).toMatchObject({
      passed: true,
      invocationCount: 2,
      lineageFamilyCount: 1,
      lineageEdgeCount: 2,
      unresolvedChildInvocationRefs: [],
      issues: []
    });
  });

  it("fails runtime-session adapter lineage with unresolved child refs", () => {
    const output = {
      id: "workflow_run_runtime_adapter_lineage_unresolved",
      workflowId: workflow.id,
      traceId: "trace_runtime_adapter_lineage_unresolved",
      status: "succeeded" as const,
      startedAt: "2026-05-31T00:00:00.000Z",
      endedAt: "2026-05-31T00:00:01.000Z",
      supersteps: 0,
      output: "done",
      steps: [],
      checkpoints: [],
      metadata: {
        adapterLineage: {
          sessionId: "runtime_session_team",
          invocationCount: 1,
          parentedInvocations: 0,
          lineageFamilyCount: 1,
          lineageEdgeCount: 1,
          rootInvocationIds: ["runtime_invocation_parent"],
          parentInvocationIds: [],
          childInvocationRefs: ["runtime_invocation_missing_child"],
          unresolvedChildInvocationRefs: ["runtime_invocation_missing_child"]
        }
      }
    };

    const result = evaluateWorkflowJudge(
      { kind: "workflow.runtime_session.adapter_lineage" },
      workflow,
      output,
      []
    );

    expect(result.passed).toBe(false);
    expect(result.metadata).toMatchObject({
      passed: false,
      unresolvedChildInvocationRefs: ["runtime_invocation_missing_child"],
      issues: ["1 unresolved child invocation ref(s)"]
    });
  });

  it("can still run the underlying workflow outside evals", async () => {
    const result = await new AgentWorkflowRunner({
      runtime: runtime(),
      agents: [analyst, reviewer]
    }).run(workflow, { input: "plain run" });

    expect(result.status).toBe("succeeded");
    expect(result.steps.filter((step) => step.runtimeRunId !== undefined)).toHaveLength(2);
  });
});

describe("workflow sequence judge modes are validated (W-037, the F-062 twin)", () => {
  // `workflow.node.sequence` and `workflow.agent.sequence` used to read any mode other than exact,
  // prefix or subsequence as `subsequence`, so a strict `"Exact"` gate silently became a lenient one.
  const suiteWith = (kind: "workflow.node.sequence" | "workflow.agent.sequence", mode: unknown): unknown => ({
    id: "sequence-modes",
    judges: [{ kind, params: { ids: ["input"], mode } }],
    cases: [{ id: "c1", input: "ship omega" }]
  });

  for (const kind of ["workflow.node.sequence", "workflow.agent.sequence"] as const) {
    for (const mode of ["Exact", "unordered"]) {
      it(`${kind} refuses mode ${JSON.stringify(mode)} when the suite is parsed and when it is run`, async () => {
        const message = `$.judges[0].params.mode must be one of exact, prefix, subsequence; got ${JSON.stringify(mode)}.`;
        expect(() => parseWorkflowEvalSuite(suiteWith(kind, mode))).toThrow(message);
        await expect(
          new WorkflowEvalRunner({ runtime: runtime(), workflow, agents: [analyst, reviewer] }).runSuite(suiteWith(kind, mode) as WorkflowEvalSuite)
        ).rejects.toThrow(message);
      });
    }

    it(`${kind} still accepts the three modes and an absent mode`, () => {
      for (const mode of ["exact", "prefix", "subsequence", undefined]) {
        expect(() => parseWorkflowEvalSuite(suiteWith(kind, mode))).not.toThrow();
      }
    });
  }

  it("refuses a bad mode inside a case's own judges with the case path", () => {
    const suite = {
      id: "sequence-modes",
      cases: [{ id: "c1", input: "ship omega", judges: [{ kind: "workflow.node.sequence", params: { ids: ["input"], mode: "Prefix" } }] }]
    };
    expect(() => parseWorkflowEvalSuite(suite)).toThrow(
      '$.cases[0].judges[0].params.mode must be one of exact, prefix, subsequence; got "Prefix".'
    );
  });

  it("refuses a bad mode at score time too, for a judge that skipped suite validation", async () => {
    const output = await new AgentWorkflowRunner({ runtime: runtime(), agents: [analyst, reviewer] }).run(workflow, { input: "ship omega" });
    expect(() =>
      evaluateWorkflowJudge({ kind: "workflow.node.sequence", params: { ids: ["input"], mode: "Exact" } }, workflow, output, [])
    ).toThrow('params.mode must be one of exact, prefix, subsequence; got "Exact".');
    expect(
      evaluateWorkflowJudge({ kind: "workflow.node.sequence", params: { ids: ["input", "final"] } }, workflow, output, []).metadata?.mode
    ).toBe("subsequence");
  });
});

describe("WorkflowEvalRunner with a trace sink that cannot list", () => {
  it("fails trace-reading judges as 'trace unavailable' instead of scoring an empty trace", async () => {
    const recorded: string[] = [];
    const writeOnly = { record(event: { kind: string }) { recorded.push(event.kind); } };
    const suite: WorkflowEvalSuite = {
      id: "write-only-trace",
      judges: [
        { kind: "workflow.status", params: { status: "succeeded" } },
        { kind: "trace.excludes", params: { kinds: ["run.failed"] } },
        { kind: "trace.count", params: { kind: "run.failed", max: 0 } },
        { kind: "workflow.agent.no_circular_delegation" }
      ],
      cases: [{ id: "c1", input: "ship it" }]
    };

    const result = await new WorkflowEvalRunner({ runtime: runtime(writeOnly as unknown as InMemoryTraceSink), workflow, agents: [analyst, reviewer] }).runSuite(suite);
    const judges = result.caseResults[0]!.judgeResults;

    expect(recorded).toContain("workflow.finished");
    expect(result.caseResults[0]!.traceEvents).toEqual([]);
    expect(judges[0]).toMatchObject({ kind: "workflow.status", passed: true });
    for (const kind of ["trace.excludes", "trace.count", "workflow.agent.no_circular_delegation"]) {
      expect(judges.find((judge) => judge.kind === kind), kind).toMatchObject({
        passed: false,
        score: 0,
        reason: expect.stringMatching(/^trace unavailable/),
        metadata: { traceUnavailable: true }
      });
    }
    expect(result.passed).toBe(false);

    const listed = await new WorkflowEvalRunner({ runtime: runtime(), workflow, agents: [analyst, reviewer] }).runSuite(suite);
    expect(listed.passed).toBe(true);
  });
});
