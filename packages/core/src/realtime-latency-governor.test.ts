import { describe, expect, it } from "vitest";
import {
  REALTIME_LATENCY_GOVERNOR_PROTOCOL_VERSION,
  VOICE_TURN_STAGES,
  createRealtimeLatencyGovernor,
  type LatencyDecision,
  type RealtimeLatencySlo,
  type VoiceStageSample,
} from "./realtime-latency-governor.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Samples that stay within both per-stage and total SLO budgets. */
const WITHIN_BUDGET_SAMPLES: readonly VoiceStageSample[] = [
  { stage: "capture",  elapsedMs: 30 },
  { stage: "stt",      elapsedMs: 350 },
  { stage: "llm",      elapsedMs: 900 },
  { stage: "tts",      elapsedMs: 250 },
  { stage: "playback", elapsedMs: 40 },
]; // total: 1570 ms

const STANDARD_SLO: RealtimeLatencySlo = {
  mouthToEarMs: 2000,
  perStageMs: {
    capture:  50,
    stt:      400,
    llm:      1200,
    tts:      300,
    playback: 50,
  },
  degradeModel: "openai:gpt-4o-mini",
};

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

describe("REALTIME_LATENCY_GOVERNOR_PROTOCOL_VERSION", () => {
  it("is the string literal 'v1'", () => {
    expect(REALTIME_LATENCY_GOVERNOR_PROTOCOL_VERSION).toBe("v1");
  });
});

// ---------------------------------------------------------------------------
// VOICE_TURN_STAGES ordering
// ---------------------------------------------------------------------------

describe("VOICE_TURN_STAGES", () => {
  it("lists the five real voice-turn stages in capture→playback order", () => {
    expect(VOICE_TURN_STAGES).toEqual([
      "capture",
      "stt",
      "llm",
      "tts",
      "playback",
    ]);
  });
});

// ---------------------------------------------------------------------------
// createRealtimeLatencyGovernor — construction
// ---------------------------------------------------------------------------

describe("createRealtimeLatencyGovernor", () => {
  it("accepts a valid SLO and exposes it on .slo", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    expect(gov.slo).toBe(STANDARD_SLO);
  });

  it("throws RangeError when mouthToEarMs <= 0", () => {
    expect(() =>
      createRealtimeLatencyGovernor({ mouthToEarMs: 0 })
    ).toThrow(RangeError);
    expect(() =>
      createRealtimeLatencyGovernor({ mouthToEarMs: -100 })
    ).toThrow(RangeError);
  });

  it("accepts an SLO without per-stage caps", () => {
    expect(() =>
      createRealtimeLatencyGovernor({ mouthToEarMs: 3000 })
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// PASS — all stages within budget
// ---------------------------------------------------------------------------

describe("evaluate → PASS", () => {
  it("returns PASS when all stage timings are within per-stage caps and total is under the SLO", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    expect(decision.kind).toBe("PASS");
  });

  it("stamps the protocol version on the decision", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    expect(decision.protocol).toBe("v1");
  });

  it("computes the correct total ms (sum of all stage samples)", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    const expectedTotal = WITHIN_BUDGET_SAMPLES.reduce((s, x) => s + x.elapsedMs, 0);
    expect(decision.totalMs).toBe(expectedTotal);
  });

  it("does NOT set offendingStage on PASS", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    expect(decision.offendingStage).toBeUndefined();
  });

  it("does NOT set recommendedModel on PASS", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    expect(decision.recommendedModel).toBeUndefined();
  });

  it("preserves the raw samples on the decision", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    expect(decision.samples).toBe(WITHIN_BUDGET_SAMPLES);
  });

  it("returns PASS when no per-stage caps are set and total is within the mouth-to-ear SLO", () => {
    const gov = createRealtimeLatencyGovernor({ mouthToEarMs: 3000 });
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    expect(decision.kind).toBe("PASS");
  });
});

// ---------------------------------------------------------------------------
// DEGRADE — single stage over cap, total still within SLO
// ---------------------------------------------------------------------------

