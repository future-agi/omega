/**
 * Tests for semantic-media-plane.ts
 *
 * Falsifiable controls:
 *  - Semantic fidelity costs LESS than audio fidelity.
 *  - selectFidelity picks semantic when meaning suffices; audio only when needed.
 *  - beginSpeculation starts BEFORE the actual turn-end.
 *  - resolveSpeculation COMMIT yields NEGATIVE effective latency when startAt < actualEndAt.
 *  - Barge-in / prediction-miss ROLLBACKs — speculative output discarded; reversible.
 *  - Deterministic with injected clocks.
 */

import { describe, expect, it, vi } from "vitest";
import {
  OMEGA_SEMANTIC_MEDIA_PROTOCOL,
  beginSpeculation,
  createSemanticMediaPlane,
  resolveSpeculation,
  selectFidelity,
  type FidelityBudget,
  type SemanticFidelity,
  type SemanticMediaPlane,
  type SemanticNeed,
  type SpeculativeTurn,
} from "./semantic-media-plane.js";
import { createLoopbackRealtimeTransportPair } from "./realtime-transport.js";
import { createRealtimeLatencyGovernor } from "./realtime-latency-governor.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClock(startMs: number): () => number {
  let t = startMs;
  return () => t++;
}

function makeTransport() {
  const [a] = createLoopbackRealtimeTransportPair();
  return a;
}

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

describe("OMEGA_SEMANTIC_MEDIA_PROTOCOL", () => {
  it("is the expected /vN string", () => {
    expect(OMEGA_SEMANTIC_MEDIA_PROTOCOL).toBe("omega-semantic-media/v0");
  });
});

// ---------------------------------------------------------------------------
// selectFidelity — fidelity cost ordering
// ---------------------------------------------------------------------------

describe("selectFidelity", () => {
  const unlimitedBudget: FidelityBudget = { maxCost: 10 };

  it("returns 'semantic' when only meaning is needed", () => {
    const need: SemanticNeed = { meaningOnly: true };
    expect(selectFidelity(need, unlimitedBudget)).toBe("semantic");
  });

  it("returns 'semantic' for empty needs", () => {
    const need: SemanticNeed = {};
    expect(selectFidelity(need, unlimitedBudget)).toBe("semantic");
  });

  it("returns 'prosody' when prosodic features are needed", () => {
    const need: SemanticNeed = { needsProsody: true };
    expect(selectFidelity(need, unlimitedBudget)).toBe("prosody");
  });

  it("returns 'transcript' when text is needed", () => {
    const need: SemanticNeed = { needsTranscript: true };
    expect(selectFidelity(need, unlimitedBudget)).toBe("transcript");
  });

  it("returns 'audio' only when raw audio is explicitly required", () => {
    const need: SemanticNeed = { needsAudio: true };
    expect(selectFidelity(need, unlimitedBudget)).toBe("audio");
  });

  it("semantic costs LESS than audio — reflected in distinct fidelity selections", () => {
    const semanticNeed: SemanticNeed = { meaningOnly: true };
    const audioNeed: SemanticNeed = { needsAudio: true };

    const semanticFidelity = selectFidelity(semanticNeed, unlimitedBudget);
    const audioFidelity = selectFidelity(audioNeed, unlimitedBudget);

    expect(semanticFidelity).toBe("semantic");
    expect(audioFidelity).toBe("audio");
    // They are distinct — semantic is cheaper, audio is expensive.
    expect(semanticFidelity).not.toBe(audioFidelity);
  });

  it("degrades gracefully when audio need exceeds budget", () => {
    // Budget maxCost=2 covers prosody (cost=2) but NOT transcript(3) or audio(10)
    const tightBudget: FidelityBudget = { maxCost: 2 };
    const need: SemanticNeed = { needsAudio: true };
    // Falls back to highest within budget
    const result = selectFidelity(need, tightBudget);
    expect(result).toBe("prosody");
  });

  it("returns semantic when budget is cost=1 (absolute floor)", () => {
    const floorBudget: FidelityBudget = { maxCost: 1 };
    const need: SemanticNeed = { needsAudio: true };
    expect(selectFidelity(need, floorBudget)).toBe("semantic");
  });

  it("selectFidelity picks 'semantic' not 'audio' when meaning suffices — the cost gap is > 9x", () => {
    // Confirms the core thesis: semantic-fidelity frames cost 1 unit; audio costs 10.
    const meaningNeed: SemanticNeed = { meaningOnly: true };
    const audioNeed: SemanticNeed = { needsAudio: true };

    // Budget at 9 — covers semantic but NOT audio; audio need must degrade
    const budget9: FidelityBudget = { maxCost: 9 };
    expect(selectFidelity(meaningNeed, budget9)).toBe("semantic");
    // With a budget of 9, audio need degrades to transcript (cost=3)
    const degraded = selectFidelity(audioNeed, budget9);
    expect(degraded).toBe("transcript");
  });
});

