import { describe, expect, it } from "vitest";
import { runOmegaVoiceTurn, streamOmegaVoiceTurn, type OmegaSpeechProvider, type OmegaVoiceTurnStreamEvent } from "./speech.js";
import type { RealtimeLatencySlo } from "./realtime-latency-governor.js";
import type { TraceEvent } from "./types.js";
import { runAgent } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import { scriptedModel } from "./testing/scripted-model.js";

// streamOmegaVoiceTurn governs latency the way runOmegaVoiceTurn does: it times the three stages with
// `clock`, evaluates `latencySlo`, puts the decision on the completed result and records a
// `voice.latency.governed` event to `traceSink`, under the caller's `traceId`/`runId` when given.
describe("streamOmegaVoiceTurn latency options", () => {
  const speech: OmegaSpeechProvider = {
    id: "stream-gov-speech",
    supports: ["audio", "text"],
    async transcribe() {
      return { text: "streamed transcript" };
    },
    async synthesize() {
      return { audio: new Uint8Array([7]), format: "mp3", contentType: "audio/mpeg" };
    }
  };

  async function completedResult(events: AsyncIterable<OmegaVoiceTurnStreamEvent>) {
    const seen: OmegaVoiceTurnStreamEvent[] = [];
    for await (const event of events) seen.push(event);
    const completed = seen.find((event) => event.kind === "voice.turn.completed");
    if (completed?.kind !== "voice.turn.completed") throw new Error("no voice.turn.completed event");
    return completed.result;
  }

  it("times the stages, puts the decision on the result and records the event under the caller's ids", async () => {
    // stt 600 ms (over its 400 ms cap), llm 100 ms, tts 50 ms: DEGRADE on stt.
    const ticks = [0, 600, 600, 700, 700, 750];
    let reads = 0;
    const clock = (): number => ticks[reads++] ?? 0;
    const recorded: TraceEvent[] = [];
    const slo: RealtimeLatencySlo = { mouthToEarMs: 2000, perStageMs: { stt: 400 }, degradeModel: "fake:small" };

    const result = await completedResult(streamOmegaVoiceTurn({
      speech,
      audio: new Uint8Array([1]),
      latencySlo: slo,
      clock,
      traceSink: { record: (event: TraceEvent) => void recorded.push(event) },
      traceId: "trace_agent_run_7",
      runId: "run_7",
      async run() {
        return "streamed response";
      }
    }));

    expect(reads).toBe(6);
    expect(result.responseText).toBe("streamed response");
    expect(result.latencyDecision).toMatchObject({ kind: "DEGRADE", totalMs: 750, offendingStage: "stt", offendingStageMs: 600 });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      kind: "voice.latency.governed",
      traceId: "trace_agent_run_7",
      runId: "run_7",
      data: { kind: "DEGRADE", totalMs: 750, offendingStage: "stt", recommendedModel: "fake:small" }
    });
  });

  it("without latencySlo reads no clock, records nothing and adds no latencyDecision", async () => {
    let reads = 0;
    const recorded: TraceEvent[] = [];
    const result = await completedResult(streamOmegaVoiceTurn({
      speech,
      audio: new Uint8Array([1]),
      clock: () => ++reads,
      traceSink: { record: (event: TraceEvent) => void recorded.push(event) },
      async run() {
        return "streamed response";
      }
    }));
    expect(result).not.toHaveProperty("latencyDecision");
    expect(reads).toBe(0);
    expect(recorded).toEqual([]);
  });
});

