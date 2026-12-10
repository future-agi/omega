/**
 * 7D - Provider-neutral turn coordinator.
 *
 * Endpointing, barge-in, backchannel, and speculative rollback as first-class receipts
 * on the OS contract. The coordinator is an ADVISORY projection: it composes the shipped
 * pure evaluators - `evaluateRealtimeTurnSignal` (endpoint / interrupt decisions) and the
 * `semantic-media-plane` speculation lifecycle - into a response-phase state machine
 * (`listening -> endpointed -> [speculating -> committed|rolled_back ->] responding ->
 * interrupted|completed`). The authoritative turn `status` stays `active|ended`; this
 * phase is never the truth, only a receipt trail.
 *
 * Nothing here is re-implemented: the endpoint/interrupt logic is delegated to the shipped
 * turn-signal evaluator, and the negative-latency speculation lifecycle to the shipped
 * semantic media plane. The coordinator only mints OS receipts and walks the phase table
 * (`TURN_PHASE_TRANSITIONS`) legally. Deterministic under injected clock + id factory.
 *
 * @module harness-os/realtime/turn-coordinator
 */

import { createId } from "../../id.js";
import {
  beginSpeculation as beginSemanticSpeculation,
  resolveSpeculation as resolveSemanticSpeculation
} from "../../semantic-media-plane.js";
import type { SpeculativeTurn } from "../../semantic-media-plane.js";
import {
  evaluateRealtimeTurnSignal
} from "../../realtime-turn-signals.js";
import type {
  RealtimeTurnDetectionMode,
  RealtimeTurnSignal,
  RealtimeTurnSignalContext,
  RealtimeTurnSignalEvaluation
} from "../../realtime-turn-signals.js";
import type { JsonObject } from "../../types.js";
import { OMEGA_REALTIME_TURN_COORDINATOR_PROTOCOL } from "./constants.js";
import { RealtimeRoomError } from "./errors.js";
import {
  createRealtimeRoomBackchannelReceipt,
  createRealtimeRoomEndpointReceipt,
  createRealtimeRoomInterruptionReceipt,
  createRealtimeRoomSpeculationReceipt
} from "./receipts.js";
import { TURN_PHASE_TRANSITIONS, canTransition } from "./state-machines.js";
import type {
  RealtimeRoomBackchannelReceipt,
  RealtimeRoomEndpointReceipt,
  RealtimeRoomInterruptionReceipt,
  RealtimeRoomSpeculationReceipt,
  RealtimeTurnPhase
} from "./types.js";

/** Turn-signal context extended with the receipt-attribution ids the coordinator stamps. */
export interface RealtimeTurnCoordinatorContext extends RealtimeTurnSignalContext {
  readonly turnId?: string;
  readonly participantId?: string;
}

/** The phase transition plus any receipts an `observe` call produced. */
export interface RealtimeTurnPhaseOutcome {
  readonly phase: RealtimeTurnPhase;
  readonly previousPhase: RealtimeTurnPhase;
  readonly transitioned: boolean;
  readonly evaluation: RealtimeTurnSignalEvaluation;
  readonly endpointReceipt?: RealtimeRoomEndpointReceipt;
  readonly interruptionReceipt?: RealtimeRoomInterruptionReceipt;
  readonly backchannelReceipt?: RealtimeRoomBackchannelReceipt;
  /** Speculation rollbacks triggered by a real barge-in, if any were in flight. */
  readonly speculationReceipts?: readonly RealtimeRoomSpeculationReceipt[];
}

/** Input for beginning a speculative pre-roll on a partial. */
export interface BeginTurnSpeculationInput {
  readonly turnId: string;
  readonly predictedSummary?: string;
  readonly partialInput?: string;
  readonly predictedEndAt?: number;
  readonly startAt?: number;
}

/** Options for resolving a coordinator speculation. */
export interface ResolveTurnSpeculationOptions {
  readonly actualEndAt?: number;
  readonly reason?: string;
}

/** Deterministic backchannel classification knobs. */
export interface BackchannelClassifierOptions {
  readonly lexicon?: readonly string[];
  readonly maxDurationMs?: number;
}

