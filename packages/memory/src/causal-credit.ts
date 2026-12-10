/**
 * @module causal-credit
 *
 * BAR-Mem v4 — Causal Do-Calculus Memory Credit Assignment & Auto-Poison Quarantine.
 *
 * Rather than blindly reinforcing memories that merely correlate with reward, BAR-Mem v4
 * estimates the causal Average Treatment Effect `tau_hat(m) = E[Y | do(inject(m)=1)] - E[Y | do(inject(m)=0)]`
 * for every memory atom `m` using:
 * 1. Online Inverse-Propensity-Weighted (Hajek IPW) & Doubly-Robust (AIPW) estimators
 *    over logged propensity scores `p_t = P(A_t = 1 | X_t)`.
 * 2. Empirical Bernstein confidence intervals (`LCB(tau_hat(m))`, `UCB(tau_hat(m))`)
 *    derived from exact online Welford variance of the bounded DR/IPW score stream.
 * 3. Automatic fail-safe poison-memory quarantine & state rollback whenever
 *    `LCB(tau_hat(m)) < -epsilon` (after minimum treated/control support), stamping
 *    `@omega/memory`'s canonical {@link memoryQuarantineVerdict} and capping importance
 *    via {@link clampQuarantinedImportance} so recall immediately excludes poisoned atoms.
 */

import {
  clampQuarantinedImportance,
  MEMORY_QUARANTINE_METADATA_KEY,
  MEMORY_QUARANTINE_TAG,
  memoryQuarantineVerdict
} from "./memory-quarantine.js";
import type { MemoryRecord } from "./types.js";

// ---------------------------------------------------------------------------
// 1. Types & Configuration
// ---------------------------------------------------------------------------

export interface CausalMemoryObservation {
  readonly episodeId: string;
  readonly memoryId: string;
  /** Treatment indicator: `true` if the memory atom was injected into agent context, `false` if held out. */
  readonly treated: boolean;
  /** Logging/selection propensity `P(treated=true | context)` in `(0, 1)`. Clipped to `[minPropensity, 1 - minPropensity]`. */
  readonly propensity: number;
  /** Realized episode reward in `[rewardMin, rewardMax]` (default `[0, 1]`). */
  readonly reward: number;
  /** Optional contextual outcome model prediction `E[Y | X, A=1]` for Doubly-Robust variance reduction. */
  readonly predictedRewardIfTreated?: number;
  /** Optional contextual outcome model prediction `E[Y | X, A=0]` for Doubly-Robust variance reduction. */
  readonly predictedRewardIfControl?: number;
  /** Optional timestamp in ISO-8601 format. */
  readonly observedAt?: string;
}

export interface CausalCreditOptions {
  /** Quarantine threshold `epsilon > 0`: quarantine when `LCB(tau_hat(m)) < -epsilon` (default `0.05`). */
  readonly quarantineEpsilon?: number;
  /** Confidence failure probability `delta in (0, 0.5)` for Empirical Bernstein bound (default `0.05`). */
  readonly confidenceDelta?: number;
  /** Propensity clipping floor `p_min in (0.01, 0.49)` guaranteeing bounded importance weights (default `0.15`). */
  readonly minPropensity?: number;
  /** Minimum treated episodes before quarantine can trigger (default `4`). */
  readonly minTreatedObservations?: number;
  /** Minimum control episodes before quarantine can trigger (default `4`). */
  readonly minControlObservations?: number;
  /**
   * Minimum negative point-estimate guard (`tauHat <= -minNegativePointEstimate`) alongside
   * `LCB < -epsilon` so benign zero-effect memories aren't evicted purely by finite-sample noise.
   * Defaults to `quarantineEpsilon` (`0.05`).
   */
  readonly minNegativePointEstimate?: number;
  /** Bounded reward range `[rewardMin, rewardMax]` (default `[0, 1]`). */
  readonly rewardMin?: number;
  readonly rewardMax?: number;
  /** Clock seam for deterministic receipts. */
  readonly now?: () => string;
}

