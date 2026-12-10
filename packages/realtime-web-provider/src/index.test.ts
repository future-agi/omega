import { describe, expect, it } from "vitest";
import { createOmegaRealtimeDataChannelProbe, type OmegaRealtimeConformanceProbe } from "@omega/realtime-adapter";
import {
  createRealtimeRoomDataChannelAdapter,
  createStaticOmegaSecretProvider,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RealtimeRoomMediaKind,
  type RealtimeTransportDescriptor
} from "@omega/core";
import {
  createOmegaWebRealtimeBinding,
  createOmegaWebRealtimeFrameSource,
  createOmegaWebRealtimeInterruptController,
  createOmegaWebRealtimeProvider,
  createOmegaWebRealtimeRoomConfig,
  createOmegaWebRealtimeStatsPoller,
  createOmegaWebRealtimeTrackBinding,
  resolveOmegaWebRealtimeCredentials,
  runOmegaWebRealtimeProviderConformance,
  type OmegaWebRealtimeTrackLike
} from "./index.js";

class RecordingProvider implements ModelProvider {
  readonly id = "recording";
  readonly supports = ["text", "audio", "video", "event"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "web provider ok" };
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

class FakeWebMediaTrack implements OmegaWebRealtimeTrackLike {
  readonly id: string;
  readonly kind: RealtimeRoomMediaKind;
  readonly label: string;
  readonly readyState = "live";
  readonly enabled = true;
  readonly muted = false;
  readonly settings = { sampleRate: 48000 };
  readonly constraints = { echoCancellation: true };
  readonly mimeType: string;
  readonly participantIdentity = "operator";
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => unknown>>();

  constructor(options: {
    readonly id: string;
    readonly kind: RealtimeRoomMediaKind;
    readonly label: string;
    readonly mimeType: string;
  }) {
    this.id = options.id;
    this.kind = options.kind;
    this.label = options.label;
    this.mimeType = options.mimeType;
  }

  addEventListener(event: string, listener: (...args: unknown[]) => unknown): void {
    const listeners = this.listeners.get(event) ?? new Set<(...args: unknown[]) => unknown>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
  }

  removeEventListener(event: string, listener: (...args: unknown[]) => unknown): void {
    this.listeners.get(event)?.delete(listener);
  }

  async emitFrame(frame: object): Promise<void> {
    const listeners = [...(this.listeners.get("frame") ?? [])];
    await Promise.all(listeners.map((listener) => Promise.resolve(listener(frame))));
  }
}

const webConfig = {
  id: "browser-webrtc-provider",
  name: "Browser WebRTC provider",
  provider: "browser-webrtc-provider",
  credentials: [
    {
      id: "sessionToken",
      use: "access_token" as const,
      reference: { name: "OMEGA_WEB_SESSION_TOKEN", namespace: "realtime" }
    }
  ],
  metadata: {
    surface: "builder-realtime"
  }
};

const realtimeAgent: AgentSpec = {
  id: "web-provider-agent",
  name: "Web Provider Agent",
  instructions: "Handle browser realtime media.",
  model: "recording",
  modalities: ["text", "audio", "video", "event"],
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
    data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "operator" }),
    "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "operator" })
  };
  return {
    capabilityProbes: Object.fromEntries(Object.entries(descriptor.capabilities)
      .filter(([name, declared]) => declared && name !== "interruptionSignals")
      .map(([name]) => [name, real[name] ?? standIn])),
    protocolProbes: Object.fromEntries(descriptor.protocols.map((name) => [name, real[name] ?? standIn]))
  };
}

