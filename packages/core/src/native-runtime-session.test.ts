import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  InMemoryTraceSink,
  InMemoryRealtimeEventSink,
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  agentWorkflowStreamEventToJson,
  createOmegaNativeRuntimeSessionRecord,
  createOmegaRuntimeAdapterInvocationRecord,
  omegaNativeRuntimeSessionRecordToJson,
  summarizeOmegaNativeRuntimeSessionRecord,
  type AgentSpec,
  type AgentWorkflow,
  type ContentPart,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

class MultimodalProvider implements ModelProvider {
  readonly id = "multimodal-native-runtime";
  readonly supports = ["text", "audio", "event", "image", "video", "file"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "native runtime ok" };
  }
}

const agent: AgentSpec = {
  id: "native-runtime-agent",
  name: "Native Runtime Agent",
  instructions: "Echo multimodal runtime inputs.",
  model: "multimodal-native-runtime",
  modalities: ["text", "audio", "event"]
};

const workflow: AgentWorkflow = {
  id: "native-runtime-workflow",
  name: "Native Runtime Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "agent", kind: "agent", config: { agentId: agent.id } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.agent.content" } }
  ],
  edges: [
    { id: "input-agent", source: "input", target: "agent" },
    { id: "agent-final", source: "agent", target: "final" }
  ]
};

function runtime(trace = new InMemoryTraceSink()): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new MultimodalProvider()),
    trace
  });
}

