import { describe, expect, it } from "vitest";
import {
  createOmegaNativeRuntimeSessionRecord,
  createOmegaRuntimeAdapterInvocationRecord,
  createRuntimeSessionCommunicationEvalProofReceipt,
  defaultRuntimeSessionCommunicationProfile,
  evaluateRuntimeSessionCommunication,
  runtimeSessionCommunicationEvalToJson,
  summarizeRuntimeSessionCommunicationEval,
  type JsonObject,
  type TraceEvent,
  type TraceEventKind
} from "./index.js";

describe("runtime session communication evals", () => {
  it("turns native protocol trace events into an eval-shaped communication result", () => {
    const traceEvents = teamTraceEvents();
    const result = evaluateRuntimeSessionCommunication({
      sessionId: "runtime_session_team",
      traceEvents,
      communicationProfile: {
        id: "runtime-team-profile",
        minMessages: 1,
        minContextLeases: 1,
        minCommitments: 1,
        minCommunicationEvents: 2,
        minTopologyPeers: 2,
        minTopologyEdges: 1
      }
    });

    expect(result).toMatchObject({
      protocol: "omega-runtime-session-communication-eval/v0",
      sessionId: "runtime_session_team",
      passed: true,
      profile: { id: "runtime-team-profile" },
      review: { status: "ready" }
    });
    expect(result.workflowEvalResult.caseResults[0]?.judgeResults.map((judge) => judge.kind)).toEqual(expect.arrayContaining([
      "workflow.agent.messages",
      "workflow.agent.context_leases",
      "workflow.agent.commitments",
      "workflow.agent.communication_efficiency",
      "workflow.agent.communication_topology"
    ]));
    expect(summarizeRuntimeSessionCommunicationEval(result)).toMatchObject({
      sessionId: "runtime_session_team",
      passed: true,
      failedJudges: 0
    });
    expect(runtimeSessionCommunicationEvalToJson(result).protocol).toBe("omega-runtime-session-communication-eval/v0");
  });

  it("adds adapter lineage as a required runtime-session communication judge", () => {
    const traceEvents = teamTraceEvents();
    const nativeRuntimeSession = createOmegaNativeRuntimeSessionRecord({
      sessionId: "runtime_session_team",
      traceEvents,
      runtimeAdapterInvocations: [
        createOmegaRuntimeAdapterInvocationRecord({
          invocation: {
            id: "runtime_invocation_parent",
            adapterId: "runtime_peer",
            operation: "workflow_run",
            objective: "Run parent work.",
            status: "succeeded",
            rootInvocationId: "runtime_invocation_parent",
            childInvocationRefs: ["runtime_invocation_child"],
            conversationId: "runtime_session_team",
            traceRefs: ["trace_runtime_team"]
          }
        }),
        createOmegaRuntimeAdapterInvocationRecord({
          invocation: {
            id: "runtime_invocation_child",
            adapterId: "runtime_peer",
            operation: "tool_call",
            objective: "Run child work.",
            status: "succeeded",
            parentInvocationId: "runtime_invocation_parent",
            rootInvocationId: "runtime_invocation_parent",
            conversationId: "runtime_session_team",
            traceRefs: ["trace_runtime_team"]
          }
        })
      ]
    });

    const result = evaluateRuntimeSessionCommunication({
      sessionId: "runtime_session_team",
      traceEvents,
      nativeRuntimeSession,
      communicationProfile: {
        id: "runtime-team-profile",
        minMessages: 1,
        minContextLeases: 1,
        minCommitments: 1,
        minCommunicationEvents: 2,
        minTopologyPeers: 2,
        minTopologyEdges: 1
      }
    });

    expect(result.passed).toBe(true);
    expect(result.adapterLineageReady).toBe(true);
    expect(result.judgeResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "workflow.runtime_session.adapter_lineage",
        passed: true,
        metadata: expect.objectContaining({
          lineageFamilyCount: 1,
          lineageEdgeCount: 2,
          unresolvedChildInvocationRefs: []
        })
      })
    ]));
    expect(result.workflowEvalResult.metadata).toMatchObject({
      protocol: "omega-runtime-session-communication-eval/v0",
      sessionId: "runtime_session_team",
      adapterLineageReady: true
    });
    const receipt = createRuntimeSessionCommunicationEvalProofReceipt(result, {
      metadata: {
        source: "runtime-session-communication-test"
      }
    });
    expect(receipt).toMatchObject({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      surface: "runtime-session-communication-eval",
      subject: {
        kind: "runtime_session_communication_eval",
        id: result.id,
        ref: result.workflowEvalResult.id,
        metadata: {
          protocol: "omega-runtime-session-communication-eval/v0",
          sessionId: "runtime_session_team",
          profileId: "runtime-team-profile",
          adapterLineageReady: true
        }
      },
      metrics: {
        failedJudges: 0,
        adapterLineageReady: true
      },
      metadata: {
        source: "runtime-session-communication-test",
        workflowEvalResult: expect.objectContaining({
          id: result.workflowEvalResult.id,
          metadata: expect.objectContaining({
            protocol: "omega-runtime-session-communication-eval/v0",
            sessionId: "runtime_session_team"
          })
        })
      }
    });
    expect(receipt.checks.map((check) => check.id)).toContain("runtime_session_adapter_lineage");
  });

  it("fails runtime-session communication proof when adapter child lineage is unresolved", () => {
    const traceEvents = teamTraceEvents();
    const nativeRuntimeSession = createOmegaNativeRuntimeSessionRecord({
      sessionId: "runtime_session_team",
      traceEvents,
      runtimeAdapterInvocations: [
        createOmegaRuntimeAdapterInvocationRecord({
          invocation: {
            id: "runtime_invocation_parent",
            adapterId: "runtime_peer",
            operation: "workflow_run",
            objective: "Run parent work.",
            status: "succeeded",
            rootInvocationId: "runtime_invocation_parent",
            childInvocationRefs: ["runtime_invocation_missing_child"],
            conversationId: "runtime_session_team",
            traceRefs: ["trace_runtime_team"]
          }
        })
      ]
    });

    const result = evaluateRuntimeSessionCommunication({
      sessionId: "runtime_session_team",
      traceEvents,
      nativeRuntimeSession,
      communicationProfile: {
        id: "runtime-team-profile",
        minMessages: 1,
        minContextLeases: 1,
        minCommitments: 1,
        minCommunicationEvents: 2,
        minTopologyPeers: 2,
        minTopologyEdges: 1
      }
    });

    expect(result.passed).toBe(false);
    expect(result.adapterLineageReady).toBe(false);
    expect(result.failedJudges).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "workflow.runtime_session.adapter_lineage",
        metadata: expect.objectContaining({
          unresolvedChildInvocationRefs: ["runtime_invocation_missing_child"]
        })
      })
    ]));
    expect(result.nextActions).toEqual(expect.arrayContaining([
      expect.stringContaining("workflow.runtime_session.adapter_lineage")
    ]));
  });

  it("fails closed when a runtime session has no protocol events", () => {
    const result = evaluateRuntimeSessionCommunication({
      sessionId: "runtime_session_empty",
      traceEvents: [],
      communicationProfile: defaultRuntimeSessionCommunicationProfile("runtime_session_empty", [])
    });

    expect(result.passed).toBe(false);
    expect(result.review.status).toBe("empty");
    expect(result.failedJudges.map((judge) => judge.kind)).toEqual(expect.arrayContaining([
      "workflow.agent.messages",
      "workflow.agent.communication_efficiency",
      "workflow.agent.communication_topology"
    ]));
    expect(result.nextActions).toEqual(expect.arrayContaining([
      expect.stringContaining("capture_protocol_trace")
    ]));
  });
});