describe("@omega/realtime-web-provider", () => {
  it("creates a browser/WebRTC descriptor with web provider metadata", () => {
    const config = createOmegaWebRealtimeRoomConfig(webConfig);
    const provider = createOmegaWebRealtimeProvider(webConfig);

    expect(config).toMatchObject({
      id: "browser-webrtc-provider",
      provider: "browser-webrtc-provider",
      runtimes: ["browser", "server"],
      protocols: ["webrtc", "data-channel"],
      capabilities: {
        audio: true,
        video: true,
        browserClient: true,
        telephony: false
      },
      metadata: {
        adapterFamily: "web-provider",
        concreteProviderPackage: "@omega/realtime-web-provider",
        surface: "builder-realtime"
      }
    });
    expect(provider.roomProvider.adapter.descriptor).toMatchObject({
      requiredEnv: ["OMEGA_WEB_SESSION_TOKEN"],
      protocols: ["webrtc", "data-channel"]
    });
  });

  it("binds browser tracks, frame sources, stats, and interrupts into Omega evidence", async () => {
    const provider = new RecordingProvider();
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room: new FakeRealtimeRoom(),
      allowedParticipantIdentities: ["operator"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_web_provider_package_test",
      recordingMode: "content"
    });
    const credentialResolution = await resolveOmegaWebRealtimeCredentials(
      webConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_WEB_SESSION_TOKEN: "web-secret"
        }
      })
    );
    const mediaTrack = new FakeWebMediaTrack({
      id: "browser_mic_track",
      kind: "audio",
      label: "Microphone",
      mimeType: "audio/pcm"
    });
    async function* processorFrames(): AsyncIterable<unknown> {
      yield {
        data: new Uint8Array([67]),
        sequence: 1,
        timestampMs: 20,
        durationMs: 20,
        metadata: { source: "processor" }
      };
    }
    let interrupted = false;
    const binding = createOmegaWebRealtimeBinding(webConfig, {
      adapter: roomAdapter,
      credentialResolution,
      room: {
        id: "browser_room_1",
        name: "Builder browser preview"
      },
      peer: {
        identity: "operator",
        metadata: { role: "operator" }
      },
      tracks: [
        {
          id: "browser-track-binding",
          track: mediaTrack,
          commitOnFinalFrame: true,
          metadata: { mediaSource: "browser-track" },
          commitMetadata: { endpoint: "web-provider-package" }
        }
      ],
      frameSources: [
        {
          id: "browser-processor-source",
          frames: processorFrames(),
          kind: "audio",
          track: mediaTrack,
          metadata: { mediaSource: "processor-source" }
        }
      ],
      statsPollers: [
        createOmegaWebRealtimeStatsPoller({
          id: "web-stats",
          provider: "browser-webrtc-provider",
          peer: { identity: "operator" },
          trackId: "browser_mic_track",
          sample() {
            return {
              id: "candidate_pair_1",
              type: "candidate-pair",
              roundTripTime: 0.042,
              jitter: 0.004,
              packetsLost: 1,
              packetsReceived: 99,
              bytesSent: 32000,
              bytesReceived: 64000,
              audioLevel: 0.3,
              framesPerSecond: 30
            };
          }
        })
      ],
      interruptControllers: [
        createOmegaWebRealtimeInterruptController({
          id: "web-interrupt",
          interrupt() {
            interrupted = true;
          }
        })
      ]
    });

    await binding.mediaSubscriptions[1]?.closed;
    await mediaTrack.emitFrame({
      data: new Uint8Array([71]),
      sequence: 2,
      timestampMs: 40,
      durationMs: 20,
      final: true
    });

    const userMessage = provider.requests[0]?.messages.find((message: Message) => message.role === "user");
    expect(userMessage?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "Qw==",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            metadata: expect.objectContaining({
              mediaSource: "processor-source",
              webTrack: expect.objectContaining({
                id: "browser_mic_track",
                label: "Microphone",
                settings: { sampleRate: 48000 }
              }),
              webProvider: expect.objectContaining({
                credentialStatus: "ready",
                trackCount: 1,
                frameSourceCount: 1
              })
            })
          })
        })
      }),
      expect.objectContaining({
        type: "audio",
        data: "Rw==",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            metadata: expect.objectContaining({
              mediaSource: "browser-track",
              peer: expect.objectContaining({
                identity: "operator"
              })
            })
          })
        })
      })
    ]);

    const stats = await binding.pollTransportStats();
    expect(stats[0]).toMatchObject({
      pollerId: "web-stats",
      sampleCount: 1,
      event: {
        data: {
          transportStats: [
            {
              id: "candidate_pair_1",
              provider: "browser-webrtc-provider",
              participantIdentity: "operator",
              trackId: "browser_mic_track",
              latencyMs: 42,
              jitterMs: 4,
              packetLoss: 0.01,
              audioLevel: 0.3,
              framesPerSecond: 30
            }
          ]
        }
      }
    });

    await binding.interrupt({
      source: "transport",
      reason: "operator-barge-in"
    });
    expect(interrupted).toBe(true);
  });

  it("passes web-specific realtime conformance without leaking credentials once every declared capability and protocol has a probe", async () => {
    const provider = createOmegaWebRealtimeProvider(webConfig);
    const roomAdapter = createRealtimeRoomDataChannelAdapter({
      room: new FakeRealtimeRoom(),
      allowedParticipantIdentities: ["operator"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_web_provider_conformance_test"
    });
    const credentialResolution = await resolveOmegaWebRealtimeCredentials(
      webConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_WEB_SESSION_TOKEN: "web-secret"
        }
      })
    );
    const binding = createOmegaWebRealtimeBinding(webConfig, {
      adapter: roomAdapter,
      credentialResolution,
      tracks: [{ id: "browser-mic", track: new FakeWebMediaTrack({ id: "browser_mic_track", kind: "audio", label: "Microphone", mimeType: "audio/pcm" }) }],
      statsPollers: [
        createOmegaWebRealtimeStatsPoller({
          id: "web-conformance-stats",
          provider: "browser-webrtc-provider",
          sample() {
            return {
              id: "candidate_pair_conformance",
              roundTripTime: 0.03,
              packetsLost: 0,
              packetsReceived: 10
            };
          }
        })
      ],
      interruptControllers: [
        createOmegaWebRealtimeInterruptController({
          id: "web-conformance-interrupt"
        })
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
        reason: "web-conformance-interrupt",
        expectedSinkIds: ["web-conformance-interrupt"]
      },
      forbiddenSubstrings: ["web-secret"]
    };

    // The declaration alone certifies nothing, and the web kit wants the caller's audio by default.
    const unprobed = await runOmegaWebRealtimeProviderConformance(options);
    expect(unprobed.status).toBe("unverified");
    expect(unprobed.gates.find((gate) => gate.id === "protocol_probe:webrtc")?.status).toBe("unverified");
    expect(unprobed.gates.find((gate) => gate.id === "media_sources")).toMatchObject({ status: "passed", metadata: { required: 1 } });

    const report = await runOmegaWebRealtimeProviderConformance({ ...options, ...probesFor(provider.roomProvider.adapter.descriptor) });
    expect(report.status).toBe("passed");
    expect(report.gates.find((gate) => gate.id === "protocol_coverage")).toMatchObject({
      status: "passed",
      metadata: {
        requiredProtocols: ["webrtc", "data-channel"]
      }
    });
    expect(report.interrupt).toMatchObject({
      propagatedSinkIds: ["web-conformance-interrupt"]
    });
    expect(JSON.stringify(report)).not.toContain("web-secret");
  });

  it("verify H2: the one media source the web kit requires by default is audio, so a binding with only a camera track fails media_sources", async () => {
    const config = { id: "web-media-desk" };
    const provider = createOmegaWebRealtimeProvider(config);
    const bindingWith = (kind: RealtimeRoomMediaKind) => createOmegaWebRealtimeBinding(config, {
      adapter: createRealtimeRoomDataChannelAdapter({ room: new FakeRealtimeRoom(), allowAnyParticipant: true, agent: realtimeAgent }),
      tracks: [{ id: `browser-${kind}`, track: new FakeWebMediaTrack({ id: `browser_${kind}_track`, kind, label: kind, mimeType: `${kind}/raw` }) }],
      autoStartMedia: false
    });
    const cameraOnly = await runOmegaWebRealtimeProviderConformance({ provider, binding: bindingWith("video"), stats: false, interrupt: false });
    expect(cameraOnly.gates.find((gate) => gate.id === "media_sources")).toMatchObject({
      status: "failed",
      metadata: { observed: 0, required: 1, kind: "audio", mediaSourceCount: 1 }
    });
    const microphone = await runOmegaWebRealtimeProviderConformance({ provider, binding: bindingWith("audio"), stats: false, interrupt: false });
    expect(microphone.gates.find((gate) => gate.id === "media_sources")).toMatchObject({ status: "passed", metadata: { observed: 1, kind: "audio" } });
  });
});
