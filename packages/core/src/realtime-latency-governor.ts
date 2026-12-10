/**
 * Glass-to-glass latency budget governor for Omega voice turns.
 *
 * Tracks per-stage latency (capture → STT → LLM → TTS → playback), enforces a
 * mouth-to-ear SLO, and emits a typed reliability decision for each turn.
 * Fail-closed: an over-budget turn produces a DEGRADE or BREACH decision that
 * must be acted on BEFORE the next turn — the governor never silently continues
 * at high latency.
 *
 * Protocol constant: REALTIME_LATENCY_GOVERNOR_PROTOCOL_VERSION
 * Default-OFF: no governor unless explicitly constructed via
 * `createRealtimeLatencyGovernor`.
 */

/** Protocol version — bump when the decision shape changes. */
export const REALTIME_LATENCY_GOVERNOR_PROTOCOL_VERSION = "v1" as const;

// ---------------------------------------------------------------------------
// Stage names — matched to the real STT→LLM→TTS turn in speech.ts
// ---------------------------------------------------------------------------

/**
 * The five measurable stages of a voice turn from mouth to ear.
 *
 *  capture   – audio captured until it is handed to the STT provider
 *  stt       – speech-to-text (audio → transcript)
 *  llm       – agent/model run (transcript → response text)
 *  tts       – text-to-speech (response text → audio bytes)
 *  playback  – audio bytes queued until the first byte reaches the speaker
 */
export type VoiceTurnStage = "capture" | "stt" | "llm" | "tts" | "playback";

/** Ordered stage list; used to compute glass-to-glass totals. */
export const VOICE_TURN_STAGES: readonly VoiceTurnStage[] = [
  "capture",
  "stt",
  "llm",
  "tts",
  "playback",
] as const;

// ---------------------------------------------------------------------------
// Per-stage timing sample
// ---------------------------------------------------------------------------

/** Elapsed time for a single stage of one voice turn (all values in ms). */
export interface VoiceStageSample {
  /** Which pipeline stage produced this timing. */
  readonly stage: VoiceTurnStage;
  /** Measured wall-clock duration of the stage in milliseconds. */
  readonly elapsedMs: number;
}

// ---------------------------------------------------------------------------
// SLO / budget configuration
// ---------------------------------------------------------------------------

/**
 * Per-stage budget caps (ms).  Any stage whose elapsed time exceeds its cap
 * triggers a DEGRADE decision.  All fields are optional — omit a stage to
 * leave it uncapped.
 */
export type PerStageBudgetMs = Partial<Record<VoiceTurnStage, number>>;

/**
 * The SLO configuration for the governor.
 *
 *  mouthToEarMs    – total glass-to-glass budget (sum of all stage latencies).
 *                    Exceeding this triggers BREACH regardless of per-stage state.
 *  perStageMs      – optional per-stage caps; a single over-budget stage triggers
 *                    DEGRADE with that stage named.
 *  degradeModel    – recommended model to switch to when degrading (e.g. a faster,
 *                    smaller model name).  The caller is responsible for switching;
 *                    the governor only makes the recommendation.
 */
export interface RealtimeLatencySlo {
  /** Total mouth-to-ear budget in milliseconds. */
  readonly mouthToEarMs: number;
  /** Optional per-stage caps. */
  readonly perStageMs?: PerStageBudgetMs;
  /**
   * The model name / path to recommend when a DEGRADE decision is emitted.
   * Callers that use the governor should switch to this model for the next turn.
   */
  readonly degradeModel?: string;
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

/** The verdict produced by the governor for a single turn's timing. */
export type LatencyDecisionKind = "PASS" | "DEGRADE" | "BREACH";

/**
 * Reliability decision emitted after evaluating one turn's stage timings.
 *
 * - PASS    – all stages and the total are within budget; continue normally.
 * - DEGRADE – one or more stages exceeded their per-stage cap but the total
 *             is still within the mouth-to-ear SLO.  Switch to the cheaper/
 *             faster path (degradeModel) for the next turn.
 * - BREACH  – the cumulative glass-to-glass latency exceeded the mouth-to-ear
 *             SLO.  The agent is silently slow; a more aggressive degrade is
 *             required.
 *
 * Fail-closed guarantee: DEGRADE and BREACH are emitted for the CURRENT turn so
 * that the caller can apply the cheaper path BEFORE the NEXT turn — the governor
 * never lets a slow turn propagate silently.
 */
export interface LatencyDecision {
  /** Protocol version that produced this decision. */
  readonly protocol: typeof REALTIME_LATENCY_GOVERNOR_PROTOCOL_VERSION;
  /** Verdict for this turn. */
  readonly kind: LatencyDecisionKind;
  /** Sum of all stage samples provided (glass-to-glass, ms). */
  readonly totalMs: number;
  /** The SLO that was evaluated against. */
  readonly slo: RealtimeLatencySlo;
  /**
   * The stage that first blew its per-stage cap, if any.
   * Present on DEGRADE and BREACH (when a stage cap was also violated).
   */
  readonly offendingStage?: VoiceTurnStage;
  /**
   * The measured duration of the offending stage (ms).
   * Present when `offendingStage` is set.
   */
  readonly offendingStageMs?: number;
  /**
   * The per-stage budget that was exceeded (ms).
   * Present when `offendingStage` is set.
   */
  readonly offendingStageBudgetMs?: number;
  /**
   * Recommended model name to switch to for the next turn.
   * Always equal to `slo.degradeModel` when set; provided here for
   * convenience so callers can read the decision object alone.
   */
  readonly recommendedModel?: string;
  /** The raw per-stage samples that were evaluated. */
  readonly samples: readonly VoiceStageSample[];
}

// ---------------------------------------------------------------------------
// Governor interface
// ---------------------------------------------------------------------------

/**
 * The latency budget governor.  Created once per voice session (or per agent)
 * and called after each turn with that turn's stage timings.
 *
 * The governor is stateless with respect to past decisions: each call to
 * `evaluate` is an independent, deterministic evaluation of the provided
 * samples against the SLO.  Callers that want rolling-window smoothing should
 * maintain their own history and inject averaged samples.
 */
export interface RealtimeLatencyGovernor {
  /** The SLO this governor enforces. */
  readonly slo: RealtimeLatencySlo;
  /**
   * Evaluate a set of per-stage timing samples for one turn and return a
   * reliability decision.
   *
   * @param samples  One sample per stage.  Duplicate stage names are summed.
   *                 Stages not present in the SLO's `perStageMs` map are
   *                 included in the total but never cause a DEGRADE alone.
   */
  evaluate(samples: readonly VoiceStageSample[]): LatencyDecision;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

class RealtimeLatencyGovernorImpl implements RealtimeLatencyGovernor {
  readonly slo: RealtimeLatencySlo;

