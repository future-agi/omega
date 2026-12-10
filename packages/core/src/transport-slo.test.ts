/**
 * Tests for transport-slo.ts — the transport OBSERVABILITY layer.
 *
 * FALSIFIABLE controls (each asserts the value the claim is about; positive +
 * negative; never a tautology or a hardcoded literal echoed back):
 *
 *  - EXACT percentile: a known 20-sample RTT sequence yields a p95 the test
 *    INDEPENDENTLY re-derives by nearest-rank (ceil(0.95*20)=19th-smallest), and
 *    a DIFFERENT sequence yields a DIFFERENT p95 (not a constant).
 *  - A session breaching the RTT p95 SLO yields a `breached` verdict that NAMES
 *    `roundTripP95Ms`; the SAME thresholds against a healthy session `meets`
 *    (negative control).
 *  - A session breaching the frame-drop SLO yields `breached` naming
 *    `frameDropRate`; a clean session `meets`.
 *  - connectionSuccessRate is computed from attempts vs handshakes and a low
 *    rate breaches the floor (a perfect rate does not).
 *  - jitter is the mean absolute consecutive deviation, re-derived by hand;
 *    a single sample → null (not 0/NaN).
 *  - Empty log → all rates null, percentiles all null, no NaN ANYWHERE.
 *  - Determinism: scoring + evaluating the same log twice is deeply equal.
 *  - BROKEN-TRANSPORT proof: a deliberately-mishandling fake transport (drops
 *    every frame, never completes a handshake, logs huge RTTs) MUST produce a
 *    `breached` verdict — proving the metrics actually catch a broken transport.
 *
 * The metrics are a PURE function of the `TransportSessionEvent[]` log, so these
 * tests compose the REAL transport/governor types read-only and never open a
 * socket.
 */

import { describe, expect, it } from "vitest";
import {
  OMEGA_TRANSPORT_SLO_PROTOCOL,
  computeTransportMetrics,
  evaluateTransportSlo,
  percentiles,
  projectStatsToEvents,
} from "./transport-slo.js";
import type {
  TransportSessionEvent,
  TransportSloThresholds,
} from "./transport-slo.js";
import type { OmegaRealtimeTransportStats } from "./realtime-transport.js";
import type { LatencyDecisionKind } from "./realtime-latency-governor.js";

// ---------------------------------------------------------------------------
// Event-log builders (compose the REAL event union; never open a transport)
// ---------------------------------------------------------------------------

let ts = 0;
const t = (): number => ++ts;

function attempt(): TransportSessionEvent {
  return { type: "connection_attempt", kind: "websocket", timestampMs: t() };
}
function handshake(ms: number): TransportSessionEvent {
  return {
    type: "handshake_completed",
    kind: "websocket",
    handshakeLatencyMs: ms,
    timestampMs: t(),
  };
}
function failed(reason = "timeout"): TransportSessionEvent {
  return { type: "connection_failed", kind: "websocket", reason, timestampMs: t() };
}
function rtt(ms: number): TransportSessionEvent {
  return { type: "rtt_sample", roundTripMs: ms, timestampMs: t() };
}
function sent(sequence?: number): TransportSessionEvent {
  return sequence === undefined
    ? { type: "frame_sent", timestampMs: t() }
    : { type: "frame_sent", sequence, timestampMs: t() };
}
function dropped(reason = "stale"): TransportSessionEvent {
  return { type: "frame_dropped", reason, timestampMs: t() };
}
function reconnect(attemptN: number): TransportSessionEvent {
  return { type: "reconnect", kind: "websocket", attempt: attemptN, timestampMs: t() };
}
function backpressure(queueDepth: number): TransportSessionEvent {
  return { type: "backpressure", queueDepth, timestampMs: t() };
}
function latency(decision: LatencyDecisionKind): TransportSessionEvent {
  return { type: "latency_decision", decision, timestampMs: t() };
}

// ---------------------------------------------------------------------------
// EXACT percentile — independently re-derived by hand
// ---------------------------------------------------------------------------

