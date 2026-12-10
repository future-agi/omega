/**
 * Omega Transport SLO  (protocol: omega-transport-slo/v0)
 *
 * The OBSERVABILITY layer for the realtime media transport: production trust =
 * VISIBLE transport health. Given the append-only event log a transport session
 * surfaced — and NOTHING else — this module computes pure, deterministic health
 * metrics and a single SLO VERDICT that names exactly which objectives breached.
 *
 * It answers the operator's question "is this connection healthy?" the way
 * Terminal-Bench answers "did the agent pass?": a pure function over a recorded
 * event log, re-derivable by hand.
 *
 *   - connectionSuccessRate — succeeded handshakes / connection attempts.
 *   - handshakeLatencyMs     — p50/p95/p99 of completed-handshake durations.
 *   - roundTripMs            — p50/p95/p99 of measured RTT samples.
 *   - jitterMs               — mean absolute deviation of consecutive RTT samples.
 *   - frameDropRate          — frames dropped / frames offered (sent+dropped).
 *   - reconnectCount         — number of reconnect events.
 *   - backpressureEvents     — number of backpressure events.
 *
 * Then `evaluateTransportSlo(metrics, thresholds)` returns a verdict
 * (meets | degraded | breached) with the specific breached SLO objectives named.
 *
 * COMPOSITION — READ-ONLY
 * -----------------------
 * This module COMPOSES the real transport organs; it does NOT reimplement them.
 * It imports, read-only:
 *   - `OmegaRealtimeTransportKind` / `OmegaRealtimeTransportStats` from
 *     `realtime-transport.ts` — the kind/stat shapes a live transport reports.
 *   - `LatencyDecisionKind` from `realtime-latency-governor.ts` — the governor's
 *     per-turn verdict, optionally carried inside a `latency_decision` event so
 *     a transport health roll-up can fold in glass-to-glass SLO breaches.
 * It never opens a socket, negotiates a session, or moves a byte. The transport
 * EMITS the events; this module READS them.
 *
 * DETERMINISTIC — pure function of the event array; no clock, no I/O, no model,
 * no randomness. Two identical logs always produce an identical metrics object
 * and an identical verdict.
 *
 * DEFAULT-OFF — exports only pure functions; nothing constructs or runs
 * automatically. A caller opts in by passing a recorded log to
 * `computeTransportMetrics` / `evaluateTransportSlo`.
 *
 * HONEST RESIDUAL — this layer scores a log that a REAL transport must produce.
 * Proving the numbers against live infra (Asterisk/FreeSWITCH for SIP/PSTN, a
 * browser + SFU for WebRTC, a soak at scale) is out of scope here and lives with
 * the byte-mover seams in `realtime-transport.ts` / `realtime-webrtc-transport.ts`.
 */

import type {
  OmegaRealtimeTransportKind,
  OmegaRealtimeTransportStats,
} from "./realtime-transport.js";
import type { LatencyDecisionKind } from "./realtime-latency-governor.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN protocol constant — bump on breaking metrics/verdict-shape changes. */
export const OMEGA_TRANSPORT_SLO_PROTOCOL = "omega-transport-slo/v0" as const;

// ---------------------------------------------------------------------------
// Transport session event log
// ---------------------------------------------------------------------------

/**
 * One entry in a transport SESSION event log.
 *
 * This is the append-only stream a transport connector surfaces over its
 * lifetime: connection attempts and their outcome, handshake completions with
 * their duration, measured round-trip samples, frame send/drop accounting,
 * reconnects, backpressure, and (optionally) the latency governor's per-turn
 * verdict folded in for a single health roll-up.
 *
 * Every event carries a `timestampMs` (ms since epoch) for provenance and a
 * deterministic, stable ordering hint — the metrics never DEPEND on wall-clock
 * order beyond the order events appear in the array (jitter is computed over RTT
 * samples in array order, matching arrival order).
 */