  constructor(slo: RealtimeLatencySlo) {
    if (slo.mouthToEarMs <= 0) {
      throw new RangeError(
        `RealtimeLatencyGovernor: mouthToEarMs must be > 0, got ${slo.mouthToEarMs}`
      );
    }
    this.slo = slo;
  }

  evaluate(samples: readonly VoiceStageSample[]): LatencyDecision {
    // Accumulate per-stage totals (duplicate stage names are summed).
    const stageMap = new Map<VoiceTurnStage, number>();
    for (const sample of samples) {
      stageMap.set(sample.stage, (stageMap.get(sample.stage) ?? 0) + sample.elapsedMs);
    }

    // Compute glass-to-glass total.
    let totalMs = 0;
    for (const ms of stageMap.values()) {
      totalMs += ms;
    }

    // Check per-stage caps — find the first offending stage in canonical order.
    let offendingStage: VoiceTurnStage | undefined;
    let offendingStageMs: number | undefined;
    let offendingStageBudgetMs: number | undefined;

    if (this.slo.perStageMs !== undefined) {
      for (const stage of VOICE_TURN_STAGES) {
        const budget = this.slo.perStageMs[stage];
        if (budget === undefined) {
          continue;
        }
        const actual = stageMap.get(stage) ?? 0;
        if (actual > budget) {
          offendingStage = stage;
          offendingStageMs = actual;
          offendingStageBudgetMs = budget;
          break; // first violation wins
        }
      }
    }

    // Determine verdict — BREACH takes priority over DEGRADE.
    let kind: LatencyDecisionKind;
    if (totalMs > this.slo.mouthToEarMs) {
      kind = "BREACH";
    } else if (offendingStage !== undefined) {
      kind = "DEGRADE";
    } else {
      kind = "PASS";
    }

    const recommendedModel =
      kind !== "PASS" && this.slo.degradeModel !== undefined
        ? this.slo.degradeModel
        : undefined;

    // Build the decision object carefully to satisfy exactOptionalPropertyTypes:
    // only include optional keys when their values are defined.
    const base = {
      protocol: REALTIME_LATENCY_GOVERNOR_PROTOCOL_VERSION,
      kind,
      totalMs,
      slo: this.slo,
      samples,
    } as const;

    if (offendingStage !== undefined && offendingStageMs !== undefined && offendingStageBudgetMs !== undefined) {
      if (recommendedModel !== undefined) {
        return { ...base, offendingStage, offendingStageMs, offendingStageBudgetMs, recommendedModel };
      }
      return { ...base, offendingStage, offendingStageMs, offendingStageBudgetMs };
    }
    if (recommendedModel !== undefined) {
      return { ...base, recommendedModel };
    }
    return base;
  }
}

// ---------------------------------------------------------------------------
// Factory (default-OFF: no governor unless constructed)
// ---------------------------------------------------------------------------

/**
 * Create a latency budget governor for voice turns.
 *
 * The governor is default-OFF: nothing in the Omega runtime creates one
 * automatically.  Callers that want mouth-to-ear SLO enforcement must
 * construct one explicitly and call `evaluate` after each turn.
 *
 * @example
 * ```ts
 * const governor = createRealtimeLatencyGovernor({
 *   mouthToEarMs: 2000,
 *   perStageMs: { capture: 50, stt: 400, llm: 1200, tts: 300, playback: 50 },
 *   degradeModel: "openai:gpt-4o-mini",
 * });
 *
 * // after each voice turn:
 * const decision = governor.evaluate([
 *   { stage: "capture", elapsedMs: 30 },
 *   { stage: "stt",     elapsedMs: 350 },
 *   { stage: "llm",     elapsedMs: 900 },
 *   { stage: "tts",     elapsedMs: 280 },
 *   { stage: "playback",elapsedMs: 40 },
 * ]);
 *
 * if (decision.kind === "DEGRADE") {
 *   // switch to decision.recommendedModel before next turn
 * }
 * ```
 */
export function createRealtimeLatencyGovernor(
  slo: RealtimeLatencySlo
): RealtimeLatencyGovernor {
  return new RealtimeLatencyGovernorImpl(slo);
}
