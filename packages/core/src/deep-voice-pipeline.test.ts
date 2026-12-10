/**
 * Tests for deep-voice-pipeline.ts  (protocol: omega-deep-voice-pipeline/v0)
 *
 * Falsifiable controls (injected fake STT/LLM/TTS + clock; deterministic):
 *
 *  POSITIVE
 *   - A final transcript that EXTENDS the speculated partial COMMITS the
 *     PRE-ROLLED response — and the response was READY before turn-end
 *     (negative effective latency).
 *   - The committed agent turn is routed to BOTH humans in a multi-party room.
 *   - The latency governor DEGRADES the next turn on an SLO breach, and the
 *     next turn's LLM run observes `degraded: true` + recommendedModel.
 *
 *  NEGATIVE
 *   - A barge-in partial ROLLS BACK the speculation — nothing stale committed,
 *     nothing routed, the pre-rolled response discarded.
 *   - A superseding (non-extending) final ROLLS BACK — same.
 *   - A PASS turn does NOT degrade the next turn (falsifies "always degrades").
 *
 *  DETERMINISM
 *   - Same inputs + same injected clock → byte-identical effectiveLatencyMs /
 *     verdicts across runs.
 */

import { describe, expect, it, vi } from "vitest";
import {
  OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL,
  createDeepVoicePipeline,
  type DeepVoiceRun,
  type DeepVoicePipelineOptions,
} from "./deep-voice-pipeline.js";
import { createLoopbackRealtimeTransportPair } from "./realtime-transport.js";
import type { InteractionParticipant } from "./interaction-room.js";
import type {
  OmegaSpeechProvider,
  OmegaSpeechSynthesizeInput,
  OmegaSpeechSynthesizeResult,
  OmegaSpeechTranscribeInput,
  OmegaSpeechTranscribeResult,
} from "./speech.js";
import type { RealtimeLatencySlo } from "./realtime-latency-governor.js";

// ---------------------------------------------------------------------------
// Injected fakes — no real STT/TTS/LLM/clock/net/spend
// ---------------------------------------------------------------------------

/** Deterministic clock that advances by a fixed step on every read. */
function makeClock(startMs: number, stepMs = 1): () => number {
  let t = startMs;
  return () => {
    const v = t;
    t += stepMs;
    return v;
  };
}

/** Clock returning a scripted sequence of values (last value repeats). */
function makeScriptedClock(values: readonly number[]): () => number {
  let i = 0;
  return () => {
    const v = values[Math.min(i, values.length - 1)] ?? 0;
    i++;
    return v;
  };
}

/** A fake speech provider — STT/TTS return deterministic bytes, no network. */
function makeFakeSpeech(): OmegaSpeechProvider & {
  readonly synthCalls: OmegaSpeechSynthesizeInput[];
} {
  const synthCalls: OmegaSpeechSynthesizeInput[] = [];
  return {
    id: "fake-speech",
    supports: ["audio", "text"],
    synthCalls,
    async transcribe(input: OmegaSpeechTranscribeInput): Promise<OmegaSpeechTranscribeResult> {
      void input;
      return { text: "" };
    },
    async synthesize(input: OmegaSpeechSynthesizeInput): Promise<OmegaSpeechSynthesizeResult> {
      synthCalls.push(input);
      // Deterministic "audio": one byte per char.
      return {
        audio: new Uint8Array(Buffer.from(input.text, "utf8")),
        format: input.format ?? "mp3",
        contentType: "audio/mpeg",
      };
    },
  };
}

/** Two humans + one agent — the multi-party room. */
const HUMAN_A: InteractionParticipant = {
  id: "human-a",
  kind: "human",
  displayName: "Ada",
  permissions: { canSpeak: true, canHear: true, canAddress: true },
};
const HUMAN_B: InteractionParticipant = {
  id: "human-b",
  kind: "human",
  displayName: "Babbage",
  permissions: { canSpeak: true, canHear: true, canAddress: true },
};
const AGENT: InteractionParticipant = {
  id: "agent-1",
  kind: "agent",
  displayName: "Omega",
  permissions: { canSpeak: true, canHear: true, canAddress: true },
};

function baseOptions(over: Partial<DeepVoicePipelineOptions> = {}): DeepVoicePipelineOptions {
  const [transport] = createLoopbackRealtimeTransportPair();
  const slo: RealtimeLatencySlo = { mouthToEarMs: 10_000, degradeModel: "fast-model" };
  let idSeq = 0;
  return {
    speech: over.speech ?? makeFakeSpeech(),
    run: over.run ?? (async (t: string) => `answer-to:${t}`),
    transport: over.transport ?? transport,
    latencySlo: over.latencySlo ?? slo,
    participants: over.participants ?? [HUMAN_A, HUMAN_B, AGENT],
    agentId: over.agentId ?? "agent-1",
    clock: over.clock ?? makeClock(1000),
    idFactory: over.idFactory ?? (() => `spec${++idSeq}`),
    sessionId: over.sessionId ?? "dvp-test",
    ...(over.room !== undefined ? { room: over.room } : {}),
    ...(over.synthesize !== undefined ? { synthesize: over.synthesize } : {}),
    ...(over.commitOnPrefix !== undefined ? { commitOnPrefix: over.commitOnPrefix } : {}),
  };
}

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