export interface CausalMemoryEstimate {
  readonly memoryId: string;
  readonly observations: number;
  readonly treatedCount: number;
  readonly controlCount: number;
  /** Hajek Inverse-Propensity-Weighted treatment effect estimate. */
  readonly ipwTauHat: number;
  /** Augmented IPW (Doubly-Robust) treatment effect estimate (primary `tau_hat(m)`). */
  readonly drTauHat: number;
  /** Primary causal treatment effect `tau_hat(m)` (equals `drTauHat`). */
  readonly tauHat: number;
  /** Unbiased sample variance of the bounded DR pseudo-outcomes. */
  readonly empiricalVariance: number;
  /** Empirical Bernstein half-width radius at confidence `1 - delta`. */
  readonly bernsteinRadius: number;
  /** Empirical Bernstein Lower Confidence Bound `LCB(tau_hat(m)) = tau_hat(m) - radius`. */
  readonly lcb: number;
  /** Empirical Bernstein Upper Confidence Bound `UCB(tau_hat(m)) = tau_hat(m) + radius`. */
  readonly ucb: number;
  readonly quarantined: boolean;
  readonly quarantinedAt?: string;
  readonly quarantineReason?: string;
}

export interface CausalQuarantineRollbackEvent {
  readonly memoryId: string;
  readonly episodeId: string;
  readonly triggeredAt: string;
  readonly tauHat: number;
  readonly lcb: number;
  readonly epsilon: number;
  readonly restoredPrePoisonVersion: boolean;
  readonly quarantinedRecord?: MemoryRecord;
}

export interface CausalObservationOutcome {
  readonly estimate: CausalMemoryEstimate;
  readonly newlyQuarantined: boolean;
  readonly rollbackEvent?: CausalQuarantineRollbackEvent;
}

// ---------------------------------------------------------------------------
// 2. Internal Online Sufficient Statistics (Welford + Hajek IPW + AIPW)
// ---------------------------------------------------------------------------

interface AtomStats {
  observations: number;
  treatedCount: number;
  controlCount: number;
  // Hajek IPW accumulators
  ipwSumTreatedY: number;
  ipwSumTreatedW: number;
  ipwSumControlY: number;
  ipwSumControlW: number;
  // Online running outcome means for fallback mu1/mu0 when contextual model isn't supplied
  onlineMu1: number;
  onlineMu0: number;
  // Welford online mean/M2 for Doubly-Robust pseudo-outcomes psi_t
  drMean: number;
  drM2: number;
  // Treated & control reward Welford stats (for tight dual-arm Empirical Bernstein bound)
  treatedMean: number;
  treatedM2: number;
  controlMean: number;
  controlM2: number;
  quarantined: boolean;
  quarantinedAt?: string;
  quarantineReason?: string;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function updateWelford(
  prevMean: number,
  prevM2: number,
  nextCount: number,
  value: number
): { mean: number; m2: number } {
  const delta = value - prevMean;
  const mean = prevMean + delta / nextCount;
  const delta2 = value - mean;
  const m2 = prevM2 + delta * delta2;
  return { mean, m2 };
}

/**
 * Apply canonical `@omega/memory` quarantine verdict & importance ceiling onto a `MemoryRecord`
 * so recall immediately excludes the poisoned atom.
 */
export function applyCausalQuarantineToRecord(
  record: MemoryRecord,
  estimate: CausalMemoryEstimate
): MemoryRecord {
  const verdict = memoryQuarantineVerdict({
    reason: `causal_credit_lcb_violation:tau=${estimate.tauHat.toFixed(4)},lcb=${estimate.lcb.toFixed(4)}`,
    status: "causal_poison_quarantined"
  });
  const tags = record.tags.includes(MEMORY_QUARANTINE_TAG)
    ? [...record.tags]
    : [...record.tags, MEMORY_QUARANTINE_TAG];
  return {
    ...record,
    importance: clampQuarantinedImportance(record.importance),
    tags,
    metadata: {
      ...record.metadata,
      [MEMORY_QUARANTINE_METADATA_KEY]: verdict,
      causalCredit: {
        tauHat: estimate.tauHat,
        lcb: estimate.lcb,
        ucb: estimate.ucb,
        observations: estimate.observations
      }
    }
  };
}

// ---------------------------------------------------------------------------
// 3. BAR-Mem v4 Causal Credit Assignment & Quarantine Engine
// ---------------------------------------------------------------------------

/**
 * Online Causal Do-Calculus Memory Credit Assignment Engine.
 *
 * Tracks per-memory-atom IPW & Doubly-Robust treatment effects, computes Empirical Bernstein
 * confidence bounds, and automatically quarantines & rolls back any memory atom whose
 * `LCB(tau_hat(m)) < -epsilon`.
 */
export class CausalMemoryCreditEngine {
  private readonly epsilon: number;
  private readonly delta: number;
  private readonly minPropensity: number;
  private readonly minTreated: number;
  private readonly minControl: number;
  private readonly minNegativePointEstimate: number;
  private readonly rewardMin: number;
  private readonly rewardMax: number;
  private readonly rewardSpan: number;
  private readonly now: () => string;

