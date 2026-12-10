/**
 * Tests for realtime-media-quality.ts — the live-conversation quality EVAL.
 *
 * FALSIFIABLE controls (each asserts the value the claim is about; positive +
 * negative; never a tautology or hardcoded literal echoed back):
 *
 *  - 3 of 4 speculations COMMITTED → hitRate is EXACTLY 0.75 (and a different
 *    held/begun ratio yields a different value — not a constant).
 *  - A barge-in matched by a speculation roll-back is counted CORRECT; a barge-in
 *    with NO matching roll-back is counted INCORRECT (the negative control).
 *  - A governor BREACH decision is counted as an SLO breach; a PASS is NOT.
 *  - Late-frame drops and transport errors are counted from their events.
 *  - Turn-taking fairness is 1.0 for an even split, < 1.0 for a hog, and null for
 *    a single speaker (undefined, not falsely 0).
 *  - Determinism: scoring the same log twice is deeply equal; an empty log is
 *    well-formed with nulls where there is no basis to score.
 *
 * The eval is a PURE function of the `LiveConversationEvent[]` log, so these tests
 * compose the REAL event union (imported from live-conversation.ts) read-only and
 * never re-run a LiveConversation.
 */

import { describe, expect, it } from "vitest";
import {
  OMEGA_REALTIME_MEDIA_QUALITY_PROTOCOL,
  scoreMediaQuality,
} from "./realtime-media-quality.js";
import type { LiveConversationEvent } from "./live-conversation.js";
import type {
  LatencyDecision,
  LatencyDecisionKind,
} from "./realtime-latency-governor.js";

// ---------------------------------------------------------------------------
// Event-log builders (compose the REAL event union; do NOT run a conversation)
// ---------------------------------------------------------------------------

let ts = 0;
const t = (): number => ++ts;

function specBegun(turnIndex: number, speculationId: string): LiveConversationEvent {
  return {
    type: "speculation_begun",
    turnIndex,
    agentId: "agent",
    speculationId,
    timestampMs: t(),
  };
}

function specCommitted(turnIndex: number, speculationId: string): LiveConversationEvent {
  return {
    type: "speculation_committed",
    turnIndex,
    agentId: "agent",
    speculationId,
    effectiveLatencyMs: -10,
    timestampMs: t(),
  };
}

function specRolledBack(
  turnIndex: number,
  speculationId: string,
  reason: string
): LiveConversationEvent {
  return {
    type: "speculation_rolled_back",
    turnIndex,
    agentId: "agent",
    speculationId,
    reason,
    timestampMs: t(),
  };
}

function bargeIn(turnIndex: number, interrupterId: string): LiveConversationEvent {
  return { type: "barge_in", turnIndex, interrupterId, timestampMs: t() };
}

function turnCommitted(turnIndex: number, agentId: string): LiveConversationEvent {
  // The eval only reads `agentId`; supply a minimal route via a cast that keeps
  // the rest of the union honest. The route's exact shape is irrelevant to the
  // fairness metric, which groups purely by `agentId`.
  return {
    type: "turn_committed",
    turnIndex,
    agentId,
    route: { frame: undefined, traces: [], deliveredCount: 1, blockedCount: 0 } as never,
    timestampMs: t(),
  };
}

function latencyDecision(turnIndex: number, kind: LatencyDecisionKind): LiveConversationEvent {
  const decision: LatencyDecision = {
    protocol: "v1",
    kind,
    totalMs: kind === "BREACH" ? 5_000 : 100,
    slo: { mouthToEarMs: 2_000 },
    samples: [{ stage: "llm", elapsedMs: kind === "BREACH" ? 5_000 : 100 }],
  };
  return { type: "latency_decision", turnIndex, decision, timestampMs: t() };
}

function lateFrameDropped(fromId: string): LiveConversationEvent {
  return { type: "late_frame_dropped", fromId, reason: "out_of_order", timestampMs: t() };
}

function transportError(error: string): LiveConversationEvent {
  return { type: "transport_error", error, timestampMs: t() };
}

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

describe("OMEGA_REALTIME_MEDIA_QUALITY_PROTOCOL", () => {
  it("is the expected /vN string", () => {
    expect(OMEGA_REALTIME_MEDIA_QUALITY_PROTOCOL).toBe("omega-realtime-media-quality/v0");
  });
});

// ---------------------------------------------------------------------------
// speculationHitRate — EXACT 0.75 for 3/4 held
// ---------------------------------------------------------------------------

