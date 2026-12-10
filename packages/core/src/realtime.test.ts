import { describe, expect, it } from "vitest";
import {
  InMemoryRealtimeEventSink,
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  buildRealtimeReplay,
  createBrowserRealtimeMediaTrackSource,
  createOmegaBufferedStreamingSpeechProvider,
  createBrowserWebRtcRealtimeTransportDescriptor,
  createRealtimeRoomDataChannelAdapter,
  createRealtimeRoomTransportDescriptor,
  createRealtimeDataChannelBridge,
  createRealtimeTransportBinding,
  createRealtimeTransportBindingFromAdapterObjects,
  createRealtimeMediaFrameFanout,
  driveRealtimeMediaFrameSpeechInput,
  driveRealtimeSpeechActivity,
  driveRealtimeSpeechTranscription,
  decodeRealtimeDataChannelOutgoingMessage,
  encodeRealtimeDataChannelCommand,
  eventPart,
  mediaPart,
  realtimeAudioStreamFromMediaFrames,
  streamRealtimeMediaFrameSpeechInput,
  subscribeBrowserRealtimeMediaCapture,
  textPart,
  type AgentSpec,
  type ModelStreamEvent,
  type RealtimeRoomDataChannelPublishOptions,
  type RealtimeRoomMediaKind,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RealtimeMediaFrameSpeechInputStreamEvent,
  type OmegaSpeechProvider,
  type RealtimeDataChannelOutgoingMessage
} from "./index.js";
import { evaluateRealtimeTurnSignal } from "./realtime-turn-signals.js";

class RecordingProvider implements ModelProvider {
  readonly id = "recording";
  readonly supports = ["text", "audio", "event", "image", "video", "file"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "realtime ok" };
  }
}

class DelayedProvider implements ModelProvider {
  readonly id = "delayed";
  readonly supports = ["text"] as const;
  readonly started: Promise<void>;
  capturedSignal: AbortSignal | undefined;
  private markStarted: (() => void) | undefined;
  private releaseResponse: (() => void) | undefined;

  constructor() {
    this.started = new Promise((resolve) => {
      this.markStarted = resolve;
    });
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.capturedSignal = request.signal;
    this.markStarted?.();
    await new Promise<void>((resolve) => {
      this.releaseResponse = resolve;
    });
    return { content: "finished after interruption" };
  }

  release(): void {
    this.releaseResponse?.();
  }
}

class StreamingRealtimeProvider implements ModelProvider {
  readonly id = "streaming-realtime";
  readonly supports = ["text"] as const;
  generated = false;

  async generate(): Promise<ModelResponse> {
    this.generated = true;
    return { content: "generate should not run" };
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "rea" };
    yield { kind: "model.stream.delta", content: "ltime" };
    yield { kind: "model.stream.completed", response: { content: "realtime" } };
  }
}

interface PublishedRealtimeRoomData {
  readonly data: Uint8Array;
  readonly options?: RealtimeRoomDataChannelPublishOptions;
}