describe("OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL", () => {
  it("is the expected /vN string", () => {
    expect(OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL).toBe("omega-deep-voice-pipeline/v0");
  });
});

// ---------------------------------------------------------------------------
// POSITIVE — speculate → commit → negative latency
// ---------------------------------------------------------------------------

describe("speculative commit (negative latency)", () => {
  it("COMMITS the pre-rolled response when the final extends the speculated partial", async () => {
    const run = vi.fn<DeepVoiceRun>(async (t) => `Paris is the capital. (from "${t}")`);
    // Speculation starts at startAt=2000; human's turn actually ends LATER at 2500.
    // Effective latency = startAt - actualEndAt = 2000 - 2500 = -500 (NEGATIVE).
    const pipeline = createDeepVoicePipeline(
      baseOptions({ run, clock: makeClock(2000, 0) /* frozen at 2000 for the run window */ })
    );

    const spec = await pipeline.speculate({
      text: "what is the capital of",
      predictedEndAt: 2400,
      startAt: 2000,
    });
    expect(spec.status).toBe("speculating");
    // The LLM was driven ONCE during pre-roll, BEFORE finalize.
    expect(run).toHaveBeenCalledTimes(1);

    const result = await pipeline.finalize({
      text: "what is the capital of France",
      actualEndAt: 2500,
    });

    expect(result.status).toBe("committed");
    // The pre-rolled response is the committed response (no second LLM call).
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.committedResponse).toBe(result.preRolledResponse);
    expect(result.committedResponse).toContain("Paris is the capital");
    // NEGATIVE effective latency — the agent answered before the question ended.
    expect(result.effectiveLatencyMs).toBe(2000 - 2500);
    expect(result.effectiveLatencyMs).toBeLessThan(0);
    // The pre-roll was READY before the human's turn ended.
    expect(result.readyBeforeTurnEnd).toBe(true);
  });

  it("the speculation id comes from the injected deterministic id factory", async () => {
    const pipeline = createDeepVoicePipeline(baseOptions({ idFactory: () => "FIXED" }));
    const spec = await pipeline.speculate({ text: "hi", predictedEndAt: 100, startAt: 50 });
    expect(spec.speculationId).toContain("FIXED");
  });
});

// ---------------------------------------------------------------------------
// POSITIVE — multi-party routing delivers to BOTH humans
// ---------------------------------------------------------------------------

