import { createHash } from "node:crypto";
import type { OmegaSelfLearningLoopReceipt } from "./self-learning-loop.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-lifelong-retention/v0` — lifelong retention scalar for the self-learning loop.
 *
 * The immediate anti-forgetting gates (adaptation-promotion-gate + replay-gate) each guard
 * against forgetting within a single loop cycle.  They answer: "did this promotion regress
 * anything it already held-out-tested?"  What they CANNOT answer is the longitudinal question:
 * "across the FULL history of promotions, does the agent accumulate skills without losing
 * earlier ones?"
 *
 * This module answers that question.  Given an ORDERED STREAM of loop receipts (cycles in
 * chronological order) it produces three measurements:
 *
 *   1. **retentionScore** (0..1) — fraction of competencies that were once learned and are
 *      STILL present at the last cycle they were observed.  1.0 = no forgetting; 0.0 = every
 *      earlier competency regressed.
 *
 *   2. **forgettingCount** — the number of (capability, learned-at-cycle) pairs where a
 *      competency was promoted at cycle C but later observed as a regression (passed → failed)
 *      in a subsequent cycle's replay-gate evidence.
 *
 *   3. **risingCurve** — an ordered list of per-cycle snapshots recording the CUMULATIVE
 *      number of retained competencies at each cycle.  A monotonically non-decreasing curve
 *      is the "rising curve" proof that the agent learns new skills WITHOUT catastrophic
 *      forgetting.
 *
 * **Competency source (pure, no model calls):**
 * A competency is "learned at cycle C" when a receipt has `outcome === "promoted"` and the
 * receipt records at least one `readiness.readyCapabilities` entry.  Each capability name
 * from that set counts as one learned competency anchored to cycle C.
 *
 * **Retention evidence (per-cycle replay gate):**
 * When a receipt carries a `replayGate`, that gate's `regressedCapabilities` list is evidence
 * that an earlier competency REGRESSED in this cycle.  Any capability that was previously
 * promoted and appears in `regressedCapabilities` of a later cycle's receipt is marked as
 * "forgotten" for that cycle.
 *
 * A competency that has never appeared in any later cycle's `regressedCapabilities` is counted
 * as retained.  When no later replay-gate evidence exists for an earlier competency, the
 * conservative default is "retained" (benefit-of-the-doubt, not assumed lost).
 *
 * **Deterministic:** pure function of the receipt stream; no I/O, no randomness.
 */

export const OMEGA_LIFELONG_RETENTION_PROTOCOL = "omega-lifelong-retention/v0" as const;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * A per-cycle snapshot for the rising curve.
 * `cycleIndex` is the zero-based position of the cycle in the ordered input stream.
 * `cumulativeRetained` is the count of ALL competencies that have been learned up to and
 * including this cycle and are currently STILL retained (not yet regressed).
 */
export interface OmegaRetentionCycleSnapshot {
  /** Zero-based position of this cycle in the ordered receipt stream. */
  readonly cycleIndex: number;
  /** The loop id of the receipt at this cycle position. */
  readonly loopId: string;
  /** ISO timestamp of the receipt. */
  readonly at: string;
  /**
   * Competencies newly LEARNED (promoted) in this cycle.  Empty for non-promotion cycles.
   */
  readonly newCompetencies: readonly string[];
  /**
   * Competencies that REGRESSED in this cycle (were promoted earlier, appear in replay-gate
   * `regressedCapabilities` this cycle).
   */
  readonly regressedThisCycle: readonly string[];
  /**
   * The cumulative number of competencies that have been promoted at or before this cycle and
   * are still retained (not yet regressed).  This is the y-value of the rising curve.
   */
  readonly cumulativeRetained: number;
}

/**
 * A competency tracking record — internal state used to detect forgetting events.
 */
export interface OmegaTrackedCompetency {
  /** The capability name. */
  readonly capability: string;
  /** The cycle index at which this competency was first promoted. */
  readonly learnedAtCycle: number;
  /** The loop id that first promoted this competency. */
  readonly learnedAtLoopId: string;
  /** Whether this competency is currently retained (not yet regressed). */
  readonly retained: boolean;
  /**
   * The cycle index at which this competency was first regressed (undefined = still retained).
   */
  readonly regressedAtCycle?: number;
}