class FakeRealtimeRoom {
  readonly published: PublishedRealtimeRoomData[] = [];
  readonly localParticipant = {
    publishData: async (data: Uint8Array, options?: RealtimeRoomDataChannelPublishOptions): Promise<void> => {
      const record: { data: Uint8Array; options?: RealtimeRoomDataChannelPublishOptions } = { data };
      if (options !== undefined) {
        record.options = options;
      }
      this.published.push(record);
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

  async emitData(
    data: Uint8Array | string,
    participant: { readonly identity?: string; readonly sid?: string; readonly name?: string } = { identity: "caller", sid: "PA_caller" },
    kind = "reliable",
    topic = "omega.realtime"
  ): Promise<void> {
    const listeners = [...(this.listeners.get("dataReceived") ?? [])];
    await Promise.all(listeners.map((listener) => Promise.resolve(listener(data, participant, kind, topic))));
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

class FakeBrowserMediaTrack {
  readonly id: string;
  readonly kind: RealtimeRoomMediaKind;
  readonly label: string;
  readonly enabled = true;
  readonly muted = false;
  readyState = "live";
  stopped = false;

  constructor(options: {
    readonly id: string;
    readonly kind: RealtimeRoomMediaKind;
    readonly label: string;
  }) {
    this.id = options.id;
    this.kind = options.kind;
    this.label = options.label;
  }

  getSettings(): Record<string, unknown> {
    return this.kind === "audio" ? { sampleRate: 48000, channelCount: 1 } : { width: 1280, height: 720 };
  }

  getConstraints(): Record<string, unknown> {
    return this.kind === "audio" ? { echoCancellation: true } : { frameRate: { ideal: 15 } };
  }

  stop(): void {
    this.stopped = true;
    this.readyState = "ended";
  }
}

function readableMediaFrames(frames: readonly unknown[]) {
  let index = 0;
  return {
    getReader() {
      return {
        async read() {
          const frame = frames[index++];
          return frame === undefined
            ? { done: true, value: undefined }
            : { done: false, value: frame };
        },
        releaseLock() {}
      };
    }
  };
}

const realtimeAgent: AgentSpec = {
  id: "agent_realtime",
  name: "Realtime Agent",
  instructions: "Handle realtime multimodal turns.",
  model: "recording",
  modalities: ["text", "audio", "event"],
  sandbox: { mode: "none" }
};

describe("OmegaRealtimeSession", () => {
  it("commits buffered multimodal input through the normal runtime", async () => {
    const provider = new RecordingProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_realtime_test",
      userId: "user_realtime_test",
      turnHandling: {
        turnDetection: { mode: "manual" },
        endpointing: { mode: "manual" },
        interruption: { enabled: true, mode: "manual" }
      },
      eventSink,
      recordingMode: "content"
    });

    await session.appendInput("hello over text");
    await session.appendInput(mediaPart("audio", { data: "AAAA", mimeType: "audio/pcm" }), { source: "transport" });
    await session.appendInput(eventPart("frontend.click", { target: "mute" }), { source: "frontend" });

    const result = await session.commitTurn({ metadata: { reason: "manual-submit" } });

    expect(result.output.sessionId).toBe("session_realtime_test");
    expect(result.interrupted).toBe(false);
    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0]!;
    const userMessage = request.messages.find((message) => message.role === "user");
    expect(userMessage?.content).toEqual([
      { type: "text", text: "hello over text" },
      { type: "audio", data: "AAAA", mimeType: "audio/pcm" },
      { type: "event", name: "frontend.click", payload: { target: "mute" } }
    ]);
    expect(request.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "session_realtime_test",
      realtimeTurnIndex: 1,
      reason: "manual-submit"
    });
    expect(eventSink.events.map((event) => event.kind)).toEqual([
      "realtime.session.started",
      "realtime.input.appended",
      "realtime.input.appended",
      "realtime.input.appended",
      "realtime.turn.committed",
      "realtime.response.started",
      // The echo provider has no stream(): the runtime still emits started, one delta and completed.
      "realtime.response.model_stream",
      "realtime.response.model_stream",
      "realtime.response.delta",
      "realtime.response.model_stream",
      "realtime.response.completed"
    ]);
  });

  it("records realtime model stream events and response deltas during a turn", async () => {
    const provider = new StreamingRealtimeProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: { ...realtimeAgent, model: "streaming-realtime", modalities: ["text"] },
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_realtime_streaming_test",
      eventSink
    });

    await session.appendInput("stream realtime response");
    const result = await session.commitTurn();

    expect(provider.generated).toBe(false);
    expect(result.output.content).toBe("realtime");
    expect(eventSink.events.map((event) => event.kind)).toEqual([
      "realtime.session.started",
      "realtime.input.appended",
      "realtime.turn.committed",
      "realtime.response.started",
      "realtime.response.model_stream",
      "realtime.response.model_stream",
      "realtime.response.delta",
      "realtime.response.model_stream",
      "realtime.response.delta",
      "realtime.response.model_stream",
      "realtime.response.completed"
    ]);
    const deltas = eventSink.events.filter((event) => event.kind === "realtime.response.delta");
    expect(deltas.map((event) => event.data.textDelta)).toEqual(["rea", "ltime"]);
    expect(deltas.map((event) => event.data.content)).toEqual([
      { type: "text", length: 3 },
      { type: "text", length: 5 }
    ]);
    const replay = buildRealtimeReplay(eventSink.events, "session_realtime_streaming_test");
    expect(replay.turns[0]).toMatchObject({
      responseDeltas: [
        { textDelta: "rea", content: { type: "text", length: 3 } },
        { textDelta: "ltime", content: { type: "text", length: 5 } }
      ],
      modelStreamEvents: [
        { modelStreamEvent: { kind: "model.stream.started" } },
        { modelStreamEvent: { kind: "model.stream.delta" } },
        { modelStreamEvent: { kind: "model.stream.delta" } },
        { modelStreamEvent: { kind: "model.stream.completed" } }
      ]
    });
  });

  it("executes realtime data-channel commands through the normal runtime", async () => {
    const provider = new RecordingProvider();
    const sent: RealtimeDataChannelOutgoingMessage[] = [];
    const bridge = createRealtimeDataChannelBridge({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_data_channel_test",
      userId: "user_data_channel_test",
      channelId: "browser-data-channel",
      transport: createBrowserWebRtcRealtimeTransportDescriptor(),
      dispatch: {
        id: "dispatch_data_channel",
        queue: "browser-voice"
      },
      job: {
        id: "job_data_channel",
        workerId: "worker_browser_voice"
      },
      transportStats: [
        {
          id: "stats_data_channel_initial",
          latencyMs: 18
        }
      ],
      recordingMode: "content",
      send(message) {
        sent.push(message);
      }
    });

    await bridge.handle({ id: "cmd_start", kind: "realtime.session.start" });
    const statsMessages = await bridge.handle({
      id: "cmd_stats",
      kind: "realtime.transport.stats",
      stats: {
        id: "stats_data_channel",
        provider: "omega-room",
        participantIdentity: "caller",
        trackId: "track_audio",
        latencyMs: 24,
        packetLoss: 0.002
      }
    });
    await bridge.handle({ id: "cmd_append_text", kind: "realtime.input.append", input: "hello over data channel", source: "frontend" });
    await bridge.handle({
      id: "cmd_append_audio",
      kind: "realtime.input.append",
      input: { type: "audio", data: "AAAA", mimeType: "audio/pcm", metadata: { codec: "pcm16" } },
      source: "transport"
    });
    const commitMessages = await bridge.handle({
      id: "cmd_commit",
      kind: "realtime.turn.commit",
      metadata: { endpoint: "manual-data-channel" }
    });

    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0]!;
    expect(request.messages.find((message) => message.role === "user")?.content).toEqual([
      { type: "text", text: "hello over data channel" },
      { type: "audio", data: "AAAA", mimeType: "audio/pcm", metadata: { codec: "pcm16" } }
    ]);
    expect(request.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "session_data_channel_test",
      realtimeTurnIndex: 1,
      dispatch: {
        id: "dispatch_data_channel"
      },
      job: {
        id: "job_data_channel"
      },
      transportStats: [
        {
          id: "stats_data_channel_initial",
          latencyMs: 18
        },
        {
          id: "stats_data_channel",
          latencyMs: 24
        }
      ],
      endpoint: "manual-data-channel"
    });
    expect(statsMessages.find((message) => message.kind === "realtime.command.ack")).toMatchObject({
      result: {
        transportStatsSampleCount: 1,
        totalSamples: 2
      }
    });

    expect(sent.map((message) => message.kind)).toEqual(expect.arrayContaining([
      "realtime.event",
      "realtime.command.ack",
      "realtime.turn.result"
    ]));
    expect(sent.every((message) => message.channelId === "browser-data-channel")).toBe(true);
    const result = commitMessages.find((message) => message.kind === "realtime.turn.result");
    expect(result).toMatchObject({
      requestId: "cmd_commit",
      sessionId: "session_data_channel_test",
      result: {
        turnIndex: 1,
        interrupted: false,
        output: {
          content: "realtime ok"
        }
      }
    });

    const replayMessages = await bridge.handle({ id: "cmd_replay", kind: "realtime.replay.get" });
    expect(replayMessages.at(-1)).toMatchObject({
      kind: "realtime.replay.result",
      requestId: "cmd_replay",
      result: {
        replay: {
          sessionId: "session_data_channel_test",
          turns: [
            expect.objectContaining({
              turnIndex: 1,
              interrupted: false
            })
          ]
        }
      }
    });
  });

  it("binds room-style data-channel payloads to the realtime bridge", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const sent: RealtimeDataChannelOutgoingMessage[] = [];
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_room_adapter_test",
      userId: "user_room_adapter_test",
      recordingMode: "content",
      send(message) {
        sent.push(message);
      }
    }).start();

    await room.emitData(encodeRealtimeDataChannelCommand({ id: "room_start", kind: "realtime.session.start" }));
    await room.emitData(encodeRealtimeDataChannelCommand({
      id: "room_append",
      kind: "realtime.input.append",
      input: "hello from room data",
      source: "frontend"
    }));
    await room.emitData(encodeRealtimeDataChannelCommand({
      id: "room_commit",
      kind: "realtime.turn.commit",
      metadata: { endpoint: "room-data-channel" }
    }));

    const published = room.published.map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data));
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      { type: "text", text: "hello from room data" }
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "session_room_adapter_test",
      endpoint: "room-data-channel",
      transport: {
        provider: "omega-room",
        topic: "omega.realtime",
        participant: {
          identity: "caller",
          sid: "PA_caller"
        }
      }
    });
    expect(room.published.every((record) => record.options?.topic === "omega.realtime")).toBe(true);
    expect(room.published.every((record) => record.options?.reliable === true)).toBe(true);
    expect(published.map((message) => message.kind)).toEqual(expect.arrayContaining([
      "realtime.event",
      "realtime.command.ack",
      "realtime.turn.result"
    ]));
    expect(published.find((message) => message.kind === "realtime.turn.result")).toMatchObject({
      requestId: "room_commit",
      channelId: "omega.realtime",
      result: {
        output: {
          content: "realtime ok"
        }
      }
    });
    expect(sent).toHaveLength(room.published.length);

    adapter.stop();
    await room.emitData(encodeRealtimeDataChannelCommand({ id: "room_after_stop", kind: "realtime.replay.get" }));
    expect(room.published.map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data)).some((message) => message.requestId === "room_after_stop")).toBe(false);
  });

  it("appends room media frames as realtime multimodal input", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_room_media_test",
      recordingMode: "content"
    });

    const events = await adapter.appendMediaFrame({
      kind: "audio",
      data: new Uint8Array([1, 2, 3]),
      mimeType: "audio/pcm",
      track: {
        id: "track_audio_1",
        source: "microphone",
        participantIdentity: "caller",
        participantSid: "PA_caller",
        metadata: { codec: "pcm16" }
      },
      sequence: 7,
      timestampMs: 120,
      durationMs: 20,
      metadata: { energy: 0.62 }
    });
    const commitMessages = await adapter.commitMediaTurn({ endpoint: "room-media-track" });

    expect(events).toHaveLength(1);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      {
        type: "audio",
        data: "AQID",
        mimeType: "audio/pcm",
        metadata: {
          media: {
            kind: "audio",
            mimeType: "audio/pcm",
            track: {
              id: "track_audio_1",
              source: "microphone",
              participantIdentity: "caller",
              participantSid: "PA_caller",
              metadata: { codec: "pcm16" }
            },
            participant: {
              identity: "caller",
              sid: "PA_caller"
            },
            sequence: 7,
            timestampMs: 120,
            durationMs: 20,
            metadata: { energy: 0.62 }
          }
        }
      }
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "session_room_media_test",
      endpoint: "room-media-track",
      transport: {
        provider: "omega-room",
        adapterTopic: "omega.realtime"
      }
    });

    const published = room.published.map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data));
    expect(published.map((message) => message.kind)).toEqual(expect.arrayContaining([
      "realtime.event",
      "realtime.turn.result"
    ]));
    expect(commitMessages.find((message) => message.kind === "realtime.turn.result")).toMatchObject({
      result: {
        output: {
          content: "realtime ok"
        }
      }
    });
  });

  it("subscribes room media tracks and commits final frames", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const track = new FakeRealtimeMediaTrack({
      id: "track_audio_stream",
      kind: "audio",
      mimeType: "audio/pcm",
      participantIdentity: "caller"
    });
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_room_media_subscription_test",
      recordingMode: "content"
    });
    const subscription = adapter.subscribeMediaTrack({
      track,
      participant: { identity: "caller", sid: "PA_caller" },
      commitOnFinalFrame: true,
      commitMetadata: { endpoint: "room-media-subscription" },
      metadata: { subscription: "primary-audio" }
    });

    await track.emitFrame({
      data: new Uint8Array([4, 5]),
      sequence: 1,
      timestampMs: 40,
      durationMs: 20
    });
    expect(provider.requests).toHaveLength(0);

    await track.emitFrame({
      data: new Uint8Array([6]),
      sequence: 2,
      timestampMs: 60,
      durationMs: 20,
      final: true
    });

    expect(subscription).toMatchObject({
      trackId: "track_audio_stream",
      participantIdentity: "caller",
      kind: "audio"
    });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "BAU=",
        mimeType: "audio/pcm",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            kind: "audio",
            sequence: 1,
            track: expect.objectContaining({
              id: "track_audio_stream",
              participantIdentity: "caller"
            })
          })
        })
      }),
      expect.objectContaining({
        type: "audio",
        data: "Bg==",
        mimeType: "audio/pcm",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            kind: "audio",
            sequence: 2,
            final: true
          })
        })
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "session_room_media_subscription_test",
      endpoint: "room-media-subscription",
      transport: {
        provider: "omega-room",
        adapterTopic: "omega.realtime"
      }
    });
    expect(room.published.map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data))).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "realtime.turn.result",
        result: expect.objectContaining({
          output: expect.objectContaining({
            content: "realtime ok"
          })
        })
      })
    ]));

    subscription.stop();
    await track.emitFrame({
      data: new Uint8Array([7]),
      sequence: 3,
      final: true
    });
    expect(provider.requests).toHaveLength(1);
  });

  it("subscribes async room media frame sources and commits final frames", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_room_async_media_source_test",
      recordingMode: "content"
    });
    async function* audioFrames(): AsyncIterable<unknown> {
      yield {
        data: new Uint8Array([8, 9]),
        sequence: 1,
        timestampMs: 20,
        durationMs: 20,
        metadata: { energy: 0.71 }
      };
      yield {
        data: new Uint8Array([10]),
        sequence: 2,
        timestampMs: 40,
        durationMs: 20,
        final: true
      };
    }

    const subscription = adapter.subscribeMediaFrameSource({
      frames: audioFrames(),
      kind: "audio",
      track: {
        id: "processor_audio_stream",
        kind: "audio",
        mimeType: "audio/pcm",
        participantIdentity: "caller"
      },
      participant: { identity: "caller", sid: "PA_caller" },
      commitOnFinalFrame: true,
      commitMetadata: { endpoint: "async-media-source" },
      metadata: { processor: "voice-activity-window" }
    });

    await subscription.closed;

    expect(subscription).toMatchObject({
      trackId: "processor_audio_stream",
      participantIdentity: "caller",
      kind: "audio"
    });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "CAk=",
        mimeType: "audio/pcm",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            kind: "audio",
            sequence: 1,
            timestampMs: 20,
            durationMs: 20,
            metadata: { energy: 0.71 },
            track: expect.objectContaining({
              id: "processor_audio_stream",
              participantIdentity: "caller"
            }),
            participant: {
              identity: "caller",
              sid: "PA_caller"
            }
          })
        })
      }),
      expect.objectContaining({
        type: "audio",
        data: "Cg==",
        mimeType: "audio/pcm",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            kind: "audio",
            sequence: 2,
            final: true
          })
        })
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "session_room_async_media_source_test",
      endpoint: "async-media-source",
      transport: {
        provider: "omega-room",
        adapterTopic: "omega.realtime"
      }
    });
  });

  it("subscribes readable room media frame sources and commits at stream end", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller", "operator"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_room_readable_media_source_test",
      recordingMode: "content"
    });
    let index = 0;
    let releaseCount = 0;
    let cancelCount = 0;
    const frames = [
      {
        data: new Uint8Array([11]),
        sequence: 1,
        timestampMs: 30,
        durationMs: 30
      }
    ];
    const readable = {
      getReader() {
        return {
          async read() {
            const frame = frames[index++];
            return frame === undefined
              ? { done: true, value: undefined }
              : { done: false, value: frame };
          },
          releaseLock() {
            releaseCount += 1;
          },
          async cancel() {
            cancelCount += 1;
          }
        };
      }
    };

    const subscription = adapter.subscribeMediaFrameSource({
      frames: readable,
      kind: "video",
      track: {
        id: "processor_video_stream",
        kind: "video",
        mimeType: "image/jpeg",
        participantIdentity: "operator"
      },
      commitOnEnd: true,
      commitMetadata: { endpoint: "readable-media-source" }
    });

    await subscription.closed;

    expect(releaseCount).toBe(1);
    expect(cancelCount).toBe(0);
    expect(subscription).toMatchObject({
      trackId: "processor_video_stream",
      participantIdentity: "operator",
      kind: "video"
    });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "video",
        data: "Cw==",
        mimeType: "image/jpeg",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            kind: "video",
            sequence: 1,
            track: expect.objectContaining({
              id: "processor_video_stream",
              participantIdentity: "operator"
            })
          })
        })
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      endpoint: "readable-media-source",
      transport: {
        provider: "omega-room",
        adapterTopic: "omega.realtime"
      }
    });
  });

  it("binds generic realtime transport media, stats pollers, and interrupt sinks", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_transport_binding_test",
      recordingMode: "content"
    });
    const interruptCalls: Array<{ readonly eventId: string; readonly reason?: string; readonly source?: string }> = [];
    async function* audioFrames(): AsyncIterable<unknown> {
      yield {
        data: new Uint8Array([15, 16]),
        sequence: 1,
        timestampMs: 10,
        durationMs: 20,
        final: true
      };
    }

    const binding = createRealtimeTransportBinding({
      adapter,
      media: [
        {
          id: "managed-audio-source",
          frames: audioFrames(),
          kind: "audio",
          track: {
            id: "managed_audio_track",
            kind: "audio",
            mimeType: "audio/pcm",
            participantIdentity: "caller"
          },
          participant: { identity: "caller", sid: "PA_caller" },
          commitOnFinalFrame: true,
          commitMetadata: { endpoint: "transport-binding" },
          metadata: { sourceKind: "managed-transport" }
        }
      ],
      statsPollers: [
        {
          id: "transport-stats-poller",
          source: "webrtc-stats",
          metadata: { sampleWindowMs: 1000 },
          sample({ session }) {
            expect(session.sessionId).toBe("session_transport_binding_test");
            return {
              id: "stats_binding_1",
              provider: "omega-room",
              participantIdentity: "caller",
              trackId: "managed_audio_track",
              latencyMs: 44,
              packetLoss: 0.01
            };
          }
        }
      ],
      interruptSinks: [
        {
          id: "transport-interrupt-sink",
          interrupt(event, options) {
            interruptCalls.push({
              eventId: event.id,
              ...(options.reason !== undefined ? { reason: options.reason } : {}),
              ...(options.source !== undefined ? { source: options.source } : {})
            });
          }
        }
      ],
      metadata: { adapter: "generic-binding" }
    });

    const subscription = binding.mediaSubscriptions[0];
    if (subscription === undefined || !("closed" in subscription)) {
      throw new Error("Expected realtime transport frame source subscription.");
    }
    await subscription.closed;

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "DxA=",
        mimeType: "audio/pcm",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            kind: "audio",
            sequence: 1,
            final: true,
            track: expect.objectContaining({
              id: "managed_audio_track",
              participantIdentity: "caller"
            })
          })
        })
      })
    ]);

    const stats = await binding.pollTransportStats();
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      pollerId: "transport-stats-poller",
      sampleCount: 1,
      skipped: false,
      event: {
        kind: "realtime.transport.stats",
        data: {
          source: "webrtc-stats",
          metadata: {
            adapter: "generic-binding",
            sampleWindowMs: 1000
          },
          transportStats: [
            {
              id: "stats_binding_1",
              trackId: "managed_audio_track",
              latencyMs: 44,
              packetLoss: 0.01
            }
          ],
          totalSamples: 1
        }
      }
    });
    expect(adapter.bridge.session.transportStatsTotalSamples).toBe(1);

    const interruptMessages = await adapter.bridge.handle({
      id: "interrupt_transport_binding",
      kind: "realtime.response.interrupt",
      source: "transport",
      reason: "operator-barge-in"
    });

    expect(interruptMessages.at(-1)).toMatchObject({
      kind: "realtime.command.ack",
      requestId: "interrupt_transport_binding",
      result: {
        status: "interrupted"
      }
    });
    expect(interruptCalls).toEqual([
      {
        eventId: expect.any(String),
        reason: "operator-barge-in",
        source: "transport"
      }
    ]);

    binding.stop();
    await adapter.bridge.handle({
      id: "interrupt_after_binding_stop",
      kind: "realtime.response.interrupt",
      reason: "after-stop"
    });
    expect(interruptCalls).toHaveLength(1);
  });

  it("maps provider adapter objects with SIP-style call metadata into realtime evidence", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const track = new FakeRealtimeMediaTrack({
      id: "sdk_audio_track",
      kind: "audio",
      mimeType: "audio/pcm",
      participantIdentity: "caller"
    });
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_provider_object_binding_test",
      recordingMode: "content"
    });
    const controlCalls: Array<{
      readonly reason?: string;
      readonly peerIdentity?: string;
      readonly callId?: string;
      readonly metadata?: object;
    }> = [];

    const binding = createRealtimeTransportBindingFromAdapterObjects({
      adapter,
      peer: {
        identity: "caller",
        sid: "PA_sip_caller",
        name: "Inbound caller",
        metadata: { tenant: "enterprise" }
      },
      call: {
        id: "call_sip_1",
        provider: "sip",
        direction: "inbound",
        from: "+15551230000",
        to: "+18005550100",
        state: "active",
        metadata: { trunk: "sales" }
      },
      tracks: [
        {
          id: "sdk-track-binding",
          track,
          commitOnFinalFrame: true,
          commitMetadata: { endpoint: "provider-object-binding" },
          metadata: { mediaSource: "sdk-track" }
        }
      ],
      statsPollers: [
        {
          id: "sdk-call-stats",
          source: "provider-stats",
          metadata: { sampleWindowMs: 500 },
          sample() {
            return {
              id: "stats_sip_call_1",
              provider: "sip",
              participantIdentity: "caller",
              trackId: "sdk_audio_track",
              latencyMs: 68,
              jitterMs: 9,
              packetLoss: 0.04
            };
          }
        }
      ],
      interruptControllers: [
        {
          id: "sdk-call-control",
          metadata: { controlPlane: "provider-sdk" },
          interrupt(context) {
            controlCalls.push({
              ...(context.options.reason !== undefined ? { reason: context.options.reason } : {}),
              peerIdentity: context.peer?.identity,
              callId: context.call?.id,
              metadata: context.metadata
            });
          }
        }
      ],
      metadata: { adapter: "provider-object-binding" }
    });

    await track.emitFrame({
      data: new Uint8Array([17]),
      sequence: 1,
      timestampMs: 100,
      durationMs: 20,
      final: true
    });

    expect(binding.mediaSubscriptions[0]).toMatchObject({
      trackId: "sdk_audio_track",
      participantIdentity: "caller"
    });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "EQ==",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            track: expect.objectContaining({
              id: "sdk_audio_track"
            }),
            participant: expect.objectContaining({
              identity: "caller",
              sid: "PA_sip_caller"
            }),
            metadata: expect.objectContaining({
              mediaSource: "sdk-track",
              peer: expect.objectContaining({
                identity: "caller",
                sid: "PA_sip_caller"
              }),
              call: expect.objectContaining({
                id: "call_sip_1",
                provider: "sip",
                direction: "inbound",
                from: "+15551230000",
                to: "+18005550100"
              })
            })
          })
        })
      })
    ]);

    const stats = await binding.pollTransportStats();
    expect(stats[0]).toMatchObject({
      pollerId: "sdk-call-stats",
      sampleCount: 1,
      event: {
        data: {
          metadata: {
            adapter: "provider-object-binding",
            peer: expect.objectContaining({
              identity: "caller"
            }),
            call: expect.objectContaining({
              id: "call_sip_1",
              metadata: { trunk: "sales" }
            }),
            sampleWindowMs: 500
          },
          transportStats: [
            {
              id: "stats_sip_call_1",
              latencyMs: 68,
              jitterMs: 9,
              packetLoss: 0.04,
              metadata: {
                adapter: "provider-object-binding",
                peer: expect.objectContaining({
                  identity: "caller"
                }),
                call: expect.objectContaining({
                  id: "call_sip_1"
                }),
                sampleWindowMs: 500
              }
            }
          ]
        }
      }
    });
    expect(adapter.bridge.session.transportStats[0]?.metadata).toMatchObject({
      adapter: "provider-object-binding",
      call: { id: "call_sip_1" }
    });

    const interrupted = await binding.interrupt({
      source: "transport",
      reason: "caller-barge-in",
      metadata: { handoff: "human-operator" }
    });

    expect(interrupted.propagatedSinkIds).toEqual(["sdk-call-control"]);
    expect(controlCalls).toEqual([
      {
        reason: "caller-barge-in",
        peerIdentity: "caller",
        callId: "call_sip_1",
        metadata: expect.objectContaining({
          controlPlane: "provider-sdk",
          call: expect.objectContaining({
            id: "call_sip_1"
          })
        })
      }
    ]);
  });

  it("maps adapter object frame sources with per-source call overrides into media and commit evidence", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller", "default-caller", "callee"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_provider_object_frame_source_test",
      recordingMode: "content"
    });
    async function* processorFrames(): AsyncIterable<unknown> {
      yield {
        data: new Uint8Array([19]),
        sequence: 1,
        timestampMs: 80,
        durationMs: 20,
        final: true,
        metadata: { energy: 0.82 }
      };
    }

    const binding = createRealtimeTransportBindingFromAdapterObjects({
      adapter,
      peer: {
        identity: "default-caller",
        sid: "PA_default"
      },
      call: {
        id: "call_default",
        provider: "sip",
        direction: "inbound"
      },
      frameSources: [
        {
          id: "sdk-frame-source-binding",
          frames: processorFrames(),
          kind: "audio",
          track: {
            id: "processor_audio_stream",
            kind: "audio",
            mimeType: "audio/pcm",
            participantIdentity: "callee"
          },
          peer: {
            identity: "callee",
            sid: "PA_callee"
          },
          call: {
            id: "call_transfer_2",
            provider: "sip",
            direction: "outbound",
            to: "+15551239999",
            state: "bridged"
          },
          commitOnFinalFrame: true,
          commitMetadata: { endpoint: "adapter-frame-source" },
          metadata: { mediaSource: "sdk-frame-source" }
        }
      ],
      metadata: { adapter: "provider-object-binding" }
    });

    await binding.mediaSubscriptions[0]?.closed;

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "Ew==",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            track: expect.objectContaining({
              id: "processor_audio_stream",
              participantIdentity: "callee"
            }),
            participant: expect.objectContaining({
              identity: "callee",
              sid: "PA_callee"
            }),
            metadata: expect.objectContaining({
              mediaSource: "sdk-frame-source",
              peer: expect.objectContaining({
                identity: "callee",
                sid: "PA_callee"
              }),
              call: expect.objectContaining({
                id: "call_transfer_2",
                direction: "outbound",
                state: "bridged"
              }),
              energy: 0.82
            })
          })
        })
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      endpoint: "adapter-frame-source",
      adapter: "provider-object-binding",
      mediaSource: "sdk-frame-source",
      peer: {
        identity: "callee",
        sid: "PA_callee"
      },
      call: {
        id: "call_transfer_2",
        direction: "outbound"
      }
    });
  });

  it("subscribes browser media capture sources through the room adapter", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const browserTrack = new FakeBrowserMediaTrack({
      id: "browser_mic_track",
      kind: "audio",
      label: "Built-in microphone"
    });
    let closedFrames = 0;
    const mediaDevices = {
      requested: [] as object[],
      async getUserMedia(constraints: object) {
        this.requested.push(constraints);
        return {
          id: "browser_stream",
          getTracks: () => [browserTrack]
        };
      }
    };
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller", "browser-user"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_browser_capture_test",
      recordingMode: "content"
    });

    const subscription = await subscribeBrowserRealtimeMediaCapture({
      adapter,
      mediaDevices,
      constraints: { audio: true, video: false },
      participantIdentity: "browser-user",
      source: "browser.microphone",
      mimeType: "audio/pcm",
      processorFactory: () => ({
        readable: readableMediaFrames([
          {
            data: new Uint8Array([12]),
            timestamp: 50000,
            duration: 20000,
            final: true,
            close() {
              closedFrames += 1;
            }
          }
        ])
      }),
      commitOnFinalFrame: true,
      commitMetadata: { endpoint: "browser-capture" },
      subscriptionMetadata: { capture: "microphone" },
      frameMetadata: { captureSurface: "browser" }
    });

    await subscription.closed;

    expect(mediaDevices.requested).toEqual([{ audio: true, video: false }]);
    expect(closedFrames).toBe(1);
    expect(browserTrack.stopped).toBe(false);
    expect(subscription.subscriptions).toHaveLength(1);
    expect(subscription.subscriptions[0]).toMatchObject({
      trackId: "browser_mic_track",
      participantIdentity: "browser-user",
      kind: "audio"
    });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "audio",
        data: "DA==",
        mimeType: "audio/pcm",
        metadata: expect.objectContaining({
          media: expect.objectContaining({
            kind: "audio",
            sequence: 1,
            timestampMs: 50,
            durationMs: 20,
            final: true,
            metadata: { captureSurface: "browser" },
            track: expect.objectContaining({
              id: "browser_mic_track",
              source: "browser.microphone",
              name: "Built-in microphone",
              participantIdentity: "browser-user",
              metadata: expect.objectContaining({
                browser: expect.objectContaining({
                  trackId: "browser_mic_track",
                  label: "Built-in microphone",
                  settings: {
                    sampleRate: 48000,
                    channelCount: 1
                  },
                  constraints: {
                    echoCancellation: true
                  }
                })
              })
            }),
            participant: {
              identity: "browser-user"
            }
          })
        })
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      endpoint: "browser-capture",
      transport: {
        provider: "omega-room",
        adapterTopic: "omega.realtime"
      }
    });

    subscription.stop();
    expect(browserTrack.stopped).toBe(true);
  });

  it("maps direct binary browser media frames without wrapper objects", async () => {
    const browserTrack = new FakeBrowserMediaTrack({
      id: "browser_audio_bytes",
      kind: "audio",
      label: "Bytes microphone"
    });
    const source = await createBrowserRealtimeMediaTrackSource({
      track: browserTrack,
      participantIdentity: "browser-user",
      mimeType: "audio/pcm",
      processor: readableMediaFrames([new Uint8Array([14])])
    });

    const iterator = source.frames[Symbol.asyncIterator]();
    const first = await iterator.next();
    await iterator.return?.();

    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({
      kind: "audio",
      data: new Uint8Array([14]),
      sequence: 1,
      participantIdentity: "browser-user",
      track: expect.objectContaining({
        id: "browser_audio_bytes",
        mimeType: "audio/pcm"
      })
    });
  });

  it("filters room data-channel topics and publishes structured errors for malformed payloads", async () => {
    const room = new FakeRealtimeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_room_adapter_error_test"
    });

    const ignored = await adapter.handleData(
      encodeRealtimeDataChannelCommand({ id: "wrong_topic_start", kind: "realtime.session.start" }),
      { topic: "other.topic", participantIdentity: "caller" }
    );
    const errors = await adapter.handleData("not-json", { topic: "omega.realtime", participantIdentity: "caller" });
    const published = room.published.map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data));

    expect(ignored).toEqual([]);
    expect(errors.at(-1)).toMatchObject({
      kind: "realtime.command.error",
      error: {
        code: "invalid_realtime_data_channel_command"
      },
      metadata: {
        provider: "omega-room",
        topic: "omega.realtime",
        participant: {
          identity: "caller"
        }
      }
    });
    expect(published.at(-1)).toMatchObject({
      kind: "realtime.command.error",
      error: {
        code: "invalid_realtime_data_channel_command"
      }
    });
  });

  it("returns structured errors for invalid realtime data-channel commands", async () => {
    const bridge = createRealtimeDataChannelBridge({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_data_channel_error_test"
    });

    const messages = await bridge.handle({ id: "cmd_bad_commit", kind: "realtime.turn.commit" });

    expect(messages.at(-1)).toMatchObject({
      kind: "realtime.command.error",
      requestId: "cmd_bad_commit",
      error: {
        code: "realtime_command_failed",
        message: expect.stringContaining("Cannot commit an empty realtime turn")
      }
    });
    expect(bridge.session.status).toBe("active");
  });

  it("evaluates realtime turn signals as deterministic endpoint decisions", () => {
    const first = evaluateRealtimeTurnSignal({ kind: "audio_level", timestampMs: 0, audioLevel: 0.8 }, {
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: {
          mode: "vad",
          minSpeechMs: 120,
          minSilenceMs: 300,
          speechProbabilityThreshold: 0.5,
          silenceProbabilityThreshold: 0.2
        }
      }
    });
    const second = evaluateRealtimeTurnSignal({ kind: "audio_level", timestampMs: 180, audioLevel: 0.7 }, {
      pendingInputCount: 1,
      state: first.state,
      turnHandling: {
        turnDetection: {
          mode: "vad",
          minSpeechMs: 120,
          minSilenceMs: 300,
          speechProbabilityThreshold: 0.5,
          silenceProbabilityThreshold: 0.2
        }
      }
    });
    const silence = evaluateRealtimeTurnSignal({ kind: "audio_level", timestampMs: 520, audioLevel: 0.05 }, {
      pendingInputCount: 1,
      state: second.state,
      turnHandling: {
        turnDetection: {
          mode: "vad",
          minSpeechMs: 120,
          minSilenceMs: 300,
          speechProbabilityThreshold: 0.5,
          silenceProbabilityThreshold: 0.2
        }
      }
    });

    expect(first.actions).toEqual([]);
    expect(second.actions).toEqual([]);
    expect(silence.actions).toEqual([
      expect.objectContaining({
        kind: "commit_turn",
        reason: "speech_then_silence"
      })
    ]);
    expect(silence.evidence).toMatchObject({
      speechDurationMs: 180,
      silenceDurationMs: 340
    });
  });

  it("commits realtime turns from server-side speech and silence signals", async () => {
    const provider = new RecordingProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_turn_signal_vad_test",
      eventSink,
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "vad",
          minSpeechMs: 120,
          minSilenceMs: 300,
          speechProbabilityThreshold: 0.5,
          silenceProbabilityThreshold: 0.2
        },
        interruption: { enabled: true, mode: "vad" }
      }
    });

    await session.appendInput(mediaPart("audio", { data: "AAAA", mimeType: "audio/pcm" }), { source: "transport" });
    await session.observeTurnSignal({ kind: "audio_level", timestampMs: 0, audioLevel: 0.8, source: "server-vad" });
    await session.observeTurnSignal({ kind: "audio_level", timestampMs: 180, audioLevel: 0.7, source: "server-vad" });
    const observation = await session.observeTurnSignal({ kind: "audio_level", timestampMs: 520, audioLevel: 0.05, source: "server-vad" });

    expect(observation.result).toBeDefined();
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      { type: "audio", data: "AAAA", mimeType: "audio/pcm" }
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "session_turn_signal_vad_test",
      endpoint: "turn-signal",
      turnDetection: {
        mode: "vad",
        action: {
          kind: "commit_turn",
          reason: "speech_then_silence"
        }
      }
    });
    expect(eventSink.events.map((event) => event.kind)).toEqual([
      "realtime.session.started",
      "realtime.input.appended",
      "realtime.turn.signal",
      "realtime.turn.signal",
      "realtime.turn.signal",
      "realtime.turn.detected",
      "realtime.turn.committed",
      "realtime.response.started",
      // The echo provider has no stream(): the runtime still emits started, one delta and completed.
      "realtime.response.model_stream",
      "realtime.response.model_stream",
      "realtime.response.delta",
      "realtime.response.model_stream",
      "realtime.response.completed"
    ]);
  });

  it("drives VAD commits from timed realtime audio frames", async () => {
    const provider = new RecordingProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_speech_activity_frames_test",
      eventSink,
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "vad",
          minSpeechMs: 100,
          minSilenceMs: 250,
          speechProbabilityThreshold: 0.5,
          silenceProbabilityThreshold: 0.2
        }
      }
    });

    const driven = await driveRealtimeSpeechActivity({
      session,
      appendFrames: true,
      source: "frame-vad",
      metadata: { route: "room-audio" },
      frames: [
        {
          kind: "audio",
          data: new Uint8Array([1]),
          mimeType: "audio/pcm",
          sequence: 1,
          timestampMs: 0,
          durationMs: 100,
          metadata: { audioLevel: 0.8, speechProbability: 0.8 }
        },
        {
          kind: "audio",
          data: new Uint8Array([2]),
          mimeType: "audio/pcm",
          sequence: 2,
          timestampMs: 140,
          durationMs: 100,
          metadata: { audioLevel: 0.7, speechProbability: 0.7 }
        },
        {
          kind: "audio",
          data: new Uint8Array([3]),
          mimeType: "audio/pcm",
          sequence: 3,
          timestampMs: 420,
          durationMs: 80,
          metadata: { audioLevel: 0.05, speechProbability: 0.05 }
        }
      ]
    });

    expect(driven).toMatchObject({
      eventCount: 3,
      frameCount: 3,
      committedTurnCount: 1,
      interruptedResponseCount: 0,
      completed: true,
      result: expect.any(Object)
    });
    expect(driven.observations.map((observation) => observation.signal.timestampMs)).toEqual([0, 140, 420]);
    expect(driven.observations.at(-1)?.evaluation.actions.map((action) => action.kind)).toEqual(["commit_turn"]);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({ type: "audio", data: "AQ==", mimeType: "audio/pcm" }),
      expect.objectContaining({ type: "audio", data: "Ag==", mimeType: "audio/pcm" }),
      expect.objectContaining({ type: "audio", data: "Aw==", mimeType: "audio/pcm" })
    ]);
    expect(eventSink.events.filter((event) => event.kind === "realtime.turn.signal").map((event) => event.data.signal)).toEqual([
      expect.objectContaining({
        kind: "audio_level",
        timestampMs: 0,
        source: "frame-vad",
        metadata: expect.objectContaining({ route: "room-audio" })
      }),
      expect.objectContaining({
        kind: "audio_level",
        timestampMs: 140,
        source: "frame-vad"
      }),
      expect.objectContaining({
        kind: "audio_level",
        timestampMs: 420,
        source: "frame-vad"
      })
    ]);
  });

  it("appends final transcripts and commits through realtime turn signals", async () => {
    const provider = new RecordingProvider();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_turn_signal_stt_test",
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "stt",
          appendTranscript: true,
          commitOnFinalTranscript: true
        }
      }
    });

    const observation = await session.observeTurnSignal({
      kind: "transcript.final",
      timestampMs: 42,
      text: "summarize the room",
      source: "server-stt"
    });

    expect(observation.evaluation.actions.map((action) => action.kind)).toEqual(["append_transcript", "commit_turn"]);
    expect(observation.result).toBeDefined();
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: "summarize the room"
      })
    ]);
  });

  it("drives realtime turn signals from a streaming speech transcription provider", async () => {
    const provider = new RecordingProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_speech_driver_test",
      eventSink,
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "stt",
          appendTranscript: true,
          commitOnFinalTranscript: true
        }
      }
    });

    const baseSpeech: OmegaSpeechProvider = {
      id: "batch-stt-driver",
      supports: ["audio", "text"],
      async transcribe(input) {
        const firstByte = input.audio instanceof Uint8Array ? input.audio[0] : undefined;
        return { text: firstByte === 1 ? "summarize" : "room" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    const speech = createOmegaBufferedStreamingSpeechProvider(baseSpeech, { id: "driver-stt" });
    async function* audioStream(): AsyncIterable<Uint8Array> {
      yield new Uint8Array([1]);
      yield new Uint8Array([2]);
    }

    const driven = await driveRealtimeSpeechTranscription({
      session,
      speech,
      audioStream: audioStream(),
      source: "driver-stt",
      timestampMs: 100,
      timestampStepMs: 10,
      metadata: { route: "room-audio" }
    });

    expect(driven).toMatchObject({
      transcript: "summarize room",
      deltaCount: 2,
      completed: true,
      result: expect.any(Object)
    });
    expect(driven.observations.map((observation) => observation.signal.kind)).toEqual([
      "transcript.partial",
      "transcript.partial",
      "transcript.final"
    ]);
    expect(driven.observations.map((observation) => observation.signal.timestampMs)).toEqual([100, 110, 120]);
    expect(driven.observations.at(-1)?.evaluation.actions.map((action) => action.kind)).toEqual([
      "append_transcript",
      "commit_turn"
    ]);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: "summarize room"
      })
    ]);
    expect(provider.requests[0]?.metadata).toMatchObject({
      realtime: true,
      realtimeSessionId: "session_speech_driver_test",
      endpoint: "turn-signal",
      turnDetection: {
        mode: "stt",
        action: {
          kind: "commit_turn",
          reason: "final_transcript"
        }
      }
    });
    expect(eventSink.events.map((event) => event.kind)).toEqual([
      "realtime.session.started",
      "realtime.turn.signal",
      "realtime.turn.signal",
      "realtime.turn.signal",
      "realtime.input.appended",
      "realtime.turn.detected",
      "realtime.turn.committed",
      "realtime.response.started",
      // The echo provider has no stream(): the runtime still emits started, one delta and completed.
      "realtime.response.model_stream",
      "realtime.response.model_stream",
      "realtime.response.delta",
      "realtime.response.model_stream",
      "realtime.response.completed"
    ]);
    expect(eventSink.events.filter((event) => event.kind === "realtime.turn.signal").map((event) => event.data.signal)).toEqual([
      expect.objectContaining({
        kind: "transcript.partial",
        text: "summarize",
        metadata: expect.objectContaining({
          route: "room-audio",
          speechProviderId: "driver-stt",
          speechEventKind: "speech.transcription.delta",
          textDelta: "summarize"
        })
      }),
      expect.objectContaining({
        kind: "transcript.partial",
        text: "summarize room",
        metadata: expect.objectContaining({
          route: "room-audio",
          speechProviderId: "driver-stt",
          speechEventKind: "speech.transcription.delta",
          textDelta: "room"
        })
      }),
      expect.objectContaining({
        kind: "transcript.final",
        text: "summarize room",
        final: true,
        metadata: expect.objectContaining({
          route: "room-audio",
          speechProviderId: "driver-stt",
          speechEventKind: "speech.transcription.completed"
        })
      })
    ]);
  });

  it("propagates abort signals into realtime streaming speech transcription", async () => {
    const controller = new AbortController();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_speech_driver_abort_signal_test",
      turnHandling: {
        turnDetection: {
          mode: "manual"
        }
      }
    });
    let providerSignal: AbortSignal | undefined;
    const speech: OmegaSpeechProvider = {
      id: "abort-stream-stt",
      supports: ["audio", "text"],
      async transcribe() {
        return { text: "batch should not run" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      },
      async *transcribeStream(input) {
        providerSignal = input.signal;
        controller.abort(new Error("operator cancelled realtime transcription"));
        yield { kind: "speech.transcription.delta", textDelta: "should not observe" };
      }
    };

    await expect(driveRealtimeSpeechTranscription({
      session,
      speech,
      audio: new Uint8Array([9]),
      signal: controller.signal
    })).rejects.toThrow("operator cancelled realtime transcription");
    expect(providerSignal?.aborted).toBe(true);
    expect(providerSignal?.reason).toBeInstanceOf(Error);
  });

  it("feeds realtime media frames into streaming speech transcription", async () => {
    const provider = new RecordingProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_speech_frame_audio_stream_test",
      eventSink,
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "stt"
        }
      }
    });
    const seenAudio: unknown[] = [];
    const baseSpeech: OmegaSpeechProvider = {
      id: "frame-audio-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        seenAudio.push(input.audio);
        const firstByte = input.audio instanceof Uint8Array ? input.audio[0] : undefined;
        return { text: firstByte === 11 ? "frame" : "stream" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    const speech = createOmegaBufferedStreamingSpeechProvider(baseSpeech);

    const driven = await driveRealtimeSpeechTranscription({
      session,
      speech,
      audioStream: realtimeAudioStreamFromMediaFrames({
        frames: [
          { kind: "video", data: new Uint8Array([99]), timestampMs: 0 },
          { kind: "audio", data: new Uint8Array([11]), timestampMs: 10 },
          { kind: "audio", data: new Uint8Array([12]), timestampMs: 20 }
        ]
      })
    });

    expect(seenAudio).toEqual([new Uint8Array([11]), new Uint8Array([12])]);
    expect(driven).toMatchObject({
      transcript: "frame stream",
      deltaCount: 2,
      completed: true,
      result: expect.any(Object)
    });
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: "frame stream"
      })
    ]);
  });

  it("fans out one realtime media frame source to activity and transcription consumers", async () => {
    const provider = new RecordingProvider();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_speech_frame_fanout_test",
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "stt"
        }
      }
    });
    const seenAudio: unknown[] = [];
    const baseSpeech: OmegaSpeechProvider = {
      id: "fanout-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        seenAudio.push(input.audio);
        const firstByte = input.audio instanceof Uint8Array ? input.audio[0] : undefined;
        return { text: firstByte === 21 ? "shared" : "frames" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    const speech = createOmegaBufferedStreamingSpeechProvider(baseSpeech);
    let pulledFrames = 0;
    async function* frames() {
      pulledFrames += 1;
      yield {
        kind: "audio" as const,
        data: new Uint8Array([21]),
        timestampMs: 10,
        durationMs: 20,
        metadata: { audioLevel: 0.1, speechProbability: 0.1 }
      };
      pulledFrames += 1;
      yield {
        kind: "audio" as const,
        data: new Uint8Array([22]),
        timestampMs: 30,
        durationMs: 20,
        metadata: { audioLevel: 0.1, speechProbability: 0.1 }
      };
    }
    const fanout = createRealtimeMediaFrameFanout({
      frames: frames(),
      branchCount: 2
    });

    const [activity, transcription] = await Promise.all([
      driveRealtimeSpeechActivity({
        session,
        source: "fanout-vad",
        frames: fanout.branches[0]!
      }),
      driveRealtimeSpeechTranscription({
        session,
        speech,
        audioStream: realtimeAudioStreamFromMediaFrames({
          frames: fanout.branches[1]!
        })
      })
    ]);

    expect(pulledFrames).toBe(2);
    expect(activity).toMatchObject({
      eventCount: 2,
      frameCount: 2,
      committedTurnCount: 0,
      interruptedResponseCount: 0
    });
    expect(transcription).toMatchObject({
      transcript: "shared frames",
      deltaCount: 2,
      completed: true,
      result: expect.any(Object)
    });
    expect(seenAudio).toEqual([new Uint8Array([21]), new Uint8Array([22])]);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: "shared frames"
      })
    ]);
  });

  it("drives activity and transcription from one realtime media frame source", async () => {
    const provider = new RecordingProvider();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_speech_frame_input_driver_test",
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "stt"
        }
      }
    });
    const baseSpeech: OmegaSpeechProvider = {
      id: "frame-input-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        const firstByte = input.audio instanceof Uint8Array ? input.audio[0] : undefined;
        return { text: firstByte === 31 ? "one" : "source" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    const speech = createOmegaBufferedStreamingSpeechProvider(baseSpeech);
    let pulledFrames = 0;
    async function* frames() {
      pulledFrames += 1;
      yield {
        kind: "audio" as const,
        data: new Uint8Array([31]),
        timestampMs: 0,
        durationMs: 20,
        metadata: { audioLevel: 0.7, speechProbability: 0.7 }
      };
      pulledFrames += 1;
      yield {
        kind: "audio" as const,
        data: new Uint8Array([32]),
        timestampMs: 20,
        durationMs: 20,
        metadata: { audioLevel: 0.05, speechProbability: 0.05 }
      };
    }

    const driven = await driveRealtimeMediaFrameSpeechInput({
      session,
      speech,
      frames: frames(),
      activitySource: "combined-activity",
      transcriptionSource: "combined-stt",
      metadata: { route: "single-source" },
      timestampMs: 100,
      timestampStepMs: 10
    });

    expect(pulledFrames).toBe(2);
    expect(driven).toMatchObject({
      transcript: "one source",
      completed: true,
      result: expect.any(Object),
      activity: {
        eventCount: 2,
        frameCount: 2,
        committedTurnCount: 0
      },
      transcription: {
        transcript: "one source",
        deltaCount: 2,
        completed: true
      }
    });
    expect(driven.activity.observations.map((observation) => observation.signal.source)).toEqual([
      "combined-activity",
      "combined-activity"
    ]);
    expect(driven.transcription.observations.map((observation) => observation.signal.source)).toEqual([
      "combined-stt",
      "combined-stt",
      "combined-stt"
    ]);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: "one source"
      })
    ]);
  });

  it("streams activity and transcription observations from one realtime media frame source", async () => {
    const provider = new RecordingProvider();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_speech_frame_input_stream_test",
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "stt"
        }
      }
    });
    const baseSpeech: OmegaSpeechProvider = {
      id: "frame-input-stream-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        const firstByte = input.audio instanceof Uint8Array ? input.audio[0] : undefined;
        return { text: firstByte === 41 ? "live" : "stream" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    const speech = createOmegaBufferedStreamingSpeechProvider(baseSpeech);
    const activityCallbacks: string[] = [];
    const transcriptionCallbacks: string[] = [];
    let pulledFrames = 0;
    async function* frames() {
      pulledFrames += 1;
      yield {
        kind: "audio" as const,
        data: new Uint8Array([41]),
        timestampMs: 100,
        durationMs: 20,
        metadata: { audioLevel: 0.6, speechProbability: 0.6 }
      };
      pulledFrames += 1;
      yield {
        kind: "audio" as const,
        data: new Uint8Array([42]),
        timestampMs: 120,
        durationMs: 20,
        metadata: { audioLevel: 0.02, speechProbability: 0.02 }
      };
    }

    const events: RealtimeMediaFrameSpeechInputStreamEvent[] = [];
    for await (const event of streamRealtimeMediaFrameSpeechInput({
      session,
      speech,
      frames: frames(),
      activitySource: "stream-activity",
      transcriptionSource: "stream-stt",
      metadata: { route: "single-source-stream" },
      timestampMs: 500,
      timestampStepMs: 10,
      onActivityObservation(observation) {
        activityCallbacks.push(observation.signal.kind);
      },
      onTranscriptionObservation(_observation, state) {
        transcriptionCallbacks.push(`${state.deltaCount}:${state.transcript}`);
      }
    })) {
      events.push(event);
    }

    const eventKinds = events.map((event) => event.kind);
    expect(pulledFrames).toBe(2);
    expect(eventKinds[0]).toBe("realtime.media_frame_speech_input.started");
    expect(eventKinds).toContain("realtime.media_frame_speech_input.activity_started");
    expect(eventKinds).toContain("realtime.media_frame_speech_input.transcription_started");
    expect(eventKinds.indexOf("realtime.media_frame_speech_input.transcription_observation")).toBeLessThan(
      eventKinds.indexOf("realtime.media_frame_speech_input.transcription_completed")
    );
    expect(eventKinds.at(-1)).toBe("realtime.media_frame_speech_input.completed");

    const activityEvents = events.filter(
      (event): event is Extract<RealtimeMediaFrameSpeechInputStreamEvent, { readonly kind: "realtime.media_frame_speech_input.activity_observation" }> =>
        event.kind === "realtime.media_frame_speech_input.activity_observation"
    );
    const transcriptionEvents = events.filter(
      (event): event is Extract<RealtimeMediaFrameSpeechInputStreamEvent, { readonly kind: "realtime.media_frame_speech_input.transcription_observation" }> =>
        event.kind === "realtime.media_frame_speech_input.transcription_observation"
    );
    expect(activityEvents.map((event) => event.observation.signal)).toEqual([
      expect.objectContaining({
        kind: "audio_level",
        source: "stream-activity",
        timestampMs: 100,
        metadata: expect.objectContaining({ route: "single-source-stream" })
      }),
      expect.objectContaining({
        kind: "audio_level",
        source: "stream-activity",
        timestampMs: 120,
        metadata: expect.objectContaining({ route: "single-source-stream" })
      })
    ]);
    expect(transcriptionEvents.map((event) => event.observation.signal.kind)).toEqual([
      "transcript.partial",
      "transcript.partial",
      "transcript.final"
    ]);
    expect(transcriptionEvents.map((event) => event.transcript)).toEqual(["live", "live stream", "live stream"]);
    expect(transcriptionEvents.map((event) => event.deltaCount)).toEqual([1, 2, 2]);
    expect(transcriptionEvents.at(-1)?.observation.result).toBeDefined();
    expect(activityCallbacks).toEqual(["audio_level", "audio_level"]);
    expect(transcriptionCallbacks).toEqual(["1:live", "2:live stream", "2:live stream"]);

    const completed = events.at(-1);
    expect(completed).toMatchObject({
      kind: "realtime.media_frame_speech_input.completed",
      result: {
        transcript: "live stream",
        completed: true,
        transcription: {
          deltaCount: 2,
          completed: true
        }
      }
    });
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: "live stream"
      })
    ]);
  });

  it("fails closed when a realtime media frame fanout branch exceeds its buffer", async () => {
    async function* frames() {
      yield { kind: "audio" as const, data: new Uint8Array([1]), timestampMs: 0 };
      yield { kind: "audio" as const, data: new Uint8Array([2]), timestampMs: 1 };
    }
    const fanout = createRealtimeMediaFrameFanout({
      frames: frames(),
      branchCount: 2,
      maxBufferedFramesPerBranch: 1
    });
    const active = fanout.branches[0]![Symbol.asyncIterator]();

    await expect(active.next()).resolves.toEqual({
      done: false,
      value: { kind: "audio", data: new Uint8Array([1]), timestampMs: 0 }
    });
    await expect(active.next()).rejects.toThrow("fanout branch 1 exceeded 1 buffered frames");
  });

  it("decodes base64 realtime audio frame data for speech streams when requested", async () => {
    const chunks = [];
    for await (const audio of realtimeAudioStreamFromMediaFrames({
      decodeStringData: "base64",
      frames: [
        { kind: "audio", data: "AQI=", timestampMs: 0 },
        { kind: "audio", data: new Uint8Array([3]), timestampMs: 10 }
      ]
    })) {
      chunks.push(audio);
    }

    expect(chunks).toEqual([
      new Uint8Array([1, 2]),
      new Uint8Array([3])
    ]);
  });

  it("preserves raw transcript deltas when speech streams omit full transcripts", async () => {
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new RecordingProvider())
      }),
      sessionId: "session_speech_raw_delta_driver_test",
      turnHandling: {
        turnDetection: {
          mode: "manual",
          appendTranscript: false
        }
      }
    });
    const speech: OmegaSpeechProvider = {
      id: "raw-delta-stt",
      supports: ["audio", "text"],
      async transcribe() {
        return { text: "summarize the room" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      },
      async *transcribeStream() {
        yield { kind: "speech.transcription.delta", textDelta: "summ" };
        yield { kind: "speech.transcription.delta", textDelta: "arize the room" };
        yield { kind: "speech.transcription.completed", result: { text: "summarize the room" } };
      }
    };

    const driven = await driveRealtimeSpeechTranscription({
      session,
      speech,
      audio: new Uint8Array([1]),
      timestampMs: 5
    });

    expect(driven.observations.map((observation) => observation.signal.text)).toEqual([
      "summ",
      "summarize the room",
      "summarize the room"
    ]);
    expect(driven.observations.flatMap((observation) => observation.evaluation.actions)).toEqual([]);
    expect(driven.result).toBeUndefined();
  });

  it("falls back to batch transcription when speech providers do not stream", async () => {
    const provider = new RecordingProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_speech_batch_driver_test",
      eventSink,
      recordingMode: "content",
      turnHandling: {
        turnDetection: {
          mode: "stt"
        }
      }
    });
    const speech: OmegaSpeechProvider = {
      id: "batch-only-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        expect(input.language).toBe("en");
        return { text: "batch transcript" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };

    const driven = await driveRealtimeSpeechTranscription({
      session,
      speech,
      audio: new Uint8Array([9]),
      transcribe: { language: "en" },
      timestampMs: 20
    });

    expect(driven).toMatchObject({
      transcript: "batch transcript",
      deltaCount: 0,
      completed: true,
      result: expect.any(Object)
    });
    expect(driven.observations).toHaveLength(1);
    expect(driven.observations[0]?.signal).toMatchObject({
      kind: "transcript.final",
      timestampMs: 20,
      text: "batch transcript",
      final: true,
      metadata: {
        speechProviderId: "batch-only-stt",
        speechEventKind: "speech.transcription.completed",
        fallback: true
      }
    });
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: "batch transcript"
      })
    ]);
    expect(eventSink.events.map((event) => event.kind)).toEqual([
      "realtime.session.started",
      "realtime.turn.signal",
      "realtime.input.appended",
      "realtime.turn.detected",
      "realtime.turn.committed",
      "realtime.response.started",
      // The echo provider has no stream(): the runtime still emits started, one delta and completed.
      "realtime.response.model_stream",
      "realtime.response.model_stream",
      "realtime.response.delta",
      "realtime.response.model_stream",
      "realtime.response.completed"
    ]);
  });

  it("drives realtime response interruption from speech activity", async () => {
    const provider = new DelayedProvider();
    const session = new OmegaRealtimeSession({
      agent: { ...realtimeAgent, model: "delayed", modalities: ["text"] },
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_speech_activity_interrupt_test",
      turnHandling: {
        turnDetection: {
          mode: "vad",
          speechProbabilityThreshold: 0.5,
          interruptProbabilityThreshold: 0.7
        },
        interruption: { enabled: true, mode: "vad" }
      }
    });

    await session.appendInput(textPart("start response"));
    const pendingTurn = session.commitTurn();
    await provider.started;

    const driven = await driveRealtimeSpeechActivity({
      session,
      source: "activity-vad",
      activityStream: [
        {
          kind: "audio_level",
          timestampMs: 250,
          audioLevel: 0.96,
          probability: 0.96,
          metadata: { route: "barge-in" }
        }
      ]
    });

    expect(driven).toMatchObject({
      eventCount: 1,
      frameCount: 0,
      committedTurnCount: 0,
      interruptedResponseCount: 1,
      completed: true
    });
    expect(provider.capturedSignal?.aborted).toBe(true);
    provider.release();
    await expect(pendingTurn).rejects.toThrow("Realtime turn interrupted: speaker_started_during_response.");
    expect(driven.observations[0]?.events.map((event) => event.kind)).toEqual([
      "realtime.turn.signal",
      "realtime.response.interrupted"
    ]);
  });

  it("accepts data-channel turn signals and returns committed turn results", async () => {
    const provider = new RecordingProvider();
    const sent: RealtimeDataChannelOutgoingMessage[] = [];
    const bridge = createRealtimeDataChannelBridge({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_data_channel_turn_signal_test",
      recordingMode: "content",
      send(message) {
        sent.push(message);
      },
      turnHandling: {
        turnDetection: {
          mode: "stt",
          appendTranscript: true,
          commitOnFinalTranscript: true
        }
      }
    });

    const messages = await bridge.handle({
      id: "cmd_turn_signal",
      kind: "realtime.turn.signal",
      signalKind: "transcript.final",
      text: "prepare a status brief",
      timestampMs: 120,
      source: "transport"
    });

    expect(provider.requests).toHaveLength(1);
    expect(messages.map((message) => message.kind)).toEqual(expect.arrayContaining([
      "realtime.command.ack",
      "realtime.turn.result"
    ]));
    expect(messages.find((message) => message.kind === "realtime.turn.result")).toMatchObject({
      requestId: "cmd_turn_signal",
      result: {
        turnIndex: 1,
        interrupted: false,
        output: {
          content: "realtime ok"
        }
      }
    });
    expect(sent.map((message) => message.kind)).toEqual(messages.map((message) => message.kind));
  });

  it("aborts an in-flight response when realtime interruption fires", async () => {
    const provider = new DelayedProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: { ...realtimeAgent, model: "delayed", modalities: ["text"] },
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_interruption_test",
      eventSink
    });

    await session.appendInput(textPart("start speaking"));
    const pendingTurn = session.commitTurn();
    await provider.started;

    expect(session.status).toBe("responding");
    await session.interrupt({
      source: "user",
      reason: "barge-in",
      probability: 0.94,
      atOffsetMs: 250
    });
    expect(session.status).toBe("interrupted");
    expect(provider.capturedSignal?.aborted).toBe(true);

    provider.release();
    await expect(pendingTurn).rejects.toThrow("Realtime turn interrupted: barge-in.");

    expect(session.status).toBe("active");
    const interruption = eventSink.events.find((event) => event.kind === "realtime.response.interrupted");
    expect(interruption?.data).toMatchObject({
      source: "user",
      reason: "barge-in",
      probability: 0.94,
      atOffsetMs: 250
    });
    expect(eventSink.events.at(-1)?.kind).toBe("realtime.response.cancelled");
    expect(eventSink.events.at(-1)?.data).toMatchObject({
      interrupted: true,
      error: "Realtime turn interrupted: barge-in."
    });

    const replay = buildRealtimeReplay(eventSink.events, "session_interruption_test");
    expect(replay.status).toBe("active");
    expect(replay.turns).toHaveLength(1);
    expect(replay.turns[0]).toMatchObject({
      turnIndex: 1,
      interrupted: true,
      responseCancelledAt: expect.any(String),
      error: "Realtime turn interrupted: barge-in.",
      interruptions: [
        {
          source: "user",
          reason: "barge-in",
          probability: 0.94,
          atOffsetMs: 250
        }
      ]
    });
  });

  it("rejects realtime LLM turn handling with disabled interruptions", async () => {
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      turnHandling: {
        turnDetection: { mode: "realtime_llm" },
        interruption: { enabled: false, mode: "realtime_llm" }
      }
    });

    await expect(session.start()).rejects.toThrow("requires interruption.enabled");
  });

  it("records transport capabilities without binding the runtime to a room vendor", async () => {
    const eventSink = new InMemoryRealtimeEventSink();
    const roomTransport = createRealtimeRoomTransportDescriptor();
    const browser = createBrowserWebRtcRealtimeTransportDescriptor();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      sessionId: "session_transport_test",
      transport: roomTransport,
      eventSink
    });

    await session.start();

    expect(roomTransport.runtimes).toEqual(expect.arrayContaining(["browser", "server", "telephony"]));
    expect(roomTransport.protocols).toEqual(expect.arrayContaining(["webrtc", "sip", "pstn"]));
    expect(roomTransport.capabilities).toMatchObject({
      browserClient: true,
      serverWorkers: true,
      telephony: true,
      interruptionSignals: true
    });
    expect(browser.capabilities.telephony).toBe(false);
    expect(eventSink.events[0]?.data.transport).toMatchObject({
      id: "realtime.room",
      provider: "omega-room",
      capabilities: {
        telephony: true,
        browserClient: true
      }
    });
  });

  it("carries server dispatch, job, and transport stats through session events and run metadata", async () => {
    const provider = new RecordingProvider();
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(provider)
      }),
      sessionId: "session_server_realtime_test",
      dispatch: {
        id: "dispatch_server_rt",
        dispatcherId: "dispatcher_voice",
        queue: "priority-voice"
      },
      job: {
        id: "job_server_rt",
        kind: "realtime-room-session",
        workerId: "worker_voice_1"
      },
      transportStats: [
        {
          id: "stats_server_rt_1",
          provider: "omega-room",
          participantIdentity: "caller",
          trackId: "track_audio",
          latencyMs: 37,
          packetLoss: 0.005
        }
      ],
      eventSink
    });

    await session.start();
    const statsEvent = await session.recordTransportStats({
      id: "stats_server_rt_2",
      provider: "omega-room",
      participantIdentity: "caller",
      trackId: "track_audio",
      latencyMs: 52,
      packetLoss: 0.02
    }, {
      source: "webrtc-stats",
      metadata: { sampleWindowMs: 1000 }
    });
    await session.appendInput("server realtime hello", { source: "transport" });
    await session.commitTurn({ metadata: { endpoint: "server-realtime" } });

    expect(statsEvent).toMatchObject({
      kind: "realtime.transport.stats",
      data: {
        source: "webrtc-stats",
        totalSamples: 2,
        metadata: { sampleWindowMs: 1000 }
      }
    });
    expect(eventSink.events[0]?.data).toMatchObject({
      dispatch: {
        id: "dispatch_server_rt",
        queue: "priority-voice"
      },
      job: {
        id: "job_server_rt",
        workerId: "worker_voice_1"
      },
      transportStats: [
        {
          id: "stats_server_rt_1",
          latencyMs: 37,
          packetLoss: 0.005
        }
      ]
    });
    expect(provider.requests[0]?.metadata).toMatchObject({
      realtime: true,
      endpoint: "server-realtime",
      dispatch: {
        id: "dispatch_server_rt",
        dispatcherId: "dispatcher_voice"
      },
      job: {
        id: "job_server_rt",
        workerId: "worker_voice_1"
      },
      transportStats: [
        {
          id: "stats_server_rt_1",
          provider: "omega-room"
        },
        {
          id: "stats_server_rt_2",
          latencyMs: 52
        }
      ]
    });
  });

  it("keeps continuous transport stats bounded while retaining a total sample count", async () => {
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      sessionId: "session_transport_stats_window",
      transportStatsWindowSize: 2,
      transportStats: [
        {
          id: "stats_window_1",
          latencyMs: 10
        }
      ],
      eventSink
    });

    await session.start();
    await session.recordTransportStats({ id: "stats_window_2", latencyMs: 20 });
    const event = await session.recordTransportStats({ id: "stats_window_3", latencyMs: 30 });

    expect(event.data).toMatchObject({
      transportStats: [
        {
          id: "stats_window_3",
          latencyMs: 30
        }
      ],
      totalSamples: 3
    });
    expect(session.transportStats.map((stats) => stats.id)).toEqual(["stats_window_2", "stats_window_3"]);
    expect(session.transportStatsTotalSamples).toBe(3);
  });
});

