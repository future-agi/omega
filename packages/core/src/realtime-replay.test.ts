import { describe, expect, it } from "vitest";
import { buildRealtimeReplay, summarizeRealtimeTransportDiagnostics, type RealtimeReplayEvent } from "./realtime-replay.js";

const timeline: readonly RealtimeReplayEvent[] = [
  {
    id: "evt_started",
    sessionId: "session_replay_test",
    kind: "realtime.session.started",
    timestamp: "2026-05-26T10:00:00.000Z",
    data: {
      transport: {
        provider: "omega-room",
        topic: "omega.realtime",
        participant: { identity: "caller" }
      },
      dispatch: {
        id: "dispatch_realtime_1",
        queue: "voice-room"
      },
      job: {
        id: "job_realtime_1",
        workerId: "worker-audio-1"
      },
      transportStats: [
        {
          id: "stats_1",
          provider: "omega-room",
          participantIdentity: "caller",
          trackId: "track_audio",
          latencyMs: 42,
          packetLoss: 0.01
        }
      ]
    }
  },
  {
    id: "evt_input",
    sessionId: "session_replay_test",
    kind: "realtime.input.appended",
    timestamp: "2026-05-26T10:00:00.100Z",
    data: {
      part: {
        type: "audio",
        metadata: {
          media: {
            kind: "audio",
            track: {
              id: "track_audio",
              kind: "audio"
            },
            participant: {
              identity: "caller"
            }
          }
        }
      }
    }
  },
  {
    id: "evt_signal",
    sessionId: "session_replay_test",
    kind: "realtime.turn.signal",
    timestamp: "2026-05-26T10:00:00.500Z",
    data: {
      signal: {
        kind: "audio_level",
        source: "server-vad"
      },
      mode: "vad",
      actions: [
        {
          kind: "commit_turn",
          reason: "speech_then_silence"
        }
      ],
      evidence: {
        silenceDurationMs: 420
      }
    }
  },
  {
    id: "evt_commit",
    sessionId: "session_replay_test",
    kind: "realtime.turn.committed",
    timestamp: "2026-05-26T10:00:00.510Z",
    data: {
      turnId: "turn_1",
      turnIndex: 1,
      inputParts: [
        {
          type: "audio",
          hasData: true
        }
      ]
    }
  },
  {
    id: "evt_response",
    sessionId: "session_replay_test",
    kind: "realtime.response.completed",
    timestamp: "2026-05-26T10:00:01.000Z",
    data: {
      turnId: "turn_1",
      turnIndex: 1,
      runId: "run_1",
      traceId: "trace_1",
      interrupted: false,
      output: {
        type: "text",
        length: 12
      }
    }
  }
];

describe("realtime replay diagnostics", () => {
  it("builds a browser-safe session replay with turn signals", () => {
    const replay = buildRealtimeReplay(timeline, "session_replay_test");

    expect(replay).toMatchObject({
      sessionId: "session_replay_test",
      status: "active",
      startedAt: "2026-05-26T10:00:00.000Z",
      signals: [
        {
          kind: "audio_level",
          source: "server-vad",
          mode: "vad",
          actions: ["commit_turn"]
        }
      ],
      turns: [
        {
          turnId: "turn_1",
          turnIndex: 1,
          runId: "run_1",
          traceId: "trace_1",
          interrupted: false
        }
      ]
    });
  });

  it("summarizes transport and signal diagnostics", () => {
    const summary = summarizeRealtimeTransportDiagnostics(timeline, "session_replay_test");

    expect(summary).toMatchObject({
      sessionId: "session_replay_test",
      eventCount: 5,
      turnCount: 1,
      signalCount: 1,
      inputAppendCount: 1,
      mediaInputCount: 1,
      failedTurnCount: 0,
      transportProviders: ["omega-room"],
      dispatchIds: ["dispatch_realtime_1"],
      jobIds: ["job_realtime_1"],
      transportStatsSampleCount: 1,
      averageLatencyMs: 42,
      maxPacketLoss: 0.01,
      participants: ["caller"],
      tracks: ["track_audio"],
      signalActionCounts: {
        commit_turn: 1
      },
      findings: []
    });
  });

  it("counts cancelled interrupted responses separately from failed turns", () => {
    const cancelledTimeline: readonly RealtimeReplayEvent[] = [
      {
        id: "evt_cancelled_started",
        sessionId: "session_cancelled_replay_test",
        kind: "realtime.session.started",
        timestamp: "2026-05-26T10:00:00.000Z",
        data: {}
      },
      {
        id: "evt_cancelled_commit",
        sessionId: "session_cancelled_replay_test",
        kind: "realtime.turn.committed",
        timestamp: "2026-05-26T10:00:00.100Z",
        data: {
          turnId: "turn_cancelled",
          turnIndex: 1,
          inputParts: [{ type: "audio", hasData: true }]
        }
      },
      {
        id: "evt_cancelled_interrupt",
        sessionId: "session_cancelled_replay_test",
        kind: "realtime.response.interrupted",
        timestamp: "2026-05-26T10:00:00.200Z",
        data: {
          turnId: "turn_cancelled",
          turnIndex: 1,
          source: "user",
          reason: "barge-in"
        }
      },
      {
        id: "evt_cancelled_terminal",
        sessionId: "session_cancelled_replay_test",
        kind: "realtime.response.cancelled",
        timestamp: "2026-05-26T10:00:00.210Z",
        data: {
          turnId: "turn_cancelled",
          turnIndex: 1,
          interrupted: true,
          error: "Realtime turn interrupted: barge-in."
        }
      }
    ];

    const replay = buildRealtimeReplay(cancelledTimeline, "session_cancelled_replay_test");
    const summary = summarizeRealtimeTransportDiagnostics(cancelledTimeline, "session_cancelled_replay_test");

    expect(replay.status).toBe("active");
    expect(replay.turns[0]).toMatchObject({
      turnId: "turn_cancelled",
      interrupted: true,
      responseCancelledAt: "2026-05-26T10:00:00.210Z",
      error: "Realtime turn interrupted: barge-in."
    });
    expect(summary).toMatchObject({
      interruptedTurnCount: 1,
      failedTurnCount: 0
    });
    expect(summary.findings).not.toContain("1 realtime turn failed.");
  });

  it("uses transport stats as track evidence even without media input metadata", () => {
    const summary = summarizeRealtimeTransportDiagnostics([
      {
        id: "evt_started_stats_only",
        sessionId: "session_stats_only",
        kind: "realtime.transport.stats",
        timestamp: "2026-05-26T10:00:02.000Z",
        data: {
          transportStats: [
            {
              id: "stats_only_1",
              provider: "omega-room",
              participantIdentity: "caller",
              trackId: "track_stats_only",
              latencyMs: 55,
              packetLoss: 0.02
            }
          ]
        }
      }
    ], "session_stats_only");

    expect(summary).toMatchObject({
      transportProviders: ["omega-room"],
      participants: ["caller"],
      tracks: ["track_stats_only"],
      transportStatsSampleCount: 1,
      averageLatencyMs: 55,
      maxPacketLoss: 0.02
    });
  });
});