// ---------------------------------------------------------------------------
// beginSpeculation — starts BEFORE the turn-end
// ---------------------------------------------------------------------------

describe("beginSpeculation", () => {
  it("returns a speculation in status 'speculating'", () => {
    const clock = makeClock(1000);
    const spec = beginSpeculation(
      {
        partialInput: "How do I",
        predictedEndAt: 1500,
        startAt: 1200, // starts 300ms BEFORE predicted end
      },
      clock
    );
    expect(spec.status).toBe("speculating");
    expect(spec.protocol).toBe(OMEGA_SEMANTIC_MEDIA_PROTOCOL);
  });

  it("records partialInput, predictedEndAt, startAt correctly", () => {
    const clock = makeClock(2000);
    const spec = beginSpeculation(
      {
        partialInput: "What time",
        predictedEndAt: 2600,
        startAt: 2300,
      },
      clock
    );
    expect(spec.partialInput).toBe("What time");
    expect(spec.predictedEndAt).toBe(2600);
    expect(spec.startAt).toBe(2300);
  });

  it("startAt is BEFORE predictedEndAt — agent begins before human finishes", () => {
    const clock = makeClock(5000);
    const spec = beginSpeculation(
      {
        partialInput: "Can you help me",
        predictedEndAt: 5800,
        startAt: 5400, // 400ms before the predicted end
      },
      clock
    );
    // Core invariant: the agent started before the predicted end.
    expect(spec.startAt).toBeLessThan(spec.predictedEndAt);
  });

  it("uses clock() for startAt when not provided", () => {
    let t = 9000;
    const clock = () => t++;
    const spec = beginSpeculation(
      { partialInput: "Tell me about", predictedEndAt: 9500 },
      clock
    );
    // startAt should be the value clock() returned during beginSpeculation.
    expect(spec.startAt).toBeGreaterThanOrEqual(9000);
    expect(spec.startAt).toBeLessThan(9100);
  });

  it("attaches triggerSignal when provided", () => {
    const clock = makeClock(100);
    const signal = { kind: "transcript.partial" as const, timestampMs: 100, text: "hello" };
    const spec = beginSpeculation({ partialInput: "hello", predictedEndAt: 500, triggerSignal: signal }, clock);
    expect(spec.triggerSignal).toEqual(signal);
  });

  it("attaches governorDecision when provided", () => {
    const governor = createRealtimeLatencyGovernor({ mouthToEarMs: 2000 });
    const decision = governor.evaluate([{ stage: "capture", elapsedMs: 30 }]);
    const clock = makeClock(200);
    const spec = beginSpeculation({ partialInput: "test", predictedEndAt: 800, governorDecision: decision }, clock);
    expect(spec.governorDecision).toBe(decision);
  });

  it("same inputs with same clock produce same result shape (field-by-field; id is opaque)", () => {
    // Without an injected idFactory, speculationId includes a cryptographic UUID and is opaque
    // (non-deterministic). All other fields are deterministic.
    const fixedClock = () => 42000;
    const opts = { partialInput: "repeatable", predictedEndAt: 43000, startAt: 42500 };
    const spec1 = beginSpeculation(opts, fixedClock);
    const spec2 = beginSpeculation(opts, fixedClock);
    // Fields that ARE deterministic (no random involved):
    expect(spec1.partialInput).toBe(spec2.partialInput);
    expect(spec1.predictedEndAt).toBe(spec2.predictedEndAt);
    expect(spec1.startAt).toBe(spec2.startAt);
    expect(spec1.status).toBe(spec2.status);
    expect(spec1.protocol).toBe(spec2.protocol);
    // speculationId includes a cryptographic UUID when no idFactory is injected — opaque, may differ.
    expect(typeof spec1.speculationId).toBe("string");
    expect(typeof spec2.speculationId).toBe("string");
  });

  it("with injected idFactory: FULL object equality including speculationId across two runs", () => {
    // When idFactory is injected, the speculationId becomes fully deterministic.
    // This asserts full object equality (including the id) — the falsifiable determinism test.
    let counter = 0;
    const deterministicFactory = () => `fixed-suffix-${counter++}`;

    const fixedClock = () => 55000;
    const opts = {
      partialInput: "deterministic-test",
      predictedEndAt: 56000,
      startAt: 55500,
      idFactory: deterministicFactory
    };

    // First call: counter advances from 0 to 1, suffix = "fixed-suffix-0"
    // startAt=55500, 55500.toString(36) = "16to"
    const spec1 = beginSpeculation(opts, fixedClock);
    expect(spec1.speculationId).toBe("spec-16to-fixed-suffix-0");

    // Reset counter so the second call gets the same suffix.
    counter = 0;
    const spec2 = beginSpeculation(opts, fixedClock);

    // With injected idFactory, FULL object equality including the speculationId.
    expect(spec1).toEqual(spec2);
    expect(JSON.stringify(spec1)).toBe(JSON.stringify(spec2));
  });
});