describe("OmegaRealtimeSession: an append and a commit that arrive together on a cold session (W-042)", () => {
  // `appendInput` on an idle session starts it, which set `status: "active"` and then awaited the start
  // record. A commit arriving in that window read "active", skipped the start, found the buffer still
  // empty and failed "Cannot commit an empty realtime turn". Both now wait for the same pending start,
  // in call order, so the append buffers its parts before the commit reads the buffer.
  function coldSession(eventSink = new InMemoryRealtimeEventSink()) {
    const provider = new RecordingProvider();
    const session = new OmegaRealtimeSession({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider) }),
      sessionId: "session_cold_race",
      eventSink,
      recordingMode: "content"
    });
    return { session, provider, eventSink };
  }

  it("commits the appended text when neither call is awaited before the other", async () => {
    const { session, provider, eventSink } = coldSession();
    expect(session.status).toBe("idle");

    const append = session.appendInput("Where is order 88?");
    const commit = session.commitTurn();
    const [appended, result] = await Promise.all([append, commit]);

    expect(appended).toHaveLength(1);
    expect(result.turnIndex).toBe(1);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]!.messages.find((message) => message.role === "user")?.content).toEqual([
      { type: "text", text: "Where is order 88?" }
    ]);
    expect(eventSink.events.map((event) => event.kind)).toEqual([
      "realtime.session.started",
      "realtime.input.appended",
      "realtime.turn.committed",
      "realtime.response.started",
      // The echo provider has no stream(): the runtime still emits started, one delta and completed.
      "realtime.response.model_stream",
      "realtime.response.model_stream",
      "realtime.response.delta",
      "realtime.response.model_stream",
      "realtime.response.completed"
    ]);
    expect(eventSink.events.filter((event) => event.kind === "realtime.session.started")).toHaveLength(1);
  });

  it("buffers every part of a multi-part append before the concurrent commit reads the buffer", async () => {
    const { session, provider } = coldSession();
    const [, result] = await Promise.all([
      session.appendInput([textPart("hello"), mediaPart("audio", { data: "AAAA", mimeType: "audio/pcm" })]),
      session.commitTurn()
    ]);
    expect(result.turnIndex).toBe(1);
    expect(provider.requests[0]!.messages.find((message) => message.role === "user")?.content).toEqual([
      { type: "text", text: "hello" },
      { type: "audio", data: "AAAA", mimeType: "audio/pcm" }
    ]);
    expect(session.pendingInput).toEqual([]);
  });

  it("returns a turn result, not an error, through the data-channel bridge", async () => {
    const provider = new RecordingProvider();
    const sent: RealtimeDataChannelOutgoingMessage[] = [];
    const bridge = createRealtimeDataChannelBridge({
      agent: realtimeAgent,
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider) }),
      sessionId: "session_bridge_cold_race",
      send(message) {
        sent.push(message);
      }
    });
    await Promise.all([
      bridge.handle({ id: "a", kind: "realtime.input.append", input: "Where is order 88?" }),
      bridge.handle({ id: "c", kind: "realtime.turn.commit" })
    ]);
    const commitReply = sent.find((message) => message.requestId === "c");
    expect(commitReply?.kind).toBe("realtime.turn.result");
    expect(sent.some((message) => message.kind === "realtime.command.error")).toBe(false);
    expect(provider.requests).toHaveLength(1);
  });

  it("still rejects a commit that genuinely has nothing to commit", async () => {
    const { session } = coldSession();
    await expect(session.commitTurn()).rejects.toThrow("Cannot commit an empty realtime turn for session session_cold_race.");
    expect(session.status).toBe("active");
  });
});