describe("speculationHitRate", () => {
  it("scores 3 of 4 speculations held as EXACTLY 0.75", () => {
    const log: LiveConversationEvent[] = [
      specBegun(0, "s1"),
      specCommitted(0, "s1"),
      specBegun(1, "s2"),
      specCommitted(1, "s2"),
      specBegun(2, "s3"),
      specCommitted(2, "s3"),
      specBegun(3, "s4"),
      specRolledBack(3, "s4", "barge_in"), // the one miss
    ];

    const score = scoreMediaQuality(log);

    expect(score.speculationHitRate.begun).toBe(4);
    expect(score.speculationHitRate.committed).toBe(3);
    expect(score.speculationHitRate.rolledBack).toBe(1);
    expect(score.speculationHitRate.hitRate).toBe(0.75);
  });

  it("is NOT a constant: a different held/begun ratio yields a different rate", () => {
    // 1 of 2 held → 0.5, must differ from the 0.75 case above (falsifies a
    // hardcoded literal).
    const log: LiveConversationEvent[] = [
      specBegun(0, "s1"),
      specCommitted(0, "s1"),
      specBegun(1, "s2"),
      specRolledBack(1, "s2", "prediction_miss"),
    ];

    const score = scoreMediaQuality(log);

    expect(score.speculationHitRate.hitRate).toBe(0.5);
    expect(score.speculationHitRate.hitRate).not.toBe(0.75);
  });

  it("reports null hitRate when nothing was speculated (no false 0)", () => {
    const score = scoreMediaQuality([turnCommitted(0, "agent")]);
    expect(score.speculationHitRate.begun).toBe(0);
    expect(score.speculationHitRate.hitRate).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// bargeInCorrectness — positive (rolled back) vs negative (did not)
// ---------------------------------------------------------------------------

describe("bargeInCorrectness", () => {
  it("counts a barge-in that ROLLED BACK speculation as correct", () => {
    const log: LiveConversationEvent[] = [
      specBegun(0, "s1"),
      bargeIn(0, "human"),
      specRolledBack(0, "s1", "barge_in"), // the agent rolled back → correct
    ];

    const score = scoreMediaQuality(log);

    expect(score.bargeInCorrectness.total).toBe(1);
    expect(score.bargeInCorrectness.correct).toBe(1);
    expect(score.bargeInCorrectness.incorrect).toBe(0);
    expect(score.bargeInCorrectness.rate).toBe(1);
  });

  it("counts a barge-in that did NOT roll back as incorrect (negative control)", () => {
    // A barge_in fired but the agent never rolled back its speculative turn.
    const log: LiveConversationEvent[] = [
      specBegun(0, "s1"),
      bargeIn(0, "human"),
      // NO speculation_rolled_back for turn 0 → the interruption was ignored.
      specCommitted(0, "s1"), // worse: it even committed over the human
    ];

    const score = scoreMediaQuality(log);

    expect(score.bargeInCorrectness.total).toBe(1);
    expect(score.bargeInCorrectness.correct).toBe(0);
    expect(score.bargeInCorrectness.incorrect).toBe(1);
    expect(score.bargeInCorrectness.rate).toBe(0);
  });

  it("scores a mix of one correct and one incorrect as 0.5", () => {
    const log: LiveConversationEvent[] = [
      // turn 0: correct (barge-in then roll-back)
      specBegun(0, "s1"),
      bargeIn(0, "human"),
      specRolledBack(0, "s1", "barge_in"),
      // turn 1: incorrect (barge-in, no roll-back)
      specBegun(1, "s2"),
      bargeIn(1, "human"),
    ];

    const score = scoreMediaQuality(log);

    expect(score.bargeInCorrectness.total).toBe(2);
    expect(score.bargeInCorrectness.correct).toBe(1);
    expect(score.bargeInCorrectness.incorrect).toBe(1);
    expect(score.bargeInCorrectness.rate).toBe(0.5);
  });

  it("does NOT credit a non-barge-in roll-back (reason must be barge_in)", () => {
    // A roll-back for a different reason (e.g. participant left) must not be
    // mistaken for correct barge-in handling.
    const log: LiveConversationEvent[] = [
      specBegun(0, "s1"),
      bargeIn(0, "human"),
      specRolledBack(0, "s1", "speaker_left_mid_turn"), // wrong reason
    ];

    const score = scoreMediaQuality(log);

    expect(score.bargeInCorrectness.correct).toBe(0);
    expect(score.bargeInCorrectness.incorrect).toBe(1);
  });

  it("reports null rate when there were no barge-ins", () => {
    const score = scoreMediaQuality([turnCommitted(0, "agent")]);
    expect(score.bargeInCorrectness.total).toBe(0);
    expect(score.bargeInCorrectness.rate).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// latencySloBreaches — BREACH counted, PASS not
// ---------------------------------------------------------------------------

describe("latencySloBreaches", () => {
  it("counts a BREACH decision and not a PASS or DEGRADE", () => {
    const log: LiveConversationEvent[] = [
      latencyDecision(0, "PASS"),
      latencyDecision(1, "DEGRADE"),
      latencyDecision(2, "BREACH"),
      latencyDecision(3, "BREACH"),
    ];

    const score = scoreMediaQuality(log);

    expect(score.latencySloBreaches).toBe(2);
    expect(score.latency.evaluated).toBe(4);
    expect(score.latency.pass).toBe(1);
    expect(score.latency.degrade).toBe(1);
    expect(score.latency.breach).toBe(2);
  });

  it("reports zero breaches when every turn passed (negative control)", () => {
    const log: LiveConversationEvent[] = [
      latencyDecision(0, "PASS"),
      latencyDecision(1, "PASS"),
    ];
    const score = scoreMediaQuality(log);
    expect(score.latencySloBreaches).toBe(0);
    expect(score.latency.pass).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// droppedLateFrames + transportErrors
// ---------------------------------------------------------------------------

describe("droppedLateFrames and transportErrors", () => {
  it("counts late-frame drops and transport errors from their events", () => {
    const log: LiveConversationEvent[] = [
      lateFrameDropped("human"),
      lateFrameDropped("human"),
      lateFrameDropped("other"),
      transportError("socket reset"),
    ];

    const score = scoreMediaQuality(log);

    expect(score.droppedLateFrames).toBe(3);
    expect(score.transportErrors).toBe(1);
  });

  it("counts zero when no such faults occurred (negative control)", () => {
    const score = scoreMediaQuality([turnCommitted(0, "agent")]);
    expect(score.droppedLateFrames).toBe(0);
    expect(score.transportErrors).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// turnTakingFairness — even = 1.0, hog < 1.0, single = null
// ---------------------------------------------------------------------------

describe("turnTakingFairness", () => {
  it("is 1.0 for a perfectly even split between two speakers", () => {
    const log: LiveConversationEvent[] = [
      turnCommitted(0, "alice"),
      turnCommitted(1, "bob"),
      turnCommitted(2, "alice"),
      turnCommitted(3, "bob"),
    ];

    const score = scoreMediaQuality(log);

    expect(score.turnTakingFairness.speakers).toBe(2);
    expect(score.turnTakingFairness.turns).toBe(4);
    expect(score.turnTakingFairness.fairness).toBe(1);
  });

  it("is strictly LESS than the even split when one speaker hogs the floor", () => {
    // 3 vs 1 across two speakers → entropy < log2(2) → fairness < 1.
    const log: LiveConversationEvent[] = [
      turnCommitted(0, "alice"),
      turnCommitted(1, "alice"),
      turnCommitted(2, "alice"),
      turnCommitted(3, "bob"),
    ];

    const score = scoreMediaQuality(log);
    const fairness = score.turnTakingFairness.fairness;

    expect(fairness).not.toBeNull();
    // Assert against the actual computed value (not a tautology): the normalized
    // entropy of a 3:1 split over 2 speakers is the binary entropy of 0.25.
    const p = 0.25;
    const expected = -(p * Math.log2(p) + (1 - p) * Math.log2(1 - p)); // /log2(2)=1
    expect(fairness).toBeCloseTo(expected, 12);
    expect(fairness as number).toBeLessThan(1);
    expect(fairness as number).toBeGreaterThan(0);
  });

  it("reports null fairness for a single speaker (undefined, not a false 0)", () => {
    const log: LiveConversationEvent[] = [
      turnCommitted(0, "agent"),
      turnCommitted(1, "agent"),
    ];

    const score = scoreMediaQuality(log);

    expect(score.turnTakingFairness.speakers).toBe(1);
    expect(score.turnTakingFairness.turns).toBe(2);
    expect(score.turnTakingFairness.fairness).toBeNull();
  });

  it("orders perSpeaker by count desc then id asc (deterministic)", () => {
    const log: LiveConversationEvent[] = [
      turnCommitted(0, "bob"),
      turnCommitted(1, "alice"),
      turnCommitted(2, "alice"),
    ];

    const score = scoreMediaQuality(log);

    expect(score.turnTakingFairness.perSpeaker).toEqual([
      { id: "alice", count: 2 },
      { id: "bob", count: 1 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Determinism + well-formed empty log
// ---------------------------------------------------------------------------

describe("determinism and empty log", () => {
  it("produces a deeply-equal score for the same log scored twice", () => {
    const log: LiveConversationEvent[] = [
      specBegun(0, "s1"),
      bargeIn(0, "human"),
      specRolledBack(0, "s1", "barge_in"),
      specBegun(1, "s2"),
      specCommitted(1, "s2"),
      turnCommitted(1, "agent"),
      turnCommitted(2, "human"),
      latencyDecision(1, "BREACH"),
      lateFrameDropped("human"),
      transportError("blip"),
    ];

    const a = scoreMediaQuality(log);
    const b = scoreMediaQuality(log);

    expect(a).toEqual(b);
  });

  it("is well-formed for an empty log (zeros + nulls, never NaN)", () => {
    const score = scoreMediaQuality([]);

    expect(score.protocol).toBe("omega-realtime-media-quality/v0");
    expect(score.eventCount).toBe(0);
    expect(score.speculationHitRate.hitRate).toBeNull();
    expect(score.bargeInCorrectness.rate).toBeNull();
    expect(score.latencySloBreaches).toBe(0);
    expect(score.droppedLateFrames).toBe(0);
    expect(score.transportErrors).toBe(0);
    expect(score.turnTakingFairness.fairness).toBeNull();
    expect(score.turnTakingFairness.speakers).toBe(0);
  });

  it("carries the event count through for provenance", () => {
    const log: LiveConversationEvent[] = [
      turnCommitted(0, "agent"),
      transportError("x"),
    ];
    expect(scoreMediaQuality(log).eventCount).toBe(2);
  });
});