  private readonly statsByMemory = new Map<string, AtomStats>();
  private readonly activeRecords = new Map<string, MemoryRecord>();
  private readonly prePoisonSnapshots = new Map<string, MemoryRecord>();
  private readonly rollbackLog: CausalQuarantineRollbackEvent[] = [];

  constructor(options: CausalCreditOptions = {}) {
    this.epsilon = Math.max(1e-6, options.quarantineEpsilon ?? 0.05);
    this.delta = clamp(options.confidenceDelta ?? 0.05, 1e-6, 0.49);
    this.minPropensity = clamp(options.minPropensity ?? 0.15, 0.01, 0.49);
    this.minTreated = Math.max(2, options.minTreatedObservations ?? 4);
    this.minControl = Math.max(2, options.minControlObservations ?? 4);
    this.minNegativePointEstimate = Math.max(0, options.minNegativePointEstimate ?? this.epsilon);
    this.rewardMin = options.rewardMin ?? 0;
    this.rewardMax = options.rewardMax ?? 1;
    this.rewardSpan = Math.max(1e-6, this.rewardMax - this.rewardMin);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Register a live memory record (and optional clean pre-poison ancestor snapshot for rollback).
   */
  registerMemory(record: MemoryRecord, prePoisonAncestor?: MemoryRecord): void {
    this.activeRecords.set(record.id, record);
    if (prePoisonAncestor !== undefined) {
      this.prePoisonSnapshots.set(record.id, prePoisonAncestor);
    }
  }

  /** Retrieve the current memory record (quarantined or rolled back if tripped). */
  getMemoryRecord(memoryId: string): MemoryRecord | undefined {
    return this.activeRecords.get(memoryId);
  }

  /** Returns `true` iff memory atom is eligible for recall (not quarantined). */
  isEligibleForRecall(memoryId: string): boolean {
    return !(this.statsByMemory.get(memoryId)?.quarantined ?? false);
  }

  /** Filter candidate memory IDs, excluding every causally quarantined atom. */
  filterRecallable(memoryIds: readonly string[]): readonly string[] {
    return memoryIds.filter((id) => this.isEligibleForRecall(id));
  }

  private getOrCreateStats(memoryId: string): AtomStats {
    let s = this.statsByMemory.get(memoryId);
    if (s === undefined) {
      s = {
        observations: 0,
        treatedCount: 0,
        controlCount: 0,
        ipwSumTreatedY: 0,
        ipwSumTreatedW: 0,
        ipwSumControlY: 0,
        ipwSumControlW: 0,
        onlineMu1: (this.rewardMin + this.rewardMax) / 2,
        onlineMu0: (this.rewardMin + this.rewardMax) / 2,
        drMean: 0,
        drM2: 0,
        treatedMean: 0,
        treatedM2: 0,
        controlMean: 0,
        controlM2: 0,
        quarantined: false
      };
      this.statsByMemory.set(memoryId, s);
    }
    return s;
  }

  /**
   * Observe one episode outcome for a memory atom, update IPW + Doubly-Robust estimates
   * and Empirical Bernstein LCB, and trigger automatic poison quarantine + rollback if
   * `LCB(tau_hat(m)) < -epsilon`.
   */
  observe(obs: CausalMemoryObservation): CausalObservationOutcome {
    if (typeof obs.propensity !== "number" || !Number.isFinite(obs.propensity)) {
      throw new RangeError(
        `CausalMemoryCreditEngine.observe: propensity must be a finite number, got ${String(obs.propensity)}.`
      );
    }
    if (typeof obs.reward !== "number" || !Number.isFinite(obs.reward)) {
      throw new RangeError(
        `CausalMemoryCreditEngine.observe: reward must be a finite number, got ${String(obs.reward)}.`
      );
    }
    if (
      obs.predictedRewardIfTreated !== undefined &&
      (typeof obs.predictedRewardIfTreated !== "number" || !Number.isFinite(obs.predictedRewardIfTreated))
    ) {
      throw new RangeError(
        `CausalMemoryCreditEngine.observe: predictedRewardIfTreated must be a finite number, got ${String(obs.predictedRewardIfTreated)}.`
      );
    }
    if (
      obs.predictedRewardIfControl !== undefined &&
      (typeof obs.predictedRewardIfControl !== "number" || !Number.isFinite(obs.predictedRewardIfControl))
    ) {
      throw new RangeError(
        `CausalMemoryCreditEngine.observe: predictedRewardIfControl must be a finite number, got ${String(obs.predictedRewardIfControl)}.`
      );
    }

    const s = this.getOrCreateStats(obs.memoryId);
    const p = clamp(obs.propensity, this.minPropensity, 1 - this.minPropensity);
    const y = clamp(obs.reward, this.rewardMin, this.rewardMax);
    const a = obs.treated ? 1 : 0;

    // Cross-fitted / pre-update outcome predictions ensure unbiased AIPW score psi_t!
    const mu1Hat = obs.predictedRewardIfTreated ?? s.onlineMu1;
    const mu0Hat = obs.predictedRewardIfControl ?? s.onlineMu0;

    // Doubly-Robust (AIPW) influence score for this episode:
    //   psi_t = (mu1 - mu0) + a*(y - mu1)/p - (1 - a)*(y - mu0)/(1 - p)
    const rawPsi =
      mu1Hat - mu0Hat + (a * (y - mu1Hat)) / p - ((1 - a) * (y - mu0Hat)) / (1 - p);
    const maxAbsPsi = this.rewardSpan / this.minPropensity + this.rewardSpan;
    const psi = clamp(rawPsi, -maxAbsPsi, maxAbsPsi);

    s.observations += 1;
    const drNext = updateWelford(s.drMean, s.drM2, s.observations, psi);
    s.drMean = drNext.mean;
    s.drM2 = drNext.m2;

    if (obs.treated) {
      const w = 1 / p;
      s.treatedCount += 1;
      s.ipwSumTreatedY += y * w;
      s.ipwSumTreatedW += w;
      const tNext = updateWelford(s.treatedMean, s.treatedM2, s.treatedCount, y);
      s.treatedMean = tNext.mean;
      s.treatedM2 = tNext.m2;
      s.onlineMu1 = s.ipwSumTreatedY / s.ipwSumTreatedW;
    } else {
      const w = 1 / (1 - p);
      s.controlCount += 1;
      s.ipwSumControlY += y * w;
      s.ipwSumControlW += w;
      const cNext = updateWelford(s.controlMean, s.controlM2, s.controlCount, y);
      s.controlMean = cNext.mean;
      s.controlM2 = cNext.m2;
      s.onlineMu0 = s.ipwSumControlY / s.ipwSumControlW;
    }

    let newlyQuarantined = false;
    let rollbackEvent: CausalQuarantineRollbackEvent | undefined;

    const estBefore = this.computeEstimate(obs.memoryId, s);
    const hasSupport = s.treatedCount >= this.minTreated && s.controlCount >= this.minControl;

    if (
      !s.quarantined &&
      hasSupport &&
      estBefore.lcb < -this.epsilon &&
      estBefore.tauHat <= -this.minNegativePointEstimate
    ) {
      const triggeredAt = obs.observedAt ?? this.now();
      s.quarantined = true;
      s.quarantinedAt = triggeredAt;
      s.quarantineReason = `LCB(${estBefore.lcb.toFixed(4)}) < -epsilon(-${this.epsilon}) with tau_hat=${estBefore.tauHat.toFixed(4)}`;
      newlyQuarantined = true;

      const updatedEst = this.computeEstimate(obs.memoryId, s);
      rollbackEvent = this.executeQuarantineRollback(obs.memoryId, obs.episodeId, triggeredAt, updatedEst);
      this.rollbackLog.push(rollbackEvent);
    }

    return Object.freeze({
      estimate: this.computeEstimate(obs.memoryId, s),
      newlyQuarantined,
      ...(rollbackEvent !== undefined ? { rollbackEvent } : {})
    });
  }

  private executeQuarantineRollback(
    memoryId: string,
    episodeId: string,
    triggeredAt: string,
    estimate: CausalMemoryEstimate
  ): CausalQuarantineRollbackEvent {
    const existing = this.activeRecords.get(memoryId);
    const ancestor = this.prePoisonSnapshots.get(memoryId);
    let quarantinedRecord: MemoryRecord | undefined;
    let restoredPrePoisonVersion = false;

    if (ancestor !== undefined) {
      // Roll back active memory pointer to the verified pre-poison version.
      this.activeRecords.set(memoryId, ancestor);
      restoredPrePoisonVersion = true;
    }
    if (existing !== undefined) {
      quarantinedRecord = applyCausalQuarantineToRecord(existing, estimate);
      if (!restoredPrePoisonVersion) {
        this.activeRecords.set(memoryId, quarantinedRecord);
      }
    }

    return Object.freeze({
      memoryId,
      episodeId,
      triggeredAt,
      tauHat: estimate.tauHat,
      lcb: estimate.lcb,
      epsilon: this.epsilon,
      restoredPrePoisonVersion,
      ...(quarantinedRecord !== undefined ? { quarantinedRecord } : {})
    });
  }

  private computeEstimate(memoryId: string, s: AtomStats): CausalMemoryEstimate {
    const ipwTreated = s.ipwSumTreatedW > 0 ? s.ipwSumTreatedY / s.ipwSumTreatedW : 0;
    const ipwControl = s.ipwSumControlW > 0 ? s.ipwSumControlY / s.ipwSumControlW : 0;
    const ipwTauHat = s.treatedCount > 0 && s.controlCount > 0 ? ipwTreated - ipwControl : 0;
    const drTauHat = s.observations > 0 ? s.drMean : 0;
    const drVar = s.observations > 1 ? s.drM2 / (s.observations - 1) : 0;

    // Empirical Bernstein radius (Maurer & Pontil 2009):
    // Combine treated/control Empirical Bernstein bounds when both arms have >=2 samples,
    // and fall back to the DR pseudo-outcome Empirical Bernstein bound otherwise.
    let bernsteinRadius: number;
    if (s.treatedCount >= 2 && s.controlCount >= 2) {
      const logTerm = Math.log(4 / this.delta);
      const varT = s.treatedM2 / (s.treatedCount - 1);
      const varC = s.controlM2 / (s.controlCount - 1);
      const radT =
        Math.sqrt((2 * varT * logTerm) / s.treatedCount) +
        (7 * this.rewardSpan * logTerm) / (3 * (s.treatedCount - 1));
      const radC =
        Math.sqrt((2 * varC * logTerm) / s.controlCount) +
        (7 * this.rewardSpan * logTerm) / (3 * (s.controlCount - 1));
      // Use the tighter of dual-arm Empirical Bernstein vs DR Empirical Bernstein
      const logDr = Math.log(2 / this.delta);
      const drSpan = (2 * this.rewardSpan) / this.minPropensity;
      const radDr =
        s.observations > 1
          ? Math.sqrt((2 * drVar * logDr) / s.observations) +
            (7 * drSpan * logDr) / (3 * (s.observations - 1))
          : Infinity;
      bernsteinRadius = Math.min(radT + radC, radDr);
    } else if (s.observations > 1) {
      const logDr = Math.log(2 / this.delta);
      const drSpan = (2 * this.rewardSpan) / this.minPropensity;
      bernsteinRadius =
        Math.sqrt((2 * drVar * logDr) / s.observations) +
        (7 * drSpan * logDr) / (3 * (s.observations - 1));
    } else {
      bernsteinRadius = this.rewardSpan;
    }

    const tauHat = s.treatedCount > 0 && s.controlCount > 0 ? drTauHat : 0;
    const lcb = tauHat - bernsteinRadius;
    const ucb = tauHat + bernsteinRadius;

    return Object.freeze({
      memoryId,
      observations: s.observations,
      treatedCount: s.treatedCount,
      controlCount: s.controlCount,
      ipwTauHat,
      drTauHat,
      tauHat,
      empiricalVariance: drVar,
      bernsteinRadius,
      lcb,
      ucb,
      quarantined: s.quarantined,
      ...(s.quarantinedAt !== undefined ? { quarantinedAt: s.quarantinedAt } : {}),
      ...(s.quarantineReason !== undefined ? { quarantineReason: s.quarantineReason } : {})
    });
  }

  getEstimate(memoryId: string): CausalMemoryEstimate | undefined {
    const s = this.statsByMemory.get(memoryId);
    return s !== undefined ? this.computeEstimate(memoryId, s) : undefined;
  }

  listEstimates(): readonly CausalMemoryEstimate[] {
    return [...this.statsByMemory.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, s]) => this.computeEstimate(id, s));
  }

  quarantinedIds(): readonly string[] {
    return [...this.statsByMemory.entries()]
      .filter(([, s]) => s.quarantined)
      .map(([id]) => id)
      .sort();
  }

  rollbackHistory(): readonly CausalQuarantineRollbackEvent[] {
    return [...this.rollbackLog];
  }
}