/** Options for {@link createRealtimeTurnCoordinator}. */
export interface RealtimeTurnCoordinatorOptions {
  readonly sessionId: string;
  /** Injectable epoch-ms clock; default is a deterministic monotonic counter. */
  readonly clock?: () => number;
  /** Injectable id factory for receipt ids; default is the shared `createId`. */
  readonly idFactory?: (prefix: string) => string;
  /** Detection mode stamped on endpoint receipts when the evaluator reports `manual`. */
  readonly detectionMode?: RealtimeTurnDetectionMode;
  readonly backchannel?: BackchannelClassifierOptions;
}

/**
 * The turn coordinator contract. `observe` delegates the endpoint/interrupt decision to
 * `evaluateRealtimeTurnSignal`; `beginSpeculation`/`resolveSpeculation` mirror the
 * semantic-media-plane speculation lifecycle and mint the speculation receipt.
 */
export interface RealtimeTurnCoordinator {
  readonly protocol: typeof OMEGA_REALTIME_TURN_COORDINATOR_PROTOCOL;
  readonly phase: RealtimeTurnPhase;
  /** Feed a turn signal; returns the phase transition + any receipt to record. */
  observe(signal: RealtimeTurnSignal, ctx?: RealtimeTurnCoordinatorContext): RealtimeTurnPhaseOutcome;
  /** Begin a speculative pre-roll on a partial (endpointed -> speculating); returns a speculationId. */
  beginSpeculation(input: BeginTurnSpeculationInput): string;
  /** Resolve a speculation (final matched -> commit; contradiction -> rollback). */
  resolveSpeculation(speculationId: string, predictionHeld: boolean, options?: ResolveTurnSpeculationOptions): RealtimeRoomSpeculationReceipt;
  /** Enter the responding phase (endpointed|committed -> responding). */
  beginResponse(): RealtimeTurnPhase;
  /** Terminate the response (responding -> completed). */
  completeResponse(): RealtimeTurnPhase;
  /** Re-initialize for the next turn (phase -> listening; drops in-flight speculations). */
  reset(): RealtimeTurnPhase;
}

const DEFAULT_BACKCHANNEL_LEXICON: readonly string[] = [
  "mhm", "mm-hmm", "mmhmm", "uh-huh", "uh huh", "yeah", "yep", "yes",
  "right", "okay", "ok", "sure", "hmm", "got it", "i see", "totally"
];
const DEFAULT_BACKCHANNEL_MAX_DURATION_MS = 600;
const DEFAULT_CLOCK_BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const DEFAULT_CLOCK_STEP_MS = 1000;

interface SpeculationEntry {
  readonly spec: SpeculativeTurn;
  readonly turnId: string;
  readonly predictedSummary?: string;
}

