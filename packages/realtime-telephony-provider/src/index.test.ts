import { describe, expect, it } from "vitest";
import { createOmegaRealtimeDataChannelProbe, type OmegaRealtimeConformanceProbe } from "@omega/realtime-adapter";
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
  createOmegaTelephonyCallBinding,
  createOmegaTelephonyRealtimeProvider,
  createOmegaTelephonyRoomConfig,
  createOmegaTelephonyStatsPoller,
  runOmegaTelephonyRealtimeProviderConformance,
  resolveOmegaTelephonyRealtimeCredentials
} from "./index.js";

class RecordingProvider implements ModelProvider {
  readonly id = "recording";
  readonly supports = ["text", "audio", "event"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "telephony provider ok" };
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

const telephonyConfig = {
  id: "enterprise-telephony-provider",
  name: "Enterprise telephony provider",
  provider: "enterprise-telephony-provider",
  credentials: [
    {
      id: "sipUsername",
      use: "sip_username" as const,
      reference: { name: "OMEGA_ENTERPRISE_SIP_USERNAME", namespace: "telephony" }
    },
    {
      id: "sipPassword",
      use: "sip_password" as const,
      reference: { name: "OMEGA_ENTERPRISE_SIP_PASSWORD", namespace: "telephony" }
    }
  ],
  trunks: [
    {
      id: "support-trunk",
      name: "Support trunk",
      direction: "bidirectional" as const,
      numbers: ["+18005550100"],
      domain: "voice.internal",
      region: "iad",
      credentialIds: ["sipUsername", "sipPassword"],
      metadata: { queue: "enterprise-support" }
    }
  ],
  metadata: {
    account: "enterprise-support"
  }
};

const realtimeAgent: AgentSpec = {
  id: "telephony-provider-agent",
  name: "Telephony Provider Agent",
  instructions: "Handle phone calls.",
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
    // port 4b: the probe speaks as the caller the bindings below admit (port 4a: a room adapter names who may drive it)
    data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "+15551230000" }),
    "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "+15551230000" })
  };
  return {
    capabilityProbes: Object.fromEntries(Object.entries(descriptor.capabilities)
      .filter(([name, declared]) => declared && name !== "interruptionSignals")
      .map(([name]) => [name, real[name] ?? standIn])),
    protocolProbes: Object.fromEntries(descriptor.protocols.map((name) => [name, real[name] ?? standIn]))
  };
}