describe("evaluate → DEGRADE", () => {
  it("returns DEGRADE when a stage exceeds its cap but total is within the mouth-to-ear SLO", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 30 },
      { stage: "stt",      elapsedMs: 600 }, // over 400ms cap → DEGRADE
      { stage: "llm",      elapsedMs: 700 },
      { stage: "tts",      elapsedMs: 200 },
      { stage: "playback", elapsedMs: 40 },
    ]; // total: 1570 ms — within 2000 ms SLO
    const decision = gov.evaluate(samples);
    expect(decision.kind).toBe("DEGRADE");
  });

  it("names the offending stage (stt) on DEGRADE", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 30 },
      { stage: "stt",      elapsedMs: 600 }, // over 400ms cap
      { stage: "llm",      elapsedMs: 700 },
      { stage: "tts",      elapsedMs: 200 },
      { stage: "playback", elapsedMs: 40 },
    ];
    const decision = gov.evaluate(samples);
    expect(decision.offendingStage).toBe("stt");
    expect(decision.offendingStageMs).toBe(600);
    expect(decision.offendingStageBudgetMs).toBe(400);
  });

  it("names the correct first offending stage when multiple stages are over cap (canonical order)", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 80 },   // over 50ms cap (first in order)
      { stage: "stt",      elapsedMs: 600 },  // over 400ms cap (second)
      { stage: "llm",      elapsedMs: 300 },
      { stage: "tts",      elapsedMs: 100 },
      { stage: "playback", elapsedMs: 20 },
    ]; // total: 1100 ms — within SLO
    const decision = gov.evaluate(samples);
    expect(decision.kind).toBe("DEGRADE");
    expect(decision.offendingStage).toBe("capture"); // first in VOICE_TURN_STAGES order
  });

  it("sets recommendedModel from the SLO on DEGRADE", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 30 },
      { stage: "stt",      elapsedMs: 600 },
      { stage: "llm",      elapsedMs: 700 },
      { stage: "tts",      elapsedMs: 200 },
      { stage: "playback", elapsedMs: 40 },
    ];
    const decision = gov.evaluate(samples);
    expect(decision.recommendedModel).toBe("openai:gpt-4o-mini");
  });

  it("DEGRADE when llm stage is over its cap", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 30 },
      { stage: "stt",      elapsedMs: 300 },
      { stage: "llm",      elapsedMs: 1500 }, // over 1200ms cap; total = 2100 but check — 30+300+1500+200+40 = 2070 > 2000 → BREACH
      { stage: "tts",      elapsedMs: 200 },
      { stage: "playback", elapsedMs: 40 },
    ];
    // total = 2070 ms > 2000 ms → BREACH takes precedence; test a case that stays under total
    const samplesUnderTotal: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 30 },
      { stage: "stt",      elapsedMs: 200 },
      { stage: "llm",      elapsedMs: 1400 }, // over 1200ms cap; total = 1740 < 2000 → DEGRADE
      { stage: "tts",      elapsedMs: 70 },
      { stage: "playback", elapsedMs: 40 },
    ];
    const decision = gov.evaluate(samplesUnderTotal);
    expect(decision.kind).toBe("DEGRADE");
    expect(decision.offendingStage).toBe("llm");
  });

  it("DEGRADE when tts stage is over its cap and total within SLO", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 20 },
      { stage: "stt",      elapsedMs: 300 },
      { stage: "llm",      elapsedMs: 900 },
      { stage: "tts",      elapsedMs: 500 }, // over 300ms cap; total = 1760 < 2000 → DEGRADE
      { stage: "playback", elapsedMs: 40 },
    ];
    const decision = gov.evaluate(samples);
    expect(decision.kind).toBe("DEGRADE");
    expect(decision.offendingStage).toBe("tts");
    expect(decision.offendingStageMs).toBe(500);
    expect(decision.offendingStageBudgetMs).toBe(300);
  });
});

// ---------------------------------------------------------------------------
// BREACH — cumulative total exceeds mouth-to-ear SLO
// ---------------------------------------------------------------------------