export interface OmegaLifelongRetentionReport {
  readonly protocol: typeof OMEGA_LIFELONG_RETENTION_PROTOCOL;
  readonly reportId: string;
  readonly fingerprint: string;
  /** Total number of cycles (receipts) in the input stream. */
  readonly totalCycles: number;
  /** Total number of distinct competencies that were ever promoted. */
  readonly totalLearnedCompetencies: number;
  /**
   * Number of competencies that were promoted and later appeared as a regression in a
   * subsequent cycle's replay gate.
   */
  readonly forgettingCount: number;
  /**
   * Fraction of learned competencies that remain retained at the end of the stream.
   * 0..1 (0.0 = all forgotten, 1.0 = none forgotten).
   * Returns 1.0 (maximum retention) when no competencies were ever promoted — vacuously true.
   */
  readonly retentionScore: number;
  /**
   * Ordered per-cycle snapshots forming the rising curve.  Length === `totalCycles`.
   * The `cumulativeRetained` values form the y-axis of the curve; the cycle indices form the
   * x-axis.  A monotonically non-decreasing sequence proves learning-without-catastrophic-forgetting.
   */
  readonly risingCurve: readonly OmegaRetentionCycleSnapshot[];
  /**
   * Whether the rising curve is monotonically non-decreasing (the proof that the agent
   * accumulates skills without catastrophic forgetting across this stream).
   */
  readonly isRisingCurveMonotonic: boolean;
  /**
   * Per-competency tracking state at the end of the stream (all competencies ever learned).
   * Ordered by learnedAtCycle ascending, then capability name alphabetically.
   */
  readonly competencies: readonly OmegaTrackedCompetency[];
  /** Human-readable summary of the retention assessment. */
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface ComputeLifelongRetentionInput {
  /**
   * Ordered stream of loop receipts (chronological order — earliest cycle first).
   * The function treats the array index as the cycle number.
   */
  readonly receipts: readonly OmegaSelfLearningLoopReceipt[];
  /**
   * Optional report id; derived from fingerprint if not supplied.
   */
  readonly reportId?: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Guard
// ---------------------------------------------------------------------------

/**
 * Guard: returns true when a receipt is safe to include in a retention stream.
 * Rejects obviously malformed receipts (missing protocol, loopId, at, outcome).
 */
export function isValidRetentionReceipt(value: unknown): value is OmegaSelfLearningLoopReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r["protocol"] === "string" &&
    typeof r["loopId"] === "string" &&
    typeof r["at"] === "string" &&
    typeof r["outcome"] === "string"
  );
}

// ---------------------------------------------------------------------------
// Core computation
// ---------------------------------------------------------------------------

/**
 * Compute the lifelong retention scalar over an ordered stream of loop receipts.
 *
 * Pure + deterministic: a function of `receipts` only.  No model calls, no I/O.
 */
