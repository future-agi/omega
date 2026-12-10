import { describe, expect, it } from "vitest";
import {
  createAgentEndpoint,
  createOmegaPortableTraceReplayCaseFromRealtimeDriver,
  createOmegaTransportBinding,
  createOmegaWireContract,
  createRealtimeRoomDataChannelAdapter,
  createStaticOmegaSecretProvider,
  OmegaRuntime,
  ProviderRegistry,
  runOmegaPortableTraceReplay,
  type AgentSpec,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RealtimeDataChannelOutgoingMessage,
  type RealtimeRoomMediaKind
} from "@omega/core";
import {
  createOmegaRealtimeAdapterBinding,
  createOmegaRealtimeAdapterDescriptor,
  createOmegaRealtimeSessionPortableReplayDriver,
  OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL,
  createOmegaRealtimeProviderAdapter,
  OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
  omegaRealtimeAdapterConformanceReportToProofReceipt,
  omegaRealtimeAdapterConformanceReportToReleaseEvidence,
  runOmegaRealtimeProviderConformanceKit,
  runOmegaRealtimeAdapterConformance,
  resolveOmegaRealtimeAdapterCredentials
} from "./index.js";

class RecordingProvider implements ModelProvider {
  readonly id = "recording";
  readonly supports = ["text", "audio", "event"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "adapter ok" };
  }
}

class FakeRealtimeRoom {
  readonly published: { readonly data: Uint8Array; readonly options?: unknown }[] = [];
  readonly localParticipant = {
    publishData: async (data: Uint8Array, options?: unknown) => {
      this.published.push({ data, options });
    }
  };

  private readonly listeners = new Map<string, Set<(...args: unknown[]) => unknown>>();

  on(event: string, listener: (...args: unknown[]) => unknown): this {
    const listeners = this.listeners.get(event) ?? new Set<(...args: unknown[]) => unknown>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => unknown): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  async emitData(data: Uint8Array | string, participant: JsonObject = { identity: "caller" }): Promise<void> {
    const listeners = [...(this.listeners.get("dataReceived") ?? [])];
    await Promise.all(listeners.map((listener) => Promise.resolve(listener(data, participant, "reliable", "omega.realtime"))));
  }
}

class FakeRealtimeMediaTrack {
  readonly id: string;
  readonly kind: RealtimeRoomMediaKind;
  readonly mimeType: string;
  readonly participantIdentity: string;
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => unknown>>();

  constructor(options: {
    readonly id: string;
    readonly kind: RealtimeRoomMediaKind;
    readonly mimeType: string;
    readonly participantIdentity: string;
  }) {
    this.id = options.id;
    this.kind = options.kind;
    this.mimeType = options.mimeType;
    this.participantIdentity = options.participantIdentity;
  }

  on(event: string, listener: (...args: unknown[]) => unknown): this {
    const listeners = this.listeners.get(event) ?? new Set<(...args: unknown[]) => unknown>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => unknown): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  async emitFrame(frame: object): Promise<void> {
    const listeners = [...(this.listeners.get("frame") ?? [])];
    await Promise.all(listeners.map((listener) => Promise.resolve(listener(frame))));
  }
}

const adapterConfig = {
  id: "enterprise-realtime-room",
  name: "Enterprise realtime room",
  provider: "enterprise-room",
  credentials: [
    {
      id: "apiKey",
      use: "api_key" as const,
      reference: { name: "OMEGA_ENTERPRISE_ROOM_API_KEY", namespace: "realtime" }
    },
    {
      id: "signingSecret",
      use: "signing_secret" as const,
      reference: { name: "OMEGA_ENTERPRISE_ROOM_SIGNING_SECRET", namespace: "realtime" },
      required: false
    }
  ],
  metadata: {
    region: "iad",
    tier: "enterprise"
  }
};

/**
 * Stand-in probes for every capability and protocol `adapterConfig` declares, for the tests below that
 * are about packaging a run in which every gate passed. They do not exercise anything: what each probe
 * gate does is tested in capability-probes.test.ts, and a real provider passes probes that call it.
 */
const standInProbes = {
  capabilityProbes: Object.fromEntries(
    ["audio", "video", "text", "data", "duplex", "browserClient", "serverWorkers", "telephony", "recording", "ingress", "egress", "handoff"]
      .map((name) => [name, () => ({ ok: true, summary: "stand-in" })])
  ),
  protocolProbes: Object.fromEntries(["webrtc", "sip", "data-channel"].map((name) => [name, () => ({ ok: true, summary: "stand-in" })]))
};
const PROBE_GATE_IDS = [
  "capability_probe:audio", "capability_probe:video", "capability_probe:text", "capability_probe:data", "capability_probe:duplex",
  "capability_probe:browserClient", "capability_probe:serverWorkers", "capability_probe:telephony", "capability_probe:recording",
  "capability_probe:ingress", "capability_probe:egress", "capability_probe:handoff", "capability_probe:interruptionSignals",
  "protocol_probe:webrtc", "protocol_probe:sip", "protocol_probe:data-channel"
];

const realtimeAgent: AgentSpec = {
  id: "realtime-adapter-test-agent",
  name: "Realtime Adapter Test Agent",
  instructions: "Handle realtime media.",
  model: "recording",
  modalities: ["text", "audio", "event"],
  sandbox: { mode: "none" }
};

