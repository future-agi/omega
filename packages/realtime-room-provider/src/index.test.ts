import { describe, expect, it } from "vitest";
import { createOmegaRealtimeDataChannelProbe, runOmegaRealtimeAdapterConformance, type OmegaRealtimeConformanceProbe } from "@omega/realtime-adapter";
import {
  createRealtimeRoomDataChannelAdapter,
  createStaticOmegaSecretProvider,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RealtimeRoomMediaKind,
  type RealtimeTransportDescriptor
} from "@omega/core";
import {
  assertOmegaRoomRealtimeCredentialReadiness,
  createOmegaRoomRealtimeAdapterConfig,
  createOmegaRoomRealtimeBinding,
  createOmegaRoomRealtimeProvider,
  runOmegaRoomRealtimeProviderConformance,
  resolveOmegaRoomRealtimeCredentials
} from "./index.js";

class RecordingProvider implements ModelProvider {
  readonly id = "recording";
  readonly supports = ["text", "audio", "event"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "room provider ok" };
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

const providerConfig = {
  id: "support-room-provider",
  name: "Support room provider",
  provider: "support-room-provider",
  credentials: [
    {
      id: "apiKey",
      use: "api_key" as const,
      reference: { name: "OMEGA_SUPPORT_ROOM_API_KEY", namespace: "realtime" }
    },
    {
      id: "sipPassword",
      use: "sip_password" as const,
      reference: { name: "OMEGA_SUPPORT_ROOM_SIP_PASSWORD", namespace: "realtime" },
      required: false
    }
  ],
  metadata: {
    supportTier: "enterprise"
  }
};

const realtimeAgent: AgentSpec = {
  id: "room-provider-agent",
  name: "Room Provider Agent",
  instructions: "Handle room media.",
  model: "recording",
  modalities: ["text", "audio", "event"],
  sandbox: { mode: "none" }
};


/**
 * Probes for every capability and protocol a descriptor declares, for the tests that check a run in which
 * every gate passes. The data channel is exercised for real through the fake room; the rest are stand-ins
 * for the vendor's own checks (what each probe gate does is tested in realtime-adapter's
 * capability-probes.test.ts and, for SIP and RTP, in realtime-telephony-provider).
 */
function probesFor(descriptor: RealtimeTransportDescriptor) {
  const standIn = () => ({ ok: true, summary: "stand-in for the vendor's own check" });
  const real: Record<string, OmegaRealtimeConformanceProbe> = {
    // port 4b: the probe speaks as the participant the bindings below admit (port 4a: a room adapter names who may drive it)
    data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }),
    "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
  };
  return {
    capabilityProbes: Object.fromEntries(Object.entries(descriptor.capabilities)
      .filter(([name, declared]) => declared && name !== "interruptionSignals")
      .map(([name]) => [name, real[name] ?? standIn])),
    protocolProbes: Object.fromEntries(descriptor.protocols.map((name) => [name, real[name] ?? standIn]))
  };
}