function teamTraceEvents(): TraceEvent[] {
  return [
    event(1, "agent.message.sent", {
      message: {
        from: { id: "agent:planner", name: "Planner" },
        to: { id: "agent:researcher", name: "Researcher" },
        intent: "delegation",
        contentSummary: "Collect release evidence."
      }
    }),
    event(2, "agent.task.delegated", {
      task: {
        from: { id: "agent:planner", name: "Planner" },
        to: { id: "agent:researcher", name: "Researcher" },
        objective: "Collect release evidence.",
        status: "succeeded"
      }
    }),
    event(3, "agent.context_lease.created", {
      contextLease: {
        issuer: { id: "agent:planner", name: "Planner" },
        holder: { id: "agent:researcher", name: "Researcher" },
        refs: [{ kind: "context", id: "ctxv_release" }],
        permissions: ["read", "cite"]
      }
    }),
    event(4, "agent.commitment.updated", {
      commitment: {
        from: { id: "agent:researcher", name: "Researcher" },
        to: { id: "agent:planner", name: "Planner" },
        statement: "Evidence is ready.",
        status: "fulfilled",
        evidenceRefs: ["trace:release"]
      }
    })
  ];
}

function event(index: number, kind: TraceEventKind, data: JsonObject): TraceEvent {
  return {
    id: `evt_${index}`,
    traceId: "trace_runtime_team",
    runId: "run_runtime_team",
    kind,
    timestamp: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
    data
  };
}
