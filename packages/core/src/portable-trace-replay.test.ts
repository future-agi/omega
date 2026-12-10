import { describe, expect, it } from "vitest";
import { createAgentEndpoint, type InteractionTrace } from "./agent-communication.js";
import { createOmegaEvidenceProofReceipt } from "./proof-receipts.js";
import { InMemoryRealtimeEventSink, type RealtimeEvent } from "./realtime.js";
import { createOmegaRuntimeAdapterManifest, InMemoryOmegaRuntimeAdapterRegistry } from "./runtime-adapters.js";
import { getOmegaSchemaArtifactDefinition } from "./schema-versioning.js";
import {
  createOmegaEncodingCodecDescriptor,
  createOmegaTransportBinding,
  createOmegaWireContract
} from "./transport-common.js";
import {
  createOmegaPortableTraceReplayCaseFromRealtimeDriver,
  createOmegaPortableTraceReplayCaseFromRealtimeEvents,
  createOmegaPortableTraceReplayCaseFromRuntimeAdapterDispatch,
  createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation,
  runOmegaPortableTraceReplay,
  runOmegaPortableTraceReplayFromArtifactSpec
} from "./portable-trace-replay.js";

describe("Omega portable trace replay", () => {
  it("executes transport-specific replay cases and emits a trace-equality receipt", async () => {
    const wireContract = createOmegaWireContract({
      id: "portable-replay-wire",
      primitiveKinds: ["agent_message", "proof_receipt"],
      requiredCapabilities: ["agent_message", "proof_receipt"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:portable-agent-message"]
    });
    const continuous = createOmegaTransportBinding({
      id: "portable-replay-room",
      family: "continuous_duplex",
      transportProtocol: "webrtc",
      capabilities: ["agent_message", "proof_receipt", "duplex"],
      modalities: ["text", "audio"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:room-conformance"]
    });
    const discrete = createOmegaTransportBinding({
      id: "portable-replay-http",
      family: "discrete_invocation",
      transportProtocol: "openapi",
      capabilities: ["agent_message", "proof_receipt"],
      modalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:http-conformance"]
    });

    const replay = await runOmegaPortableTraceReplay({
      wireContract,
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })],
      releaseId: "portable-replay-release",
      generatedAt: "2026-06-05T00:00:00.000Z",
      requireProofReceiptEquality: true,
      cases: [
        {
          id: "room",
          transportBinding: continuous,
          evidenceRefs: ["trace:room"],
          async execute() {
            return {
              trace: traceFor("room", "webrtc", "2026-06-05T00:00:01.000Z"),
              proofReceipt: proofFor("room-proof"),
              evidenceRefs: ["proof:room"]
            };
          }
        },
        {
          id: "http",
          transportBinding: discrete,
          evidenceRefs: ["trace:http"],
          async execute() {
            return {
              trace: traceFor("http", "openapi", "2026-06-05T00:01:01.000Z"),
              proofReceipt: proofFor("http-proof"),
              evidenceRefs: ["proof:http"]
            };
          }
        }
      ]
    });

    expect(replay).toMatchObject({
      protocol: "omega-portable-trace-replay/v0",
      status: "passed",
      wireContractId: "portable-replay-wire",
      releaseId: "portable-replay-release",
      requiredCases: 2,
      passedCases: 2,
      failedCases: 0,
      equalityReceipt: {
        status: "passed",
        subject: { kind: "portable_trace_equality", ref: "portable-replay-release" },
        metrics: expect.objectContaining({
          cases: 2,
          transportFamilies: 2,
          semanticTraceEqual: true,
          proofReceiptEqual: true,
          releaseBound: true
        })
      }
    });
    expect(replay.matrix).toMatchObject({
      status: "passed",
      requiredCells: 2,
      passedCells: 2
    });
    expect(replay.cases.map((item) => [item.id, item.status, item.transportBindingId])).toEqual([
      ["room", "passed", "portable-replay-room"],
      ["http", "passed", "portable-replay-http"]
    ]);
    expect(replay.evidenceRefs).toEqual(expect.arrayContaining([
      "schema:portable-agent-message",
      "receipt:room-conformance",
      "receipt:http-conformance",
      "trace:room",
      "trace:http",
      "proof:room",
      "proof:http"
    ]));
    expect(getOmegaSchemaArtifactDefinition("portable_trace_replay").requiredMigrationGates).toContain("cross_transport_trace_equality");
  });

  it("keeps failed executor evidence and emits a failed equality receipt", async () => {
    const wireContract = createOmegaWireContract({
      id: "portable-replay-failure-wire",
      primitiveKinds: ["agent_message"],
      requiredCapabilities: ["agent_message"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"]
    });
    const binding = createOmegaTransportBinding({
      id: "portable-replay-worker",
      family: "discrete_invocation",
      transportProtocol: "http",
      capabilities: ["agent_message"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });

    const replay = await runOmegaPortableTraceReplay({
      wireContract,
      requireCrossFamily: false,
      cases: [
        {
          id: "ok",
          transportBinding: binding,
          async execute() {
            return { trace: traceFor("ok", "http", "2026-06-05T00:00:01.000Z") };
          }
        },
        {
          id: "failed",
          transportBinding: binding,
          async execute() {
            throw new Error("runtime adapter timed out");
          }
        }
      ]
    });

    expect(replay.status).toBe("failed");
    expect(replay.failedCases).toBe(1);
    expect(replay.cases).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "failed",
        status: "failed",
        error: "runtime adapter timed out"
      })
    ]));
    expect(replay.equalityReceipt).toMatchObject({
      status: "failed",
      metrics: expect.objectContaining({
        cases: 1,
        semanticTraceEqual: false
      })
    });
  });

  it("derives replay cases from realtime event artifacts", async () => {
    const wireContract = createOmegaWireContract({
      id: "portable-replay-realtime-wire",
      primitiveKinds: ["agent_message"],
      requiredCapabilities: ["agent_message"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"]
    });
    const binding = createOmegaTransportBinding({
      id: "portable-replay-realtime-binding",
      family: "continuous_duplex",
      transportProtocol: "websocket",
      capabilities: ["agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["event-log:rt"]
    });
    const eventStreamBinding = createOmegaTransportBinding({
      id: "portable-replay-realtime-event-stream-binding",
      family: "event_stream",
      transportProtocol: "sse",
      capabilities: ["agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["event-log:rt-sse"]
    });
    const events = [
      realtimeEvent("rt_case", "realtime.session.started", {}, "2026-06-05T00:00:00.000Z"),
      realtimeEvent("rt_case", "realtime.input.appended", { part: { type: "text", text: "plan" } }, "2026-06-05T00:00:01.000Z"),
      realtimeEvent("rt_case", "realtime.response.completed", { turnId: "turn_1", output: "planned" }, "2026-06-05T00:00:02.000Z"),
      realtimeEvent("rt_case", "realtime.session.closed", {}, "2026-06-05T00:00:03.000Z")
    ];
    const sessionEndpoint = createAgentEndpoint({ id: "human:operator", kind: "human", name: "Operator" });
    const agentEndpoint = createAgentEndpoint({ id: "agent:voice", kind: "agent", agentId: "voice", name: "Voice" });

    const replay = await runOmegaPortableTraceReplay({
      wireContract,
      releaseId: "portable-replay-realtime-release",
      cases: [
        createOmegaPortableTraceReplayCaseFromRealtimeEvents({
          id: "realtime-events",
          transportBinding: binding,
          events,
          sessionEndpoint,
          agentEndpoint,
          traceId: "trace_from_realtime_events",
          proofReceipt: proofFor("realtime-derived-proof"),
          evidenceRefs: ["event-log:rt"],
          executionEvidenceRefs: ["trace:rt-derived"]
        }),
        createOmegaPortableTraceReplayCaseFromRealtimeEvents({
          id: "realtime-events-sse",
          transportBinding: eventStreamBinding,
          events,
          sessionEndpoint,
          agentEndpoint,
          traceId: "trace_from_realtime_events_sse",
          proofReceipt: proofFor("realtime-derived-proof"),
          evidenceRefs: ["event-log:rt-sse"],
          executionEvidenceRefs: ["trace:rt-sse-derived"]
        })
      ]
    });

    expect(replay.status).toBe("passed");
    expect(replay.cases[0]).toMatchObject({
      id: "realtime-events",
      traceId: "trace_from_realtime_events",
      semanticTraceFingerprint: expect.any(String),
      evidenceRefs: ["event-log:rt", "trace:rt-derived"],
      metadata: expect.objectContaining({
        replaySource: "realtime_events",
        eventCount: 4
      })
    });
  });

  it("derives replay cases from runtime adapter invocation artifacts", async () => {
    const wireContract = createOmegaWireContract({
      id: "portable-replay-runtime-wire",
      primitiveKinds: ["agent_task", "agent_message"],
      requiredCapabilities: ["agent_task", "agent_message"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"]
    });
    const binding = createOmegaTransportBinding({
      id: "portable-replay-runtime-binding",
      family: "discrete_invocation",
      transportProtocol: "http",
      capabilities: ["agent_task", "agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["invocation:runtime"]
    });
    const busBinding = createOmegaTransportBinding({
      id: "portable-replay-runtime-bus-binding",
      family: "message_bus",
      transportProtocol: "queue",
      capabilities: ["agent_task", "agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["invocation:runtime-bus"]
    });
    const invocation = {
      id: "invoke_runtime_case",
      adapterId: "runtime_peer",
      operation: "agent_run" as const,
      objective: "Produce a governed answer.",
      status: "succeeded" as const,
      conversationId: "conv_runtime",
      input: "plan",
      output: "planned",
      traceRefs: ["trace:runtime-source"],
      startedAt: "2026-06-05T00:00:00.000Z",
      completedAt: "2026-06-05T00:00:02.000Z"
    };
    const local = createAgentEndpoint({ id: "agent:omega", kind: "agent", agentId: "omega", name: "Omega" });
    const remote = createAgentEndpoint({ id: "agent:runtime", kind: "remote_agent", agentId: "runtime", name: "Runtime" });

    const replay = await runOmegaPortableTraceReplay({
      wireContract,
      releaseId: "portable-replay-runtime-release",
      cases: [
        createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation({
          id: "runtime-invocation",
          transportBinding: binding,
          invocation,
          local,
          remote,
          traceId: "trace_from_runtime_invocation",
          proofReceipt: proofFor("runtime-derived-proof"),
          evidenceRefs: ["invocation:runtime"],
          executionEvidenceRefs: ["trace:runtime-derived"]
        }),
        createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation({
          id: "runtime-invocation-bus",
          transportBinding: busBinding,
          invocation,
          local,
          remote,
          traceId: "trace_from_runtime_invocation_bus",
          proofReceipt: proofFor("runtime-derived-proof"),
          evidenceRefs: ["invocation:runtime-bus"],
          executionEvidenceRefs: ["trace:runtime-bus-derived"]
        })
      ]
    });

    expect(replay.status).toBe("passed");
    expect(replay.cases[0]).toMatchObject({
      id: "runtime-invocation",
      traceId: "trace_from_runtime_invocation",
      semanticTraceFingerprint: expect.any(String),
      evidenceRefs: ["invocation:runtime", "trace:runtime-derived"],
      metadata: expect.objectContaining({
        replaySource: "runtime_adapter_invocation",
        invocationId: "invoke_runtime_case",
        adapterId: "runtime_peer"
      })
    });
  });

  it("resolves live realtime sessions from an injected event source", async () => {
    const wireContract = createOmegaWireContract({
      id: "portable-live-realtime-wire",
      primitiveKinds: ["agent_message"],
      requiredCapabilities: ["agent_message"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:portable-live-realtime"]
    });
    const eventSource = new InMemoryRealtimeEventSink();
    const events = [
      realtimeEvent("rt_live", "realtime.session.started", {}, "2026-06-05T00:00:00.000Z"),
      realtimeEvent("rt_live", "realtime.input.appended", { part: { type: "text", text: "plan" } }, "2026-06-05T00:00:01.000Z"),
      realtimeEvent("rt_live", "realtime.response.completed", { turnId: "turn_1", output: "planned" }, "2026-06-05T00:00:02.000Z")
    ];
    for (const event of events.toReversed()) {
      eventSource.record(event);
    }
    const sessionEndpoint = createAgentEndpoint({ id: "human:operator", kind: "human", name: "Operator" });
    const agentEndpoint = createAgentEndpoint({ id: "agent:voice", kind: "agent", agentId: "voice", name: "Voice" });
    const websocketBinding = createOmegaTransportBinding({
      id: "portable-live-realtime-websocket",
      family: "continuous_duplex",
      transportProtocol: "websocket",
      capabilities: ["agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const eventStreamBinding = createOmegaTransportBinding({
      id: "portable-live-realtime-sse",
      family: "event_stream",
      transportProtocol: "sse",
      capabilities: ["agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });

    const replay = await runOmegaPortableTraceReplayFromArtifactSpec({
      wireContract,
      releaseId: "portable-live-realtime-release",
      cases: [
        {
          id: "live-realtime-websocket",
          transportBinding: websocketBinding,
          realtimeSessionId: "rt_live",
          sessionEndpoint,
          agentEndpoint,
          traceId: "trace_live_realtime_websocket",
          proofReceipt: proofFor("live-realtime-proof")
        },
        {
          id: "live-realtime-sse",
          transportBinding: eventStreamBinding,
          realtimeSessionId: "rt_live",
          sessionEndpoint,
          agentEndpoint,
          traceId: "trace_live_realtime_sse",
          proofReceipt: proofFor("live-realtime-proof")
        }
      ]
    }, {
      liveSources: { realtimeEvents: eventSource }
    });

    expect(replay).toMatchObject({
      status: "passed",
      requiredCases: 2,
      passedCases: 2,
      equalityReceipt: {
        status: "passed",
        metrics: expect.objectContaining({
          transportFamilies: 2,
          semanticTraceEqual: true
        })
      }
    });
    expect(replay.cases[0]).toMatchObject({
      id: "live-realtime-websocket",
      traceId: "trace_live_realtime_websocket",
      evidenceRefs: ["realtime-session:rt_live", "realtime-session:rt_live:events"],
      metadata: expect.objectContaining({
        liveReplay: true,
        liveSource: "realtime_event_store",
        sessionId: "rt_live",
        eventCount: 3
      })
    });
  });

  it("resolves live runtime invocation records from an injected registry", async () => {
    const wireContract = createOmegaWireContract({
      id: "portable-live-runtime-wire",
      primitiveKinds: ["agent_task", "agent_message"],
      requiredCapabilities: ["agent_task", "agent_message"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:portable-live-runtime"]
    });
    const registry = new InMemoryOmegaRuntimeAdapterRegistry();
    const record = await registry.saveInvocation({
      invocation: {
        id: "invoke_live_runtime",
        adapterId: "runtime_peer",
        operation: "agent_run",
        objective: "Produce a governed answer.",
        status: "succeeded",
        conversationId: "conv_live_runtime",
        input: "plan",
        output: "planned",
        traceRefs: ["trace:live-runtime-source"],
        startedAt: "2026-06-05T00:00:00.000Z",
        completedAt: "2026-06-05T00:00:02.000Z"
      },
      source: "live-registry-test"
    });
    const httpBinding = createOmegaTransportBinding({
      id: "portable-live-runtime-http",
      family: "discrete_invocation",
      transportProtocol: "http",
      capabilities: ["agent_task", "agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const busBinding = createOmegaTransportBinding({
      id: "portable-live-runtime-bus",
      family: "message_bus",
      transportProtocol: "queue",
      capabilities: ["agent_task", "agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const localEndpoint = createAgentEndpoint({ id: "agent:omega", kind: "agent", agentId: "omega", name: "Omega" });
    const remoteEndpoint = createAgentEndpoint({ id: "agent:runtime", kind: "remote_agent", agentId: "runtime", name: "Runtime" });

    const replay = await runOmegaPortableTraceReplayFromArtifactSpec({
      wireContract,
      releaseId: "portable-live-runtime-release",
      cases: [
        {
          id: "live-runtime-http",
          transportBinding: httpBinding,
          runtimeAdapterInvocationId: "invoke_live_runtime",
          localEndpoint,
          remoteEndpoint,
          traceId: "trace_live_runtime_http",
          proofReceipt: proofFor("live-runtime-proof")
        },
        {
          id: "live-runtime-bus",
          transportBinding: busBinding,
          runtimeAdapterInvocationId: "invoke_live_runtime",
          localEndpoint,
          remoteEndpoint,
          traceId: "trace_live_runtime_bus",
          proofReceipt: proofFor("live-runtime-proof")
        }
      ]
    }, {
      liveSources: { runtimeInvocations: registry }
    });

    expect(replay.status).toBe("passed");
    expect(replay.cases[0]).toMatchObject({
      id: "live-runtime-http",
      traceId: "trace_live_runtime_http",
      evidenceRefs: [
        "runtime-adapter-invocation:invoke_live_runtime",
        record.id,
        "trace:live-runtime-source"
      ],
      metadata: expect.objectContaining({
        liveReplay: true,
        liveSource: "runtime_adapter_invocation_store",
        invocationId: "invoke_live_runtime",
        invocationRecordId: record.id,
        adapterId: "runtime_peer"
      })
    });
  });

  it("fails live runtime replay cases that have not reached an allowed terminal status", async () => {
    const registry = new InMemoryOmegaRuntimeAdapterRegistry();
    await registry.saveInvocation({
      invocation: {
        id: "invoke_live_runtime_waiting",
        adapterId: "runtime_peer",
        operation: "agent_run",
        objective: "Produce a governed answer.",
        status: "waiting",
        input: "plan",
        startedAt: "2026-06-05T00:00:00.000Z"
      }
    });
    const replay = await runOmegaPortableTraceReplayFromArtifactSpec({
      wireContract: createOmegaWireContract({
        id: "portable-live-runtime-failed-wire",
        primitiveKinds: ["agent_task"],
        requiredCapabilities: ["agent_task"],
        requiredModalities: ["text"],
        supportedEncodings: ["json"]
      }),
      requireCrossFamily: false,
      cases: [{
        id: "live-runtime-waiting",
        transportBinding: createOmegaTransportBinding({
          id: "portable-live-runtime-waiting",
          family: "discrete_invocation",
          transportProtocol: "http",
          capabilities: ["agent_task"],
          modalities: ["text"],
          supportedEncodings: ["json"]
        }),
        runtimeAdapterInvocationId: "invoke_live_runtime_waiting",
        localEndpoint: createAgentEndpoint({ id: "agent:omega", kind: "agent", agentId: "omega" }),
        remoteEndpoint: createAgentEndpoint({ id: "agent:runtime", kind: "remote_agent", agentId: "runtime" })
      }]
    }, {
      liveSources: { runtimeInvocations: registry }
    });

    expect(replay).toMatchObject({
      status: "failed",
      failedCases: 1,
      cases: [expect.objectContaining({
        id: "live-runtime-waiting",
        status: "failed",
        error: expect.stringContaining("expected succeeded")
      })]
    });
  });

  it("executes realtime live drivers into portable replay cases", async () => {
    const wireContract = createOmegaWireContract({
      id: "portable-driver-realtime-wire",
      primitiveKinds: ["agent_message"],
      requiredCapabilities: ["agent_message"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:portable-driver-realtime"]
    });
    const websocketBinding = createOmegaTransportBinding({
      id: "portable-driver-realtime-websocket",
      family: "continuous_duplex",
      transportProtocol: "websocket",
      capabilities: ["agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const eventStreamBinding = createOmegaTransportBinding({
      id: "portable-driver-realtime-event-stream",
      family: "event_stream",
      transportProtocol: "sse",
      capabilities: ["agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const sessionEndpoint = createAgentEndpoint({ id: "human:operator", kind: "human", name: "Operator" });
    const agentEndpoint = createAgentEndpoint({ id: "agent:voice", kind: "agent", agentId: "voice", name: "Voice" });
    const driver = {
      id: "local-realtime-driver",
      evidenceRefs: ["driver:local-realtime"],
      async run(input: { readonly sessionId: string }) {
        const events = [
          realtimeEvent(input.sessionId, "realtime.session.started", {}, "2026-06-05T00:00:00.000Z"),
          realtimeEvent(input.sessionId, "realtime.input.appended", { part: { type: "text", text: "plan" } }, "2026-06-05T00:00:01.000Z"),
          realtimeEvent(input.sessionId, "realtime.response.completed", { turnId: "turn_1", output: "planned" }, "2026-06-05T00:00:02.000Z")
        ];
        return {
          events: events.toReversed(),
          evidenceRefs: ["driver-run:local-realtime"],
          metadata: { providerRunId: "rt-provider-run-1" }
        };
      }
    };

    const replay = await runOmegaPortableTraceReplay({
      wireContract,
      releaseId: "portable-driver-realtime-release",
      cases: [
        createOmegaPortableTraceReplayCaseFromRealtimeDriver({
          id: "driver-realtime-websocket",
          transportBinding: websocketBinding,
          driver,
          sessionId: "rt_driver",
          sessionEndpoint,
          agentEndpoint,
          traceId: "trace_driver_realtime_websocket",
          proofReceipt: proofFor("driver-realtime-proof"),
          driverInput: { prompt: "plan" }
        }),
        createOmegaPortableTraceReplayCaseFromRealtimeDriver({
          id: "driver-realtime-sse",
          transportBinding: eventStreamBinding,
          driver,
          sessionId: "rt_driver",
          sessionEndpoint,
          agentEndpoint,
          traceId: "trace_driver_realtime_sse",
          proofReceipt: proofFor("driver-realtime-proof"),
          driverInput: { prompt: "plan" }
        })
      ]
    });

    expect(replay).toMatchObject({
      status: "passed",
      passedCases: 2,
      equalityReceipt: {
        status: "passed",
        metrics: expect.objectContaining({
          transportFamilies: 2,
          semanticTraceEqual: true
        })
      }
    });
    expect(replay.cases[0]).toMatchObject({
      id: "driver-realtime-websocket",
      evidenceRefs: [
        "driver:local-realtime",
        "portable-live-driver:local-realtime-driver",
        "realtime-session:rt_driver",
        "driver-run:local-realtime",
        "realtime-session:rt_driver:events"
      ],
      metadata: expect.objectContaining({
        liveReplay: true,
        liveSource: "realtime_driver",
        driverId: "local-realtime-driver",
        sessionId: "rt_driver",
        providerRunId: "rt-provider-run-1",
        eventCount: 3
      })
    });
  });

  it("executes runtime adapter dispatch drivers and persists invocation records", async () => {
    const wireContract = createOmegaWireContract({
      id: "portable-driver-runtime-wire",
      primitiveKinds: ["agent_task", "agent_message"],
      requiredCapabilities: ["agent_task", "agent_message"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:portable-driver-runtime"]
    });
    const manifest = createOmegaRuntimeAdapterManifest({
      id: "runtime_driver_peer",
      kind: "workflow_runtime",
      endpoint: "https://runtime.example.invalid/invoke",
      runtimeProtocols: ["openapi"],
      capabilities: ["agent_run", "workflow_run", "trace_export"],
      evidenceRefs: ["manifest:runtime-driver-peer"]
    });
    const registry = new InMemoryOmegaRuntimeAdapterRegistry();
    const httpBinding = createOmegaTransportBinding({
      id: "portable-driver-runtime-http",
      family: "discrete_invocation",
      transportProtocol: "http",
      capabilities: ["agent_task", "agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const busBinding = createOmegaTransportBinding({
      id: "portable-driver-runtime-bus",
      family: "message_bus",
      transportProtocol: "queue",
      capabilities: ["agent_task", "agent_message", "trace_export"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const localEndpoint = createAgentEndpoint({ id: "agent:omega", kind: "agent", agentId: "omega", name: "Omega" });
    const remoteEndpoint = createAgentEndpoint({ id: "agent:runtime", kind: "remote_agent", agentId: "runtime", name: "Runtime" });
    let dispatchCalls = 0;
    const dispatchOptions = {
      now: () => "2026-06-05T00:00:00.000Z",
      fetch: async (_url: URL | RequestInfo, init?: RequestInit) => {
        dispatchCalls += 1;
        const request = JSON.parse(String(init?.body)) as { readonly invocation: { readonly objective: string } };
        expect(request.invocation.objective).toBe("Produce a governed answer.");
        return new Response(JSON.stringify({
          status: "succeeded",
          output: "planned",
          traceRefs: ["trace:runtime-driver-source"],
          artifactRefs: ["artifact:runtime-driver-output"],
          metadata: { receiptRef: "receipt:runtime-driver" }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
    };

    const replay = await runOmegaPortableTraceReplay({
      wireContract,
      releaseId: "portable-driver-runtime-release",
      cases: [
        createOmegaPortableTraceReplayCaseFromRuntimeAdapterDispatch({
          id: "driver-runtime-http",
          transportBinding: httpBinding,
          manifest,
          dispatchInput: {
            id: "invoke_driver_runtime",
            operation: "workflow_run",
            objective: "Produce a governed answer.",
            conversationId: "conv_driver_runtime",
            input: "plan",
            expectedEvidence: ["trace:runtime-driver-source"]
          },
          dispatchOptions,
          invocationRegistry: registry,
          invocationRecordSource: "portable-driver-test",
          invocationRecordTags: ["live-driver"],
          local: localEndpoint,
          remote: remoteEndpoint,
          traceId: "trace_driver_runtime_http",
          proofReceipt: proofFor("driver-runtime-proof")
        }),
        createOmegaPortableTraceReplayCaseFromRuntimeAdapterDispatch({
          id: "driver-runtime-bus",
          transportBinding: busBinding,
          manifest,
          dispatchInput: {
            id: "invoke_driver_runtime",
            operation: "workflow_run",
            objective: "Produce a governed answer.",
            conversationId: "conv_driver_runtime",
            input: "plan",
            expectedEvidence: ["trace:runtime-driver-source"]
          },
          dispatchOptions,
          invocationRegistry: registry,
          invocationRecordSource: "portable-driver-test",
          invocationRecordTags: ["live-driver"],
          local: localEndpoint,
          remote: remoteEndpoint,
          traceId: "trace_driver_runtime_bus",
          proofReceipt: proofFor("driver-runtime-proof")
        })
      ]
    });

    const records = await registry.listInvocations({ adapterId: "runtime_driver_peer" });
    expect(dispatchCalls).toBe(2);
    expect(records.length).toBeGreaterThan(0);
    expect(records.length).toBeLessThanOrEqual(2);
    expect(replay).toMatchObject({
      status: "passed",
      passedCases: 2,
      equalityReceipt: {
        status: "passed",
        metrics: expect.objectContaining({
          transportFamilies: 2,
          semanticTraceEqual: true
        })
      }
    });
    expect(replay.cases[0]).toMatchObject({
      id: "driver-runtime-http",
      evidenceRefs: expect.arrayContaining([
        "manifest:runtime-driver-peer",
        "portable-live-driver:runtime-adapter-bridge",
        "runtime-adapter:runtime_driver_peer",
        "runtime-adapter-invocation:invoke_driver_runtime",
        expect.stringMatching(/^runtime_adapter_invocation_record_invoke_driver_runtime_/),
        "trace:runtime-driver-source",
        "artifact:runtime-driver-output"
      ]),
      metadata: expect.objectContaining({
        liveReplay: true,
        liveSource: "runtime_adapter_dispatch_driver",
        driverId: "runtime-adapter-bridge",
        adapterId: "runtime_driver_peer",
        invocationId: "invoke_driver_runtime",
        invocationRecordId: expect.stringMatching(/^runtime_adapter_invocation_record_invoke_driver_runtime_/)
      })
    });
  });

  it("derives runtime adapter dispatch replay cases from artifact specs", async () => {
    const registry = new InMemoryOmegaRuntimeAdapterRegistry();
    const wireContract = createOmegaWireContract({
      id: "portable-spec-runtime-dispatch-wire",
      primitiveKinds: ["agent_task", "agent_message"],
      requiredCapabilities: ["agent_task", "agent_message"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:portable-spec-runtime-dispatch"]
    });
    const manifest = createOmegaRuntimeAdapterManifest({
      id: "runtime_spec_peer",
      kind: "workflow_runtime",
      endpoint: "https://runtime.example.invalid/invoke",
      runtimeProtocols: ["openapi"],
      capabilities: ["agent_run", "workflow_run", "trace_export"],
      evidenceRefs: ["manifest:runtime-spec-peer"]
    });
    const localEndpoint = createAgentEndpoint({ id: "agent:omega", kind: "agent", agentId: "omega", name: "Omega" });
    const remoteEndpoint = createAgentEndpoint({ id: "agent:runtime", kind: "remote_agent", agentId: "runtime", name: "Runtime" });
    const driver = {
      id: "artifact-spec-runtime-dispatch-driver",
      evidenceRefs: ["driver:artifact-spec-runtime"],
      async dispatch(
        receivedManifest: typeof manifest,
        input: { readonly id?: string; readonly operation: "workflow_run"; readonly objective: string; readonly input?: string },
        options: { readonly endpoint?: string; readonly headers?: Record<string, string>; readonly timeoutMs?: number }
      ) {
        expect(receivedManifest.id).toBe("runtime_spec_peer");
        expect(options).toMatchObject({
          endpoint: "https://runtime.example.invalid/override",
          headers: { "x-runtime": "portable" },
          timeoutMs: 250
        });
        return {
          invocation: {
            id: input.id ?? "invoke_spec_runtime_dispatch",
            adapterId: receivedManifest.id,
            operation: input.operation,
            objective: input.objective,
            status: "succeeded" as const,
            conversationId: "conv_spec_runtime_dispatch",
            input: input.input,
            output: "planned",
            traceRefs: ["trace:spec-runtime-dispatch"],
            startedAt: "2026-06-05T00:00:00.000Z",
            completedAt: "2026-06-05T00:00:02.000Z"
          },
          request: { driver: "artifact-spec-runtime-dispatch-driver" },
          response: { ok: true }
        };
      }
    };

    const replay = await runOmegaPortableTraceReplayFromArtifactSpec({
      wireContract,
      releaseId: "portable-spec-runtime-dispatch-release",
      requireProofReceiptEquality: true,
      cases: [
        {
          id: "spec-runtime-http",
          transportBinding: createOmegaTransportBinding({
            id: "portable-spec-runtime-http",
            family: "discrete_invocation",
            transportProtocol: "http",
            capabilities: ["agent_task", "agent_message", "proof_receipt", "trace_export"],
            modalities: ["text"],
            supportedEncodings: ["json"]
          }),
          localEndpoint,
          remoteEndpoint,
          traceId: "trace_spec_runtime_http",
          proofReceipt: proofFor("spec-runtime-dispatch-proof"),
          runtimeAdapterDispatch: {
            manifest,
            input: {
              id: "invoke_spec_runtime_dispatch",
              operation: "workflow_run",
              objective: "Produce a governed answer.",
              input: "plan",
              expectedEvidence: ["trace:spec-runtime-dispatch"]
            },
            options: {
              endpoint: "https://runtime.example.invalid/override",
              headers: { "x-runtime": "portable" },
              timeoutMs: 250
            },
            invocationRecordSource: "artifact-spec-test",
            invocationRecordTags: ["artifact-spec"]
          }
        },
        {
          id: "spec-runtime-bus",
          transportBinding: createOmegaTransportBinding({
            id: "portable-spec-runtime-bus",
            family: "message_bus",
            transportProtocol: "queue",
            capabilities: ["agent_task", "agent_message", "proof_receipt", "trace_export"],
            modalities: ["text"],
            supportedEncodings: ["json"]
          }),
          localEndpoint,
          remoteEndpoint,
          traceId: "trace_spec_runtime_bus",
          proofReceipt: proofFor("spec-runtime-dispatch-proof"),
          runtimeAdapterDispatch: {
            manifest,
            input: {
              id: "invoke_spec_runtime_dispatch",
              operation: "workflow_run",
              objective: "Produce a governed answer.",
              input: "plan",
              expectedEvidence: ["trace:spec-runtime-dispatch"]
            },
            options: {
              endpoint: "https://runtime.example.invalid/override",
              headers: { "x-runtime": "portable" },
              timeoutMs: 250
            },
            invocationRecordSource: "artifact-spec-test",
            invocationRecordTags: ["artifact-spec"]
          }
        }
      ]
    }, {
      liveSources: { runtimeInvocations: registry },
      liveDrivers: { runtimeAdapterDispatch: driver }
    });

    const records = await registry.listInvocations({ adapterId: "runtime_spec_peer" });
    expect(records.length).toBeGreaterThan(0);
    expect(replay).toMatchObject({
      status: "passed",
      passedCases: 2,
      equalityReceipt: {
        status: "passed",
        metrics: expect.objectContaining({
          transportFamilies: 2,
          semanticTraceEqual: true,
          proofReceiptEqual: true
        })
      }
    });
    expect(replay.cases[0]).toMatchObject({
      id: "spec-runtime-http",
      evidenceRefs: expect.arrayContaining([
        "manifest:runtime-spec-peer",
        "driver:artifact-spec-runtime",
        "portable-live-driver:artifact-spec-runtime-dispatch-driver",
        "runtime-adapter:runtime_spec_peer",
        "runtime-adapter-invocation:invoke_spec_runtime_dispatch",
        "trace:spec-runtime-dispatch"
      ]),
      metadata: expect.objectContaining({
        liveReplay: true,
        liveSource: "runtime_adapter_dispatch_driver",
        driverId: "artifact-spec-runtime-dispatch-driver",
        adapterId: "runtime_spec_peer",
        invocationId: "invoke_spec_runtime_dispatch"
      })
    });
  });
});

function traceFor(id: string, protocol: string, timestamp: string): InteractionTrace {
  return {
    id: `trace-${id}`,
    endpoints: [
      { id: `${id}-user`, kind: "human", agentId: "user", name: "User", transports: [protocol], metadata: { protocol } },
      { id: `${id}-agent`, kind: "agent", agentId: "agent", name: "Agent", transports: [protocol], metadata: { protocol } }
    ],
    events: [{
      id: `event-${id}`,
      kind: "agent.message.sent",
      timestamp,
      message: {
        id: `message-${id}`,
        from: { id: `${id}-user`, kind: "human", agentId: "user", name: "User" },
        to: { id: `${id}-agent`, kind: "agent", agentId: "agent", name: "Agent" },
        intent: "request",
        content: "Create a rollback-safe release plan.",
        timestamp,
        metadata: { protocol }
      },
      metadata: { protocol }
    }],
    startedAt: timestamp,
    metadata: { protocol }
  };
}

function realtimeEvent(sessionId: string, kind: RealtimeEvent["kind"], data: RealtimeEvent["data"], timestamp: string): RealtimeEvent {
  return {
    id: `evt_${kind.replace(/[^a-z0-9]+/gi, "_")}_${timestamp}`,
    sessionId,
    kind,
    timestamp,
    data
  };
}

function proofFor(id: string) {
  return createOmegaEvidenceProofReceipt({
    generatedAt: "2026-06-05T00:02:00.000Z",
    surface: "portable-replay",
    subject: { kind: "agent_run", id },
    checks: [{
      id: "semantic_output",
      status: "passed",
      assertions: ["The run produced the same semantic output."]
    }],
    metrics: { assertions: 1 }
  });
}