/** Construct a deterministic, provider-neutral turn coordinator. */
export function createRealtimeTurnCoordinator(options: RealtimeTurnCoordinatorOptions): RealtimeTurnCoordinator {
  const sessionId = options.sessionId?.trim();
  if (!sessionId) {
    throw new RealtimeRoomError("invalid_input", "RealtimeTurnCoordinator requires a sessionId.");
  }
  const idFactory = options.idFactory ?? createId;
  const backchannelLexicon = new Set(
    (options.backchannel?.lexicon ?? DEFAULT_BACKCHANNEL_LEXICON).map((word) => word.toLowerCase())
  );
  const backchannelMaxDurationMs = options.backchannel?.maxDurationMs ?? DEFAULT_BACKCHANNEL_MAX_DURATION_MS;

  let clockTick = 0;
  const clock = options.clock ?? (() => DEFAULT_CLOCK_BASE_MS + ++clockTick * DEFAULT_CLOCK_STEP_MS);
  const iso = (): string => new Date(clock()).toISOString();

  let specCounter = 0;
  const speculationIdSuffix = (): string => (++specCounter).toString(36);

  const speculations = new Map<string, SpeculationEntry>();
  let phase: RealtimeTurnPhase = "listening";

  const transition = (to: RealtimeTurnPhase): void => {
    if (!canTransition(TURN_PHASE_TRANSITIONS, phase, to)) {
      throw new RealtimeRoomError("invalid_input", `Illegal turn phase transition ${phase} -> ${to}.`, {
        from: phase,
        to
      });
    }
    phase = to;
  };

  const rollbackInFlight = (reason: string): RealtimeRoomSpeculationReceipt[] => {
    const receipts: RealtimeRoomSpeculationReceipt[] = [];
    for (const [speculationId, entry] of speculations) {
      const resolved = resolveSemanticSpeculation(entry.spec, { actualEndAt: clock(), predictionHeld: false });
      receipts.push(createRealtimeRoomSpeculationReceipt({
        id: idFactory("rtspec"),
        sessionId,
        turnId: entry.turnId,
        speculationId,
        outcome: "rolled_back",
        reason,
        ...(entry.predictedSummary !== undefined ? { predictedSummary: entry.predictedSummary } : {}),
        ...(resolved.effectiveLatencyMs !== undefined ? { effectiveLatencyMs: resolved.effectiveLatencyMs } : {}),
        createdAt: iso()
      }));
    }
    speculations.clear();
    return receipts;
  };

  const observeInterrupt = (
    signal: RealtimeTurnSignal,
    ctx: RealtimeTurnCoordinatorContext
  ): Pick<RealtimeTurnPhaseOutcome, "interruptionReceipt" | "backchannelReceipt" | "speculationReceipts"> => {
    const classification = classifyBackchannel(signal, backchannelLexicon, backchannelMaxDurationMs);
    if (classification.isBackchannel) {
      // Suppressed: the agent keeps the floor. No phase change.
      return {
        backchannelReceipt: createRealtimeRoomBackchannelReceipt({
          id: idFactory("rtback"),
          sessionId,
          ...(ctx.turnId !== undefined ? { turnId: ctx.turnId } : {}),
          ...(ctx.participantId !== undefined ? { participantId: ctx.participantId } : {}),
          reason: classification.reason,
          confidence: classification.confidence,
          createdAt: iso()
        })
      };
    }
    // Real barge-in: roll back any in-flight speculation; walk the phase machine back to listening.
    const speculationReceipts = rollbackInFlight("barge_in");
    if (phase === "speculating") {
      transition("rolled_back");
      transition("listening");
      return speculationReceipts.length > 0 ? { speculationReceipts } : {};
    }
    const interruptionReceipt = createRealtimeRoomInterruptionReceipt({
      id: idFactory("rtint"),
      sessionId,
      ...(ctx.turnId !== undefined ? { turnId: ctx.turnId } : {}),
      ...(ctx.participantId !== undefined ? { participantId: ctx.participantId } : {}),
      reason: "barge_in",
      createdAt: iso()
    });
    transition("interrupted");
    transition("listening");
    return speculationReceipts.length > 0
      ? { interruptionReceipt, speculationReceipts }
      : { interruptionReceipt };
  };

  return {
    protocol: OMEGA_REALTIME_TURN_COORDINATOR_PROTOCOL,
    get phase(): RealtimeTurnPhase {
      return phase;
    },

    observe(signal: RealtimeTurnSignal, ctx: RealtimeTurnCoordinatorContext = {}): RealtimeTurnPhaseOutcome {
      const evaluation = evaluateRealtimeTurnSignal(signal, ctx);
      const previousPhase = phase;
      const commitAction = evaluation.actions.find((action) => action.kind === "commit_turn");
      const interruptAction = evaluation.actions.find((action) => action.kind === "interrupt_response");

      let extra: Partial<RealtimeTurnPhaseOutcome> = {};
      if (phase === "listening" && commitAction !== undefined) {
        transition("endpointed");
        extra = {
          endpointReceipt: createRealtimeRoomEndpointReceipt({
            id: idFactory("rtend"),
            sessionId,
            ...(ctx.turnId !== undefined ? { turnId: ctx.turnId } : {}),
            ...(ctx.participantId !== undefined ? { participantId: ctx.participantId } : {}),
            mode: evaluation.mode === "manual" ? options.detectionMode ?? "manual" : evaluation.mode,
            decision: "commit",
            reason: commitAction.reason,
            confidence: commitAction.confidence,
            evidence: evaluation.evidence,
            createdAt: iso()
          })
        };
      } else if (interruptAction !== undefined && (phase === "responding" || phase === "speculating")) {
        extra = observeInterrupt(signal, ctx);
      }

      return {
        phase,
        previousPhase,
        transitioned: phase !== previousPhase,
        evaluation,
        ...extra
      };
    },

    beginSpeculation(input: BeginTurnSpeculationInput): string {
      const turnId = input.turnId?.trim();
      if (!turnId) {
        throw new RealtimeRoomError("invalid_input", "beginSpeculation requires a turnId.");
      }
      transition("speculating");
      const now = clock();
      const spec = beginSemanticSpeculation(
        {
          partialInput: input.partialInput ?? input.predictedSummary ?? "",
          predictedEndAt: input.predictedEndAt ?? now,
          startAt: input.startAt ?? now,
          idFactory: speculationIdSuffix
        },
        clock
      );
      speculations.set(spec.speculationId, {
        spec,
        turnId,
        ...(input.predictedSummary !== undefined ? { predictedSummary: input.predictedSummary } : {})
      });
      return spec.speculationId;
    },

    resolveSpeculation(
      speculationId: string,
      predictionHeld: boolean,
      resolveOptions: ResolveTurnSpeculationOptions = {}
    ): RealtimeRoomSpeculationReceipt {
      const entry = speculations.get(speculationId);
      if (entry === undefined) {
        throw new RealtimeRoomError("invalid_input", `Unknown speculation ${speculationId}.`, { speculationId });
      }
      speculations.delete(speculationId);
      const resolved = resolveSemanticSpeculation(entry.spec, {
        actualEndAt: resolveOptions.actualEndAt ?? clock(),
        predictionHeld
      });
      const outcome = predictionHeld ? "committed" : "rolled_back";
      const reason = resolveOptions.reason ?? (predictionHeld ? "final_matched_partial" : "contradicting_partial");
      const receipt = createRealtimeRoomSpeculationReceipt({
        id: idFactory("rtspec"),
        sessionId,
        turnId: entry.turnId,
        speculationId,
        outcome,
        reason,
        ...(entry.predictedSummary !== undefined ? { predictedSummary: entry.predictedSummary } : {}),
        ...(resolved.effectiveLatencyMs !== undefined ? { effectiveLatencyMs: resolved.effectiveLatencyMs } : {}),
        createdAt: iso()
      });
      if (phase === "speculating") {
        if (predictionHeld) {
          transition("committed");
          transition("responding");
        } else {
          transition("rolled_back");
          transition("listening");
        }
      }
      return receipt;
    },

    beginResponse(): RealtimeTurnPhase {
      transition("responding");
      return phase;
    },

    completeResponse(): RealtimeTurnPhase {
      transition("completed");
      return phase;
    },

    reset(): RealtimeTurnPhase {
      speculations.clear();
      phase = "listening";
      return phase;
    }
  };
}

/** Deterministic backchannel classifier: lexicon match or short utterance -> suppressed. */
function classifyBackchannel(
  signal: RealtimeTurnSignal,
  lexicon: ReadonlySet<string>,
  maxDurationMs: number
): { isBackchannel: boolean; confidence: number; reason: string } {
  const override = signal.metadata?.backchannel;
  const probability = clamp01(signal.probability ?? signal.audioLevel ?? 0.5);
  if (override === true) {
    return { isBackchannel: true, confidence: probability, reason: "explicit_backchannel" };
  }
  if (override === false) {
    return { isBackchannel: false, confidence: probability, reason: "explicit_barge_in" };
  }
  const text = signal.text?.trim().toLowerCase();
  if (text !== undefined && text.length > 0 && lexicon.has(text)) {
    return { isBackchannel: true, confidence: probability, reason: "backchannel_lexicon" };
  }
  if (signal.durationMs !== undefined && signal.durationMs > 0 && signal.durationMs <= maxDurationMs) {
    return { isBackchannel: true, confidence: probability, reason: "short_utterance" };
  }
  return { isBackchannel: false, confidence: probability, reason: "sustained_speech" };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}
