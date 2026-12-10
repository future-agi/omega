import { describe, expect, it } from "vitest";
import {
  createOmegaBuiltInEncodingCodecDescriptors,
  createOmegaEncodingCodecDescriptor,
  createOmegaPortableConformanceMatrix,
  createOmegaPortableConformanceProofReceipt,
  createOmegaPortableTraceEqualityProofReceipt,
  createOmegaTransportBinding,
  createOmegaTransportBindingFromRealtimeDescriptor,
  createOmegaTransportBindingFromRoboticsDescriptor,
  createOmegaTransportBindingFromRuntimeAdapterManifest,
  createOmegaWireContract,
  decodeOmegaPortablePayload,
  encodeOmegaPortablePayload,
  negotiateOmegaPortableInteraction,
  omegaPortableFingerprint,
  omegaPortableSemanticTraceFingerprint
} from "./transport-common.js";
import { createOmegaEvidenceProofReceipt } from "./proof-receipts.js";
import { createOmegaRuntimeAdapterManifest } from "./runtime-adapters.js";
import {
  getOmegaSchemaArtifactDefinition,
  planOmegaSchemaMigration
} from "./schema-versioning.js";

describe("Omega portable interaction contracts", () => {
  it("creates stable wire-contract fingerprints from canonical primitive shapes", () => {
    const left = createOmegaWireContract({
      id: "omega-native-agent-wire",
      version: "2026-06-05",
      generatedAt: "2026-06-05T00:00:00.000Z",
      primitiveKinds: ["agent_message", "agent_task", "proof_receipt", "realtime_turn"],
      requiredCapabilities: ["agent_message", "agent_task", "duplex", "interrupt", "proof_receipt"],
      requiredModalities: ["text", "audio", "event"],
      supportedEncodings: ["json"],
      schemaArtifacts: [{
        b: ["agent_task", "realtime_turn"],
        a: { required: true }
      }],
      evidenceRefs: ["schema:agent-interaction", "schema:runtime-adapter"]
    });
    const right = createOmegaWireContract({
      id: "omega-native-agent-wire",
      version: "2026-06-05",
      generatedAt: "2026-06-05T00:00:00.000Z",
      primitiveKinds: ["agent_message", "agent_task", "proof_receipt", "realtime_turn"],
      requiredCapabilities: ["agent_message", "agent_task", "duplex", "interrupt", "proof_receipt"],
      requiredModalities: ["text", "audio", "event"],
      supportedEncodings: ["json"],
      schemaArtifacts: [{
        a: { required: true },
        b: ["agent_task", "realtime_turn"]
      }],
      evidenceRefs: ["schema:agent-interaction", "schema:runtime-adapter"]
    });

    expect(left.schemaFingerprint).toBe(right.schemaFingerprint);
    expect(left.fingerprint).toBe(right.fingerprint);
    expect(omegaPortableFingerprint(left)).toBe(omegaPortableFingerprint(right));
  });

  it("fails closed when a transport binding cannot carry required capabilities or modalities", () => {
    const wireContract = createOmegaWireContract({
      id: "omega-duplex-wire",
      primitiveKinds: ["agent_message", "proof_receipt", "realtime_turn"],
      requiredCapabilities: ["agent_message", "duplex", "interrupt", "proof_receipt"],
      requiredModalities: ["text", "audio", "event"],
      supportedEncodings: ["json"]
    });
    const textOnly = createOmegaTransportBinding({
      id: "http-worker-adapter",
      family: "discrete_invocation",
      transportProtocol: "http",
      capabilities: ["agent_message", "proof_receipt"],
      modalities: ["text", "event"],
      supportedEncodings: ["json"]
    });

    const handshake = negotiateOmegaPortableInteraction({
      wireContract,
      transportBindings: [textOnly],
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })]
    });

    expect(handshake.status).toBe("blocked");
    expect(handshake.transportBindingId).toBe("http-worker-adapter");
    expect(handshake.missingCapabilities).toEqual(["duplex", "interrupt"]);
    expect(handshake.missingModalities).toEqual(["audio"]);
    expect(handshake.reasons).toEqual(expect.arrayContaining([
      "Missing transport capability: duplex.",
      "Missing transport capability: interrupt.",
      "Missing transport modality: audio."
    ]));
  });

  it("round-trips portable payloads through canonical JSON and CBOR codecs with stable checksums", () => {
    const left = {
      b: ["audio", { hz: 16_000, ok: true, values: [null] }],
      a: 1
    };
    const right = {
      a: 1,
      b: ["audio", { values: [null], ok: true, hz: 16_000 }]
    };
    const descriptors = createOmegaBuiltInEncodingCodecDescriptors();
    const cbor = descriptors.find((codec) => codec.encoding === "cbor");
    const jsonPayload = encodeOmegaPortablePayload({ value: left, codec: "json" });
    const leftCborPayload = encodeOmegaPortablePayload({ value: left, codec: "cbor" });
    const rightCborPayload = encodeOmegaPortablePayload({ value: right, codec: "cbor" });

    expect(cbor).toMatchObject({
      encoding: "cbor",
      mediaType: "application/cbor",
      deterministic: true,
      canonical: true,
      binary: true
    });
    expect(decodeOmegaPortablePayload({ payload: jsonPayload })).toEqual(left);
    expect(decodeOmegaPortablePayload({ payload: leftCborPayload })).toEqual(left);
    expect(leftCborPayload.bytesBase64).toBe(rightCborPayload.bytesBase64);
    expect(leftCborPayload.checksum).toBe(rightCborPayload.checksum);
    expect(leftCborPayload.binary).toBe(true);
    expect(leftCborPayload.mediaType).toBe("application/cbor");

    expect(() => decodeOmegaPortablePayload({
      payload: {
        ...leftCborPayload,
        checksum: "bad-checksum"
      }
    })).toThrow("checksum mismatch");
  });

  it("negotiates CBOR as a non-JSON canonical codec in portable conformance", () => {
    const wireContract = createOmegaWireContract({
      id: "binary-agent-wire",
      primitiveKinds: ["agent_message", "proof_receipt"],
      requiredCapabilities: ["agent_message", "proof_receipt", "binary_frame"],
      requiredModalities: ["text", "event"],
      supportedEncodings: ["cbor"],
      evidenceRefs: ["schema:binary-agent-wire"]
    });
    const binding = createOmegaTransportBinding({
      id: "binary-room-binding",
      family: "continuous_duplex",
      transportProtocol: "webrtc-datachannel",
      capabilities: ["agent_message", "proof_receipt", "binary_frame", "ordered_delivery"],
      modalities: ["text", "event"],
      supportedEncodings: ["cbor"],
      evidenceRefs: ["receipt:binary-room-binding"]
    });
    const handshake = negotiateOmegaPortableInteraction({
      wireContract,
      transportBindings: [binding],
      codecs: createOmegaBuiltInEncodingCodecDescriptors()
    });
    const matrix = createOmegaPortableConformanceMatrix({
      wireContract,
      transportBindings: [binding],
      codecs: createOmegaBuiltInEncodingCodecDescriptors()
    });

    expect(handshake.status).toBe("ready");
    expect(handshake.codecId).toBe("omega-canonical-cbor");
    expect(handshake.sharedEncodings).toEqual(["cbor"]);
    expect(matrix.status).toBe("passed");
    expect(matrix.cells[0]).toMatchObject({
      encoding: "cbor",
      status: "passed",
      fingerprintEquivalent: true
    });
  });

  it("builds a cross-transport conformance matrix over continuous and discrete families", () => {
    const wireContract = createOmegaWireContract({
      id: "omega-agent-society-wire",
      primitiveKinds: ["agent_message", "agent_task", "context_lease", "commitment", "proof_receipt"],
      requiredCapabilities: ["agent_message", "agent_task", "context_lease", "commitment", "proof_receipt", "ordered_delivery"],
      requiredModalities: ["text", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["eval:portable-agent-society"]
    });
    const continuous = createOmegaTransportBinding({
      id: "duplex-room-binding",
      family: "continuous_duplex",
      transportProtocol: "webrtc",
      capabilities: ["agent_message", "agent_task", "context_lease", "commitment", "proof_receipt", "ordered_delivery", "duplex"],
      modalities: ["text", "audio", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:duplex-room-conformance"]
    });
    const discrete = createOmegaTransportBinding({
      id: "http-runtime-binding",
      family: "discrete_invocation",
      transportProtocol: "http",
      capabilities: ["agent_message", "agent_task", "context_lease", "proof_receipt"],
      modalities: ["text", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:http-runtime-conformance"]
    });
    const matrix = createOmegaPortableConformanceMatrix({
      wireContract,
      transportBindings: [continuous, discrete],
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })],
      generatedAt: "2026-06-05T00:00:00.000Z"
    });

    expect(matrix.status).toBe("failed");
    expect(matrix.requiredCells).toBe(2);
    expect(matrix.passedCells).toBe(1);
    expect(matrix.failedCells).toBe(1);
    expect(matrix.cells).toEqual([
      expect.objectContaining({
        transportBindingId: "duplex-room-binding",
        status: "passed",
        fingerprintEquivalent: true
      }),
      expect.objectContaining({
        transportBindingId: "http-runtime-binding",
        status: "failed",
        missingCapabilities: ["commitment", "ordered_delivery"]
      })
    ]);
  });

  it("projects realtime descriptors and runtime adapter manifests into the same transport-binding contract", () => {
    const realtimeBinding = createOmegaTransportBindingFromRealtimeDescriptor({
      id: "room-provider",
      name: "Room Provider",
      provider: "omega-room",
      runtimes: ["browser", "server"],
      protocols: ["webrtc", "websocket"],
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
      },
      requiredEnv: ["OMEGA_ROOM_API_KEY"],
      metadata: { evidenceRefs: ["receipt:room-provider-conformance"] }
    });
    const runtimeManifest = createOmegaRuntimeAdapterManifest({
      id: "openapi-worker-runtime",
      name: "OpenAPI Worker Runtime",
      kind: "agent_runtime",
      runtimeProtocols: ["openapi"],
      modalities: ["text", "event"],
      capabilities: ["agent_run", "tool_call", "streaming", "trace_export", "eval_export", "secret_binding", "sandbox"],
      auth: ["api_key"],
      endpoint: "https://runtime.example.test",
      requiredCredentialRefs: ["credential:worker-runtime"],
      requiredSecretRefs: ["secret:worker-runtime"],
      evidenceRefs: ["receipt:openapi-worker-conformance"]
    });
    const runtimeBinding = createOmegaTransportBindingFromRuntimeAdapterManifest(runtimeManifest);

    expect(realtimeBinding).toMatchObject({
      family: "continuous_duplex",
      transportProtocol: "webrtc",
      runtime: "browser",
      modalities: ["text", "audio", "event"],
      capabilities: expect.arrayContaining([
        "agent_message",
        "agent_task",
        "streaming",
        "duplex",
        "interrupt",
        "handoff",
        "auth_binding",
        "binary_frame",
        "multimodal_input",
        "multimodal_output",
        "ordered_delivery"
      ]),
      evidenceRefs: ["receipt:room-provider-conformance"]
    });
    expect(runtimeBinding).toMatchObject({
      family: "discrete_invocation",
      transportProtocol: "openapi",
      runtime: "agent_runtime",
      endpoint: "https://runtime.example.test",
      modalities: ["text", "event"],
      capabilities: expect.arrayContaining([
        "agent_task",
        "agent_message",
        "tool_call",
        "streaming",
        "trace_export",
        "proof_receipt",
        "auth_binding",
        "sandbox"
      ]),
      evidenceRefs: ["receipt:openapi-worker-conformance"]
    });

    const wireContract = createOmegaWireContract({
      id: "projected-runtime-wire",
      primitiveKinds: ["agent_message", "agent_task", "proof_receipt"],
      requiredCapabilities: ["agent_message", "agent_task", "streaming", "auth_binding"],
      requiredModalities: ["text", "event"],
      supportedEncodings: ["json"]
    });
    const matrix = createOmegaPortableConformanceMatrix({
      wireContract,
      transportBindings: [realtimeBinding, runtimeBinding],
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })]
    });

    expect(matrix.status).toBe("passed");
    expect(matrix.passedCells).toBe(2);
  });

  it("projects robotics sensor/action descriptors into portable continuous-duplex bindings", () => {
    const binding = createOmegaTransportBindingFromRoboticsDescriptor({
      id: "warehouse-arm-ros2",
      name: "Warehouse Arm ROS2 Adapter",
      provider: "ros2",
      robotId: "arm-7",
      runtime: "ros2-node",
      protocols: ["ros2", "dds"],
      sensorModalities: ["event", "video", "audio"],
      actuatorModalities: ["event"],
      capabilities: {
        sensorStream: true,
        telemetry: true,
        actuatorCommand: true,
        actionGoal: true,
        binaryFrames: true,
        multimodalInput: true,
        multimodalOutput: true,
        emergencyStop: true,
        auth: true,
        sandbox: true,
        safetyEnvelope: true,
        proofReceipt: true,
        traceExport: true
      },
      requiredEnv: ["ROS_DOMAIN_ID", "OMEGA_ROBOT_TOKEN"],
      evidenceRefs: ["receipt:warehouse-arm-ros2-conformance"]
    }, {
      supportedEncodings: ["cbor"]
    });

    expect(binding).toMatchObject({
      family: "continuous_duplex",
      transportProtocol: "ros2",
      runtime: "ros2-node",
      modalities: ["event", "video", "audio"],
      supportedEncodings: ["cbor"],
      evidenceRefs: ["receipt:warehouse-arm-ros2-conformance"],
      capabilities: expect.arrayContaining([
        "agent_message",
        "agent_task",
        "tool_call",
        "streaming",
        "duplex",
        "interrupt",
        "trace_export",
        "proof_receipt",
        "ordered_delivery",
        "auth_binding",
        "binary_frame",
        "multimodal_input",
        "multimodal_output",
        "sandbox"
      ])
    });

    const wireContract = createOmegaWireContract({
      id: "robotics-stream-action-wire",
      primitiveKinds: ["agent_message", "agent_task", "proof_receipt", "robotics_sensor_event", "robotics_action_goal"],
      requiredCapabilities: [
        "agent_message",
        "agent_task",
        "tool_call",
        "streaming",
        "ordered_delivery",
        "binary_frame",
        "multimodal_input",
        "multimodal_output",
        "interrupt",
        "auth_binding",
        "sandbox",
        "proof_receipt"
      ],
      requiredModalities: ["event", "video", "audio"],
      supportedEncodings: ["cbor"],
      evidenceRefs: ["schema:robotics-stream-action-wire"]
    });
    const matrix = createOmegaPortableConformanceMatrix({
      wireContract,
      transportBindings: [binding],
      codecs: createOmegaBuiltInEncodingCodecDescriptors()
    });

    expect(matrix.status).toBe("passed");
    expect(matrix.cells[0]).toMatchObject({
      transportBindingId: "warehouse-arm-ros2.transport-binding",
      encoding: "cbor",
      status: "passed",
      fingerprintEquivalent: true
    });
  });

  it("projects robotics service-only descriptors into discrete invocation bindings", () => {
    const binding = createOmegaTransportBindingFromRoboticsDescriptor({
      id: "inspection-robot-services",
      provider: "robot-service-gateway",
      protocols: ["grpc"],
      serviceModalities: ["event", "text"],
      capabilities: {
        serviceCall: true,
        auth: true,
        sandbox: true,
        proofReceipt: true
      },
      requiredCredentialRefs: ["credential:inspection-robot"],
      evidenceRefs: ["receipt:inspection-robot-service-conformance"]
    });
    const wireContract = createOmegaWireContract({
      id: "robotics-service-wire",
      primitiveKinds: ["agent_task", "tool_call", "proof_receipt", "robotics_service_call"],
      requiredCapabilities: ["agent_message", "agent_task", "tool_call", "auth_binding", "sandbox", "proof_receipt"],
      requiredModalities: ["event", "text"],
      supportedEncodings: ["json"]
    });
    const matrix = createOmegaPortableConformanceMatrix({
      wireContract,
      transportBindings: [binding],
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })]
    });

    expect(binding).toMatchObject({
      family: "discrete_invocation",
      transportProtocol: "grpc",
      modalities: ["event", "text"],
      capabilities: expect.arrayContaining([
        "agent_message",
        "agent_task",
        "tool_call",
        "auth_binding",
        "sandbox",
        "proof_receipt"
      ])
    });
    expect(matrix.status).toBe("passed");
    expect(matrix.passedCells).toBe(1);
  });

  it("fails closed when a robotics binding omits required binary sensors or modalities", () => {
    const binding = createOmegaTransportBindingFromRoboticsDescriptor({
      id: "telemetry-only-robot",
      protocols: ["mqtt"],
      sensorModalities: ["event"],
      capabilities: {
        sensorStream: true,
        telemetry: true
      }
    });
    const wireContract = createOmegaWireContract({
      id: "robotics-video-wire",
      primitiveKinds: ["agent_message", "robotics_sensor_event"],
      requiredCapabilities: ["agent_message", "streaming", "binary_frame", "multimodal_input"],
      requiredModalities: ["event", "video"],
      supportedEncodings: ["json"]
    });
    const handshake = negotiateOmegaPortableInteraction({
      wireContract,
      transportBindings: [binding],
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })]
    });

    expect(handshake.status).toBe("blocked");
    expect(handshake.missingCapabilities).toEqual(["binary_frame"]);
    expect(handshake.missingModalities).toEqual(["video"]);
    expect(handshake.reasons).toEqual(expect.arrayContaining([
      "Missing transport capability: binary_frame.",
      "Missing transport modality: video."
    ]));
  });

  it("turns a portable conformance matrix into a release-bound proof receipt", () => {
    const wireContract = createOmegaWireContract({
      id: "release-portable-wire",
      primitiveKinds: ["agent_message", "agent_task", "proof_receipt"],
      requiredCapabilities: ["agent_message", "agent_task", "streaming", "proof_receipt"],
      requiredModalities: ["text", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:agent-message"]
    });
    const continuous = createOmegaTransportBinding({
      id: "release-room-binding",
      family: "continuous_duplex",
      transportProtocol: "webrtc",
      capabilities: ["agent_message", "agent_task", "streaming", "proof_receipt", "duplex"],
      modalities: ["text", "audio", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:room-binding"]
    });
    const discrete = createOmegaTransportBinding({
      id: "release-worker-binding",
      family: "discrete_invocation",
      transportProtocol: "openapi",
      capabilities: ["agent_message", "agent_task", "streaming", "proof_receipt"],
      modalities: ["text", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:worker-binding"]
    });
    const matrix = createOmegaPortableConformanceMatrix({
      wireContract,
      transportBindings: [continuous, discrete],
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })],
      generatedAt: "2026-06-05T00:00:00.000Z"
    });

    const receipt = createOmegaPortableConformanceProofReceipt({
      matrix,
      transportBindings: [continuous, discrete],
      releaseId: "release-portable-1",
      requiredFamilies: ["continuous_duplex", "discrete_invocation"],
      requireCrossFamily: true,
      requiredEvidenceRefs: ["schema:agent-message"],
      generatedAt: "2026-06-05T00:00:01.000Z"
    });

    expect(receipt).toMatchObject({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      surface: "portable-common-layer",
      subject: {
        kind: "portable_conformance_matrix",
        ref: "release-portable-1"
      },
      metrics: expect.objectContaining({
        requiredCells: 2,
        passedCells: 2,
        failedCells: 0,
        transportFamilies: 2,
        releaseBound: true
      })
    });
    expect(receipt.checks.map((check) => [check.id, check.status])).toEqual([
      ["portable_matrix_passed", "passed"],
      ["fingerprint_equivalence", "passed"],
      ["transport_binding_details", "passed"],
      ["transport_family_coverage", "passed"],
      ["release_evidence_refs_bound", "passed"],
      ["release_binding", "passed"]
    ]);
  });

  it("proves semantic trace and proof receipt equality across transport families", () => {
    const wireContract = createOmegaWireContract({
      id: "trace-equality-wire",
      primitiveKinds: ["agent_message", "proof_receipt"],
      requiredCapabilities: ["agent_message", "proof_receipt"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:agent-message"]
    });
    const continuous = createOmegaTransportBinding({
      id: "trace-room-binding",
      family: "continuous_duplex",
      transportProtocol: "webrtc",
      capabilities: ["agent_message", "proof_receipt", "duplex"],
      modalities: ["text", "audio"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:room"]
    });
    const discrete = createOmegaTransportBinding({
      id: "trace-http-binding",
      family: "discrete_invocation",
      transportProtocol: "openapi",
      capabilities: ["agent_message", "proof_receipt"],
      modalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:http"]
    });
    const matrix = createOmegaPortableConformanceMatrix({
      wireContract,
      transportBindings: [continuous, discrete],
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })]
    });
    const roomTrace = {
      id: "trace-room-transport-specific",
      conversationId: "conversation-1",
      endpoints: [
        { id: "room-user-ep", kind: "human", name: "User", agentId: "user", transports: ["webrtc"], metadata: { provider: "room" } },
        { id: "room-agent-ep", kind: "agent", name: "Omega", agentId: "omega-agent", transports: ["webrtc"], metadata: { provider: "room" } }
      ],
      events: [
        {
          id: "room-event-1",
          kind: "agent.message.sent",
          timestamp: "2026-06-05T00:00:01.000Z",
          message: {
            id: "room-message-1",
            conversationId: "conversation-1",
            from: { id: "room-user-ep", kind: "human", agentId: "user", name: "User" },
            to: { id: "room-agent-ep", kind: "agent", agentId: "omega-agent", name: "Omega" },
            intent: "request",
            content: "Summarize the release risk.",
            contentSummary: "Summarize the release risk.",
            timestamp: "2026-06-05T00:00:01.000Z",
            metadata: { realtimeEventId: "evt-room-1", protocol: "omega.realtime" }
          },
          metadata: { protocol: "omega.realtime" }
        },
        {
          id: "room-event-2",
          kind: "agent.message.sent",
          timestamp: "2026-06-05T00:00:02.000Z",
          message: {
            id: "room-message-2",
            conversationId: "conversation-1",
            from: { id: "room-agent-ep", kind: "agent", agentId: "omega-agent", name: "Omega" },
            to: { id: "room-user-ep", kind: "human", agentId: "user", name: "User" },
            intent: "response",
            content: "Risk is low: all required gates passed.",
            contentSummary: "Risk is low: all required gates passed.",
            timestamp: "2026-06-05T00:00:02.000Z",
            metadata: { realtimeEventId: "evt-room-2", protocol: "omega.realtime" }
          },
          metadata: { protocol: "omega.realtime" }
        }
      ],
      startedAt: "2026-06-05T00:00:01.000Z",
      endedAt: "2026-06-05T00:00:03.000Z",
      metadata: { protocol: "omega.realtime", transportBindingId: "trace-room-binding" }
    } as const;
    const httpTrace = {
      ...roomTrace,
      id: "trace-http-transport-specific",
      endpoints: [
        { id: "http-user-ep", kind: "human", name: "User", agentId: "user", transports: ["https"], metadata: { provider: "http" } },
        { id: "http-agent-ep", kind: "agent", name: "Omega", agentId: "omega-agent", transports: ["https"], metadata: { provider: "http" } }
      ],
      events: roomTrace.events.map((event, index) => ({
        ...event,
        id: `http-event-${index + 1}`,
        timestamp: `2026-06-05T00:01:0${index + 1}.000Z`,
        message: {
          ...event.message,
          id: `http-message-${index + 1}`,
          from: event.message.from.agentId === "user"
            ? { id: "http-user-ep", kind: "human", agentId: "user", name: "User" }
            : { id: "http-agent-ep", kind: "agent", agentId: "omega-agent", name: "Omega" },
          to: event.message.to.agentId === "user"
            ? { id: "http-user-ep", kind: "human", agentId: "user", name: "User" }
            : { id: "http-agent-ep", kind: "agent", agentId: "omega-agent", name: "Omega" },
          timestamp: `2026-06-05T00:01:0${index + 1}.000Z`,
          metadata: { requestId: `http-${index + 1}`, protocol: "openapi" }
        },
        metadata: { protocol: "openapi" }
      })),
      startedAt: "2026-06-05T00:01:01.000Z",
      endedAt: "2026-06-05T00:01:03.000Z",
      metadata: { protocol: "openapi", transportBindingId: "trace-http-binding" }
    } as const;
    const roomProof = createOmegaEvidenceProofReceipt({
      generatedAt: "2026-06-05T00:00:04.000Z",
      surface: "portable-run",
      subject: { kind: "agent_run", id: "room-run" },
      checks: [{ id: "answer_quality", status: "passed", assertions: ["Answer names release risk."] }],
      metrics: { assertions: 1 }
    });
    const httpProof = createOmegaEvidenceProofReceipt({
      generatedAt: "2026-06-05T00:01:04.000Z",
      surface: "portable-run",
      subject: { kind: "agent_run", id: "http-run" },
      checks: [{ id: "answer_quality", status: "passed", assertions: ["Answer names release risk."] }],
      metrics: { assertions: 1 }
    });

    expect(omegaPortableSemanticTraceFingerprint(roomTrace)).toBe(omegaPortableSemanticTraceFingerprint(httpTrace));

    const receipt = createOmegaPortableTraceEqualityProofReceipt({
      wireContract,
      matrix,
      releaseId: "trace-equality-release",
      requireProofReceiptEquality: true,
      cases: [
        { id: "room", transportBinding: continuous, trace: roomTrace, proofReceipt: roomProof, evidenceRefs: ["trace:room"] },
        { id: "http", transportBinding: discrete, trace: httpTrace, proofReceipt: httpProof, evidenceRefs: ["trace:http"] }
      ],
      generatedAt: "2026-06-05T00:02:00.000Z"
    });

    expect(receipt).toMatchObject({
      status: "passed",
      subject: { kind: "portable_trace_equality", ref: "trace-equality-release" },
      metrics: expect.objectContaining({
        cases: 2,
        transportFamilies: 2,
        semanticTraceEqual: true,
        proofReceiptEqual: true,
        releaseBound: true
      })
    });
    expect(receipt.checks.map((check) => [check.id, check.status])).toEqual([
      ["trace_case_count", "passed"],
      ["transport_family_coverage", "passed"],
      ["semantic_trace_equality", "passed"],
      ["proof_receipt_equality", "passed"],
      ["matrix_cell_binding", "passed"],
      ["release_binding", "passed"]
    ]);
  });

  it("ignores realtime operational ids in semantic trace projections", () => {
    const leftTrace = {
      id: "trace-realtime-left",
      conversationId: "rt-conversation",
      endpoints: [
        { id: "operator-left", kind: "human", name: "Operator" },
        { id: "agent-left", kind: "agent", agentId: "omega-agent", name: "Omega" }
      ],
      events: realtimeOperationalTraceEvents("rt_turn_left", "run_left", "trace_left")
    } as const;
    const rightTrace = {
      ...leftTrace,
      id: "trace-realtime-right",
      endpoints: [
        { id: "operator-right", kind: "human", name: "Operator" },
        { id: "agent-right", kind: "agent", agentId: "omega-agent", name: "Omega" }
      ],
      events: realtimeOperationalTraceEvents("rt_turn_right", "run_right", "trace_right")
    } as const;

    expect(omegaPortableSemanticTraceFingerprint(leftTrace)).toBe(omegaPortableSemanticTraceFingerprint(rightTrace));
  });

  it("fails trace equality when semantic content diverges", () => {
    const binding = createOmegaTransportBinding({
      id: "same-family-binding",
      family: "discrete_invocation",
      transportProtocol: "http",
      capabilities: ["agent_message"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const baseTrace = {
      id: "trace-a",
      endpoints: [],
      events: [{
        id: "event-a",
        kind: "agent.message.sent",
        timestamp: "2026-06-05T00:00:00.000Z",
        message: {
          id: "message-a",
          from: { id: "user", kind: "human", agentId: "user" },
          to: { id: "agent", kind: "agent", agentId: "agent" },
          intent: "request",
          content: "Run the safe plan.",
          timestamp: "2026-06-05T00:00:00.000Z"
        }
      }],
      startedAt: "2026-06-05T00:00:00.000Z"
    } as const;
    const divergedTrace = {
      ...baseTrace,
      id: "trace-b",
      events: [{
        ...baseTrace.events[0],
        id: "event-b",
        message: {
          ...baseTrace.events[0].message,
          id: "message-b",
          content: "Run the risky plan."
        }
      }]
    } as const;

    const receipt = createOmegaPortableTraceEqualityProofReceipt({
      requireCrossFamily: false,
      cases: [
        { id: "a", transportBinding: binding, trace: baseTrace },
        { id: "b", transportBinding: binding, trace: divergedTrace }
      ]
    });

    expect(receipt.status).toBe("failed");
    expect(receipt.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "semantic_trace_equality",
        status: "failed"
      })
    ]));
  });

  it("registers portable contract artifacts in schema migration policy", () => {
    expect(getOmegaSchemaArtifactDefinition("wire_contract").requiredMigrationGates).toContain("cross_transport_conformance");
    expect(getOmegaSchemaArtifactDefinition("transport_binding").requiredMigrationGates).toContain("portable_handshake");
    expect(getOmegaSchemaArtifactDefinition("encoding_codec").requiredMigrationGates).toContain("fingerprint_equivalence");

    const plan = planOmegaSchemaMigration({
      artifactKind: "wire_contract",
      sourceVersion: "2026-01-01",
      targetVersion: "2026-06-05",
      createdAt: "2026-06-05T00:00:00.000Z"
    });

    expect(plan.status).toBe("migration_required");
    expect(plan.requiredGates.map((gate) => gate.id)).toEqual([
      "schema_parser",
      "portable_handshake",
      "cross_transport_conformance",
      "release_binding"
    ]);
  });
});