export type TransportSessionEvent =
  /** A connection attempt began (the denominator of connectionSuccessRate). */
  | {
      readonly type: "connection_attempt";
      readonly kind: OmegaRealtimeTransportKind;
      readonly timestampMs: number;
    }
  /**
   * A handshake completed successfully (the numerator of connectionSuccessRate).
   * `handshakeLatencyMs` is the measured duration from attempt to ready.
   */
  | {
      readonly type: "handshake_completed";
      readonly kind: OmegaRealtimeTransportKind;
      readonly handshakeLatencyMs: number;
      readonly timestampMs: number;
    }
  /** A connection attempt failed to reach a ready handshake. */
  | {
      readonly type: "connection_failed";
      readonly kind: OmegaRealtimeTransportKind;
      readonly reason: string;
      readonly timestampMs: number;
    }
  /** A measured round-trip sample (ping/ack or media echo), in ms. */
  | {
      readonly type: "rtt_sample";
      readonly roundTripMs: number;
      readonly timestampMs: number;
    }
  /** A frame was successfully sent to the remote end. */
  | {
      readonly type: "frame_sent";
      readonly sequence?: number;
      readonly timestampMs: number;
    }
  /** A frame was dropped (stale / out-of-order / overflow) before delivery. */
  | {
      readonly type: "frame_dropped";
      readonly reason: string;
      readonly sequence?: number;
      readonly timestampMs: number;
    }
  /** The transport re-established its underlying channel after a drop. */
  | {
      readonly type: "reconnect";
      readonly kind: OmegaRealtimeTransportKind;
      readonly attempt: number;
      readonly timestampMs: number;
    }
  /** The outbound queue grew beyond its soft limit (sender outpacing transport). */
  | {
      readonly type: "backpressure";
      readonly queueDepth: number;
      readonly timestampMs: number;
    }
  /**
   * A latency-governor verdict for one turn, folded in so a transport health
   * roll-up can also surface glass-to-glass SLO breaches. Composed read-only.
   */
  | {
      readonly type: "latency_decision";
      readonly decision: LatencyDecisionKind;
      readonly timestampMs: number;
    };

// ---------------------------------------------------------------------------
// Percentile bundle
// ---------------------------------------------------------------------------

/**
 * A p50/p95/p99 bundle over a set of samples.
 *
 * Every field is `null` when there were no samples to compute it from — there is
 * NO basis to score an empty set, and `null` is honest where `0` or `NaN` would
 * be a lie. (`count` is always present and is `0` for an empty set.)
 */
export interface PercentileBundle {
  /** Number of samples the bundle was computed from. */
  readonly count: number;
  /** 50th percentile (median), or `null` when `count === 0`. */
  readonly p50: number | null;
  /** 95th percentile, or `null` when `count === 0`. */
  readonly p95: number | null;
  /** 99th percentile, or `null` when `count === 0`. */
  readonly p99: number | null;
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

/**
 * The full transport health metrics for one recorded session.
 *
 * Pure function of the event log — deterministic and side-effect-free. Rates are
 * `null` (not `0` and never `NaN`) when their denominator is zero, so an empty or
 * silent log is well-formed and never misleadingly "0% healthy".
 */
export interface TransportMetrics {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_TRANSPORT_SLO_PROTOCOL;

  /** Total number of events scored (for provenance). */
  readonly eventCount: number;

  /** Number of `connection_attempt` events. */
  readonly connectionAttempts: number;
  /** Number of `handshake_completed` events. */
  readonly handshakesCompleted: number;
  /** Number of `connection_failed` events. */
  readonly connectionsFailed: number;
  /**
   * Successful handshakes / connection attempts, in [0,1].
   * `null` when there were no attempts (no basis to score).
   */
  readonly connectionSuccessRate: number | null;

  /** p50/p95/p99 of completed-handshake durations (ms). */
  readonly handshakeLatencyMs: PercentileBundle;

  /** p50/p95/p99 of measured round-trip samples (ms). */
  readonly roundTripMs: PercentileBundle;

  /**
   * Jitter (ms): the mean absolute difference between consecutive RTT samples
   * (mean |rtt[i] - rtt[i-1]|), in array (arrival) order. `null` when fewer than
   * two RTT samples exist (jitter is undefined for a single point).
   */
  readonly jitterMs: number | null;