// ---------------------------------------------------------------------------
// resolveSpeculation — COMMIT → negative latency; ROLLBACK → discarded
// ---------------------------------------------------------------------------

describe("resolveSpeculation (commit)", () => {
  function makeSpeculation(startAt: number, predictedEndAt: number): SpeculativeTurn {
    return beginSpeculation(
      { partialInput: "sample", predictedEndAt, startAt },
      () => startAt
    );
  }

  it("COMMIT yields status 'committed'", () => {
    const spec = makeSpeculation(1000, 1500);
    const resolved = resolveSpeculation(spec, { actualEndAt: 1400, predictionHeld: true });
    expect(resolved.status).toBe("committed");
  });

  it("COMMIT with startAt BEFORE actualEndAt yields NEGATIVE effectiveLatencyMs", () => {
    // Agent started at 1000ms; human actually ended at 1400ms.
    // effectiveLatencyMs = startAt - actualEndAt = 1000 - 1400 = -400 (negative)
    const spec = makeSpeculation(1000, 1500);
    const resolved = resolveSpeculation(spec, { actualEndAt: 1400, predictionHeld: true });
    expect(resolved.effectiveLatencyMs).toBeDefined();
    expect(resolved.effectiveLatencyMs!).toBe(1000 - 1400); // -400
    expect(resolved.effectiveLatencyMs!).toBeLessThan(0);
  });

  it("COMMIT records actualEndAt and predictionHeld", () => {
    const spec = makeSpeculation(2000, 2800);
    const resolved = resolveSpeculation(spec, { actualEndAt: 2700, predictionHeld: true });
    expect(resolved.actualEndAt).toBe(2700);
    expect(resolved.predictionHeld).toBe(true);
  });

  it("COMMIT effectiveLatencyMs is zero when started exactly at actualEndAt", () => {
    const spec = makeSpeculation(3000, 3500);
    const resolved = resolveSpeculation(spec, { actualEndAt: 3000, predictionHeld: true });
    expect(resolved.effectiveLatencyMs).toBe(0);
  });

  it("the earlier the agent started, the MORE negative the effective latency", () => {
    // Agent A started 100ms before end; Agent B started 500ms before end.
    const specA = makeSpeculation(1300, 1500); // startAt=1300, actualEnd=1400
    const specB = makeSpeculation(900, 1500);  // startAt=900, actualEnd=1400

    const resolvedA = resolveSpeculation(specA, { actualEndAt: 1400, predictionHeld: true });
    const resolvedB = resolveSpeculation(specB, { actualEndAt: 1400, predictionHeld: true });

    expect(resolvedA.effectiveLatencyMs!).toBe(-100); // -100ms
    expect(resolvedB.effectiveLatencyMs!).toBe(-500); // -500ms
    expect(resolvedB.effectiveLatencyMs!).toBeLessThan(resolvedA.effectiveLatencyMs!);
  });
});