function realtimeOperationalTraceEvents(turnId: string, runId: string, traceId: string) {
  return [
    {
      id: `event-commit-${turnId}`,
      kind: "agent.message.sent",
      timestamp: "2026-06-05T00:00:01.000Z",
      message: {
        id: `message-commit-${turnId}`,
        conversationId: "rt-conversation",
        taskId: turnId,
        from: { id: "operator", kind: "human", name: "Operator" },
        to: { id: "agent", kind: "agent", agentId: "omega-agent", name: "Omega" },
        intent: "request",
        content: [{
          type: "event",
          name: "realtime.turn.committed",
          payload: {
            turnId,
            turnIndex: 1,
            inputParts: [{ type: "text", length: 42 }],
            metadata: { transportBindingId: "binding-specific" }
          }
        }],
        contentSummary: "[event:realtime.turn.committed]",
        timestamp: "2026-06-05T00:00:01.000Z",
        metadata: {
          protocol: "omega-realtime-session-portable-replay-driver/v0",
          realtimeKind: "realtime.turn.committed"
        }
      }
    },
    {
      id: `event-complete-${turnId}`,
      kind: "agent.message.sent",
      timestamp: "2026-06-05T00:00:02.000Z",
      message: {
        id: `message-complete-${turnId}`,
        conversationId: "rt-conversation",
        taskId: turnId,
        from: { id: "agent", kind: "agent", agentId: "omega-agent", name: "Omega" },
        to: { id: "operator", kind: "human", name: "Operator" },
        intent: "response",
        content: [{
          type: "event",
          name: "realtime.response.completed",
          payload: {
            turnId,
            turnIndex: 1,
            runId,
            traceId,
            interrupted: false,
            output: { type: "text", length: 10 }
          }
        }],
        contentSummary: "[event:realtime.response.completed]",
        timestamp: "2026-06-05T00:00:02.000Z",
        metadata: {
          protocol: "omega-realtime-session-portable-replay-driver/v0",
          realtimeKind: "realtime.response.completed"
        }
      }
    }
  ] as const;
}
