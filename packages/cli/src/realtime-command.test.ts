import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { realtimeCommand, type RealtimeCommandIo } from "./realtime-command.js";

interface CapturedRealtimeRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
}

describe("realtime CLI command", () => {
  it("starts server-owned realtime sessions with dispatch, job, transport, and initial stats", async () => {
    process.env.OMEGA_REALTIME_TEST_KEY = "test-secret";
    const harness = createRealtimeHarness(() => ({
      realtimeSession: {
        sessionId: "rt_cli_session",
        status: "active",
        agentId: "agent_realtime"
      },
      diagnostics: {
        eventCount: 1,
        turnCount: 0,
        signalCount: 0,
        transportStatsSampleCount: 1
      }
    }));

    const code = await realtimeCommand([
      "start",
      "--server",
      "http://omega.test/",
      "--server-api-key-env",
      "OMEGA_REALTIME_TEST_KEY",
      "--agent-id",
      "agent_realtime",
      "--session-id",
      "rt_cli_session",
      "--transport",
      "realtime-room",
      "--dispatch-json",
      "{\"id\":\"dispatch_cli\",\"queue\":\"realtime\"}",
      "--job-json",
      "{\"id\":\"job_cli\",\"attempt\":1}",
      "--stats-json",
      "{\"id\":\"stats_cli_1\",\"latencyMs\":31}",
      "--json"
    ], harness.io);

    expect(code).toBe(0);
    expect(harness.outputJson()).toMatchObject({
      realtimeSession: {
        sessionId: "rt_cli_session",
        status: "active"
      },
      diagnostics: {
        transportStatsSampleCount: 1
      }
    });
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]).toMatchObject({
      url: "http://omega.test/realtime/sessions",
      method: "POST",
      headers: {
        authorization: "Bearer test-secret"
      },
      body: {
        agentId: "agent_realtime",
        sessionId: "rt_cli_session",
        transport: {
          id: "realtime.room",
          provider: "omega-room"
        },
        dispatch: {
          id: "dispatch_cli",
          queue: "realtime"
        },
        job: {
          id: "job_cli",
          attempt: 1
        },
        transportStats: [
          {
            id: "stats_cli_1",
            latencyMs: 31
          }
        ]
      }
    });
  });

  it("records continuous transport stats for an existing server-owned realtime session", async () => {
    const harness = createRealtimeHarness(() => ({
      event: {
        id: "evt_stats_cli",
        kind: "realtime.transport.stats",
        data: {
          source: "webrtc-stats",
          totalSamples: 2
        }
      },
      realtimeSession: {
        sessionId: "rt cli session",
        status: "active"
      },
      diagnostics: {
        transportStatsSampleCount: 2,
        averageLatencyMs: 36.5,
        maxPacketLoss: 0.02
      }
    }));

    const code = await realtimeCommand([
      "stats",
      "rt cli session",
      "--server",
      "http://omega.test",
      "--latency-ms",
      "42",
      "--packet-loss",
      "0.02",
      "--jitter-ms",
      "4",
      "--provider",
      "omega-room",
      "--participant-identity",
      "caller",
      "--track-id",
      "track_audio",
      "--source",
      "webrtc-stats",
      "--metadata-json",
      "{\"sampleWindowMs\":1000}",
      "--json"
    ], harness.io);

    expect(code).toBe(0);
    expect(harness.outputJson()).toMatchObject({
      event: {
        kind: "realtime.transport.stats",
        data: {
          source: "webrtc-stats",
          totalSamples: 2
        }
      },
      diagnostics: {
        transportStatsSampleCount: 2,
        averageLatencyMs: 36.5,
        maxPacketLoss: 0.02
      }
    });
    expect(harness.requests).toEqual([
      {
        url: "http://omega.test/realtime/sessions/rt%20cli%20session/transport-stats",
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: {
          transportStats: [
            {
              provider: "omega-room",
              participantIdentity: "caller",
              trackId: "track_audio",
              latencyMs: 42,
              jitterMs: 4,
              packetLoss: 0.02
            }
          ],
          source: "webrtc-stats",
          metadata: {
            sampleWindowMs: 1000
          }
        }
      }
    ]);
  });

  it("posts media-frame speech input to existing server-owned realtime sessions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-realtime-cli-"));
    const framesPath = path.join(tmp, "frames.json");
    await writeFile(framesPath, JSON.stringify([
      {
        kind: "audio",
        data: "AQ==",
        timestampMs: 10,
        durationMs: 20,
        metadata: {
          audioLevel: 0.7,
          speechProbability: 0.8
        }
      }
    ]));
    const harness = createRealtimeHarness(() => ({
      streamEvents: [
        { kind: "realtime.media_frame_speech_input.completed", result: { transcript: "hello", completed: true } }
      ],
      result: {
        transcript: "hello",
        completed: true
      },
      realtimeSession: {
        sessionId: "rt cli session",
        status: "active"
      },
      diagnostics: {
        eventCount: 4,
        turnCount: 1,
        signalCount: 2
      }
    }));

    try {
      const code = await realtimeCommand([
        "media-frame-speech-input",
        "rt cli session",
        "--server",
        "http://omega.test",
        "--frames-file",
        framesPath,
        "--append-frames",
        "--base64",
        "--activity-source",
        "cli-frame-vad",
        "--transcription-source",
        "cli-frame-stt",
        "--timestamp-ms",
        "100",
        "--timestamp-step-ms",
        "10",
        "--metadata-json",
        "{\"route\":\"cli-media-frame\"}",
        "--transcribe-json",
        "{\"language\":\"en\"}",
        "--json"
      ], harness.io);

      expect(code).toBe(0);
      expect(harness.outputJson()).toMatchObject({
        result: {
          transcript: "hello",
          completed: true
        },
        diagnostics: {
          turnCount: 1
        }
      });
      expect(harness.requests).toEqual([
        {
          url: "http://omega.test/realtime/sessions/rt%20cli%20session/media-frame-speech-input",
          method: "POST",
          headers: {
            "content-type": "application/json"
          },
          body: {
            frames: [
              {
                kind: "audio",
                data: "AQ==",
                timestampMs: 10,
                durationMs: 20,
                metadata: {
                  audioLevel: 0.7,
                  speechProbability: 0.8
                }
              }
            ],
            appendFrames: true,
            decodeStringData: "base64",
            activitySource: "cli-frame-vad",
            transcriptionSource: "cli-frame-stt",
            timestampMs: 100,
            timestampStepMs: 10,
            metadata: {
              route: "cli-media-frame"
            },
            transcribe: {
              language: "en"
            }
          }
        }
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("streams media-frame speech input events from existing server-owned realtime sessions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-realtime-cli-stream-"));
    const framesPath = path.join(tmp, "frames.json");
    await writeFile(framesPath, JSON.stringify([{ kind: "audio", data: "AQ==" }]));
    const harness = createRealtimeHarness(() => sseResponse([
      {
        id: "rt_stream:1",
        event: "realtime.media_frame_speech_input.started",
        data: { kind: "realtime.media_frame_speech_input.started", speechProviderId: "stream-stt" }
      },
      {
        id: "rt_stream:2",
        event: "realtime.media_frame_speech_input.transcription_observation",
        data: { kind: "realtime.media_frame_speech_input.transcription_observation", transcript: "hello", deltaCount: 1 }
      },
      {
        id: "rt_stream:result",
        event: "realtime.media_frame_speech_input.result",
        data: { result: { transcript: "hello", completed: true }, diagnostics: { turnCount: 1 } }
      }
    ]));

    try {
      const code = await realtimeCommand([
        "media-frame-speech-input",
        "rt stream",
        "--server",
        "http://omega.test",
        "--frames-file",
        framesPath,
        "--stream",
        "--json"
      ], harness.io);

      expect(code).toBe(0);
      expect(harness.requests).toEqual([
        {
          url: "http://omega.test/realtime/sessions/rt%20stream/media-frame-speech-input",
          method: "POST",
          headers: {
            accept: "text/event-stream",
            "content-type": "application/json"
          },
          body: {
            frames: [{ kind: "audio", data: "AQ==" }],
            stream: true
          }
        }
      ]);
      expect(harness.outputJsonLines()).toEqual([
        {
          id: "rt_stream:1",
          event: "realtime.media_frame_speech_input.started",
          data: { kind: "realtime.media_frame_speech_input.started", speechProviderId: "stream-stt" }
        },
        {
          id: "rt_stream:2",
          event: "realtime.media_frame_speech_input.transcription_observation",
          data: { kind: "realtime.media_frame_speech_input.transcription_observation", transcript: "hello", deltaCount: 1 }
        },
        {
          id: "rt_stream:result",
          event: "realtime.media_frame_speech_input.result",
          data: { result: { transcript: "hello", completed: true }, diagnostics: { turnCount: 1 } }
        }
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function createRealtimeHarness(responseForRequest: (request: CapturedRealtimeRequest) => unknown): {
  readonly io: RealtimeCommandIo;
  readonly requests: CapturedRealtimeRequest[];
  readonly outputJson: () => any;
  readonly outputJsonLines: () => any[];
} {
  const chunks: string[] = [];
  const requests: CapturedRealtimeRequest[] = [];
  const io: RealtimeCommandIo = {
    stdout: {
      write(chunk: string): boolean {
        chunks.push(chunk);
        return true;
      }
    },
    fetch: async (input, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
      const request = {
        url: String(input),
        method: init?.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {})
      };
      requests.push(request);
      const response = responseForRequest(request);
      if (response instanceof Response) {
        return response;
      }
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  };
  return {
    io,
    requests,
    outputJson: () => JSON.parse(chunks.join("")) as any,
    outputJsonLines: () => chunks.join("").trim().split(/\n/).filter(Boolean).map((line) => JSON.parse(line) as any)
  };
}

function sseResponse(events: readonly { readonly id: string; readonly event: string; readonly data: unknown }[]): Response {
  const body = events
    .map((event) => [
      `id: ${event.id}`,
      `event: ${event.event}`,
      `data: ${JSON.stringify(event.data)}`,
      "",
      ""
    ].join("\n"))
    .join("");
  return new Response(new TextEncoder().encode(body), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}