describe("realtime room adapter options", () => {
  const roomRuntime = (provider: ModelProvider) => new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });

  it("forwards dispatch, job and transport stats options to the session", () => {
    const adapter = createRealtimeRoomDataChannelAdapter({
      room: new FakeRealtimeRoom(),
      allowedParticipantIdentities: ["caller"],
      agent: realtimeAgent,
      runtime: roomRuntime(new RecordingProvider()),
      dispatch: { id: "dispatch_1", queue: "voice" },
      job: { id: "job_1" },
      transportStats: [{ timestamp: "2026-10-02T00:00:00.000Z", latencyMs: 40 }],
      transportStatsWindowSize: 7
    });
    expect(adapter.bridge.session.dispatch).toEqual({ id: "dispatch_1", queue: "voice" });
    expect(adapter.bridge.session.job).toEqual({ id: "job_1" });
    expect(adapter.bridge.session.transportStats).toHaveLength(1);
  });

  it("drops data from a participant the allowlist or authorize callback rejects", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const seen: Array<string | undefined> = [];
    createRealtimeRoomDataChannelAdapter({
      room,
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: roomRuntime(provider),
      allowedParticipantIdentities: ["caller", "agent-host"],
      authorizeParticipant(context) {
        seen.push(context.participant?.identity);
        return context.participant?.identity !== "agent-host";
      }
    }).start();

    const append = (id: string, input: string) => encodeRealtimeDataChannelCommand({ id, kind: "realtime.input.append", input });
    await room.emitData(encodeRealtimeDataChannelCommand({ id: "s", kind: "realtime.session.start" }));
    await room.emitData(append("a1", "from caller"));
    await room.emitData(append("a2", "from stranger"), { identity: "stranger", sid: "PA_x" });
    await room.emitData(append("a3", "from host"), { identity: "agent-host", sid: "PA_h" });
    await room.emitData(encodeRealtimeDataChannelCommand({ id: "c", kind: "realtime.turn.commit" }));

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      { type: "text", text: "from caller" }
    ]);
    expect(seen).not.toContain("stranger");
    const requestIds = room.published.map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data).requestId);
    expect(requestIds).not.toContain("a2");
    expect(requestIds).not.toContain("a3");
  });

  it("names the destinations in both SDK spellings, so LiveKit's Node SDK does not broadcast them", async () => {
    // livekit-client (browser) reads `destinationIdentities`; @livekit/rtc-node (the server-participant
    // SDK) reads `destination_identities` and ignores the camelCase key, which sent every answer to the
    // whole room (measured against livekit-server v1.13.8: src/livekit-server.docker.test.ts in
    // @omega/realtime-room-provider).
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: roomRuntime(provider),
      publishOptions: { destinationIdentities: ["caller"] }
    }).start();
    await room.emitData(encodeRealtimeDataChannelCommand({ id: "s", kind: "realtime.session.start" }));

    expect(room.published.length).toBeGreaterThan(0);
    for (const record of room.published) {
      expect(record.options).toEqual({
        reliable: true,
        topic: "omega.realtime",
        destinationIdentities: ["caller"],
        destination_identities: ["caller"]
      });
    }
  });

  it("adds no destination keys in a room opened with allowAnyParticipant", async () => {
    const room = new FakeRealtimeRoom();
    createRealtimeRoomDataChannelAdapter({ room, topic: "omega.realtime", agent: realtimeAgent, runtime: roomRuntime(new RecordingProvider()), allowAnyParticipant: true }).start();
    await room.emitData(encodeRealtimeDataChannelCommand({ id: "s", kind: "realtime.session.start" }));
    expect(room.published[0]?.options).toEqual({ reliable: true, topic: "omega.realtime" });
  });

  it("drops the data, and does not reject, when the authorize callback throws (fail closed)", async () => {
    const provider = new RecordingProvider();
    const room = new FakeRealtimeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      topic: "omega.realtime",
      agent: realtimeAgent,
      runtime: roomRuntime(provider),
      async authorizeParticipant(context) {
        if (context.participant?.identity === "caller") return true;
        throw new Error("directory lookup failed");
      }
    }).start();

    const append = (id: string, input: string) => encodeRealtimeDataChannelCommand({ id, kind: "realtime.input.append", input });
    await room.emitData(encodeRealtimeDataChannelCommand({ id: "s", kind: "realtime.session.start" }));
    await expect(room.emitData(append("a1", "from caller"))).resolves.toBeUndefined();
    await expect(room.emitData(append("a2", "from unknown"), { identity: "unknown", sid: "PA_u" })).resolves.toBeUndefined();
    await expect(adapter.handleData(append("a3", "direct"), { participant: { identity: "unknown" } })).resolves.toEqual([]);
    await room.emitData(encodeRealtimeDataChannelCommand({ id: "c", kind: "realtime.turn.commit" }));

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      { type: "text", text: "from caller" }
    ]);
    const requestIds = room.published.map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data).requestId);
    expect(requestIds).not.toContain("a2");
  });

  it("realtime.turn.result carries a tool summary by default, none in an unset open room, and full only when asked", async () => {
    let calls = 0;
    const toolProvider: ModelProvider = {
      id: "tool-provider",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        calls += 1;
        return calls % 2 === 1
          ? { content: "", toolCalls: [{ id: "call_1", name: "lookup", arguments: { q: "x" } }] }
          : { content: "done" };
      }
    };
    const toolAgent: AgentSpec = { ...realtimeAgent, model: "tool-provider", tools: ["lookup"] };
    const tools = () => new ToolRegistry().register(defineTool({
      name: "lookup",
      description: "Look a value up.",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      async execute() {
        return { answer: 42 };
      }
    }));
    const listed = { allowedParticipantIdentities: ["caller"] };
    const turnResult = async (mode?: "none" | "summary" | "full", policy: Record<string, unknown> = listed) => {
      const room = new FakeRealtimeRoom();
      createRealtimeRoomDataChannelAdapter({
        room,
        ...policy,
        agent: toolAgent,
        runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(toolProvider), tools: tools() }),
        ...(mode !== undefined ? { turnResultToolResults: mode } : {})
      }).start();
      await room.emitData(encodeRealtimeDataChannelCommand({ id: "s", kind: "realtime.session.start" }));
      await room.emitData(encodeRealtimeDataChannelCommand({ id: "a", kind: "realtime.input.append", input: "look x up" }));
      await room.emitData(encodeRealtimeDataChannelCommand({ id: "c", kind: "realtime.turn.commit" }));
      const message = room.published
        .map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data))
        .find((entry) => entry.kind === "realtime.turn.result") as { result: { output: Record<string, unknown> } } | undefined;
      return message?.result.output;
    };

    const summary = [{ id: "call_1", name: "lookup", ok: true }];
    // R1: an allowed list and no option.
    expect((await turnResult())?.toolResults).toEqual(summary);
    // R2: an open room that names its audience through destinationIdentities.
    expect((await turnResult(undefined, { allowAnyParticipant: true, publishOptions: { destinationIdentities: ["caller"] } }))?.toolResults).toEqual(summary);
    // G1-G3 guards (pass before the change): explicit none, an unset open room, and an explicit summary in an open room.
    expect((await turnResult("none"))?.toolResults).toBeUndefined();
    expect((await turnResult(undefined, { allowAnyParticipant: true }))?.toolResults).toBeUndefined();
    expect((await turnResult("summary", { allowAnyParticipant: true }))?.toolResults).toEqual(summary);
    expect((await turnResult("summary"))?.toolResults).toEqual([{ id: "call_1", name: "lookup", ok: true }]);
    expect((await turnResult("full"))?.toolResults).toEqual([
      expect.objectContaining({ id: "call_1", name: "lookup", ok: true, content: { answer: 42 } })
    ]);
  });
  describe("the error a tool summary carries is screened", () => {
    const TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const failingProvider = (): ModelProvider => {
      let calls = 0;
      return {
        id: "failing-tool-provider",
        supports: ["text"],
        async generate(): Promise<ModelResponse> {
          calls += 1;
          return calls % 2 === 1
            ? { content: "", toolCalls: [{ id: "call_1", name: "lookup", arguments: { q: "x" } }] }
            : { content: "done" };
        }
      };
    };
    const failingAgent: AgentSpec = { ...realtimeAgent, model: "failing-tool-provider", tools: ["lookup"] };
    const turnToolResults = async (message: string, mode?: "none" | "summary" | "full") => {
      const tools = new ToolRegistry().register(defineTool({
        name: "lookup",
        description: "Look a value up.",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        async execute() {
          throw new Error(message);
        }
      }));
      const room = new FakeRealtimeRoom();
      createRealtimeRoomDataChannelAdapter({
        room,
        allowedParticipantIdentities: ["caller"],
        agent: failingAgent,
        runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(failingProvider()), tools }),
        ...(mode !== undefined ? { turnResultToolResults: mode } : {})
      }).start();
      await room.emitData(encodeRealtimeDataChannelCommand({ id: "s", kind: "realtime.session.start" }));
      await room.emitData(encodeRealtimeDataChannelCommand({ id: "a", kind: "realtime.input.append", input: "look x up" }));
      await room.emitData(encodeRealtimeDataChannelCommand({ id: "c", kind: "realtime.turn.commit" }));
      const sent = room.published.map((record) => decodeRealtimeDataChannelOutgoingMessage(record.data));
      const result = sent.find((entry) => entry.kind === "realtime.turn.result") as { result: { output: { toolResults?: Array<{ error?: string }> } } } | undefined;
      return result?.result.output.toolResults;
    };

    it("a credential in a tool's error text never reaches the room, in summary or full", async () => {
      for (const mode of [undefined, "summary", "full"] as const) {
        const results = await turnToolResults(`connect failed for https://svc:${TOKEN}@db.internal/app with ${TOKEN}`, mode);
        expect(results).toHaveLength(1);
        expect(JSON.stringify(results)).not.toContain(TOKEN);
        expect(results![0]!.error).toContain("connect failed");
      }
    });

    it("guard: an error with no credential is sent as written", async () => {
      const results = await turnToolResults("lookup failed: no record named x");
      expect(results![0]!.error).toContain("lookup failed: no record named x");
    });
  });

  describe("a bare bridge sends a tool summary on realtime.turn.result by default", () => {
    let calls = 0;
    const toolProvider: ModelProvider = {
      id: "tool-provider",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        calls += 1;
        return calls % 2 === 1
          ? { content: "", toolCalls: [{ id: "call_1", name: "lookup", arguments: { q: "x" } }] }
          : { content: "done" };
      }
    };
    const toolAgent: AgentSpec = { ...realtimeAgent, model: "tool-provider", tools: ["lookup"] };
    const makeBridge = (extra: Record<string, unknown> = {}) => {
      calls = 0;
      const tools = new ToolRegistry().register(defineTool({
        name: "lookup",
        description: "Look a value up.",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        async execute() {
          return { answer: 42 };
        }
      }));
      return createRealtimeDataChannelBridge({
        agent: toolAgent,
        runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(toolProvider), tools }),
        ...extra
      });
    };
    const toolResultsOf = (messages: readonly RealtimeDataChannelOutgoingMessage[]) =>
      (messages.find((message) => message.kind === "realtime.turn.result") as { result: { output: Record<string, unknown> } } | undefined)?.result.output.toolResults;

    it("a bare RealtimeDataChannelBridge sends a tool summary on realtime.turn.result by default", async () => {
      const bridge = makeBridge();
      await bridge.handle({ id: "s", kind: "realtime.session.start" });
      await bridge.handle({ id: "a", kind: "realtime.input.append", input: "look x up" });
      const messages = await bridge.handle({ id: "c", kind: "realtime.turn.commit" });
      expect(toolResultsOf(messages)).toEqual([{ id: "call_1", name: "lookup", ok: true }]);
    });

    it("a turn committed by realtime.turn.signal carries the tool summary by default", async () => {
      const bridge = makeBridge({
        turnHandling: { turnDetection: { mode: "stt", appendTranscript: true, commitOnFinalTranscript: true } }
      });
      const messages = await bridge.handle({
        id: "sig",
        kind: "realtime.turn.signal",
        signalKind: "transcript.final",
        text: "look x up",
        timestampMs: 120,
        source: "transport"
      });
      expect(toolResultsOf(messages)).toEqual([{ id: "call_1", name: "lookup", ok: true }]);
    });
  });
});