  /** Number of `frame_sent` events. */
  readonly framesSent: number;
  /** Number of `frame_dropped` events. */
  readonly framesDropped: number;
  /**
   * Frames dropped / frames offered (sent + dropped), in [0,1].
   * `null` when no frames were offered at all (no basis to score).
   */
  readonly frameDropRate: number | null;

  /** Number of `reconnect` events. */
  readonly reconnectCount: number;
  /** Number of `backpressure` events. */
  readonly backpressureEvents: number;

  /**
   * Number of governor `latency_decision` events with kind "BREACH" — the
   * glass-to-glass SLO-breach roll-up. (DEGRADE/PASS are not counted here.)
   */
  readonly latencySloBreaches: number;
}

// ---------------------------------------------------------------------------
// computeTransportMetrics — the pure metrics pass
// ---------------------------------------------------------------------------

/**
 * Compute transport health metrics from a recorded session event log.
 *
 * Pure + deterministic: identical input → deeply-equal output. Composes the
 * transport/governor types read-only; never re-runs a transport.
 *
 * @param events  The append-only transport session event log.
 */
export function computeTransportMetrics(
  events: readonly TransportSessionEvent[]
): TransportMetrics {
  let connectionAttempts = 0;
  let handshakesCompleted = 0;
  let connectionsFailed = 0;
  let framesSent = 0;
  let framesDropped = 0;
  let reconnectCount = 0;
  let backpressureEvents = 0;
  let latencySloBreaches = 0;

  const handshakeSamples: number[] = [];
  const rttSamples: number[] = [];

  for (const event of events) {
    switch (event.type) {
      case "connection_attempt":
        connectionAttempts++;
        break;
      case "handshake_completed":
        handshakesCompleted++;
        handshakeSamples.push(event.handshakeLatencyMs);
        break;
      case "connection_failed":
        connectionsFailed++;
        break;
      case "rtt_sample":
        rttSamples.push(event.roundTripMs);
        break;
      case "frame_sent":
        framesSent++;
        break;
      case "frame_dropped":
        framesDropped++;
        break;
      case "reconnect":
        reconnectCount++;
        break;
      case "backpressure":
        backpressureEvents++;
        break;
      case "latency_decision":
        if (event.decision === "BREACH") {
          latencySloBreaches++;
        }
        break;
      default: {
        // Exhaustiveness: every event type above is handled.
        const _never: never = event;
        void _never;
        break;
      }
    }
  }

  const framesOffered = framesSent + framesDropped;

  return {
    protocol: OMEGA_TRANSPORT_SLO_PROTOCOL,
    eventCount: events.length,
    connectionAttempts,
    handshakesCompleted,
    connectionsFailed,
    connectionSuccessRate:
      connectionAttempts > 0 ? handshakesCompleted / connectionAttempts : null,
    handshakeLatencyMs: percentiles(handshakeSamples),
    roundTripMs: percentiles(rttSamples),
    jitterMs: meanAbsoluteDeviation(rttSamples),
    framesSent,
    framesDropped,
    frameDropRate: framesOffered > 0 ? framesDropped / framesOffered : null,
    reconnectCount,
    backpressureEvents,
    latencySloBreaches,
  };
}

// ---------------------------------------------------------------------------
// Percentile + jitter helpers (deterministic, no NaN)
// ---------------------------------------------------------------------------

/**
 * Compute a p50/p95/p99 bundle over `samples`.
 *
 * Uses the "nearest-rank" percentile on the SORTED ascending samples:
 *   rank = ceil(p/100 * N), 1-indexed (clamped to [1, N]); value = sorted[rank-1].
 *
 * This is exact and re-derivable by hand (see the test): for N=20 and p=95,
 * rank = ceil(0.95*20) = 19, so p95 = the 19th-smallest sample. The bundle is
 * all-`null` for an empty input — never NaN. Does not mutate the input.
 */
export function percentiles(samples: readonly number[]): PercentileBundle {
  const n = samples.length;
  if (n === 0) {
    return { count: 0, p50: null, p95: null, p99: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: n,
    p50: nearestRank(sorted, 50),
    p95: nearestRank(sorted, 95),
    p99: nearestRank(sorted, 99),
  };
}

/**
 * Nearest-rank percentile over an ascending-sorted, non-empty array.
 * rank = ceil(p/100 * N), clamped to [1, N]; returns sorted[rank-1].
 */
function nearestRank(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  // n >= 1 guaranteed by the caller.
  const rank = Math.ceil((p / 100) * n);
  const clamped = rank < 1 ? 1 : rank > n ? n : rank;
  // clamped is in [1, n] so index in [0, n-1]; noUncheckedIndexedAccess guard:
  const value = sorted[clamped - 1];
  // Unreachable given the clamp, but satisfies noUncheckedIndexedAccess.
  return value ?? sorted[0]!;
}

/**
 * Mean absolute deviation between CONSECUTIVE samples (in array order) — the
 * jitter metric. `null` for fewer than two samples (jitter is undefined for a
 * single point). Never NaN.
 */
function meanAbsoluteDeviation(samples: readonly number[]): number | null {
  const n = samples.length;
  if (n < 2) {
    return null;
  }
  let sum = 0;
  for (let i = 1; i < n; i++) {
    const cur = samples[i]!;
    const prev = samples[i - 1]!;
    sum += Math.abs(cur - prev);
  }
  return sum / (n - 1);
}

// ---------------------------------------------------------------------------
// SLO thresholds + verdict
// ---------------------------------------------------------------------------

/**
 * The SLO objectives a transport session is held to.
 *
 * Every field is OPTIONAL — an omitted objective is simply not evaluated (so a
 * caller can hold a transport to RTT-only, or drop-rate-only). A metric whose
 * value is `null` (no basis to score) NEVER breaches its objective: you cannot
 * fail an objective you produced no evidence for (fail-closed on the verdict
 * side requires evidence; absence of evidence is `meets` for that objective).
 *
 * Each objective declares the WORST acceptable value:
 *  - rate floors (min*): a value strictly BELOW the floor breaches.
 *  - latency/jitter/count ceilings (max*): a value strictly ABOVE the ceiling
 *    breaches.
 */
export interface TransportSloThresholds {
  /** Minimum acceptable connectionSuccessRate (e.g. 0.99). */
  readonly minConnectionSuccessRate?: number;
  /** Maximum acceptable handshake p95 latency (ms). */
  readonly maxHandshakeP95Ms?: number;
  /** Maximum acceptable round-trip p95 (ms). */
  readonly maxRoundTripP95Ms?: number;
  /** Maximum acceptable round-trip p99 (ms). */
  readonly maxRoundTripP99Ms?: number;
  /** Maximum acceptable jitter (ms). */
  readonly maxJitterMs?: number;
  /** Maximum acceptable frame-drop rate (e.g. 0.01 = 1%). */
  readonly maxFrameDropRate?: number;
  /** Maximum acceptable reconnect count over the session. */
  readonly maxReconnects?: number;
  /** Maximum acceptable backpressure-event count over the session. */
  readonly maxBackpressureEvents?: number;
  /** Maximum acceptable governor latency-SLO breach count. */
  readonly maxLatencySloBreaches?: number;
}

/** The overall transport SLO verdict. */
export type TransportSloVerdictKind = "meets" | "degraded" | "breached";

/**
 * A single breached objective: which SLO, the observed value, the threshold it
 * crossed, and the direction. Re-derivable from the metrics + thresholds.
 */
export interface TransportSloBreach {
  /** Stable identifier of the breached objective. */
  readonly slo: TransportSloName;
  /** Human-readable label of the objective. */
  readonly label: string;
  /** The observed metric value that crossed the threshold. */
  readonly observed: number;
  /** The threshold value that was crossed. */
  readonly threshold: number;
  /**
   * `below` — observed fell below a floor (e.g. success rate).
   * `above` — observed rose above a ceiling (e.g. RTT, drop rate, counts).
   */
  readonly direction: "below" | "above";
}

/** Stable identifiers for every SLO objective (kept in sync with thresholds). */
export type TransportSloName =
  | "connectionSuccessRate"
  | "handshakeP95Ms"
  | "roundTripP95Ms"
  | "roundTripP99Ms"
  | "jitterMs"
  | "frameDropRate"
  | "reconnects"
  | "backpressureEvents"
  | "latencySloBreaches";

/**
 * The verdict returned by `evaluateTransportSlo`.
 *
 *  - meets    — every evaluated objective is within bounds; `breaches` is empty.
 *  - degraded — at least one SOFT objective breached but no HARD objective did.
 *  - breached — at least one HARD objective breached.
 *
 * The verdict NAMES every breached objective in `breaches` so an operator can
 * SEE exactly what failed (production trust = visible health).
 */
export interface TransportSloVerdict {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_TRANSPORT_SLO_PROTOCOL;
  /** Overall verdict. */
  readonly kind: TransportSloVerdictKind;
  /** Every breached objective, in a deterministic (declaration) order. */
  readonly breaches: readonly TransportSloBreach[];
  /** The metrics that were evaluated (echoed for a self-contained record). */
  readonly metrics: TransportMetrics;
  /** The thresholds that were evaluated against. */
  readonly thresholds: TransportSloThresholds;
}

/**
 * Which SLOs are HARD (a breach → `breached`) vs SOFT (a breach → `degraded`
 * unless a HARD also breached).
 *
 * Connectivity, tail RTT, drop rate, and glass-to-glass breaches are HARD: they
 * directly break the conversation. Handshake p95, jitter, reconnect count, and
 * backpressure are SOFT degradations: the call still works but health is slipping.
 */
const HARD_SLOS: ReadonlySet<TransportSloName> = new Set<TransportSloName>([
  "connectionSuccessRate",
  "roundTripP95Ms",
  "roundTripP99Ms",
  "frameDropRate",
  "latencySloBreaches",
]);

/**
 * Evaluate transport metrics against SLO thresholds and return a verdict that
 * names every breached objective.
 *
 * Pure + deterministic. A `null` metric (no basis to score) never breaches —
 * absence of evidence cannot fail an objective. Breaches are reported in a
 * stable declaration order so two identical inputs produce a deeply-equal verdict.
 *
 * @param metrics     The computed transport metrics.
 * @param thresholds  The SLO objectives to hold the session to. Omitted fields
 *                    are not evaluated.
 */
export function evaluateTransportSlo(
  metrics: TransportMetrics,
  thresholds: TransportSloThresholds
): TransportSloVerdict {
  const breaches: TransportSloBreach[] = [];

  // --- Floor objective: connection success rate ------------------------
  if (
    thresholds.minConnectionSuccessRate !== undefined &&
    metrics.connectionSuccessRate !== null &&
    metrics.connectionSuccessRate < thresholds.minConnectionSuccessRate
  ) {
    breaches.push({
      slo: "connectionSuccessRate",
      label: "connection success rate",
      observed: metrics.connectionSuccessRate,
      threshold: thresholds.minConnectionSuccessRate,
      direction: "below",
    });
  }

  // --- Ceiling objectives ----------------------------------------------
  pushCeilingBreach(
    breaches,
    "handshakeP95Ms",
    "handshake p95 latency (ms)",
    metrics.handshakeLatencyMs.p95,
    thresholds.maxHandshakeP95Ms
  );
  pushCeilingBreach(
    breaches,
    "roundTripP95Ms",
    "round-trip p95 (ms)",
    metrics.roundTripMs.p95,
    thresholds.maxRoundTripP95Ms
  );
  pushCeilingBreach(
    breaches,
    "roundTripP99Ms",
    "round-trip p99 (ms)",
    metrics.roundTripMs.p99,
    thresholds.maxRoundTripP99Ms
  );
  pushCeilingBreach(
    breaches,
    "jitterMs",
    "jitter (ms)",
    metrics.jitterMs,
    thresholds.maxJitterMs
  );
  pushCeilingBreach(
    breaches,
    "frameDropRate",
    "frame drop rate",
    metrics.frameDropRate,
    thresholds.maxFrameDropRate
  );
  pushCeilingBreach(
    breaches,
    "reconnects",
    "reconnect count",
    metrics.reconnectCount,
    thresholds.maxReconnects
  );
  pushCeilingBreach(
    breaches,
    "backpressureEvents",
    "backpressure event count",
    metrics.backpressureEvents,
    thresholds.maxBackpressureEvents
  );
  pushCeilingBreach(
    breaches,
    "latencySloBreaches",
    "glass-to-glass SLO breaches",
    metrics.latencySloBreaches,
    thresholds.maxLatencySloBreaches
  );

  // --- Verdict: HARD breach → breached; SOFT-only → degraded; none → meets
  let kind: TransportSloVerdictKind = "meets";
  if (breaches.length > 0) {
    const anyHard = breaches.some((b) => HARD_SLOS.has(b.slo));
    kind = anyHard ? "breached" : "degraded";
  }

  return {
    protocol: OMEGA_TRANSPORT_SLO_PROTOCOL,
    kind,
    breaches,
    metrics,
    thresholds,
  };
}

/**
 * Append a ceiling breach if `observed` is defined (not null) and strictly
 * exceeds `threshold`. A `null` observed never breaches (no evidence); an
 * `undefined` threshold means the objective is not evaluated.
 */
function pushCeilingBreach(
  breaches: TransportSloBreach[],
  slo: TransportSloName,
  label: string,
  observed: number | null,
  threshold: number | undefined
): void {
  if (threshold === undefined || observed === null) {
    return;
  }
  if (observed > threshold) {
    breaches.push({ slo, label, observed, threshold, direction: "above" });
  }
}

// ---------------------------------------------------------------------------
// Optional convenience: fold a live transport stats snapshot into the log
// ---------------------------------------------------------------------------

/**
 * Project a live `OmegaRealtimeTransportStats` snapshot into the session events
 * it implies, so a caller holding ONLY a periodic stats poll (not a fine-grained
 * log) can still feed the metrics pass.
 *
 * This is a READ-ONLY adapter over the transport's own stat shape — it invents
 * nothing the snapshot does not state:
 *   - one `rtt_sample` for `latencyMs` (the measured round trip),
 *   - `frame_sent` for `framesSent` frames delivered (one event each, capped),
 *   - `frame_dropped` derived from `droppedFraction * (framesSent+framesReceived)`
 *     rounded to the nearest whole frame.
 *
 * It is a convenience for snapshot-only callers; the fine-grained event log is
 * the authoritative input. Deterministic. `jitterMs` from the snapshot cannot be
 * reconstructed into consecutive samples and is therefore NOT projected (the
 * metrics layer derives jitter from real consecutive RTT samples only).
 *
 * @param stats        A transport stats snapshot.
 * @param timestampMs  The timestamp to stamp the synthesized events with.
 */
export function projectStatsToEvents(
  stats: OmegaRealtimeTransportStats,
  timestampMs: number
): TransportSessionEvent[] {
  const out: TransportSessionEvent[] = [];

  out.push({ type: "rtt_sample", roundTripMs: stats.latencyMs, timestampMs });

  const totalFrames = stats.framesSent + stats.framesReceived;
  const dropped = Math.round(
    clampFraction(stats.droppedFraction) * totalFrames
  );
  // Frames that made it = sent (the snapshot's own sent count).
  for (let i = 0; i < stats.framesSent; i++) {
    out.push({ type: "frame_sent", sequence: i, timestampMs });
  }
  for (let i = 0; i < dropped; i++) {
    out.push({ type: "frame_dropped", reason: "snapshot", timestampMs });
  }

  return out;
}

/** Clamp a fraction into [0,1]; NaN → 0 (no NaN propagation). */
function clampFraction(x: number): number {
  if (Number.isNaN(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}