describe("voice.latency.governed trace ids", () => {
  const speech: OmegaSpeechProvider = {
    id: "ids-speech",
    supports: ["audio", "text"],
    async transcribe() {
      return { text: "t" };
    },
    async synthesize() {
      return { audio: new Uint8Array([1]), format: "mp3", contentType: "audio/mpeg" };
    }
  };
  const slo: RealtimeLatencySlo = { mouthToEarMs: 10_000, perStageMs: {}, degradeModel: "fake:small" };

  it("runOmegaVoiceTurn records the event under the traceId and runId it is given", async () => {
    const recorded: TraceEvent[] = [];
    await runOmegaVoiceTurn({
      speech,
      audio: new Uint8Array([1]),
      latencySlo: slo,
      clock: () => 0,
      traceSink: { record: (event: TraceEvent) => void recorded.push(event) },
      traceId: "trace_a",
      runId: "run_a",
      async run() {
        return "r";
      }
    });
    expect(recorded.map((event) => [event.traceId, event.runId])).toEqual([["trace_a", "run_a"]]);
  });

  it("gives each turn its own ids when none are given, and hands the same ids to run", async () => {
    const recorded: TraceEvent[] = [];
    const seen: Array<{ traceId?: string; runId?: string }> = [];
    for (let turn = 0; turn < 2; turn += 1) {
      await runOmegaVoiceTurn({
        speech,
        audio: new Uint8Array([1]),
        latencySlo: slo,
        clock: () => 0,
        traceSink: { record: (event: TraceEvent) => void recorded.push(event) },
        async run(_transcript, options) {
          seen.push({ traceId: options.traceId, runId: options.runId });
          return "r";
        }
      });
    }
    expect(recorded).toHaveLength(2);
    expect(recorded[0]?.traceId).not.toBe(recorded[1]?.traceId);
    expect(recorded[0]?.runId).not.toBe(recorded[1]?.runId);
    expect(recorded[0]?.traceId).toMatch(/^voice-turn/);
    expect(recorded.map((event) => [event.traceId, event.runId])).toEqual(seen.map((ids) => [ids.traceId, ids.runId]));
  });

  it("streamOmegaVoiceTurn gives each turn its own ids and hands them to run, in both synthesis modes", async () => {
    for (const synthesisSegmentation of ["response", "sentence"] as const) {
      const recorded: TraceEvent[] = [];
      const seen: Array<{ traceId?: string; runId?: string }> = [];
      for (let turn = 0; turn < 2; turn += 1) {
        const events = streamOmegaVoiceTurn({
          speech,
          audio: new Uint8Array([1]),
          latencySlo: slo,
          clock: () => 0,
          synthesisSegmentation,
          traceSink: { record: (event: TraceEvent) => void recorded.push(event) },
          async run(_transcript, options) {
            seen.push({ traceId: options.traceId, runId: options.runId });
            return "r.";
          }
        });
        for await (const _event of events) void _event;
      }
      expect(recorded).toHaveLength(2);
      expect(recorded[0]?.traceId).not.toBe(recorded[1]?.traceId);
      expect(recorded.map((event) => [event.traceId, event.runId])).toEqual(seen.map((ids) => [ids.traceId, ids.runId]));
    }
  });

  it("hands run the caller's ids when given", async () => {
    let got: unknown;
    await runOmegaVoiceTurn({
      speech,
      audio: new Uint8Array([1]),
      traceId: "trace_b",
      runId: "run_b",
      async run(_transcript, options) {
        got = [options.traceId, options.runId];
        return "r";
      }
    });
    expect(got).toEqual(["trace_b", "run_b"]);
  });
});

describe("joining the agent run to the voice turn's trace", () => {
  it("a runtime run started with traceParent { traceId: options.traceId } shares the voice event's traceId", async () => {
    const sink = new InMemoryTraceSink();
    const model = scriptedModel({ id: "voice-join", turns: ["hello"] });
    await runOmegaVoiceTurn({
      speech: {
        id: "join-speech",
        supports: ["audio", "text"],
        async transcribe() { return { text: "hi" }; },
        async synthesize() { return { audio: new Uint8Array([1]), format: "mp3", contentType: "audio/mpeg" }; }
      },
      audio: new Uint8Array([1]),
      latencySlo: { mouthToEarMs: 10_000, perStageMs: {}, degradeModel: "fake:small" },
      clock: () => 0,
      traceSink: sink,
      async run(transcript, options) {
        const output = await runAgent({ name: "Join", instructions: "Answer.", model: model.id, memory: false }, {
          input: transcript,
          traceParent: { traceId: options.traceId!, spanId: "2".repeat(16), sampled: true }
        }, { providers: [model], trace: sink, autoTracing: false });
        return output.content;
      }
    });
    const governed = sink.events.filter((event) => event.kind === "voice.latency.governed");
    const started = sink.events.filter((event) => event.kind === "run.started");
    expect(governed).toHaveLength(1);
    expect(started).toHaveLength(1);
    expect(started[0]?.traceId).toBe(governed[0]?.traceId);
    expect(started[0]?.runId).not.toBe(governed[0]?.runId);
  });
});