describe("evaluate → BREACH", () => {
  it("returns BREACH when cumulative glass-to-glass latency exceeds the SLO", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 30 },
      { stage: "stt",      elapsedMs: 350 },
      { stage: "llm",      elapsedMs: 1400 }, // large LLM cost
      { stage: "tts",      elapsedMs: 300 },
      { stage: "playback", elapsedMs: 40 },
    ]; // total: 2120 ms > 2000 ms SLO
    const decision = gov.evaluate(samples);
    expect(decision.kind).toBe("BREACH");
  });

  it("BREACH has the correct total ms", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "stt",  elapsedMs: 2001 }, // single stage blows total
    ];
    const decision = gov.evaluate(samples);
    expect(decision.kind).toBe("BREACH");
    expect(decision.totalMs).toBe(2001);
  });

  it("BREACH takes precedence over DEGRADE when total also exceeds SLO", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture",  elapsedMs: 200 }, // over 50ms cap → would be DEGRADE
      { stage: "stt",      elapsedMs: 350 },
      { stage: "llm",      elapsedMs: 1400 }, // total pushes over SLO
      { stage: "tts",      elapsedMs: 300 },
      { stage: "playback", elapsedMs: 40 },
    ]; // total: 2290 ms > 2000 ms
    const decision = gov.evaluate(samples);
    expect(decision.kind).toBe("BREACH"); // BREACH wins
  });

  it("sets recommendedModel on BREACH", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "llm", elapsedMs: 2500 },
    ];
    const decision = gov.evaluate(samples);
    expect(decision.kind).toBe("BREACH");
    expect(decision.recommendedModel).toBe("openai:gpt-4o-mini");
  });

  it("does not set recommendedModel on BREACH when SLO has no degradeModel", () => {
    const gov = createRealtimeLatencyGovernor({ mouthToEarMs: 1000 });
    const decision = gov.evaluate([{ stage: "llm", elapsedMs: 1500 }]);
    expect(decision.kind).toBe("BREACH");
    expect(decision.recommendedModel).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("produces identical decisions for identical inputs", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    const samples: readonly VoiceStageSample[] = [
      { stage: "capture", elapsedMs: 30 },
      { stage: "stt",     elapsedMs: 600 },
      { stage: "llm",     elapsedMs: 700 },
      { stage: "tts",     elapsedMs: 200 },
      { stage: "playback",elapsedMs: 40 },
    ];
    const d1 = gov.evaluate(samples);
    const d2 = gov.evaluate(samples);
    // Structural equality (excluding samples reference which stays the same)
    expect(d1.kind).toBe(d2.kind);
    expect(d1.totalMs).toBe(d2.totalMs);
    expect(d1.offendingStage).toBe(d2.offendingStage);
    expect(d1.recommendedModel).toBe(d2.recommendedModel);
  });
});

// ---------------------------------------------------------------------------
// Duplicate stage names (summed)
// ---------------------------------------------------------------------------

describe("duplicate stage names", () => {
  it("sums duplicate stage entries before comparing to the stage cap", () => {
    const gov = createRealtimeLatencyGovernor(STANDARD_SLO);
    // Two stt samples: 200 + 250 = 450ms > 400ms cap → DEGRADE
    const samples: readonly VoiceStageSample[] = [
      { stage: "stt", elapsedMs: 200 },
      { stage: "stt", elapsedMs: 250 },
      { stage: "llm", elapsedMs: 500 },
    ]; // total: 950 ms < 2000 ms
    const decision = gov.evaluate(samples);
    expect(decision.kind).toBe("DEGRADE");
    expect(decision.offendingStage).toBe("stt");
    expect(decision.offendingStageMs).toBe(450);
  });
});

// ---------------------------------------------------------------------------
// Boundary: total exactly equal to the SLO
// ---------------------------------------------------------------------------

describe("boundary conditions", () => {
  it("returns PASS when totalMs equals mouthToEarMs exactly (not a breach)", () => {
    const gov = createRealtimeLatencyGovernor({ mouthToEarMs: 1570 });
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    // total = 1570 which equals the SLO exactly — should PASS (strict >)
    expect(decision.kind).toBe("PASS");
  });

  it("returns BREACH when totalMs exceeds mouthToEarMs by 1ms", () => {
    const gov = createRealtimeLatencyGovernor({ mouthToEarMs: 1569 });
    const decision = gov.evaluate(WITHIN_BUDGET_SAMPLES);
    // total = 1570 > 1569 → BREACH
    expect(decision.kind).toBe("BREACH");
  });
});

// ---------------------------------------------------------------------------
// SLO reference is preserved on the decision
// ---------------------------------------------------------------------------

describe("decision metadata", () => {
  it("embeds the exact SLO object on every decision", () => {
    const slo: RealtimeLatencySlo = { mouthToEarMs: 2000 };
    const gov = createRealtimeLatencyGovernor(slo);
    const decision = gov.evaluate([{ stage: "llm", elapsedMs: 100 }]);
    expect(decision.slo).toBe(slo);
  });
});