describe("@omega/realtime-adapter", () => {
  it("creates a provider-neutral realtime descriptor without leaking credential values", () => {
    const descriptor = createOmegaRealtimeAdapterDescriptor(adapterConfig);

    expect(descriptor).toMatchObject({
      id: "enterprise-realtime-room",
      name: "Enterprise realtime room",
      provider: "enterprise-room",
      protocols: ["webrtc", "sip", "data-channel"],
      capabilities: {
        audio: true,
        telephony: true,
        handoff: true,
        interruptionSignals: true
      },
      requiredEnv: ["OMEGA_ENTERPRISE_ROOM_API_KEY"],
      metadata: {
        adapterId: "enterprise-realtime-room",
        credentialIds: ["apiKey", "signingSecret"],
        requiredCredentialIds: ["apiKey"],
        region: "iad"
      }
    });
    expect(JSON.stringify(descriptor)).not.toContain("super-secret");
  });

  it("resolves adapter credential refs and keeps optional missing credentials in review state", async () => {
    const resolution = await resolveOmegaRealtimeAdapterCredentials(
      adapterConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_ROOM_API_KEY: "super-secret"
        }
      }),
      {
        resolvedAt: "2026-05-30T00:00:00.000Z",
        evaluatedAt: "2026-05-30T00:01:00.000Z"
      }
    );

    expect(resolution.status).toBe("review_required");
    expect(resolution.values).toEqual({ apiKey: "super-secret" });
    expect(resolution.requiredCredentialIds).toEqual(["apiKey"]);
    expect(resolution.optionalMissingCredentialIds).toEqual(["signingSecret"]);
    expect(resolution.leaseEvaluation.status).toBe("ready");
    expect(JSON.stringify(resolution.evidence)).not.toContain("super-secret");
  });

  it("blocks readiness when required provider credentials are missing", async () => {
    const resolution = await resolveOmegaRealtimeAdapterCredentials(
      adapterConfig,
      createStaticOmegaSecretProvider({ values: {} })
    );

    expect(resolution.status).toBe("blocked");
    expect(resolution.records.find((record) => record.id === "apiKey")).toMatchObject({
      required: true,
      status: "missing",
      present: false
    });
    expect(resolution.summary).toContain("blocked");
  });

  it("binds SDK-style room/call objects through the Omega realtime ledger", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const track = new FakeRealtimeMediaTrack({
      id: "sdk_audio_track",
      kind: "audio",
      mimeType: "audio/pcm",
      participantIdentity: "caller"
    });
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_realtime_adapter_package_test",
      recordingMode: "content"
    });
    const credentialResolution = await resolveOmegaRealtimeAdapterCredentials(
      adapterConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_ROOM_API_KEY: "super-secret",
          OMEGA_ENTERPRISE_ROOM_SIGNING_SECRET: "signing-secret"
        }
      })
    );
    const controlCalls: Array<{
      readonly reason?: string;
      readonly peerIdentity?: string;
      readonly callId?: string;
      readonly credentialStatus?: string;
    }> = [];

    const binding = createOmegaRealtimeAdapterBinding(adapterConfig, {
      adapter: roomAdapter,
      credentialResolution,
      peer: {
        identity: "caller",
        sid: "PA_caller"
      },
      call: {
        id: "call_enterprise_1",
        provider: "enterprise-room",
        direction: "inbound",
        metadata: { trunk: "support" }
      },
      tracks: [
        {
          id: "sdk-track-binding",
          track,
          commitOnFinalFrame: true,
          commitMetadata: { endpoint: "adapter-package" },
          metadata: { mediaSource: "sdk-track" }
        }
      ],
      statsPollers: [
        {
          id: "sdk-stats",
          source: "provider-stats",
          metadata: { sampleWindowMs: 250 },
          sample() {
            return {
              id: "stats_enterprise_1",
              provider: "enterprise-room",
              participantIdentity: "caller",
              trackId: "sdk_audio_track",
              latencyMs: 42,
              packetLoss: 0.01
            };
          }
        }
      ],
      interruptControllers: [
        {
          id: "sdk-call-control",
          interrupt(context) {
            controlCalls.push({
              ...(context.options.reason !== undefined ? { reason: context.options.reason } : {}),
              peerIdentity: context.peer?.identity,
              callId: context.call?.id,
              credentialStatus: (context.metadata?.adapter as JsonObject | undefined)?.credentialStatus as string | undefined
            });
          }
        }
      ]
    });

    await track.emitFrame({
      data: new Uint8Array([23]),
      sequence: 1,
      timestampMs: 100,
      durationMs: 20,
      final: true
    });

    const userMessage = provider.requests[0]?.messages.find((message: Message) => message.role === "user");
    expect(userMessage?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "Fw==",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            metadata: expect.objectContaining({
              mediaSource: "sdk-track",
              adapter: expect.objectContaining({
                id: "enterprise-realtime-room",
                credentialStatus: "ready",
                resolvedCredentialIds: ["apiKey", "signingSecret"]
              }),
              call: expect.objectContaining({
                id: "call_enterprise_1",
                metadata: { trunk: "support" }
              }),
              peer: expect.objectContaining({
                identity: "caller"
              })
            })
          })
        })
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      endpoint: "adapter-package",
      adapter: {
        id: "enterprise-realtime-room",
        credentialStatus: "ready"
      }
    });

    const stats = await binding.pollTransportStats();
    expect(stats[0]).toMatchObject({
      pollerId: "sdk-stats",
      sampleCount: 1,
      event: {
        data: {
          metadata: {
            adapter: {
              id: "enterprise-realtime-room",
              credentialStatus: "ready"
            },
            sampleWindowMs: 250
          },
          transportStats: [
            {
              id: "stats_enterprise_1",
              latencyMs: 42,
              packetLoss: 0.01,
              metadata: {
                adapter: {
                  id: "enterprise-realtime-room",
                  credentialStatus: "ready"
                }
              }
            }
          ]
        }
      }
    });

    const interrupted = await binding.interrupt({
      source: "transport",
      reason: "caller-barge-in"
    });
    expect(interrupted.propagatedSinkIds).toEqual(["sdk-call-control"]);
    expect(controlCalls).toEqual([
      {
        reason: "caller-barge-in",
        peerIdentity: "caller",
        callId: "call_enterprise_1",
        credentialStatus: "ready"
      }
    ]);
  });

  it("creates a reusable provider adapter facade", async () => {
    const adapter = createOmegaRealtimeProviderAdapter(adapterConfig);
    const resolution = await adapter.resolveCredentials(createStaticOmegaSecretProvider({
      values: {
        OMEGA_ENTERPRISE_ROOM_API_KEY: "super-secret"
      }
    }));

    expect(adapter.descriptor.id).toBe("enterprise-realtime-room");
    expect(adapter.credentials.map((credential) => credential.id)).toEqual(["apiKey", "signingSecret"]);
    expect(resolution.status).toBe("review_required");
  });

  it("runs live realtime sessions as portable trace replay driver cases", async () => {
    const provider = new RecordingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider)
    });
    const transport = createOmegaRealtimeAdapterDescriptor({
      ...adapterConfig,
      id: "portable-replay-session-transport",
      name: "Portable replay session transport",
      provider: "portable-realtime"
    });
    const driver = createOmegaRealtimeSessionPortableReplayDriver({
      id: "portable-replay-session-driver",
      agent: realtimeAgent,
      runtime,
      transport,
      recordingMode: "content",
      inputs: [
        {
          input: "Can this realtime session replay across transports?",
          metadata: { channel: "operator-console" },
          commitMetadata: { endpoint: "portable-driver-test" }
        }
      ],
      metadata: {
        driverLane: "portable-common-layer"
      },
      evidenceRefs: ["driver:realtime-adapter-package"],
      proofReceipt: {
        generatedAt: "2026-06-05T00:00:00.000Z",
        metadata: { fixture: "realtime-adapter-portable-driver" }
      }
    });
    const wireContract = createOmegaWireContract({
      id: "realtime-adapter-portable-driver-wire",
      primitiveKinds: ["agent_message", "proof_receipt"],
      requiredCapabilities: ["agent_message", "trace_export", "proof_receipt"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:realtime-adapter-portable-driver"]
    });
    const roomBinding = createOmegaTransportBinding({
      id: "realtime-adapter-portable-driver-room",
      family: "continuous_duplex",
      transportProtocol: "websocket",
      capabilities: ["agent_message", "trace_export", "proof_receipt", "duplex"],
      modalities: ["text", "audio"],
      supportedEncodings: ["json"],
      evidenceRefs: ["binding:portable-room"]
    });
    const eventStreamBinding = createOmegaTransportBinding({
      id: "realtime-adapter-portable-driver-events",
      family: "event_stream",
      transportProtocol: "sse",
      capabilities: ["agent_message", "trace_export", "proof_receipt", "ordered_delivery"],
      modalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["binding:portable-events"]
    });
    const sessionEndpoint = createAgentEndpoint({
      id: "human:portable-operator",
      kind: "human",
      name: "Portable Operator"
    });
    const agentEndpoint = createAgentEndpoint({
      id: "agent:realtime-adapter-test-agent",
      kind: "agent",
      agentId: realtimeAgent.id,
      name: realtimeAgent.name
    });

    const replay = await runOmegaPortableTraceReplay({
      wireContract,
      releaseId: "realtime-adapter-portable-driver-release",
      requireProofReceiptEquality: false,
      cases: [
        createOmegaPortableTraceReplayCaseFromRealtimeDriver({
          id: "portable-driver-room",
          transportBinding: roomBinding,
          driver,
          sessionId: "rt_realtime_adapter_portable_driver",
          sessionEndpoint,
          agentEndpoint,
          traceId: "trace_realtime_adapter_portable_driver_room"
        }),
        createOmegaPortableTraceReplayCaseFromRealtimeDriver({
          id: "portable-driver-events",
          transportBinding: eventStreamBinding,
          driver,
          sessionId: "rt_realtime_adapter_portable_driver",
          sessionEndpoint,
          agentEndpoint,
          traceId: "trace_realtime_adapter_portable_driver_events"
        })
      ]
    });

    expect(replay).toMatchObject({
      status: "passed",
      requiredCases: 2,
      passedCases: 2,
      failedCases: 0,
      equalityReceipt: {
        status: "passed",
        metrics: expect.objectContaining({
          transportFamilies: 2,
          semanticTraceEqual: true
        })
      }
    });
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]?.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "rt_realtime_adapter_portable_driver",
      portableReplayDriver: expect.objectContaining({
        protocol: OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL,
        driverId: "portable-replay-session-driver",
        wireContractId: "realtime-adapter-portable-driver-wire"
      }),
      endpoint: "portable-driver-test"
    });
    expect(replay.cases).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "portable-driver-room",
        status: "passed",
        metadata: expect.objectContaining({
          protocol: OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL,
          driverId: "portable-replay-session-driver",
          committedTurnCount: 1,
          eventKinds: expect.arrayContaining([
            "realtime.session.started",
            "realtime.input.appended",
            "realtime.turn.committed",
            "realtime.response.completed",
            "realtime.session.closed"
          ])
        })
      })
    ]));
    expect(replay.evidenceRefs).toEqual(expect.arrayContaining([
      "schema:realtime-adapter-portable-driver",
      "binding:portable-room",
      "binding:portable-events",
      "driver:realtime-adapter-package",
      "portable-live-driver:portable-replay-session-driver",
      "realtime-session:rt_realtime_adapter_portable_driver",
      "realtime-session:rt_realtime_adapter_portable_driver:events"
    ]));
  });

  it("packages provider conformance as report, release evidence, and proof receipt", async () => {
    const adapter = createOmegaRealtimeProviderAdapter(adapterConfig);
    const controlCalls: string[] = [];
    const kit = await runOmegaRealtimeProviderConformanceKit({
      provider: adapter,
      secretProvider: createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_ROOM_API_KEY: "super-secret",
          OMEGA_ENTERPRISE_ROOM_SIGNING_SECRET: "signing-secret"
        }
      }),
      bindingFactory({ credentialResolution }) {
        return createOmegaRealtimeAdapterBinding(adapterConfig, {
          adapter: createRealtimeRoomDataChannelAdapter({
            room: new FakeRealtimeRoom(),
            allowedParticipantIdentities: ["caller"],
            topic: "omega.realtime",
            agent: realtimeAgent,
            runtime: new OmegaRuntime({
              providers: new ProviderRegistry().register(new RecordingProvider())
            }),
            sessionId: "session_realtime_provider_kit_test"
          }),
          ...(credentialResolution !== undefined ? { credentialResolution } : {}),
          statsPollers: [
            {
              id: "kit-provider-stats",
              source: "provider-stats",
              sample() {
                return {
                  id: "stats_provider_kit_1",
                  provider: "enterprise-room",
                  latencyMs: 29,
                  packetLoss: 0
                };
              }
            }
          ],
          interruptControllers: [
            {
              id: "kit-call-control",
              interrupt(context) {
                controlCalls.push(context.options.reason ?? "unknown");
              }
            }
          ]
        });
      },
      requiredStatsPollers: 1,
      requiredInterruptSinks: 1,
      requireReadyCredentials: true,
      stats: { minSamples: 1 },
      interrupt: {
        reason: "provider-kit-barge-in",
        expectedSinkIds: ["kit-call-control"]
      },
      ...standInProbes,
      forbiddenSubstrings: ["super-secret", "signing-secret"],
      packageId: "@omega/realtime-adapter",
      adapterFamily: "provider-kit",
      releaseEvidence: {
        metadata: { releaseLane: "external-provider-verification" }
      },
      proofReceipt: {
        surface: "realtime-provider-kit"
      },
      metadata: {
        fixtureId: "provider-kit-smoke"
      }
    });

    expect(kit).toMatchObject({
      protocol: OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      adapterId: "enterprise-realtime-room",
      providerId: "enterprise-room",
      status: "passed",
      ready: true,
      credentialStatus: "ready",
      report: expect.objectContaining({ status: "passed" }),
      releaseEvidence: expect.objectContaining({
        kind: "realtime_provider_conformance",
        status: "passed",
        metadata: expect.objectContaining({
          package: "@omega/realtime-adapter",
          adapterFamily: "provider-kit",
          releaseLane: "external-provider-verification",
          statsSamples: 1,
          interruptSinks: 1
        })
      }),
      proofReceipt: expect.objectContaining({
        protocol: "omega-evidence-proof/v0",
        surface: "realtime-provider-kit",
        subject: expect.objectContaining({
          kind: "realtime_provider_conformance",
          id: "enterprise-realtime-room"
        })
      }),
      summary: expect.objectContaining({
        protocol: OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
        ready: true,
        statsSamples: 1,
        interruptSinks: 1,
        noSecretGate: "passed"
      })
    });
    expect(controlCalls).toEqual(["provider-kit-barge-in"]);
    expect(JSON.stringify(kit)).not.toContain("super-secret");
    expect(JSON.stringify(kit)).not.toContain("signing-secret");
  });

  // doc:621: with no requirements of its own, the kit demanded the room's full transport set, so a
  // web-only or phone-only provider failed protocol, runtime and (phone) capability coverage. A descriptor
  // short of the default set is now held to the transports its own capability flags imply.
  it("holds a web-only or phone-only descriptor to the transports its capabilities imply when no requirements are passed", async () => {
    const web = createOmegaRealtimeAdapterDescriptor({
      id: "web-only", protocols: ["webrtc", "data-channel"], runtimes: ["browser", "server"], capabilities: { telephony: false }
    });
    const phone = createOmegaRealtimeAdapterDescriptor({
      id: "phone-only", protocols: ["sip", "pstn"], runtimes: ["server", "telephony"], capabilities: { video: false, browserClient: false }
    });
    for (const descriptor of [web, phone]) {
      const report = await runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false });
      const gate = (id: string) => report.gates.find((item) => item.id === id);
      expect(gate("protocol_coverage")).toMatchObject({ status: "passed", metadata: { requirementSource: "capabilities" } });
      expect(gate("runtime_coverage")).toMatchObject({ status: "passed", metadata: { requirementSource: "capabilities" } });
      expect(gate("capability_coverage")?.status).toBe("passed");
      // Coverage passes; the declared protocols and capabilities have no probe, so the run is unverified.
      expect(gate(`protocol_probe:${descriptor.protocols[0]}`)?.status).toBe("unverified");
      expect(report.status).toBe("unverified");
    }
    // A descriptor that declares the whole default room set is certified against it, as before.
    const room = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig), stats: false, interrupt: false
    });
    expect(room.gates.find((item) => item.id === "protocol_coverage")).toMatchObject({
      status: "passed", metadata: { requirementSource: "default", requiredProtocols: ["webrtc", "sip", "data-channel"] }
    });
    expect(room.gates.find((item) => item.id === "runtime_coverage")).toMatchObject({
      status: "passed", metadata: { requirementSource: "default", requiredRuntimes: ["browser", "server", "telephony"] }
    });
    const explicit = await runOmegaRealtimeAdapterConformance({ descriptor: web, stats: false, interrupt: false, requiredProtocols: ["sip"] });
    expect(explicit.gates.find((item) => item.id === "protocol_coverage")).toMatchObject({
      status: "failed", metadata: { requirementSource: "options", missingProtocols: ["sip"] }
    });
  });

  it("warns, not fails, when a capability is true only by the adapter's default and no transport backs it", async () => {
    const descriptor = createOmegaRealtimeAdapterDescriptor({ id: "inherits-phone", protocols: ["webrtc", "data-channel"], runtimes: ["browser", "server"] });
    const report = await runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false });
    const gate = (id: string) => report.gates.find((item) => item.id === id);
    expect(gate("protocol_coverage")).toMatchObject({ status: "warning", metadata: { requirementSource: "capabilities", missingProtocols: ["sip|pstn"] } });
    expect(gate("protocol_coverage")?.summary).toContain("inherits telephony: true by default");
    expect(gate("runtime_coverage")).toMatchObject({ status: "warning", metadata: { requirementSource: "capabilities", missingRuntimes: ["telephony"] } });
    expect(gate("runtime_coverage")?.summary).toContain("inherits telephony: true by default");
  });

  it("fails coverage when the caller sets telephony true on the descriptor but no phone transport is declared", async () => {
    const descriptor = createOmegaRealtimeAdapterDescriptor({
      id: "claims-phone", protocols: ["webrtc", "data-channel"], runtimes: ["browser", "server"], capabilities: { telephony: true }
    });
    const report = await runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false });
    const gate = (id: string) => report.gates.find((item) => item.id === id);
    expect(gate("protocol_coverage")).toMatchObject({ status: "failed", metadata: { requirementSource: "capabilities", missingProtocols: ["sip|pstn"] } });
    expect(gate("protocol_coverage")?.summary).toContain("requiredProtocols");
    expect(gate("runtime_coverage")).toMatchObject({ status: "failed", metadata: { requirementSource: "capabilities", missingRuntimes: ["telephony"] } });
    expect(report.status).toBe("failed");
  });

  it("fails coverage when the caller sets browserClient true without a browser transport", async () => {
    const descriptor = createOmegaRealtimeAdapterDescriptor({
      id: "claims-browser", protocols: ["sip"], runtimes: ["server", "telephony"], capabilities: { browserClient: true }
    });
    const report = await runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false });
    const gate = (id: string) => report.gates.find((item) => item.id === id);
    expect(gate("protocol_coverage")).toMatchObject({ status: "failed", metadata: { requirementSource: "capabilities", missingProtocols: ["webrtc|websocket"] } });
    expect(gate("runtime_coverage")).toMatchObject({ status: "failed", metadata: { requirementSource: "capabilities", missingRuntimes: ["browser"] } });
  });

  it("treats a descriptor built without explicitCapabilities as claiming every true capability", async () => {
    const built = createOmegaRealtimeAdapterDescriptor({ id: "hand", protocols: ["webrtc", "data-channel"], runtimes: ["browser", "server"] });
    const { explicitCapabilities: _drop, ...metadata } = (built.metadata ?? {}) as Record<string, unknown>;
    const report = await runOmegaRealtimeAdapterConformance({ descriptor: { ...built, metadata: metadata as never }, stats: false, interrupt: false });
    expect(report.gates.find((item) => item.id === "protocol_coverage")?.status).toBe("failed");
  });

  it("warns with the requiredProtocols: [] hint when no transport capability is declared (a data-only provider)", async () => {
    const descriptor = createOmegaRealtimeAdapterDescriptor({
      id: "no-capability", protocols: ["custom"], runtimes: ["embedded"], capabilities: { browserClient: false, telephony: false, serverWorkers: false }
    });
    const report = await runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false });
    const gate = (id: string) => report.gates.find((item) => item.id === id);
    expect(gate("protocol_coverage")?.status).toBe("warning");
    expect(gate("protocol_coverage")?.summary).toContain("requiredProtocols: []");
    expect(gate("runtime_coverage")?.status).toBe("warning");
    expect(gate("runtime_coverage")?.summary).toContain("requiredRuntimes: []");
    const optedOut = await runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false, requiredProtocols: [], requiredRuntimes: [] });
    expect(optedOut.gates.find((item) => item.id === "protocol_coverage")?.status).toBe("passed");
  });

  it("passes coverage for a server-only descriptor: serverWorkers implies the server runtime and no protocol", async () => {
    const descriptor = createOmegaRealtimeAdapterDescriptor({
      id: "server-only", protocols: ["websocket"], runtimes: ["server"], capabilities: { browserClient: false, telephony: false, serverWorkers: true }
    });
    const report = await runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false });
    const gate = (id: string) => report.gates.find((item) => item.id === id);
    expect(gate("protocol_coverage")).toMatchObject({ status: "passed", metadata: { requirementSource: "capabilities" } });
    expect(gate("runtime_coverage")).toMatchObject({ status: "passed", metadata: { requirementSource: "capabilities" } });
  });

  // doc:622: every credential value was redacted by substring, so a one- or two-character test value
  // rewrote gate statuses ("passed" -> "pa[redacted]ed") and the proof receipt threw.
  it("keeps the report intact when a credential value is very short", async () => {
    const adapter = createOmegaRealtimeProviderAdapter(adapterConfig);
    const kit = await runOmegaRealtimeProviderConformanceKit({
      provider: adapter,
      secretProvider: createStaticOmegaSecretProvider({
        values: { OMEGA_ENTERPRISE_ROOM_API_KEY: "ss", OMEGA_ENTERPRISE_ROOM_SIGNING_SECRET: "ed" }
      }),
      stats: false,
      interrupt: false,
      metadata: { leakedCredential: "ss" }
    });
    const statuses = new Set(["passed", "failed", "warning", "skipped", "unverified"]);
    for (const gate of kit.report.gates) expect(statuses.has(gate.status)).toBe(true);
    // Values under 3 characters are still redacted from provider strings, but cannot fail a gate: they warn.
    expect(kit.report.gates.find((gate) => gate.id === "no_secret_values")).toMatchObject({
      status: "warning", metadata: { matchCount: 0, shortValueCount: 2, tinyValueCount: 2, tinyMatchCount: 1 }
    });
    expect(kit.report.metadata).toMatchObject({ leakedCredential: "[redacted]" });
    expect(JSON.stringify(kit.report)).toContain("enterprise-realtime-room");
  });

  // A short value is matched where it stands as a whole token (no letter, digit or underscore beside it).
  it("redacts a two-character secret inside a longer string and warns, naming its length and not the value", async () => {
    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      stats: false,
      interrupt: false,
      forbiddenSubstrings: ["k9", "a-long-enough-secret"],
      metadata: { url: "wss://room.example/join?token=k9" }
    });
    const gate = report.gates.find((item) => item.id === "no_secret_values");
    expect(gate).toMatchObject({ status: "warning", metadata: { matchCount: 0, shortValueCount: 1, tinyValueCount: 1, tinyMatchCount: 1 } });
    expect(gate?.summary).toContain("2 characters");
    expect(gate?.summary).not.toContain("k9");
    expect(report.metadata).toMatchObject({ url: "wss://room.example/join?token=[redacted]" });
    expect(JSON.stringify(report)).not.toContain("token=k9");
  });

  it("redacts a short SIP password inside a SIP URI", async () => {
    const adapter = createOmegaRealtimeProviderAdapter(adapterConfig);
    const kit = await runOmegaRealtimeProviderConformanceKit({
      provider: adapter,
      secretProvider: createStaticOmegaSecretProvider({
        values: { OMEGA_ENTERPRISE_ROOM_API_KEY: "a-realistic-room-key", OMEGA_ENTERPRISE_ROOM_SIGNING_SECRET: "x7Kp2q" }
      }),
      stats: false,
      interrupt: false,
      metadata: { uri: "sip:alice:x7Kp2q@pbx.example" }
    });
    expect(kit.report.metadata).toMatchObject({ uri: "sip:alice:[redacted]@pbx.example" });
    expect(kit.report.gates.find((gate) => gate.id === "no_secret_values")?.status).toBe("failed");
    // The kit result's own top-level `metadata` echoes the caller's input as given; the report and what is built from it are redacted.
    expect(JSON.stringify([kit.report, kit.releaseEvidence, kit.proofReceipt, kit.summary])).not.toContain("x7Kp2q");
  });

  it("a three-character secret inside a longer string redacts and fails the gate", async () => {
    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      stats: false,
      interrupt: false,
      forbiddenSubstrings: ["k9z"],
      metadata: { url: "wss://room.example/join?token=k9z" }
    });
    expect(report.gates.find((item) => item.id === "no_secret_values")).toMatchObject({ status: "failed", metadata: { matchCount: 1 } });
    expect(JSON.stringify(report)).not.toContain("k9z");
  });

  // The kit's own wording is not scanned for short values: "a", "1", "ok", "passed" are all kit words.
  it("leaves kit wording, ids, labels and statuses untouched when a short value is a kit word", async () => {
    const options = {
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      ...standInProbes,
      stats: false as const,
      interrupt: false as const
    };
    const baseline = await runOmegaRealtimeAdapterConformance({ ...options, forbiddenSubstrings: ["unrelated-long-value"] });
    for (const words of [["a"], ["1"], ["ok"], ["passed"], ["a", "1", "ok", "passed", "gates", "sink", "default", "adapter", "audio"]]) {
      const report = await runOmegaRealtimeAdapterConformance({ ...options, forbiddenSubstrings: words });
      const strip = (gates: readonly { id: string }[]) => gates.filter((gate) => gate.id !== "no_secret_values");
      expect(strip(report.gates).map(({ id, label, status, summary }: any) => ({ id, label, status, summary })))
        .toEqual(strip(baseline.gates).map(({ id, label, status, summary }: any) => ({ id, label, status, summary })));
      expect(report.summary).not.toContain("[redacted]");
      expect(report.summary).toContain("Realtime adapter enterprise-realtime-room");
      expect(report.gates.find((item) => item.id === "protocol_coverage")?.metadata).toMatchObject({ requirementSource: "default" });
      // Only the gate the baseline run already fails (no credential resolution was passed) fails.
      expect(report.gates.filter((gate) => gate.status === "failed").map((gate) => gate.id)).toEqual(["credential_readiness"]);
    }
  });

  it("a one-character credential value warns, not fails, and the gate reason names its length", async () => {
    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      ...standInProbes,
      stats: false,
      interrupt: false,
      forbiddenSubstrings: ["s"],
      metadata: { note: "joined as s today", nested: ["s"] }
    });
    const gate = report.gates.find((item) => item.id === "no_secret_values");
    expect(gate?.status).toBe("warning");
    expect(gate?.summary).toContain("1 character");
    expect(report.metadata).toMatchObject({ note: "joined as [redacted] today", nested: ["[redacted]"] });
  });

  it("redacts a short value out of text a probe returned, though the gate summary embeds it", async () => {
    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      ...standInProbes,
      protocolProbes: { ...standInProbes.protocolProbes, webrtc: () => ({ ok: true, summary: "joined with k9x7" }) },
      stats: false,
      interrupt: false,
      forbiddenSubstrings: ["k9x7"]
    });
    const probe = report.gates.find((item) => item.id === "protocol_probe:webrtc");
    expect(probe?.summary).toContain("[redacted]");
    expect(JSON.stringify(report)).not.toContain("k9x7");
  });

  it("a short secret found nowhere passes the gate", async () => {
    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      stats: false,
      interrupt: false,
      forbiddenSubstrings: ["Zq7"]
    });
    expect(report.gates.find((item) => item.id === "no_secret_values")).toMatchObject({
      status: "passed", metadata: { matchCount: 0, shortValueCount: 1 }
    });
  });

  it("a short value never rewrites gate ids or labels", async () => {
    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      stats: false,
      interrupt: false,
      forbiddenSubstrings: ["sip", "data"]
    });
    const ids = report.gates.map((gate) => gate.id);
    expect(ids).toContain("protocol_probe:sip");
    expect(ids).toContain("protocol_probe:data-channel");
    expect(ids).toContain("no_secret_values");
  });

  it("rejects forged credential readiness evidence", async () => {
    const descriptor = createOmegaRealtimeAdapterDescriptor(adapterConfig);
    const resolution = await resolveOmegaRealtimeAdapterCredentials(
      adapterConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_ROOM_API_KEY: "super-secret",
          OMEGA_ENTERPRISE_ROOM_SIGNING_SECRET: "signing-secret"
        }
      })
    );
    const forgedResolution = {
      ...resolution,
      adapterId: "other-realtime-adapter",
      records: [],
      requiredCredentialIds: [],
      summary: "Forged ready credential evidence."
    };

    const report = await runOmegaRealtimeAdapterConformance({
      descriptor,
      credentialResolution: forgedResolution,
      stats: false,
      interrupt: false,
      requireReadyCredentials: true
    });

    const credentialGate = report.gates.find((gate) => gate.id === "credential_readiness");
    expect(report.status).toBe("failed");
    expect(credentialGate).toMatchObject({
      status: "failed",
      metadata: expect.objectContaining({
        adapterIdMismatch: {
          expected: "enterprise-realtime-room",
          observed: "other-realtime-adapter"
        },
        missingRequiredEnv: ["OMEGA_ENTERPRISE_ROOM_API_KEY"]
      })
    });
  });

  it("checks resolved credential values for leaks without explicit forbidden substrings", async () => {
    const credentialResolution = await resolveOmegaRealtimeAdapterCredentials(
      adapterConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_ROOM_API_KEY: "super-secret",
          OMEGA_ENTERPRISE_ROOM_SIGNING_SECRET: "signing-secret"
        }
      })
    );

    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      credentialResolution,
      stats: false,
      interrupt: false,
      metadata: {
        leakedCredential: "super-secret"
      }
    });

    expect(report.status).toBe("failed");
    expect(report.gates.find((gate) => gate.id === "no_secret_values")).toMatchObject({
      status: "failed",
      metadata: {
        checkedSubstringCount: 2,
        matchCount: 1
      }
    });
    expect(JSON.stringify(report)).not.toContain("super-secret");
    expect(JSON.stringify(report)).not.toContain("signing-secret");
    expect(report.metadata).toMatchObject({ leakedCredential: "[redacted]" });
  });

  it("preserves gate-level realtime conformance findings in release evidence", async () => {
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room: new FakeRealtimeRoom(),
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_realtime_adapter_conformance_gate_digest_test"
    });
    const binding = createOmegaRealtimeAdapterBinding(adapterConfig, {
      adapter: roomAdapter
    });

    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      binding,
      requiredStatsPollers: 1,
      requiredInterruptSinks: 1,
      stats: { minSamples: 1 },
      interrupt: {
        reason: "provider-gate-digest",
        expectedSinkIds: ["call-control"]
      }
    });

    const releaseEvidence = omegaRealtimeAdapterConformanceReportToReleaseEvidence(report);

    expect(report.status).toBe("failed");
    expect(releaseEvidence.metadata).toMatchObject({
      failedGateIds: expect.arrayContaining(["stats_pollers", "interrupt_sinks", "transport_stats", "interrupt_propagation"]),
      skippedGateIds: [],
      gateFindings: expect.arrayContaining([
        expect.objectContaining({
          id: "stats_pollers",
          status: "failed",
          summary: expect.stringContaining("below required count 1")
        }),
        expect.objectContaining({
          id: "interrupt_sinks",
          status: "failed"
        })
      ])
    });
  });

  it("runs reusable realtime conformance across descriptor, credentials, stats, interrupts, and no-secret evidence", async () => {
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room: new FakeRealtimeRoom(),
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_realtime_adapter_conformance_test"
    });
    const credentialResolution = await resolveOmegaRealtimeAdapterCredentials(
      adapterConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_ROOM_API_KEY: "super-secret",
          OMEGA_ENTERPRISE_ROOM_SIGNING_SECRET: "signing-secret"
        }
      })
    );
    const controlCalls: string[] = [];
    const binding = createOmegaRealtimeAdapterBinding(adapterConfig, {
      adapter: roomAdapter,
      credentialResolution,
      statsPollers: [
        {
          id: "conformance-stats",
          source: "provider-stats",
          sample() {
            return {
              id: "stats_conformance_1",
              provider: "enterprise-room",
              latencyMs: 37,
              packetLoss: 0
            };
          }
        }
      ],
      interruptControllers: [
        {
          id: "conformance-call-control",
          interrupt(context) {
            controlCalls.push(context.options.reason ?? "unknown");
          }
        }
      ]
    });

    const report = await runOmegaRealtimeAdapterConformance({
      descriptor: createOmegaRealtimeAdapterDescriptor(adapterConfig),
      credentialResolution,
      binding,
      requiredStatsPollers: 1,
      requiredInterruptSinks: 1,
      stats: { minSamples: 1 },
      interrupt: {
        reason: "conformance-barge-in",
        expectedSinkIds: ["conformance-call-control"]
      },
      ...standInProbes,
      forbiddenSubstrings: ["super-secret", "signing-secret"]
    });

    expect(report.status).toBe("passed");
    expect(controlCalls).toEqual(["conformance-barge-in"]);
    expect(report.stats?.[0]).toMatchObject({
      pollerId: "conformance-stats",
      sampleCount: 1
    });
    expect(report.interrupt).toMatchObject({
      propagatedSinkIds: ["conformance-call-control"]
    });
    expect(report.gates.map((gate) => [gate.id, gate.status])).toEqual([
      ["descriptor_shape", "passed"],
      ["protocol_coverage", "passed"],
      ["runtime_coverage", "passed"],
      ["capability_coverage", "passed"],
      ["credential_readiness", "passed"],
      ["binding_present", "passed"],
      ["media_sources", "passed"],
      ["stats_pollers", "passed"],
      ["interrupt_sinks", "passed"],
      ["transport_stats", "passed"],
      ["interrupt_propagation", "passed"],
      ...PROBE_GATE_IDS.map((id) => [id, "passed"]),
      ["no_secret_values", "passed"]
    ]);
    expect(JSON.stringify(report)).not.toContain("super-secret");
    expect(JSON.stringify(report)).not.toContain("signing-secret");

    const releaseEvidence = omegaRealtimeAdapterConformanceReportToReleaseEvidence(report, {
      metadata: { releaseLane: "voice-browser" }
    });
    expect(releaseEvidence).toMatchObject({
      id: "realtime_adapter_conformance_enterprise-realtime-room",
      kind: "realtime_provider_conformance",
      status: "passed",
      passed: true,
      score: 1,
      metadata: {
        adapterId: "enterprise-realtime-room",
        providerId: "enterprise-room",
        protocols: ["webrtc", "sip", "data-channel"],
        gates: 28,
        passedGates: 28,
        failedGates: 0,
        unverifiedGates: 0,
        statsPollers: 1,
        interruptSinks: 1,
        statsSamples: 1,
        releaseLane: "voice-browser"
      }
    });
    expect(JSON.stringify(releaseEvidence)).not.toContain("super-secret");

    const proofReceipt = omegaRealtimeAdapterConformanceReportToProofReceipt(report, {
      surface: "release-realtime-provider"
    });
    expect(proofReceipt).toMatchObject({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      surface: "release-realtime-provider",
      subject: {
        kind: "realtime_provider_conformance",
        id: "enterprise-realtime-room"
      },
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "transport_stats", status: "passed" }),
        expect.objectContaining({ id: "interrupt_propagation", status: "passed" })
      ])
    });
  });
});