describe("Omega native runtime session", () => {
  it("groups realtime, workflow graph, adapter invocation, traces, checkpoints, and modalities into one ledger", async () => {
    const sessionId = "runtime_session_ship";
    const eventStore = new InMemoryRealtimeEventSink();
    const realtime = new OmegaRealtimeSession({
      agent,
      runtime: runtime(),
      sessionId,
      eventSink: eventStore,
      recordingMode: "content",
      transport: {
        id: "omega-room-runtime",
        name: "Omega Room Runtime",
        provider: "omega-room",
        runtimes: ["server"],
        protocols: ["data-channel"],
        capabilities: {
          audio: true,
          video: false,
          text: true,
          data: true,
          duplex: true,
          browserClient: true,
          serverWorkers: true,
          telephony: false,
          recording: true,
          ingress: true,
          egress: true,
          handoff: true,
          interruptionSignals: true
        }
      },
      dispatch: { id: "dispatch_native_runtime", queue: "room" },
      job: { id: "job_native_runtime", kind: "room-session" },
      transportStats: [{ id: "stats_native_runtime", provider: "omega-room", participantIdentity: "caller", trackId: "audio-track", latencyMs: 28 }]
    });
    const realtimeInput: ContentPart[] = [
      { type: "text", text: "inspect runtime" },
      { type: "audio", data: "AAAA", mimeType: "audio/pcm" }
    ];
    await realtime.appendInput(realtimeInput, { source: "transport" });
    const realtimeTurn = await realtime.commitTurn({ metadata: { source: "native-runtime-session-test" } });
    await realtime.close("done");

    const streamEvents: ReturnType<typeof agentWorkflowStreamEventToJson>[] = [];
    const workflowTrace = new InMemoryTraceSink();
    const workflowRun = await new AgentWorkflowRunner({
      runtime: runtime(workflowTrace),
      agents: [agent],
      onEvent: (event) => {
        streamEvents.push(agentWorkflowStreamEventToJson(event));
      }
    }).run(workflow, {
      input: realtimeInput,
      sessionId,
      metadata: {
        realtimeSessionId: sessionId,
        realtimeTurnId: realtimeTurn.turnId
      }
    });

    const adapterInvocation = createOmegaRuntimeAdapterInvocationRecord({
      invocation: {
        id: "runtime_adapter_invocation_ship",
        adapterId: "native_room_runtime",
        operation: "workflow_run",
        objective: "Run room-backed workflow graph",
        status: "succeeded",
        rootInvocationId: "runtime_adapter_invocation_ship",
        childInvocationRefs: ["runtime_adapter_invocation_ship_child"],
        conversationId: sessionId,
        input: realtimeInput,
        output: "adapter ok",
        traceRefs: [workflowRun.traceId],
        metadata: { agentId: agent.id, sessionId }
      },
      source: "test",
      tags: ["native-runtime"]
    });
    const childAdapterInvocation = createOmegaRuntimeAdapterInvocationRecord({
      invocation: {
        id: "runtime_adapter_invocation_ship_child",
        adapterId: "native_room_runtime",
        operation: "tool_call",
        objective: "Inspect child runtime evidence",
        status: "succeeded",
        parentInvocationId: "runtime_adapter_invocation_ship",
        rootInvocationId: "runtime_adapter_invocation_ship",
        conversationId: sessionId,
        input: "inspect child",
        output: "child ok",
        traceRefs: [workflowRun.traceId],
        metadata: { agentId: agent.id, sessionId }
      },
      source: "test",
      tags: ["native-runtime", "child"]
    });
    const record = createOmegaNativeRuntimeSessionRecord({
      sessionId,
      realtimeEvents: await eventStore.list(sessionId),
      traceEvents: await workflowTrace.list(workflowRun.traceId),
      workflowRuns: [{
        id: workflowRun.id,
        workflowId: workflow.id,
        traceId: workflowRun.traceId,
        status: workflowRun.status,
        createdAt: workflowRun.startedAt,
        updatedAt: workflowRun.endedAt,
        startedAt: workflowRun.startedAt,
        endedAt: workflowRun.endedAt,
        workflow,
        input: { input: realtimeInput, sessionId },
        run: workflowRun,
        streamEvents,
        metadata: { source: "test" }
      }],
      runtimeAdapterInvocations: [adapterInvocation, childAdapterInvocation],
      evidenceRefs: ["release:ship-proof"]
    });

    expect(record).toMatchObject({
      protocol: "omega-native-runtime-session/v0",
      sessionId,
      status: "succeeded",
      realtime: {
        turnCount: 1,
        transportStatsSampleCount: 1,
        dispatchIds: ["dispatch_native_runtime"],
        jobIds: ["job_native_runtime"]
      },
      workflow: {
        runCount: 1,
        succeededRuns: 1,
        pendingApprovals: 0
      },
      adapters: {
        invocationCount: 2,
        succeededInvocations: 2,
        parentedInvocations: 1,
        lineageFamilyCount: 1,
        lineageEdgeCount: 2,
        adapterIds: ["native_room_runtime"],
        operations: ["tool_call", "workflow_run"],
        rootInvocationIds: ["runtime_adapter_invocation_ship"],
        parentInvocationIds: ["runtime_adapter_invocation_ship"],
        childInvocationRefs: ["runtime_adapter_invocation_ship_child"],
        unresolvedChildInvocationRefs: []
      }
    });
    expect(record.communication.eventCount).toBeGreaterThan(0);
    expect(record.communication.messageCount).toBeGreaterThan(0);
    expect(record.communication.taskCount).toBeGreaterThan(0);
    // A plain delegating team reviews as ready with the default review options (cap:599).
    expect(record.communication.reviewStatus).toBe("ready");
    expect(record.modalities).toEqual(expect.arrayContaining(["text", "audio"]));
    expect(record.workflowRunIds).toEqual([workflowRun.id]);
    expect(record.runtimeRunIds).toContain(realtimeTurn.output.id);
    expect(record.traceRefs).toEqual(expect.arrayContaining([realtimeTurn.output.traceId, workflowRun.traceId]));
    expect(record.workflow.checkpointCount).toBeGreaterThan(0);
    expect(record.findings.map((finding) => finding.code)).not.toContain("missing_trace_refs");
    expect(record.findings.map((finding) => finding.code)).not.toContain("agent_communication_watch");
    expect(summarizeOmegaNativeRuntimeSessionRecord(record)).toMatchObject({
      sessionId,
      status: "succeeded",
      workflowRuns: 1,
      realtimeTurns: 1,
      runtimeAdapterInvocations: 2,
      runtimeAdapterLineageFamilies: 1,
      runtimeAdapterLineageEdges: 2,
      unresolvedRuntimeAdapterChildRefs: 0,
      communicationEvents: record.communication.eventCount,
      communicationReviewStatus: "ready"
    });
    expect(omegaNativeRuntimeSessionRecordToJson(record).protocol).toBe("omega-native-runtime-session/v0");
  });

  it("turns unresolved runtime-adapter child refs into queryable repair findings", () => {
    const parentInvocation = createOmegaRuntimeAdapterInvocationRecord({
      invocation: {
        id: "runtime_adapter_invocation_lineage_parent",
        adapterId: "native_room_runtime",
        operation: "workflow_run",
        objective: "Run a parent workflow invocation with a missing child ref.",
        status: "succeeded",
        rootInvocationId: "runtime_adapter_invocation_lineage_parent",
        childInvocationRefs: ["runtime_adapter_invocation_lineage_missing_child"],
        conversationId: "runtime_session_lineage_gap",
        input: "lineage gap",
        output: "parent ok",
        traceRefs: ["trace_runtime_lineage_gap"],
        metadata: { agentId: agent.id, sessionId: "runtime_session_lineage_gap" }
      },
      source: "test",
      tags: ["native-runtime", "lineage-gap"]
    });

    const record = createOmegaNativeRuntimeSessionRecord({
      sessionId: "runtime_session_lineage_gap",
      runtimeAdapterInvocations: [parentInvocation],
      evidenceRefs: ["release:lineage-gap-proof"]
    });
    const finding = record.findings.find((item) => item.code === "runtime_adapter_child_lineage_unresolved");

    expect(record.adapters).toMatchObject({
      invocationCount: 1,
      lineageFamilyCount: 1,
      lineageEdgeCount: 1,
      rootInvocationIds: ["runtime_adapter_invocation_lineage_parent"],
      childInvocationRefs: ["runtime_adapter_invocation_lineage_missing_child"],
      unresolvedChildInvocationRefs: ["runtime_adapter_invocation_lineage_missing_child"]
    });
    expect(finding).toMatchObject({
      severity: "warning",
      metadata: {
        childInvocationRefs: ["runtime_adapter_invocation_lineage_missing_child"]
      }
    });
    expect(record.summary).toMatchObject({
      runtimeAdapterLineageFamilies: 1,
      runtimeAdapterLineageEdges: 1,
      unresolvedRuntimeAdapterChildRefs: 1
    });
    expect(summarizeOmegaNativeRuntimeSessionRecord(record)).toMatchObject({
      runtimeAdapterInvocations: 1,
      runtimeAdapterLineageFamilies: 1,
      runtimeAdapterLineageEdges: 1,
      unresolvedRuntimeAdapterChildRefs: 1
    });
    expect(omegaNativeRuntimeSessionRecordToJson(record)).toMatchObject({
      adapters: {
        childInvocationRefs: ["runtime_adapter_invocation_lineage_missing_child"],
        unresolvedChildInvocationRefs: ["runtime_adapter_invocation_lineage_missing_child"]
      },
      findings: expect.arrayContaining([
        expect.objectContaining({ code: "runtime_adapter_child_lineage_unresolved" })
      ])
    });
  });

  it("surfaces missing graph and trace evidence as review findings", () => {
    const record = createOmegaNativeRuntimeSessionRecord({
      sessionId: "runtime_session_text_only",
      metadata: { source: "empty" }
    });

    expect(record.status).toBe("unknown");
    expect(record.findings.map((finding) => finding.code)).toEqual(expect.arrayContaining([
      "missing_realtime_events",
      "missing_workflow_run",
      "missing_trace_refs",
      "text_only_session"
    ]));
  });
});