export function computeLifelongRetention(
  input: ComputeLifelongRetentionInput
): OmegaLifelongRetentionReport {
  const receipts = input.receipts;

  // ----- Pass 1: build the risingCurve with per-cycle bookkeeping -----
  //
  // We maintain two mutable sets (by capability name — competencies are per-capability, not
  // per-loopId, because a second promotion of the same capability re-affirms not duplicates):
  //
  //   retained: Set<capability> — competencies currently retained
  //   forgottenCount: number    — running total of forgetting events
  //   trackedMap: Map<capability, OmegaTrackedCompetency>
  //
  // Order matters: within a cycle, we apply NEW promotions first, then regressions.
  // This means a cycle that both promotes a new skill AND detects a prior skill's regression
  // correctly accounts for both events.

  const trackedMap = new Map<string, OmegaTrackedCompetency>();
  let forgettingCount = 0;
  const risingCurve: OmegaRetentionCycleSnapshot[] = [];

  for (let i = 0; i < receipts.length; i++) {
    const receipt = receipts[i];
    // Guard: skip undefined entries from noUncheckedIndexedAccess
    if (receipt === undefined) {
      continue;
    }

    // --- New competencies promoted this cycle ---
    const newCompetencies: string[] = [];
    if (receipt.outcome === "promoted") {
      const caps = receipt.readiness.readyCapabilities;
      for (const cap of caps) {
        if (!trackedMap.has(cap)) {
          // First time this capability is promoted: register it.
          trackedMap.set(cap, {
            capability: cap,
            learnedAtCycle: i,
            learnedAtLoopId: receipt.loopId,
            retained: true
          });
          newCompetencies.push(cap);
        }
        // If already tracked: re-promotion doesn't change retention state — it remains retained.
      }
    }

    // --- Regressions detected by the replay gate in this cycle ---
    const regressedThisCycle: string[] = [];
    if (receipt.replayGate !== undefined) {
      const gate = receipt.replayGate;
      for (const cap of gate.regressedCapabilities) {
        const existing = trackedMap.get(cap);
        if (existing !== undefined && existing.retained) {
          // This capability was promoted earlier and is now detected as regressed.
          trackedMap.set(cap, {
            ...existing,
            retained: false,
            regressedAtCycle: i
          });
          forgettingCount += 1;
          regressedThisCycle.push(cap);
        }
        // If not previously tracked: an unknown capability regressed — no forgetting credit to
        // deduct (we only count forgetting of competencies we KNOW were promoted).
      }
    }

    // Snapshot: cumulative retained = number of tracked competencies currently marked retained.
    let cumulativeRetained = 0;
    for (const tc of trackedMap.values()) {
      if (tc.retained) {
        cumulativeRetained += 1;
      }
    }

    risingCurve.push({
      cycleIndex: i,
      loopId: receipt.loopId,
      at: receipt.at,
      newCompetencies: [...newCompetencies].sort(),
      regressedThisCycle: [...regressedThisCycle].sort(),
      cumulativeRetained
    });
  }

  // ----- Summary metrics -----
  const totalCycles = receipts.length;
  const totalLearned = trackedMap.size;
  let retainedCount = 0;
  for (const tc of trackedMap.values()) {
    if (tc.retained) {
      retainedCount += 1;
    }
  }

  // retentionScore: fraction retained.  Vacuous 1.0 when nothing was ever learned.
  const retentionScore = totalLearned === 0 ? 1.0 : retainedCount / totalLearned;

  // Rising-curve monotonicity check.
  let isRisingCurveMonotonic = true;
  for (let j = 1; j < risingCurve.length; j++) {
    const prev = risingCurve[j - 1];
    const curr = risingCurve[j];
    if (prev !== undefined && curr !== undefined && curr.cumulativeRetained < prev.cumulativeRetained) {
      isRisingCurveMonotonic = false;
      break;
    }
  }

  // Build the final competency list (sorted by learnedAtCycle, then capability name).
  const competencies: OmegaTrackedCompetency[] = [...trackedMap.values()].sort((a, b) => {
    if (a.learnedAtCycle !== b.learnedAtCycle) {
      return a.learnedAtCycle - b.learnedAtCycle;
    }
    return a.capability.localeCompare(b.capability);
  });

  const summary = buildSummary({ totalCycles, totalLearned, retainedCount, forgettingCount, retentionScore, isRisingCurveMonotonic });

  const fingerprintInput: JsonValue = {
    protocol: OMEGA_LIFELONG_RETENTION_PROTOCOL,
    totalCycles,
    totalLearnedCompetencies: totalLearned,
    forgettingCount,
    retentionScore,
    isRisingCurveMonotonic
  };
  const fingerprint = stableFingerprint(fingerprintInput);
  const reportId = input.reportId ?? `lifelong-retention-${fingerprint.slice(0, 16)}`;

  return cleanObject<OmegaLifelongRetentionReport>({
    protocol: OMEGA_LIFELONG_RETENTION_PROTOCOL,
    reportId,
    fingerprint,
    totalCycles,
    totalLearnedCompetencies: totalLearned,
    forgettingCount,
    retentionScore,
    risingCurve,
    isRisingCurveMonotonic,
    competencies,
    summary,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Summarize the retention report as a one-line string for human-readable display.
 */
export function summarizeLifelongRetention(report: OmegaLifelongRetentionReport): string {
  return report.summary;
}

/**
 * Type guard for a computed retention report.
 */
export function isOmegaLifelongRetentionReport(value: unknown): value is OmegaLifelongRetentionReport {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    r["protocol"] === OMEGA_LIFELONG_RETENTION_PROTOCOL &&
    typeof r["reportId"] === "string" &&
    typeof r["retentionScore"] === "number" &&
    typeof r["forgettingCount"] === "number"
  );
}

// ---------------------------------------------------------------------------
// Private utilities
// ---------------------------------------------------------------------------

function buildSummary(opts: {
  totalCycles: number;
  totalLearned: number;
  retainedCount: number;
  forgettingCount: number;
  retentionScore: number;
  isRisingCurveMonotonic: boolean;
}): string {
  const { totalCycles, totalLearned, retainedCount, forgettingCount, retentionScore, isRisingCurveMonotonic } = opts;
  if (totalLearned === 0) {
    return `Lifelong retention: ${totalCycles} cycle(s) observed, no competencies promoted — retention score vacuously 1.0.`;
  }
  const pct = (retentionScore * 100).toFixed(1);
  const curveTxt = isRisingCurveMonotonic ? "rising curve monotonic (no catastrophic forgetting)" : "rising curve non-monotonic (forgetting detected)";
  return `Lifelong retention: ${retainedCount}/${totalLearned} competencies retained (${pct}%) across ${totalCycles} cycle(s); ${forgettingCount} forgetting event(s); ${curveTxt}.`;
}

function cleanObject<T>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isPlainObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [k, cleanObject(v)]);
  return Object.fromEntries(entries) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