describe("@omega/realtime-room-provider", () => {
  it("creates a concrete room provider descriptor through the neutral adapter layer", () => {
    const provider = createOmegaRoomRealtimeProvider(providerConfig);

    expect(provider.adapter.descriptor).toMatchObject({
      id: "support-room-provider",
      provider: "support-room-provider",
      protocols: ["webrtc", "sip", "data-channel"],
      capabilities: {
        audio: true,
        video: true,
        telephony: true,
        handoff: true,
        interruptionSignals: true
      },
      requiredEnv: ["OMEGA_SUPPORT_ROOM_API_KEY"],
      metadata: {
        adapterFamily: "room-provider",
        concreteProviderPackage: "@omega/realtime-room-provider",
        supportTier: "enterprise"
      }
    });
  });

  it("enforces required credential readiness before binding room sessions", async () => {
    const config = createOmegaRoomRealtimeAdapterConfig(providerConfig);
    expect(() => assertOmegaRoomRealtimeCredentialReadiness(config, undefined)).toThrow(/requires credential resolution/);

    const blocked = await resolveOmegaRoomRealtimeCredentials(
      providerConfig,
      createStaticOmegaSecretProvider({ values: {} })
    );

    expect(blocked.status).toBe("blocked");
    expect(() => assertOmegaRoomRealtimeCredentialReadiness(config, blocked)).toThrow(/credential readiness is blocked/);
  });

  it("binds participant tracks, frame sources, stats, and call control into Omega evidence", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const mediaTrack = new FakeRealtimeMediaTrack({
      id: "caller_mic_track",
      kind: "audio",
      mimeType: "audio/pcm",
      participantIdentity: "caller"
    });
    async function* processorFrames(): AsyncIterable<unknown> {
      yield {
        data: new Uint8Array([31]),
        sequence: 1,
        timestampMs: 20,
        durationMs: 20,
        metadata: { window: "pre-roll" }
      };
    }
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_room_provider_package_test",
      recordingMode: "content"
    });
    const credentialResolution = await resolveOmegaRoomRealtimeCredentials(
      providerConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_SUPPORT_ROOM_API_KEY: "super-secret",
          OMEGA_SUPPORT_ROOM_SIP_PASSWORD: "sip-secret"
        }
      })
    );
    const controlCalls: Array<{
      readonly reason?: string;
      readonly callId?: string;
      readonly roomProvider?: JsonObject;
    }> = [];

    const binding = createOmegaRoomRealtimeBinding(providerConfig, {
      adapter: roomAdapter,
      credentialResolution,
      room: {
        id: "room_support_1",
        name: "Support escalation",
        region: "iad"
      },
      call: {
        id: "call_support_1",
        provider: "support-room-provider",
        direction: "inbound",
        metadata: { queue: "enterprise-support" }
      },
      participants: [
        {
          peer: {
            identity: "caller",
            sid: "PA_caller",
            metadata: { accountTier: "enterprise" }
          },
          metadata: { participantRole: "customer" },
          tracks: [
            {
              id: "caller-track-binding",
              track: mediaTrack,
              commitOnFinalFrame: true,
              commitMetadata: { endpoint: "room-provider-package" },
              metadata: { mediaSource: "room-track" }
            }
          ],
          frameSources: [
            {
              id: "processor-frame-source",
              frames: processorFrames(),
              kind: "audio",
              track: {
                id: "processor_audio_stream",
                kind: "audio",
                mimeType: "audio/pcm",
                participantIdentity: "caller"
              },
              metadata: { mediaSource: "processor-frame-source" }
            }
          ]
        }
      ],
      statsPollers: [
        {
          id: "room-stats",
          source: "room-provider-stats",
          metadata: { sampleWindowMs: 1000 },
          sample() {
            return {
              id: "stats_room_1",
              provider: "support-room-provider",
              participantIdentity: "caller",
              trackId: "caller_mic_track",
              latencyMs: 35,
              jitterMs: 5,
              packetLoss: 0.02
            };
          }
        }
      ],
      interruptControllers: [
        {
          id: "room-call-control",
          interrupt(context) {
            controlCalls.push({
              ...(context.options.reason !== undefined ? { reason: context.options.reason } : {}),
              callId: context.call?.id,
              roomProvider: context.metadata?.roomProvider as JsonObject | undefined
            });
          }
        }
      ]
    });

    await binding.mediaSubscriptions[1]?.closed;
    await mediaTrack.emitFrame({
      data: new Uint8Array([41]),
      sequence: 2,
      timestampMs: 60,
      durationMs: 20,
      final: true
    });

    const userMessage = provider.requests[0]?.messages.find((message: Message) => message.role === "user");
    expect(userMessage?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "Hw==",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            metadata: expect.objectContaining({
              mediaSource: "processor-frame-source",
              participantRole: "customer",
              roomProvider: expect.objectContaining({
                id: "support-room-provider",
                credentialStatus: "ready",
                room: {
                  id: "room_support_1",
                  name: "Support escalation",
                  region: "iad"
                }
              }),
              call: expect.objectContaining({
                id: "call_support_1"
              })
            })
          })
        })
      }),
      expect.objectContaining({
        type: "audio",
        data: "KQ==",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            metadata: expect.objectContaining({
              mediaSource: "room-track",
              participantRole: "customer",
              peer: expect.objectContaining({
                identity: "caller",
                sid: "PA_caller"
              }),
              roomProvider: expect.objectContaining({
                trackCount: 1,
                frameSourceCount: 1
              })
            })
          })
        })
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      endpoint: "room-provider-package",
      roomProvider: {
        id: "support-room-provider",
        credentialStatus: "ready"
      }
    });

    const stats = await binding.pollTransportStats();
    expect(stats[0]).toMatchObject({
      pollerId: "room-stats",
      sampleCount: 1,
      event: {
        data: {
          metadata: {
            roomProvider: {
              id: "support-room-provider",
              credentialStatus: "ready"
            },
            sampleWindowMs: 1000
          },
          transportStats: [
            {
              id: "stats_room_1",
              metadata: {
                roomProvider: {
                  id: "support-room-provider",
                  credentialStatus: "ready"
                }
              }
            }
          ]
        }
      }
    });

    await binding.interrupt({
      source: "transport",
      reason: "agent-handoff"
    });
    expect(controlCalls).toEqual([
      {
        reason: "agent-handoff",
        callId: "call_support_1",
        roomProvider: expect.objectContaining({
          id: "support-room-provider",
          credentialStatus: "ready"
        })
      }
    ]);
  });

  it("passes the shared realtime provider conformance path once every declared capability and protocol has a probe", async () => {
    const provider = createOmegaRoomRealtimeProvider(providerConfig);
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room: new FakeRealtimeRoom(),
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_room_provider_conformance_test"
    });
    const credentialResolution = await resolveOmegaRoomRealtimeCredentials(
      providerConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_SUPPORT_ROOM_API_KEY: "super-secret",
          OMEGA_SUPPORT_ROOM_SIP_PASSWORD: "sip-secret"
        }
      })
    );
    const controlCalls: string[] = [];
    const binding = createOmegaRoomRealtimeBinding(providerConfig, {
      adapter: roomAdapter,
      credentialResolution,
      room: {
        id: "room_support_conformance",
        region: "iad"
      },
      // The room kit wants one audio source by default: the caller's microphone.
      participants: [{
        peer: { identity: "caller" },
        tracks: [{ id: "caller-mic", track: new FakeRealtimeMediaTrack({ id: "caller-mic", kind: "audio", mimeType: "audio/pcm", participantIdentity: "caller" }) }]
      }],
      autoStartMedia: false,
      statsPollers: [
        {
          id: "room-conformance-stats",
          source: "room-provider-stats",
          sample() {
            return {
              id: "stats_room_conformance",
              provider: "support-room-provider",
              latencyMs: 31,
              packetLoss: 0
            };
          }
        }
      ],
      interruptControllers: [
        {
          id: "room-conformance-control",
          interrupt(context) {
            controlCalls.push(context.options.reason ?? "unknown");
          }
        }
      ]
    });

    const options = {
      provider,
      credentialResolution,
      binding,
      requiredStatsPollers: 1,
      requiredInterruptSinks: 1,
      stats: { minSamples: 1 },
      interrupt: {
        reason: "room-conformance-interrupt",
        expectedSinkIds: ["room-conformance-control"]
      },
      forbiddenSubstrings: ["super-secret", "sip-secret"]
    };

    // The declaration alone certifies nothing: with no probes, every declared item but the
    // interrupt the kit sends itself is unverified.
    const unprobed = await runOmegaRoomRealtimeProviderConformance(options);
    expect(unprobed.status).toBe("unverified");
    expect(unprobed.gates.filter((gate) => gate.status === "unverified").length).toBe(15);
    controlCalls.length = 0;

    const report = await runOmegaRoomRealtimeProviderConformance({ ...options, ...probesFor(provider.adapter.descriptor) });
    expect(report.status).toBe("passed");
    expect(controlCalls).toEqual(["room-conformance-interrupt"]);
    expect(report.gates.find((gate) => gate.id === "protocol_coverage")).toMatchObject({
      status: "passed",
      metadata: {
        requiredProtocols: ["webrtc", "sip", "data-channel"]
      }
    });
    expect(report.binding).toMatchObject({
      statsPollerCount: 1,
      interruptSinkCount: 1
    });
    expect(report.stats?.[0]).toMatchObject({
      pollerId: "room-conformance-stats",
      sampleCount: 1
    });
    expect(JSON.stringify(report)).not.toContain("super-secret");
    expect(JSON.stringify(report)).not.toContain("sip-secret");
  });
});

