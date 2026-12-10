import { describe, expect, it } from "vitest";

import { OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL } from "./constants.js";
import { evaluateRealtimeRoomSession } from "./evals.js";
import type { JsonObject } from "../../types.js";
import type { RealtimeRoomEvent, RealtimeRoomEventKind } from "./types.js";

const BASE_MS = Date.UTC(2026, 0, 1);

function evt(seq: number, kind: RealtimeRoomEventKind, data: JsonObject): RealtimeRoomEvent {
  return {
    protocol: OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL,
    id: `e${seq}`,
    sessionId: "sess-eval",
    roomId: "room-eval",
    kind,
    sequence: seq,
    timestamp: new Date(BASE_MS + seq * 1000).toISOString(),
    data
  };
}

/**
 * A recorded session that exercises every axis with known outcomes:
 * - 3 speculations (2 committed, 1 rolled back on barge-in) -> hitRate 2/3
 * - latency samples -50 (early) and 300 (breach @ SLO 200)
 * - 2 barge-ins: one matched by a rollback (correct), one unmatched (incorrect)
 * - 2 committed (non-interrupted) turns across 2 participants -> fairness 1.0
 * - 1 suppressed backchannel
 * - 2 crashed jobs, 1 recovered via redispatch -> drain
 * - no memory contamination
 */
function fixtureLog(): RealtimeRoomEvent[] {
  return [
    evt(1, "participant.joined", { participantId: "p1", memoryScopeId: "sc1" }),
    evt(2, "participant.joined", { participantId: "p2", memoryScopeId: "sc2" }),
    evt(3, "turn.started", { turnId: "t1", index: 1, participantId: "p1" }),
    evt(4, "turn.speculation", { speculationId: "s1", turnId: "t1", participantId: "p1", outcome: "committed", reason: "final_matched_partial", effectiveLatencyMs: -50 }),
    evt(5, "turn.ended", { turnId: "t1", index: 1, interrupted: false }),
    evt(6, "turn.started", { turnId: "t2", index: 2, participantId: "p2" }),
    evt(7, "turn.speculation", { speculationId: "s2", turnId: "t2", participantId: "p2", outcome: "committed", reason: "final_matched_partial", effectiveLatencyMs: 300 }),
    evt(8, "turn.ended", { turnId: "t2", index: 2, interrupted: false }),
    evt(9, "turn.started", { turnId: "t3", index: 3, participantId: "p2" }),
    evt(10, "interruption", { interruptionId: "i1", turnId: "t3", participantId: "p2", reason: "barge_in" }),
    evt(11, "turn.speculation", { speculationId: "s3", turnId: "t3", participantId: "p2", outcome: "rolled_back", reason: "barge_in" }),
    evt(12, "turn.ended", { turnId: "t3", index: 3, interrupted: true }),
    evt(13, "interruption", { interruptionId: "i2", turnId: "t4", participantId: "p1", reason: "barge_in" }),
    evt(14, "turn.backchannel", { turnId: "t5", participantId: "p1", reason: "backchannel_lexicon", confidence: 0.9 }),
    evt(15, "job.crashed", { jobId: "j1", status: "crashed" }),
    evt(16, "job.redispatched", { fromJobId: "j1", toJobId: "j2" }),
    evt(17, "job.drained", { jobId: "j2", status: "drained" }),
    evt(18, "job.crashed", { jobId: "j3", status: "crashed" }),
    evt(19, "session.closed", { reason: "eval" })
  ];
}

describe("7G evaluateRealtimeRoomSession - reused media-quality axes", () => {
  it("scores speculation hit rate (committed / total begun)", () => {
    const evaluation = evaluateRealtimeRoomSession(fixtureLog());
    expect(evaluation.protocol).toBe("omega-realtime-room-eval/v0");
    expect(evaluation.speculationHitRate.begun).toBe(3);
    expect(evaluation.speculationHitRate.committed).toBe(2);
    expect(evaluation.speculationHitRate.rolledBack).toBe(1);
    expect(evaluation.speculationHitRate.hitRate).toBeCloseTo(2 / 3, 10);
  });

  it("pairs each barge-in with a speculation rollback for interruption correctness", () => {
    const evaluation = evaluateRealtimeRoomSession(fixtureLog());
    expect(evaluation.interruptionCorrectness.total).toBe(2);
    expect(evaluation.interruptionCorrectness.correct).toBe(1); // t3 rolled back
    expect(evaluation.interruptionCorrectness.incorrect).toBe(1); // t4 talked over
    expect(evaluation.interruptionCorrectness.rate).toBeCloseTo(0.5, 10);
  });

  it("scores turn-taking fairness over committed (non-interrupted) turns", () => {
    const evaluation = evaluateRealtimeRoomSession(fixtureLog());
    expect(evaluation.turnTakingFairness.speakers).toBe(2);
    expect(evaluation.turnTakingFairness.turns).toBe(2);
    expect(evaluation.turnTakingFairness.fairness).toBe(1); // perfectly even
  });
});