describe("percentiles — exact, re-derivable by hand", () => {
  it("computes p50/p95/p99 by nearest-rank over a known 20-sample sequence", () => {
    // 20 samples: 10,20,...,200 (already ascending; order must not matter).
    const samples = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200];
    // Hand derivation (nearest-rank, 1-indexed, rank = ceil(p/100 * N), N=20):
    //   p50: ceil(0.50*20)=10 -> 10th-smallest = 100
    //   p95: ceil(0.95*20)=19 -> 19th-smallest = 190
    //   p99: ceil(0.99*20)=20 -> 20th-smallest = 200
    const b = percentiles(samples);
    expect(b.count).toBe(20);
    expect(b.p50).toBe(100);
    expect(b.p95).toBe(190);
    expect(b.p99).toBe(200);
  });

  it("does not depend on input order (sorts internally) and does not mutate input", () => {
    const shuffled = [200, 10, 130, 40, 90, 160, 20, 110, 50, 180, 70, 30, 150, 60, 190, 80, 120, 100, 170, 140];
    const snapshot = [...shuffled];
    const b = percentiles(shuffled);
    expect(b.p95).toBe(190); // same as the sorted derivation above
    expect(shuffled).toEqual(snapshot); // input untouched
  });

  it("yields a DIFFERENT p95 for a different sequence (not a constant)", () => {
    // 10 samples 1..10: ceil(0.95*10)=10 -> 10th-smallest = 10
    const a = percentiles([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(a.p95).toBe(10);
    // 10 samples 5..50 step 5: ceil(0.95*10)=10 -> 10th-smallest = 50
    const c = percentiles([5, 10, 15, 20, 25, 30, 35, 40, 45, 50]);
    expect(c.p95).toBe(50);
    expect(a.p95).not.toBe(c.p95);
  });

  it("empty samples → all null, no NaN", () => {
    const b = percentiles([]);
    expect(b.count).toBe(0);
    expect(b.p50).toBeNull();
    expect(b.p95).toBeNull();
    expect(b.p99).toBeNull();
  });

  it("single sample → that value at every percentile", () => {
    const b = percentiles([42]);
    expect(b.p50).toBe(42);
    expect(b.p95).toBe(42);
    expect(b.p99).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// Metrics over a known log
// ---------------------------------------------------------------------------

describe("computeTransportMetrics — counts, rates, jitter", () => {
  it("connectionSuccessRate = handshakes / attempts", () => {
    // 4 attempts, 3 handshakes, 1 failure.
    const events: TransportSessionEvent[] = [
      attempt(), handshake(50),
      attempt(), handshake(60),
      attempt(), handshake(70),
      attempt(), failed(),
    ];
    const m = computeTransportMetrics(events);
    expect(m.connectionAttempts).toBe(4);
    expect(m.handshakesCompleted).toBe(3);
    expect(m.connectionsFailed).toBe(1);
    expect(m.connectionSuccessRate).toBeCloseTo(0.75, 12);
  });

  it("frameDropRate = dropped / (sent + dropped)", () => {
    // 8 sent, 2 dropped -> 2/10 = 0.2
    const events: TransportSessionEvent[] = [
      ...Array.from({ length: 8 }, (_, i) => sent(i)),
      dropped(), dropped(),
    ];
    const m = computeTransportMetrics(events);
    expect(m.framesSent).toBe(8);
    expect(m.framesDropped).toBe(2);
    expect(m.frameDropRate).toBeCloseTo(0.2, 12);
  });

  it("jitter = mean |rtt[i]-rtt[i-1]| in arrival order (re-derived by hand)", () => {
    // RTTs 100, 110, 90, 130 -> diffs |10|,|−20|,|40| = 10,20,40 -> mean 70/3
    const events: TransportSessionEvent[] = [rtt(100), rtt(110), rtt(90), rtt(130)];
    const m = computeTransportMetrics(events);
    expect(m.jitterMs).toBeCloseTo((10 + 20 + 40) / 3, 12);
    // RTT percentile bundle present
    expect(m.roundTripMs.count).toBe(4);
  });

  it("jitter is null for a single RTT sample (undefined, not 0/NaN)", () => {
    const m = computeTransportMetrics([rtt(100)]);
    expect(m.jitterMs).toBeNull();
    expect(m.roundTripMs.count).toBe(1);
  });

  it("latencySloBreaches counts only governor BREACH decisions", () => {
    const events: TransportSessionEvent[] = [
      latency("PASS"), latency("DEGRADE"), latency("BREACH"), latency("BREACH"), latency("PASS"),
    ];
    const m = computeTransportMetrics(events);
    expect(m.latencySloBreaches).toBe(2);
  });

  it("counts reconnects and backpressure events", () => {
    const m = computeTransportMetrics([reconnect(1), reconnect(2), backpressure(10)]);
    expect(m.reconnectCount).toBe(2);
    expect(m.backpressureEvents).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Empty log — null/no-NaN
// ---------------------------------------------------------------------------

describe("empty log — well-formed, null rates, no NaN anywhere", () => {
  it("produces nulls where there is no basis, never NaN", () => {
    const m = computeTransportMetrics([]);
    expect(m.eventCount).toBe(0);
    expect(m.connectionSuccessRate).toBeNull();
    expect(m.frameDropRate).toBeNull();
    expect(m.jitterMs).toBeNull();
    expect(m.handshakeLatencyMs).toEqual({ count: 0, p50: null, p95: null, p99: null });
    expect(m.roundTripMs).toEqual({ count: 0, p50: null, p95: null, p99: null });

    // No NaN anywhere in the metrics object.
    const json = JSON.stringify(m, (_k, v) => (typeof v === "number" && Number.isNaN(v) ? "__NaN__" : v));
    expect(json).not.toContain("__NaN__");

    // An empty log against thresholds: nothing to breach -> meets.
    const verdict = evaluateTransportSlo(m, {
      minConnectionSuccessRate: 0.99,
      maxRoundTripP95Ms: 200,
      maxFrameDropRate: 0.01,
    });
    expect(verdict.kind).toBe("meets");
    expect(verdict.breaches).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// SLO verdict — breached naming the SLO + healthy negative control
// ---------------------------------------------------------------------------

const STRICT: TransportSloThresholds = {
  minConnectionSuccessRate: 0.99,
  maxHandshakeP95Ms: 500,
  maxRoundTripP95Ms: 200,
  maxRoundTripP99Ms: 350,
  maxJitterMs: 50,
  maxFrameDropRate: 0.01,
  maxReconnects: 1,
  maxBackpressureEvents: 2,
  maxLatencySloBreaches: 0,
};

function healthySession(): TransportSessionEvent[] {
  return [
    attempt(), handshake(120),
    // 10 tight RTTs around 90-110 -> p95 well under 200
    rtt(90), rtt(95), rtt(100), rtt(105), rtt(100), rtt(95), rtt(100), rtt(105), rtt(98), rtt(102),
    // 100 sent, 0 dropped
    ...Array.from({ length: 100 }, (_, i) => sent(i)),
    latency("PASS"), latency("PASS"),
  ];
}

describe("evaluateTransportSlo — RTT breach names the SLO; healthy meets", () => {
  it("a session breaching RTT p95 yields BREACHED naming roundTripP95Ms", () => {
    const events: TransportSessionEvent[] = [
      attempt(), handshake(120),
      // 20 RTT samples; the top tail is way over 200ms.
      ...[80, 85, 90, 95, 100, 105, 110, 115, 120, 125, 130, 135, 140, 145, 150, 155, 160, 165, 900, 950].map(rtt),
      ...Array.from({ length: 100 }, (_, i) => sent(i)),
    ];
    const m = computeTransportMetrics(events);
    // p95 over 20 samples = 19th-smallest. Sorted, 19th = 900 -> > 200.
    expect(m.roundTripMs.p95).toBe(900);

    const verdict = evaluateTransportSlo(m, STRICT);
    expect(verdict.kind).toBe("breached");
    const names = verdict.breaches.map((b) => b.slo);
    expect(names).toContain("roundTripP95Ms");
    const breach = verdict.breaches.find((b) => b.slo === "roundTripP95Ms");
    expect(breach?.observed).toBe(900);
    expect(breach?.threshold).toBe(200);
    expect(breach?.direction).toBe("above");
  });

  it("NEGATIVE CONTROL: a healthy session under the SAME thresholds MEETS", () => {
    const m = computeTransportMetrics(healthySession());
    const verdict = evaluateTransportSlo(m, STRICT);
    expect(verdict.kind).toBe("meets");
    expect(verdict.breaches).toEqual([]);
  });

  it("a session breaching the frame-drop SLO yields BREACHED naming frameDropRate", () => {
    const events: TransportSessionEvent[] = [
      attempt(), handshake(120),
      rtt(100), rtt(100),
      ...Array.from({ length: 90 }, (_, i) => sent(i)),
      ...Array.from({ length: 10 }, () => dropped()), // 10/100 = 0.10 > 0.01
    ];
    const m = computeTransportMetrics(events);
    expect(m.frameDropRate).toBeCloseTo(0.1, 12);
    const verdict = evaluateTransportSlo(m, STRICT);
    expect(verdict.kind).toBe("breached");
    expect(verdict.breaches.map((b) => b.slo)).toContain("frameDropRate");
  });

  it("low connection success rate breaches the floor (direction below)", () => {
    const events: TransportSessionEvent[] = [
      attempt(), handshake(100),
      attempt(), failed(),
      attempt(), failed(),
      attempt(), failed(),
    ];
    const m = computeTransportMetrics(events);
    expect(m.connectionSuccessRate).toBeCloseTo(0.25, 12);
    const verdict = evaluateTransportSlo(m, STRICT);
    expect(verdict.kind).toBe("breached"); // connectionSuccessRate is HARD
    const breach = verdict.breaches.find((b) => b.slo === "connectionSuccessRate");
    expect(breach?.direction).toBe("below");
    expect(breach?.observed).toBeCloseTo(0.25, 12);
  });

  it("SOFT-only breach (jitter + reconnects) yields DEGRADED, not BREACHED", () => {
    const events: TransportSessionEvent[] = [
      attempt(), handshake(120),
      // jitter: alternating 100/160 -> |60| each diff -> mean 60 > 50 ms,
      // while p95 = 160 stays UNDER the 200ms RTT SLO (so no HARD RTT breach).
      rtt(100), rtt(160), rtt(100), rtt(160),
      reconnect(1), reconnect(2), reconnect(3), // 3 > maxReconnects 1
      ...Array.from({ length: 100 }, (_, i) => sent(i)),
    ];
    const m = computeTransportMetrics(events);
    // Guard the fixture: RTT p95 must be within the HARD SLO so only SOFT breach.
    expect(m.roundTripMs.p95).toBe(160);
    expect(m.jitterMs).toBeCloseTo(60, 12);
    const verdict = evaluateTransportSlo(m, STRICT);
    // jitter and reconnects are SOFT; no HARD SLO breached here.
    expect(verdict.kind).toBe("degraded");
    const names = verdict.breaches.map((b) => b.slo);
    expect(names).toContain("jitterMs");
    expect(names).toContain("reconnects");
    expect(names).not.toContain("roundTripP95Ms");
  });

  it("an omitted threshold is NOT evaluated (RTT breach ignored when no RTT SLO set)", () => {
    const events: TransportSessionEvent[] = [
      attempt(), handshake(120),
      ...[900, 950, 980].map(rtt),
      ...Array.from({ length: 100 }, (_, i) => sent(i)),
    ];
    const m = computeTransportMetrics(events);
    // Only hold to connection success; RTT/drop omitted.
    const verdict = evaluateTransportSlo(m, { minConnectionSuccessRate: 0.99 });
    expect(verdict.kind).toBe("meets");
    expect(verdict.breaches).toEqual([]);
  });

  it("a null metric never breaches its objective (no evidence cannot fail)", () => {
    // No frames at all -> frameDropRate null -> drop SLO cannot breach.
    const m = computeTransportMetrics([attempt(), handshake(100), rtt(100), rtt(100)]);
    expect(m.frameDropRate).toBeNull();
    const verdict = evaluateTransportSlo(m, { maxFrameDropRate: 0.0 });
    expect(verdict.kind).toBe("meets");
  });
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("scoring + evaluating the same log twice is deeply equal", () => {
    const events = healthySession();
    const m1 = computeTransportMetrics(events);
    const m2 = computeTransportMetrics(events);
    expect(m1).toEqual(m2);
    const v1 = evaluateTransportSlo(m1, STRICT);
    const v2 = evaluateTransportSlo(m2, STRICT);
    expect(v1).toEqual(v2);
  });

  it("protocol stamp is the /vN constant", () => {
    const m = computeTransportMetrics([]);
    expect(m.protocol).toBe(OMEGA_TRANSPORT_SLO_PROTOCOL);
    expect(OMEGA_TRANSPORT_SLO_PROTOCOL).toBe("omega-transport-slo/v0");
    const v = evaluateTransportSlo(m, {});
    expect(v.protocol).toBe(OMEGA_TRANSPORT_SLO_PROTOCOL);
  });
});

// ---------------------------------------------------------------------------
// BROKEN-TRANSPORT proof — a deliberately mishandling fake MUST fail
// ---------------------------------------------------------------------------

/**
 * A FAULT-INJECTING fake transport: it does NOT move bytes. It produces the
 * event log a broken transport would surface — every handshake fails, every
 * frame it "sends" is actually dropped, and RTTs are pathological. If the metrics
 * layer were broken (e.g. always reported `meets`), THIS test would fail — that
 * is the falsification.
 */
function brokenTransportLog(): TransportSessionEvent[] {
  const out: TransportSessionEvent[] = [];
  // 5 attempts, 0 handshakes complete (1 succeeds late, 4 fail) -> success 0.2.
  out.push(attempt(), handshake(2000)); // a single very-slow handshake
  for (let i = 0; i < 4; i++) out.push(attempt(), failed("refused"));
  // pathological RTTs
  for (const r of [1200, 1500, 1800, 2100, 2400]) out.push(rtt(r));
  // every frame dropped
  for (let i = 0; i < 50; i++) out.push(dropped("overflow"));
  // thrashing reconnects + backpressure + glass-to-glass breaches
  out.push(reconnect(1), reconnect(2), reconnect(3), reconnect(4));
  out.push(backpressure(99), backpressure(120));
  out.push(latency("BREACH"), latency("BREACH"), latency("BREACH"));
  return out;
}

describe("broken transport — metrics catch it (falsification)", () => {
  it("a deliberately-mishandling fake yields BREACHED naming multiple HARD SLOs", () => {
    const m = computeTransportMetrics(brokenTransportLog());

    // Sanity: the broken numbers are what we injected.
    expect(m.connectionSuccessRate).toBeCloseTo(1 / 5, 12); // 1 handshake / 5 attempts
    expect(m.frameDropRate).toBe(1); // 50 dropped / (0 sent + 50 dropped) = 1.0
    expect(m.latencySloBreaches).toBe(3);
    expect(m.reconnectCount).toBe(4);

    const verdict = evaluateTransportSlo(m, STRICT);
    expect(verdict.kind).toBe("breached");

    const names = new Set(verdict.breaches.map((b) => b.slo));
    // HARD failures the operator must SEE:
    expect(names.has("connectionSuccessRate")).toBe(true);
    expect(names.has("frameDropRate")).toBe(true);
    expect(names.has("roundTripP95Ms")).toBe(true);
    expect(names.has("latencySloBreaches")).toBe(true);
  });

  it("CONTRAST: the same thresholds on a healthy session do NOT report breached", () => {
    // Proves the breached verdict above is caused by the broken log, not the thresholds.
    const healthy = evaluateTransportSlo(computeTransportMetrics(healthySession()), STRICT);
    expect(healthy.kind).toBe("meets");
  });
});

// ---------------------------------------------------------------------------
// projectStatsToEvents — read-only snapshot adapter
// ---------------------------------------------------------------------------

describe("projectStatsToEvents — snapshot adapter (read-only over transport stats)", () => {
  it("projects an RTT sample and derives drops from droppedFraction", () => {
    const stats: OmegaRealtimeTransportStats = {
      latencyMs: 150,
      jitterMs: 12,
      droppedFraction: 0.1,
      framesSent: 90,
      framesReceived: 10, // total 100 -> dropped = round(0.1*100) = 10
      kind: "websocket",
    };
    const events = projectStatsToEvents(stats, 1000);
    const m = computeTransportMetrics(events);
    expect(m.roundTripMs.p50).toBe(150);
    expect(m.framesSent).toBe(90);
    expect(m.framesDropped).toBe(10);
    expect(m.frameDropRate).toBeCloseTo(10 / 100, 12);
  });

  it("NaN droppedFraction clamps to 0 (no NaN propagation)", () => {
    const stats: OmegaRealtimeTransportStats = {
      latencyMs: 50,
      jitterMs: 0,
      droppedFraction: Number.NaN,
      framesSent: 5,
      framesReceived: 5,
      kind: "loopback",
    };
    const events = projectStatsToEvents(stats, 0);
    const m = computeTransportMetrics(events);
    expect(m.framesDropped).toBe(0);
    expect(m.frameDropRate).toBe(0); // 0 dropped / 5 offered
  });
});