describe("multi-party routing", () => {
  it("delivers the committed agent turn to BOTH humans (not the agent sender)", async () => {
    const delivered: Array<{ to: string; text?: string }> = [];
    const pipeline = createDeepVoicePipeline(
      baseOptions({
        run: async () => "shared answer",
        // override room indirectly via participants + onDeliver-less room; assert via result.deliveredTo
      })
    );

    await pipeline.speculate({ text: "tell us", predictedEndAt: 200, startAt: 100 });
    const result = await pipeline.finalize({ text: "tell us the plan", actualEndAt: 250 });

    expect(result.status).toBe("committed");
    // Both humans received it; the agent sender did NOT echo to itself.
    expect([...result.deliveredTo].sort()).toEqual(["human-a", "human-b"]);
    expect(result.deliveredTo).not.toContain("agent-1");
    expect(result.blockedCount).toBe(0);

    // The frame carried the committed response transcript + an audio attachment ref.
    expect(result.committedFrame?.partialTranscript).toBe("shared answer");
    expect(result.committedFrame?.audioAttachmentRef).toBeDefined();
    void delivered;
  });

  it("fail-closed: a human who cannot hear is NOT delivered to (blocked counted)", async () => {
    const deafHuman: InteractionParticipant = {
      ...HUMAN_B,
      permissions: { canSpeak: true, canHear: false, canAddress: true },
    };
    const pipeline = createDeepVoicePipeline(
      baseOptions({ run: async () => "x", participants: [HUMAN_A, deafHuman, AGENT] })
    );
    await pipeline.speculate({ text: "a", predictedEndAt: 10, startAt: 5 });
    const result = await pipeline.finalize({ text: "ab", actualEndAt: 12 });

    expect(result.deliveredTo).toEqual(["human-a"]);
    expect(result.blockedCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// NEGATIVE — barge-in / superseding partial ROLLS BACK (nothing stale)
// ---------------------------------------------------------------------------

describe("rollback (barge-in / prediction miss)", () => {
  it("ROLLS BACK on a barge-in final — nothing committed, nothing routed", async () => {
    const speech = makeFakeSpeech();
    const pipeline = createDeepVoicePipeline(
      baseOptions({ speech, run: async () => "stale speculative answer" })
    );

    // Speculate from a partial, then a barge-in partial supersedes it.
    await pipeline.speculate({ text: "I think we should", predictedEndAt: 300, startAt: 200 });
    // A barge-in partial: a DIFFERENT speaker cut in — rolls back the prior spec.
    const spec2 = await pipeline.speculate({
      text: "actually no",
      predictedEndAt: 600,
      startAt: 500,
      bargeIn: true,
    });
    expect(spec2.status).toBe("speculating");

    // The barge-in turn itself is finalized as a non-extending miss → rollback.
    const result = await pipeline.finalize({
      text: "completely different sentence",
      actualEndAt: 700,
    });

    expect(result.status).toBe("rolled_back");
    expect(result.committedResponse).toBeUndefined();
    expect(result.deliveredTo).toEqual([]);
    expect(result.readyBeforeTurnEnd).toBe(false);
    expect(result.speculation.status).toBe("rolled_back");
    // NEGATIVE proof: TTS was never invoked — nothing stale was synthesized/routed.
    expect(speech.synthCalls).toHaveLength(0);
  });

  it("ROLLS BACK when the final does NOT extend the speculated partial (superseding utterance)", async () => {
    const speech = makeFakeSpeech();
    const pipeline = createDeepVoicePipeline(baseOptions({ speech, run: async () => "answer" }));

    await pipeline.speculate({ text: "set a timer for", predictedEndAt: 300, startAt: 200 });
    // Final says something unrelated — the prediction did NOT hold.
    const result = await pipeline.finalize({
      text: "never mind, cancel everything",
      actualEndAt: 350,
    });

    expect(result.status).toBe("rolled_back");
    expect(result.deliveredTo).toEqual([]);
    expect(speech.synthCalls).toHaveLength(0);
    // The pre-rolled (discarded) response is still surfaced for audit, but not committed.
    expect(result.preRolledResponse).toBe("answer");
    expect(result.committedResponse).toBeUndefined();
  });

  it("a superseding NON-barge-in partial rolls back the prior in-flight speculation", async () => {
    const room = createDeepVoicePipeline(baseOptions({ run: async () => "r" }));
    const spec1 = await room.speculate({ text: "open the", predictedEndAt: 100, startAt: 50 });
    expect(spec1.status).toBe("speculating");
    // New partial does NOT start with "open the" → prior spec rolled back, new one begins.
    const spec2 = await room.speculate({ text: "close the door", predictedEndAt: 200, startAt: 150 });
    expect(spec2.speculationId).not.toBe(spec1.speculationId);
    expect(spec2.status).toBe("speculating");
  });
});

// ---------------------------------------------------------------------------
// GOVERNED — latency governor degrades fidelity on SLO breach
// ---------------------------------------------------------------------------

describe("latency governor (degrade on breach)", () => {
  it("BREACHES when the pre-roll LLM stage blows the mouth-to-ear SLO, degrading the NEXT turn", async () => {
    // Scripted clock: pre-roll spans 2000ms (1000 -> 3000), TTS spans a tick.
    // mouthToEarMs is 500 → totalMs (2000+) > 500 → BREACH.
    const clock = makeScriptedClock([
      900, // sessionId stamp
      1000, // preRollStartedAt
      3000, // preRollReadyAt  -> llm stage = 2000ms
      3000, // ttsStart
      3001, // ttsEnd          -> tts stage = 1ms
      3002, // (commit close-out reads)
    ]);
    const slo: RealtimeLatencySlo = { mouthToEarMs: 500, degradeModel: "fast-model" };

    const seenDegraded: boolean[] = [];
    const seenModel: Array<string | undefined> = [];
    const run: DeepVoiceRun = async (_t, opts) => {
      seenDegraded.push(opts.degraded);
      seenModel.push(opts.recommendedModel);
      return "slow answer";
    };

    const pipeline = createDeepVoicePipeline(baseOptions({ clock, latencySlo: slo, run }));

    await pipeline.speculate({ text: "hello there", predictedEndAt: 1500, startAt: 1100 });
    const result = await pipeline.finalize({ text: "hello there friend", actualEndAt: 1600 });

    // First turn: not degraded yet, but the governor BREACHED → next turn degrades.
    expect(seenDegraded[0]).toBe(false);
    expect(result.latencyDecision.kind).toBe("BREACH");
    expect(result.degradeNextTurn).toBe(true);
    expect(pipeline.degradeNextTurn).toBe(true);
  });

  it("the NEXT turn after a breach runs degraded with the recommended model", async () => {
    let clockSeq = 0;
    // Big jumps on the first turn (breach), small jumps on the second (would pass).
    const ticks = [
      900,
      1000, 3000, // turn 1 llm: 2000ms (breach against 500)
      3000, 3001, // turn 1 tts
      3001,
      3002, 3003, // turn 2 llm: 1ms
      3003, 3004, // turn 2 tts
      3005,
    ];
    const clock = (): number => ticks[Math.min(clockSeq++, ticks.length - 1)] ?? 0;
    const slo: RealtimeLatencySlo = { mouthToEarMs: 500, degradeModel: "fast-model" };

    const seenDegraded: boolean[] = [];
    const seenModel: Array<string | undefined> = [];
    const run: DeepVoiceRun = async (_t, opts) => {
      seenDegraded.push(opts.degraded);
      seenModel.push(opts.recommendedModel);
      return "answer";
    };
    let idSeq = 0;
    const pipeline = createDeepVoicePipeline(
      baseOptions({ clock, latencySlo: slo, run, idFactory: () => `s${++idSeq}` })
    );

    // Turn 1 — breach.
    await pipeline.speculate({ text: "alpha", predictedEndAt: 1500, startAt: 1100 });
    const r1 = await pipeline.finalize({ text: "alpha beta", actualEndAt: 1600 });
    expect(r1.latencyDecision.kind).toBe("BREACH");

    // Turn 2 — must run degraded with the recommended model.
    await pipeline.speculate({ text: "gamma", predictedEndAt: 4000, startAt: 3001 });
    expect(seenDegraded[1]).toBe(true);
    expect(seenModel[1]).toBe("fast-model");
  });

  it("a PASS turn does NOT degrade the next turn (falsifies 'always degrades')", async () => {
    const clock = makeClock(1000, 1); // tiny stage durations → PASS against a big SLO
    const slo: RealtimeLatencySlo = { mouthToEarMs: 10_000, degradeModel: "fast-model" };
    const pipeline = createDeepVoicePipeline(baseOptions({ clock, latencySlo: slo }));

    await pipeline.speculate({ text: "ok", predictedEndAt: 1100, startAt: 1050 });
    const result = await pipeline.finalize({ text: "ok go", actualEndAt: 1200 });

    expect(result.latencyDecision.kind).toBe("PASS");
    expect(result.degradeNextTurn).toBe(false);
    expect(pipeline.degradeNextTurn).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DETERMINISM
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("same inputs + same injected clock → identical effectiveLatencyMs and verdict", async () => {
    async function runOnce(): Promise<{ eff: number | undefined; kind: string }> {
      const pipeline = createDeepVoicePipeline(
        baseOptions({ clock: makeClock(5000, 0), run: async () => "det answer", idFactory: () => "D" })
      );
      await pipeline.speculate({ text: "compute the", predictedEndAt: 5400, startAt: 5000 });
      const result = await pipeline.finalize({ text: "compute the sum", actualEndAt: 5500 });
      return { eff: result.effectiveLatencyMs, kind: result.latencyDecision.kind };
    }
    const a = await runOnce();
    const b = await runOnce();
    expect(a).toEqual(b);
    expect(a.eff).toBe(5000 - 5500);
  });
});

// ---------------------------------------------------------------------------
// LIFECYCLE
// ---------------------------------------------------------------------------

describe("lifecycle", () => {
  it("close() rolls back an in-flight speculation and is idempotent", async () => {
    const speech = makeFakeSpeech();
    const pipeline = createDeepVoicePipeline(baseOptions({ speech, run: async () => "buffered" }));
    await pipeline.speculate({ text: "draft", predictedEndAt: 100, startAt: 50 });
    pipeline.close();
    expect(pipeline.status).toBe("closed");
    pipeline.close(); // idempotent
    expect(pipeline.status).toBe("closed");
    // Nothing was synthesized/routed — the in-flight pre-roll was discarded.
    expect(speech.synthCalls).toHaveLength(0);
  });

  it("finalize without an in-flight speculation throws", async () => {
    const pipeline = createDeepVoicePipeline(baseOptions());
    await expect(pipeline.finalize({ text: "x", actualEndAt: 1 })).rejects.toThrow(
      /no in-flight speculation/
    );
  });

  it("speculate after close throws", async () => {
    const pipeline = createDeepVoicePipeline(baseOptions());
    pipeline.close();
    await expect(pipeline.speculate({ text: "x", predictedEndAt: 1, startAt: 0 })).rejects.toThrow(
      /closed/
    );
  });
});