describe("resolveSpeculation (rollback — barge-in / prediction miss)", () => {
  function makeSpeculation(startAt: number): SpeculativeTurn {
    return beginSpeculation(
      { partialInput: "barge-in test", predictedEndAt: startAt + 400, startAt },
      () => startAt
    );
  }

  it("ROLLBACK yields status 'rolled_back'", () => {
    const spec = makeSpeculation(5000);
    const rolled = resolveSpeculation(spec, { actualEndAt: 5300, predictionHeld: false });
    expect(rolled.status).toBe("rolled_back");
  });

  it("ROLLBACK sets predictionHeld = false", () => {
    const spec = makeSpeculation(6000);
    const rolled = resolveSpeculation(spec, { actualEndAt: 6500, predictionHeld: false });
    expect(rolled.predictionHeld).toBe(false);
  });

  it("ROLLBACK does NOT set effectiveLatencyMs (speculative output discarded)", () => {
    const spec = makeSpeculation(7000);
    const rolled = resolveSpeculation(spec, { actualEndAt: 7600, predictionHeld: false });
    // No effectiveLatencyMs on rollback — output is discarded, not measured.
    expect(rolled.effectiveLatencyMs).toBeUndefined();
  });

  it("ROLLBACK records the actual turn end (for tracing)", () => {
    const spec = makeSpeculation(8000);
    const rolled = resolveSpeculation(spec, { actualEndAt: 8800, predictionHeld: false });
    expect(rolled.actualEndAt).toBe(8800);
  });

  it("ROLLBACK is reversible — original spec is unmodified (immutable)", () => {
    const spec = makeSpeculation(9000);
    const rolled = resolveSpeculation(spec, { actualEndAt: 9500, predictionHeld: false });
    // The original speculation is unchanged.
    expect(spec.status).toBe("speculating");
    expect(rolled.status).toBe("rolled_back");
  });

  it("resolving an already-resolved speculation throws", () => {
    const spec = makeSpeculation(10000);
    const committed = resolveSpeculation(spec, { actualEndAt: 10300, predictionHeld: true });
    expect(() =>
      resolveSpeculation(committed, { actualEndAt: 10600, predictionHeld: false })
    ).toThrow(/already resolved/);
  });
});

// ---------------------------------------------------------------------------
// SemanticMediaPlane — governed session
// ---------------------------------------------------------------------------

describe("createSemanticMediaPlane", () => {
  it("creates a plane in 'active' status with correct protocol", () => {
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport });
    expect(plane.status).toBe("active");
    expect(plane.protocol).toBe(OMEGA_SEMANTIC_MEDIA_PROTOCOL);
  });

  it("holds a read-only reference to the injected transport (compose, not reimplement)", () => {
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport });
    expect(plane.transport).toBe(transport);
  });

  it("holds a read-only reference to the injected governor", () => {
    const transport = makeTransport();
    const governor = createRealtimeLatencyGovernor({ mouthToEarMs: 2000 });
    const plane = createSemanticMediaPlane({ transport, governor });
    expect(plane.governor).toBe(governor);
  });

  it("close() transitions to 'closed' status (idempotent)", () => {
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport });
    plane.close();
    expect(plane.status).toBe("closed");
    // Second close is a no-op.
    expect(() => plane.close()).not.toThrow();
    expect(plane.status).toBe("closed");
  });

  it("produceFrame throws after close", () => {
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport });
    plane.close();
    expect(() =>
      plane.produceFrame("hello", "start", { meaningOnly: true })
    ).toThrow(/closed/);
  });

  it("beginSpeculation throws after close", () => {
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport });
    plane.close();
    expect(() =>
      plane.beginSpeculation({ partialInput: "x", predictedEndAt: 100 })
    ).toThrow(/closed/);
  });
});

// ---------------------------------------------------------------------------
// produceFrame — fidelity selection + frame shape
// ---------------------------------------------------------------------------