describe("room provider descriptor and coverage without requirements", () => {
  it("records only the capabilities the caller set, so a partial room descriptor warns instead of failing", async () => {
    const config = createOmegaRoomRealtimeAdapterConfig({ id: "partial", protocols: ["webrtc", "data-channel"], runtimes: ["browser", "server"] });
    expect(config.capabilities).toEqual({});
    const provider = createOmegaRoomRealtimeProvider({ id: "partial", protocols: ["webrtc", "data-channel"], runtimes: ["browser", "server"] });
    const report = await runOmegaRealtimeAdapterConformance({ descriptor: provider.adapter.descriptor, stats: false, interrupt: false });
    expect(report.gates.find((gate) => gate.id === "protocol_coverage")?.status).toBe("warning");
    expect(report.gates.find((gate) => gate.id === "runtime_coverage")?.status).toBe("warning");
    const claimed = createOmegaRoomRealtimeProvider({ id: "claimed", protocols: ["webrtc", "data-channel"], runtimes: ["browser", "server"], capabilities: { telephony: true } });
    const claimedReport = await runOmegaRealtimeAdapterConformance({ descriptor: claimed.adapter.descriptor, stats: false, interrupt: false });
    expect(claimedReport.gates.find((gate) => gate.id === "protocol_coverage")?.status).toBe("failed");
  });
});