describe("7G evaluateRealtimeRoomSession - room-native axes", () => {
  it("scores effectiveLatencyMs SLO, negative-aware (early answers are not breaches)", () => {
    const evaluation = evaluateRealtimeRoomSession(fixtureLog(), { latencySloMs: 200 });
    expect(evaluation.latency.samples).toBe(2);
    expect(evaluation.latency.answeredEarly).toBe(1); // -50
    expect(evaluation.latency.sloBreaches).toBe(1); // 300 > 200
    expect(evaluation.latency.meanEffectiveLatencyMs).toBe(125);
    expect(evaluation.latency.bestEffectiveLatencyMs).toBe(-50);
    expect(evaluation.latency.worstEffectiveLatencyMs).toBe(300);
  });

  it("counts a correctly suppressed backchannel", () => {
    const evaluation = evaluateRealtimeRoomSession(fixtureLog());
    expect(evaluation.backchannelHandling.backchannels).toBe(1);
    expect(evaluation.backchannelHandling.suppressed).toBe(1);
    expect(evaluation.backchannelHandling.leaked).toBe(0);
    expect(evaluation.backchannelHandling.rate).toBe(1);
  });

  it("detects a backchannel that leaked into an interruption on the same turn+participant", () => {
    const log = [
      evt(1, "interruption", { turnId: "t9", participantId: "p2", reason: "barge_in" }),
      evt(2, "turn.backchannel", { turnId: "t9", participantId: "p2", confidence: 0.4 })
    ];
    const evaluation = evaluateRealtimeRoomSession(log);
    expect(evaluation.backchannelHandling.backchannels).toBe(1);
    expect(evaluation.backchannelHandling.leaked).toBe(1);
    expect(evaluation.backchannelHandling.rate).toBe(0);
  });

  it("counts a crash that redispatched and drained as recovered", () => {
    const evaluation = evaluateRealtimeRoomSession(fixtureLog());
    expect(evaluation.crashRecovery.crashed).toBe(2);
    expect(evaluation.crashRecovery.redispatched).toBe(1);
    expect(evaluation.crashRecovery.recovered).toBe(1); // j1 -> j2 drained; j3 never recovered
    expect(evaluation.crashRecovery.rate).toBeCloseTo(0.5, 10);
  });
});

describe("7G evaluateRealtimeRoomSession - memory contamination (fail-closed)", () => {
  it("a clean session has no contamination", () => {
    const evaluation = evaluateRealtimeRoomSession(fixtureLog());
    expect(evaluation.memoryContamination.scopes).toBe(2);
    expect(evaluation.memoryContamination.violations).toHaveLength(0);
    expect(evaluation.memoryContamination.clean).toBe(true);
  });

  it("fails closed when one participant's scope id appears in another participant's event", () => {
    const log = fixtureLog();
    // p1 emits a data event that leaks p2's realtime scope id (sc2).
    log.push(evt(20, "data.sent", { fromParticipantId: "p1", topic: "leak", memoryScopeId: "sc2" }));
    const evaluation = evaluateRealtimeRoomSession(log);
    expect(evaluation.memoryContamination.clean).toBe(false);
    expect(evaluation.memoryContamination.violations).toHaveLength(1);
    expect(evaluation.memoryContamination.violations[0]).toMatchObject({
      ownerParticipantId: "p1",
      foreignScopeId: "sc2",
      foreignScopeOwner: "p2"
    });
  });
});

describe("7G evaluateRealtimeRoomSession - determinism", () => {
  it("is a pure function: identical logs produce byte-identical scores", () => {
    expect(JSON.stringify(evaluateRealtimeRoomSession(fixtureLog()))).toBe(
      JSON.stringify(evaluateRealtimeRoomSession(fixtureLog()))
    );
  });

  it("returns null rates for an empty log (no false penalties)", () => {
    const evaluation = evaluateRealtimeRoomSession([]);
    expect(evaluation.eventCount).toBe(0);
    expect(evaluation.speculationHitRate.hitRate).toBeNull();
    expect(evaluation.interruptionCorrectness.rate).toBeNull();
    expect(evaluation.turnTakingFairness.fairness).toBeNull();
    expect(evaluation.latency.meanEffectiveLatencyMs).toBeNull();
    expect(evaluation.backchannelHandling.rate).toBeNull();
    expect(evaluation.crashRecovery.rate).toBeNull();
    expect(evaluation.memoryContamination.clean).toBe(true);
  });
});