describe("@omega/realtime-telephony-provider", () => {
  it("creates a telephony room config and descriptor with trunk evidence but no secret values", () => {
    const config = createOmegaTelephonyRoomConfig(telephonyConfig);
    const provider = createOmegaTelephonyRealtimeProvider(telephonyConfig);

    expect(config).toMatchObject({
      id: "enterprise-telephony-provider",
      provider: "enterprise-telephony-provider",
      metadata: {
        adapterFamily: "telephony-provider",
        concreteProviderPackage: "@omega/realtime-telephony-provider",
        trunkIds: ["support-trunk"],
        account: "enterprise-support"
      }
    });
    expect(provider.roomProvider.adapter.descriptor).toMatchObject({
      runtimes: ["server", "telephony"],
      protocols: ["sip", "pstn", "rtp", "data-channel"],
      requiredEnv: ["OMEGA_ENTERPRISE_SIP_USERNAME", "OMEGA_ENTERPRISE_SIP_PASSWORD"],
      capabilities: {
        audio: true,
        video: false,
        browserClient: false,
        telephony: true,
        handoff: true,
        interruptionSignals: true
      }
    });
    expect(JSON.stringify(provider.roomProvider.adapter.descriptor)).not.toContain("sip-secret");
  });

  it("resolves trunk credentials and blocks unknown trunks", async () => {
    const resolution = await resolveOmegaTelephonyRealtimeCredentials(
      telephonyConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_SIP_USERNAME: "user",
          OMEGA_ENTERPRISE_SIP_PASSWORD: "sip-secret"
        }
      })
    );

    expect(resolution.status).toBe("ready");
    expect(resolution.values).toEqual({
      sipUsername: "user",
      sipPassword: "sip-secret"
    });
    expect(JSON.stringify(resolution.evidence)).not.toContain("sip-secret");
    expect(() =>
      createOmegaTelephonyCallBinding(telephonyConfig, {
        adapter: createRealtimeRoomDataChannelAdapter({
          room: new FakeRealtimeRoom(),
          allowedParticipantIdentities: ["+15551230000"],
          topic: "omega.realtime",
          agent: realtimeAgent,
          runtime: new OmegaRuntime({
            providers: new ProviderRegistry().register(new RecordingProvider())
          }),
          sessionId: "session_unknown_trunk_test"
        }),
        credentialResolution: resolution,
        trunkId: "unknown-trunk",
        call: {
          id: "call_unknown_trunk",
          direction: "inbound"
        }
      })
    ).toThrow(/Unknown telephony trunk/);
  });

  it("binds inbound calls with trunk metadata, stats, and call-control interruption evidence", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const mediaTrack = new FakeRealtimeMediaTrack({
      id: "pstn_audio_track",
      kind: "audio",
      mimeType: "audio/pcm",
      participantIdentity: "+15551230000"
    });
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["+15551230000"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_telephony_provider_package_test",
      recordingMode: "content"
    });
    const credentialResolution = await resolveOmegaTelephonyRealtimeCredentials(
      telephonyConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_SIP_USERNAME: "user",
          OMEGA_ENTERPRISE_SIP_PASSWORD: "sip-secret"
        }
      })
    );
    const controlCalls: Array<{
      readonly reason?: string;
      readonly peerIdentity?: string;
      readonly telephonyProvider?: JsonObject;
    }> = [];

    const binding = createOmegaTelephonyCallBinding(telephonyConfig, {
      adapter: roomAdapter,
      credentialResolution,
      room: {
        id: "voice_room_1",
        name: "Support call",
        region: "iad"
      },
      trunkId: "support-trunk",
      call: {
        id: "call_support_telephony_1",
        direction: "inbound",
        from: "+15551230000",
        to: "+18005550100",
        state: "active",
        metadata: { priority: "high" }
      },
      tracks: [
        {
          id: "pstn-track-binding",
          track: mediaTrack,
          commitOnFinalFrame: true,
          commitMetadata: { endpoint: "telephony-provider-package" },
          metadata: { mediaSource: "pstn-audio" }
        }
      ],
      statsPollers: [
        createOmegaTelephonyStatsPoller({
          id: "telephony-stats",
          trunkId: "support-trunk",
          callId: "call_support_telephony_1",
          metadata: { sampleWindowMs: 1000 },
          sample() {
            return {
              id: "stats_telephony_1",
              provider: "enterprise-telephony-provider",
              participantIdentity: "+15551230000",
              trackId: "pstn_audio_track",
              latencyMs: 55,
              jitterMs: 8,
              packetLoss: 0.03
            };
          }
        })
      ],
      interruptControllers: [
        {
          id: "telephony-call-control",
          interrupt(context) {
            controlCalls.push({
              ...(context.options.reason !== undefined ? { reason: context.options.reason } : {}),
              peerIdentity: context.peer?.identity,
              telephonyProvider: context.metadata?.telephonyProvider as JsonObject | undefined
            });
          }
        }
      ]
    });

    await mediaTrack.emitFrame({
      data: new Uint8Array([47]),
      sequence: 1,
      timestampMs: 40,
      durationMs: 20,
      final: true
    });

    const userMessage = provider.requests[0]?.messages.find((message: Message) => message.role === "user");
    expect(userMessage?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "Lw==",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            metadata: expect.objectContaining({
              mediaSource: "pstn-audio",
              telephonyProvider: expect.objectContaining({
                id: "enterprise-telephony-provider",
                credentialStatus: "ready",
                callId: "call_support_telephony_1",
                trunk: expect.objectContaining({
                  id: "support-trunk",
                  numbers: ["+18005550100"]
                })
              }),
              call: expect.objectContaining({
                id: "call_support_telephony_1",
                from: "+15551230000",
                to: "+18005550100",
                metadata: expect.objectContaining({
                  priority: "high",
                  telephony: expect.objectContaining({
                    trunk: expect.objectContaining({
                      id: "support-trunk"
                    })
                  })
                })
              }),
              peer: expect.objectContaining({
                identity: "+15551230000"
              })
            })
          })
        })
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      endpoint: "telephony-provider-package",
      telephonyProvider: {
        id: "enterprise-telephony-provider",
        credentialStatus: "ready",
        direction: "inbound"
      }
    });

    const stats = await binding.pollTransportStats();
    expect(stats[0]).toMatchObject({
      pollerId: "telephony-stats",
      sampleCount: 1,
      event: {
        data: {
          metadata: {
            telephonyProvider: {
              id: "enterprise-telephony-provider",
              credentialStatus: "ready"
            },
            telephony: {
              trunkId: "support-trunk",
              callId: "call_support_telephony_1"
            },
            sampleWindowMs: 1000
          },
          transportStats: [
            {
              id: "stats_telephony_1",
              metadata: {
                telephonyProvider: {
                  id: "enterprise-telephony-provider",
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
      reason: "caller-barge-in"
    });
    expect(controlCalls).toEqual([
      {
        reason: "caller-barge-in",
        peerIdentity: "+15551230000",
        telephonyProvider: expect.objectContaining({
          id: "enterprise-telephony-provider",
          credentialStatus: "ready",
          callId: "call_support_telephony_1"
        })
      }
    ]);
  });

  it("passes the shared realtime provider conformance path for telephony calls once every declared capability and protocol has a probe", async () => {
    const provider = createOmegaTelephonyRealtimeProvider(telephonyConfig);
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room: new FakeRealtimeRoom(),
      allowedParticipantIdentities: ["+15551230000"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_telephony_provider_conformance_test"
    });
    const credentialResolution = await resolveOmegaTelephonyRealtimeCredentials(
      telephonyConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_ENTERPRISE_SIP_USERNAME: "user",
          OMEGA_ENTERPRISE_SIP_PASSWORD: "sip-secret"
        }
      })
    );
    const controlCalls: string[] = [];
    const binding = createOmegaTelephonyCallBinding(telephonyConfig, {
      adapter: roomAdapter,
      credentialResolution,
      trunkId: "support-trunk",
      call: {
        id: "call_conformance_1",
        direction: "inbound",
        from: "+15551230000",
        to: "+18005550100",
        state: "active"
      },
      tracks: [{
        id: "caller-audio",
        track: new FakeRealtimeMediaTrack({ id: "pstn_audio_track", kind: "audio", mimeType: "audio/pcm", participantIdentity: "+15551230000" })
      }],
      statsPollers: [
        createOmegaTelephonyStatsPoller({
          id: "telephony-conformance-stats",
          trunkId: "support-trunk",
          callId: "call_conformance_1",
          sample() {
            return {
              id: "stats_telephony_conformance",
              provider: "enterprise-telephony-provider",
              latencyMs: 49,
              packetLoss: 0
            };
          }
        })
      ],
      interruptControllers: [
        {
          id: "telephony-conformance-control",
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
        reason: "telephony-conformance-interrupt",
        expectedSinkIds: ["telephony-conformance-control"]
      },
      forbiddenSubstrings: ["sip-secret"]
    };

    // The declaration alone certifies nothing: SIP, PSTN, RTP, recording and handoff are unverified.
    const unprobed = await runOmegaTelephonyRealtimeProviderConformance(options);
    expect(unprobed.status).toBe("unverified");
    for (const id of ["protocol_probe:sip", "protocol_probe:pstn", "protocol_probe:rtp", "capability_probe:recording", "capability_probe:handoff"]) {
      expect(unprobed.gates.find((gate) => gate.id === id)?.status).toBe("unverified");
    }
    controlCalls.length = 0;

    const report = await runOmegaTelephonyRealtimeProviderConformance({ ...options, ...probesFor(provider.roomProvider.adapter.descriptor) });
    expect(report.status).toBe("passed");
    expect(controlCalls).toEqual(["telephony-conformance-interrupt"]);
    expect(report.gates.find((gate) => gate.id === "protocol_coverage")).toMatchObject({
      status: "passed",
      metadata: {
        requiredProtocols: ["sip", "pstn", "rtp", "data-channel"]
      }
    });
    expect(report.stats?.[0]).toMatchObject({
      pollerId: "telephony-conformance-stats",
      sampleCount: 1
    });
    expect(report.interrupt).toMatchObject({
      propagatedSinkIds: ["telephony-conformance-control"]
    });
    expect(JSON.stringify(report)).not.toContain("sip-secret");
  });
});