describe("produceFrame", () => {
  function makePlane(budget?: FidelityBudget): SemanticMediaPlane {
    return createSemanticMediaPlane({
      transport: makeTransport(),
      clock: makeClock(1000),
      defaultBudget: budget,
    });
  }

  it("produces a frame with the protocol stamp", () => {
    const plane = makePlane();
    const frame = plane.produceFrame("hi there", "start", { meaningOnly: true });
    expect(frame.protocol).toBe(OMEGA_SEMANTIC_MEDIA_PROTOCOL);
  });

  it("selects 'semantic' fidelity when meaning-only — cheapest", () => {
    const plane = makePlane();
    const frame = plane.produceFrame("hi", "start", { meaningOnly: true });
    expect(frame.fidelity).toBe("semantic");
  });

  it("selects 'audio' fidelity only when raw audio is needed — most expensive", () => {
    const plane = makePlane();
    const frame = plane.produceFrame("hi", "start", { needsAudio: true });
    expect(frame.fidelity).toBe("audio");
  });

  it("semantic frame costs LESS than audio frame — shown via fidelity choice", () => {
    const plane = makePlane();
    const semanticFrame = plane.produceFrame("a", "continue", { meaningOnly: true });
    const audioFrame = plane.produceFrame("a", "continue", { needsAudio: true });
    // Semantic is at the low-cost end; audio is the expensive end.
    const fidelityOrder: SemanticFidelity[] = ["semantic", "prosody", "transcript", "audio"];
    const semanticRank = fidelityOrder.indexOf(semanticFrame.fidelity);
    const audioRank = fidelityOrder.indexOf(audioFrame.fidelity);
    expect(semanticRank).toBeLessThan(audioRank);
  });

  it("carries the turnSignal, partialTranscript, and frameId", () => {
    const plane = makePlane();
    const frame = plane.produceFrame("what time is it", "continue", { meaningOnly: true });
    expect(frame.turnSignal).toBe("continue");
    expect(frame.partialTranscript).toBe("what time is it");
    expect(typeof frame.frameId).toBe("string");
  });

  it("attaches intent when provided", () => {
    const plane = makePlane();
    const frame = plane.produceFrame("book me a flight", "end", { meaningOnly: true }, {
      intent: "travel.booking",
    });
    expect(frame.intent).toBe("travel.booking");
  });

  it("attaches entities when provided", () => {
    const plane = makePlane();
    const frame = plane.produceFrame("call at 3pm", "end", { meaningOnly: true }, {
      entities: [{ label: "time", value: "3pm" }],
    });
    expect(frame.entities).toEqual([{ label: "time", value: "3pm" }]);
  });

  it("attaches prosody only when fidelity >= prosody", () => {
    const plane = makePlane();
    // Semantic fidelity — prosody should NOT be attached even if provided
    const semanticFrame = plane.produceFrame("hi", "start", { meaningOnly: true }, {
      prosody: { pitch: 0.5, rate: 0.6, energy: 0.7 },
    });
    expect(semanticFrame.prosody).toBeUndefined();

    // Prosody fidelity — prosody SHOULD be attached
    const prosodyFrame = plane.produceFrame("hi", "start", { needsProsody: true }, {
      prosody: { pitch: 0.5, rate: 0.6, energy: 0.7 },
    });
    expect(prosodyFrame.prosody).toEqual({ pitch: 0.5, rate: 0.6, energy: 0.7 });
  });

  it("attaches audioAttachmentRef only at audio fidelity", () => {
    const plane = makePlane();
    const semanticFrame = plane.produceFrame("hi", "start", { meaningOnly: true }, {
      audioAttachmentRef: "buf://abc123",
    });
    expect(semanticFrame.audioAttachmentRef).toBeUndefined();

    const audioFrame = plane.produceFrame("hi", "start", { needsAudio: true }, {
      audioAttachmentRef: "buf://abc123",
    });
    expect(audioFrame.audioAttachmentRef).toBe("buf://abc123");
  });

  it("uses injected clock for timestampMs (deterministic)", () => {
    // Clock ticks from 5000 monotonically.
    // createSemanticMediaPlane calls clock() once for sessionId when no sessionId provided;
    // provide an explicit sessionId so clock is NOT consumed during construction.
    const clock = makeClock(5000);
    const plane = createSemanticMediaPlane({
      transport: makeTransport(),
      clock,
      sessionId: "test-plane",
    });
    const f1 = plane.produceFrame("a", "start", {});
    const f2 = plane.produceFrame("b", "continue", {});
    expect(f1.timestampMs).toBe(5000);
    expect(f2.timestampMs).toBe(5001);
  });

  it("predicted_end turnSignal is valid", () => {
    const plane = makePlane();
    const frame = plane.produceFrame("I think so", "predicted_end", { meaningOnly: true });
    expect(frame.turnSignal).toBe("predicted_end");
  });

  it("frame IDs are unique per call", () => {
    const plane = makePlane();
    const ids = new Set<string>();
    for (let i = 0; i < 10; i++) {
      ids.add(plane.produceFrame("x", "continue", {}).frameId);
    }
    expect(ids.size).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// Integration: full speculative turn cycle via plane
// ---------------------------------------------------------------------------

describe("SemanticMediaPlane speculative turn integration", () => {
  it("beginSpeculation + commit via plane yields negative effective latency", () => {
    const clock = makeClock(10000);
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport, clock });

    // Agent starts speculating at t=10000, predicts human ends at 10600
    const spec = plane.beginSpeculation({
      partialInput: "How do I book",
      predictedEndAt: 10600,
      startAt: 10000,
    });
    expect(spec.status).toBe("speculating");

    // Human actually ends at 10500 (agent started 500ms early)
    const committed = plane.resolveSpeculation(spec, {
      actualEndAt: 10500,
      predictionHeld: true,
    });

    expect(committed.status).toBe("committed");
    // effectiveLatencyMs = 10000 - 10500 = -500 (negative)
    expect(committed.effectiveLatencyMs).toBe(-500);
    expect(committed.effectiveLatencyMs!).toBeLessThan(0);
  });

  it("beginSpeculation + rollback via plane discards output (no effectiveLatencyMs)", () => {
    const clock = makeClock(20000);
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport, clock });

    const spec = plane.beginSpeculation({
      partialInput: "Can you",
      predictedEndAt: 20500,
      startAt: 20100,
    });

    // Barge-in — human continued talking, prediction missed
    const rolled = plane.resolveSpeculation(spec, {
      actualEndAt: 21000,
      predictionHeld: false,
    });

    expect(rolled.status).toBe("rolled_back");
    expect(rolled.effectiveLatencyMs).toBeUndefined();
    expect(rolled.predictionHeld).toBe(false);
  });

  it("full frame + speculation cycle under injected clock is deterministic", () => {
    const fixedClock = vi.fn().mockReturnValue(99000);
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport, clock: fixedClock });

    // Produce a semantic frame
    const frame = plane.produceFrame("test input", "predicted_end", { meaningOnly: true });
    expect(frame.timestampMs).toBe(99000);
    expect(frame.fidelity).toBe("semantic");

    // Begin and commit speculation
    const spec = plane.beginSpeculation({ partialInput: "test input", predictedEndAt: 99400, startAt: 99100 });
    const committed = plane.resolveSpeculation(spec, { actualEndAt: 99300, predictionHeld: true });

    // effectiveLatencyMs = 99100 - 99300 = -200
    expect(committed.effectiveLatencyMs).toBe(-200);
  });

  it("produces consistent semantic-vs-audio cost gap across a turn", () => {
    const transport = makeTransport();
    const plane = createSemanticMediaPlane({ transport });

    const frames = [
      plane.produceFrame("one", "start", { meaningOnly: true }),
      plane.produceFrame("one two", "continue", { meaningOnly: true }),
      plane.produceFrame("one two three", "end", { needsAudio: true }),
    ];

    const fidelities = frames.map((f) => f.fidelity);
    // First two frames are semantic (cheap); last is audio (expensive, for recording)
    expect(fidelities[0]).toBe("semantic");
    expect(fidelities[1]).toBe("semantic");
    expect(fidelities[2]).toBe("audio");
  });
});
