/**
 * Omega Realtime Media Quality  (protocol: omega-realtime-media-quality/v0)
 *
 * Makes a LIVE CONVERSATION *measurable* the way Terminal-Bench makes a coding
 * agent measurable: a pure, deterministic EVAL over a recorded conversation
 * event log. Given the `LiveConversationEvent[]` that a `LiveConversation`
 * surfaced (and nothing else), it scores the realtime media plane on the axes
 * that actually decide whether a voice/turn-taking agent feels good or broken:
 *
 *   - speculationHitRate   — how often the predictive pre-roll PAID OFF
 *                            (speculations that committed / speculations begun).
 *   - bargeInCorrectness    — when a human interrupted, did the agent actually
 *                            ROLL BACK its in-flight speculative turn (reversible),
 *                            or did it talk over them?
 *   - latencySloBreaches    — how many turns the latency governor judged BREACH /
 *                            DEGRADE (the agent was silently slow).
 *   - droppedLateFrames     — out-of-order / stale frames the conversation dropped.
 *   - transportErrors       — transport-layer faults that surfaced.
 *   - turnTakingFairness    — how evenly committed turns were distributed across
 *                            speakers (a hog / a never-heard participant is bad).
 *
 * COMPOSITION — READ-ONLY
 * -----------------------
 * This module imports ONLY the `LiveConversationEvent` discriminated union from
 * `live-conversation.ts` and the `LatencyDecision` shape (carried inside a
 * `latency_decision` event) from `realtime-latency-governor.ts`. It does NOT
 * reimplement the conversation, the semantic media plane, the governor, or the
 * turn-signal evaluator — it reads the events those organs already emitted:
 *
 *   - live-conversation.ts          — the event stream (speculation_begun /
 *                                     speculation_committed / speculation_rolled_back /
 *                                     turn_committed / barge_in / permission_blocked /
 *                                     late_frame_dropped / transport_error / backpressure /
 *                                     latency_decision …).
 *   - semantic-media-plane.ts       — speculation lifecycle: a COMMIT is a
 *                                     `resolveSpeculation(predictionHeld: true)` (the
 *                                     prediction HELD); a rollback is held=false.
 *   - realtime-latency-governor.ts  — the DEGRADE / BREACH verdict carried inside a
 *                                     `latency_decision` event's `decision`.
 *   - realtime-turn-signals.ts      — the barge-in (`interrupt_response`) that the
 *                                     conversation turns into a `barge_in` event.
 *
 * DETERMINISTIC — pure function of the event array; no clock, no I/O, no model.
 * Two identical logs always produce an identical score (see the determinism test).
 *
 * DEFAULT-OFF — this module exports only pure functions; nothing constructs or
 * runs automatically. A caller opts in by passing a recorded log to
 * `scoreMediaQuality`.
 */

import type { LiveConversationEvent } from "./live-conversation.js";
import type { LatencyDecisionKind } from "./realtime-latency-governor.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN constant — bump on breaking score-shape changes. */
export const OMEGA_REALTIME_MEDIA_QUALITY_PROTOCOL =
  "omega-realtime-media-quality/v0" as const;

// ---------------------------------------------------------------------------
// Sub-scores
// ---------------------------------------------------------------------------

/**
 * Predictive pre-roll effectiveness.
 *
 * `begun`     — number of `speculation_begun` events.
 * `committed` — number of `speculation_committed` events (the prediction HELD;
 *               the agent's early start was kept and routed).
 * `rolledBack`— number of `speculation_rolled_back` events (prediction missed /
 *               barge-in / leave — the speculative output was discarded).
 * `hitRate`   — committed / begun. `null` when nothing was speculated (no basis
 *               to score; NOT 0, which would falsely punish a non-speculating run).
 */
export interface SpeculationScore {
  readonly begun: number;
  readonly committed: number;
  readonly rolledBack: number;
  /** committed / begun, or `null` when `begun === 0`. */
  readonly hitRate: number | null;
}

/**
 * Barge-in handling correctness.
 *
 * A barge-in is CORRECT when the agent rolled back its in-flight speculative
 * turn in response (the human's interruption won — reversible, nothing talked
 * over them). It is INCORRECT when a `barge_in` fired but no corresponding
 * `speculation_rolled_back` was observed for that turn (the agent ignored the
 * interruption / kept its speculative output).
 *
 * `total`     — number of `barge_in` events.
 * `correct`   — barge-ins matched by a roll-back of the same turn's speculation.
 * `incorrect` — barge-ins with no matching roll-back.
 * `rate`      — correct / total, or `null` when there were no barge-ins.
 */
export interface BargeInScore {
  readonly total: number;
  readonly correct: number;
  readonly incorrect: number;
  /** correct / total, or `null` when `total === 0`. */
  readonly rate: number | null;
}

/**
 * Latency SLO outcomes, read from the governor's `latency_decision` events.
 *
 * `evaluated` — number of turns the governor evaluated (latency_decision count).
 * `pass`      — decisions with kind "PASS".
 * `degrade`   — decisions with kind "DEGRADE" (a stage blew its cap; cheaper path
 *               recommended for the next turn).
 * `breach`    — decisions with kind "BREACH" (glass-to-glass SLO exceeded — the
 *               headline "silently slow" failure).
 */
export interface LatencyScore {
  readonly evaluated: number;
  readonly pass: number;
  readonly degrade: number;
  readonly breach: number;
}

/**
 * Turn-taking fairness across speakers who actually committed turns.
 *
 * Measured over `turn_committed` events grouped by `agentId` (the participant
 * whose turn reached everyone). A single speaker hogging every turn, or a
 * participant who never gets a committed turn, is unfair.
 *
 * `speakers`  — number of DISTINCT speakers that committed at least one turn.
 * `turns`     — total committed turns counted.
 * `perSpeaker`— committed-turn count per speaker id (sorted descending count,
 *               then id, for deterministic ordering).
 * `fairness`  — normalized Shannon entropy of the turn distribution in [0,1]:
 *               1.0 = perfectly even across speakers, → 0 = one speaker hogs all.
 *               `null` when fewer than 2 distinct speakers committed (fairness is
 *               undefined for a single party — NOT 0, which would falsely penalize
 *               a legitimate one-agent monologue).
 */
export interface TurnTakingFairnessScore {
  readonly speakers: number;
  readonly turns: number;
  readonly perSpeaker: ReadonlyArray<{ readonly id: string; readonly count: number }>;
  /** Normalized entropy in [0,1], or `null` when `speakers < 2`. */
  readonly fairness: number | null;
}

// ---------------------------------------------------------------------------
// Top-level score
// ---------------------------------------------------------------------------

/**
 * The full media-quality score for one recorded conversation.
 *
 * Pure function of the event log — deterministic and side-effect-free.
 */
export interface MediaQualityScore {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_REALTIME_MEDIA_QUALITY_PROTOCOL;

  /** Total number of events scored (for provenance). */
  readonly eventCount: number;

  /** Predictive pre-roll effectiveness. */
  readonly speculationHitRate: SpeculationScore;

  /** Barge-in handling correctness. */
  readonly bargeInCorrectness: BargeInScore;

  /** Number of governor BREACH decisions (the headline SLO-breach count). */
  readonly latencySloBreaches: number;

  /** Full latency breakdown (pass / degrade / breach), for drill-down. */
  readonly latency: LatencyScore;

  /** Number of out-of-order / stale frames the conversation dropped. */
  readonly droppedLateFrames: number;

  /** Number of transport-layer errors that surfaced. */
  readonly transportErrors: number;

  /** Turn-taking fairness across committed-turn speakers. */
  readonly turnTakingFairness: TurnTakingFairnessScore;
}

// ---------------------------------------------------------------------------
// scoreMediaQuality — the pure eval
// ---------------------------------------------------------------------------

/**
 * Score the quality of a recorded live conversation from its event log.
 *
 * Composes the `LiveConversationEvent` union read-only; never re-runs the
 * conversation. Pure + deterministic: identical input → identical output.
 *
 * @param events  The append-only event log a `LiveConversation` surfaced
 *                (e.g. `conversation.events()`).
 */
export function scoreMediaQuality(
  events: readonly LiveConversationEvent[]
): MediaQualityScore {
  // --- Speculation lifecycle counts -------------------------------------
  let begun = 0;
  let committed = 0;
  let rolledBack = 0;

  // --- Barge-in correctness ---------------------------------------------
  // A barge-in is correct when a speculation_rolled_back follows for the SAME
  // turnIndex (the conversation rolls back on barge_in with reason "barge_in").
  // We track, per turnIndex, whether a roll-back was observed AFTER a barge_in.
  let bargeInTotal = 0;
  let bargeInCorrect = 0;
  // Turn indices that saw a barge_in but are still awaiting a roll-back match.
  // Map turnIndex -> count of unmatched barge-ins at that turn.
  const pendingBargeIns = new Map<number, number>();

  // --- Latency outcomes --------------------------------------------------
  let latEvaluated = 0;
  let latPass = 0;
  let latDegrade = 0;
  let latBreach = 0;

  // --- Reliability counters ---------------------------------------------
  let droppedLateFrames = 0;
  let transportErrors = 0;

  // --- Turn-taking fairness ---------------------------------------------
  const committedTurnsBySpeaker = new Map<string, number>();

  for (const event of events) {
    switch (event.type) {
      case "speculation_begun":
        begun++;
        break;

      case "speculation_committed":
        committed++;
        break;

      case "speculation_rolled_back": {
        rolledBack++;
        // If this roll-back was caused by a barge-in at this turn, credit a
        // pending barge-in as correctly handled.
        const pending = pendingBargeIns.get(event.turnIndex) ?? 0;
        if (event.reason === "barge_in" && pending > 0) {
          bargeInCorrect++;
          if (pending - 1 <= 0) {
            pendingBargeIns.delete(event.turnIndex);
          } else {
            pendingBargeIns.set(event.turnIndex, pending - 1);
          }
        }
        break;
      }

      case "barge_in":
        bargeInTotal++;
        pendingBargeIns.set(
          event.turnIndex,
          (pendingBargeIns.get(event.turnIndex) ?? 0) + 1
        );
        break;

      case "turn_committed":
        committedTurnsBySpeaker.set(
          event.agentId,
          (committedTurnsBySpeaker.get(event.agentId) ?? 0) + 1
        );
        break;

      case "latency_decision": {
        latEvaluated++;
        const kind: LatencyDecisionKind = event.decision.kind;
        if (kind === "PASS") {
          latPass++;
        } else if (kind === "DEGRADE") {
          latDegrade++;
        } else {
          latBreach++;
        }
        break;
      }

      case "late_frame_dropped":
        droppedLateFrames++;
        break;

      case "transport_error":
        transportErrors++;
        break;

      // Events that carry no quality signal for this eval are intentionally
      // ignored (permission_blocked, participant_left_mid_turn, backpressure,
      // transport_not_connected, endpoint_error). They are surfaced elsewhere;
      // counting them here would conflate fault categories.
      default:
        break;
    }
  }

  // Any barge-in still pending at end-of-log was NEVER matched by a roll-back —
  // the agent failed to interrupt its speculation. Count it as incorrect.
  let unmatchedBargeIns = 0;
  for (const count of pendingBargeIns.values()) {
    unmatchedBargeIns += count;
  }
  const bargeInIncorrect = unmatchedBargeIns;

  const speculationHitRate: SpeculationScore = {
    begun,
    committed,
    rolledBack,
    hitRate: begun > 0 ? committed / begun : null,
  };

  const bargeInCorrectness: BargeInScore = {
    total: bargeInTotal,
    correct: bargeInCorrect,
    incorrect: bargeInIncorrect,
    rate: bargeInTotal > 0 ? bargeInCorrect / bargeInTotal : null,
  };

  const latency: LatencyScore = {
    evaluated: latEvaluated,
    pass: latPass,
    degrade: latDegrade,
    breach: latBreach,
  };

  const turnTakingFairness = computeTurnTakingFairness(committedTurnsBySpeaker);

  return {
    protocol: OMEGA_REALTIME_MEDIA_QUALITY_PROTOCOL,
    eventCount: events.length,
    speculationHitRate,
    bargeInCorrectness,
    latencySloBreaches: latBreach,
    latency,
    droppedLateFrames,
    transportErrors,
    turnTakingFairness,
  };
}

// ---------------------------------------------------------------------------
// Turn-taking fairness — normalized Shannon entropy
// ---------------------------------------------------------------------------

/**
 * Compute fairness from a speaker -> committed-turn-count map.
 *
 * Uses normalized Shannon entropy H / log2(N):
 *  - A perfectly even split across N speakers → H = log2(N) → fairness = 1.
 *  - One speaker taking every turn → H = 0 → fairness = 0.
 *  - Fewer than 2 distinct speakers → fairness = null (undefined, not penalized).
 *
 * Deterministic: depends only on the counts. `perSpeaker` is sorted by count
 * descending then id ascending for stable output.
 */
function computeTurnTakingFairness(
  countsBySpeaker: ReadonlyMap<string, number>
): TurnTakingFairnessScore {
  const perSpeaker = [...countsBySpeaker.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => (b.count - a.count) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const speakers = perSpeaker.length;
  let turns = 0;
  for (const { count } of perSpeaker) {
    turns += count;
  }

  // Fairness is undefined for fewer than 2 distinct speakers (a monologue is not
  // "unfair"; there is no one to share with). Return null rather than a
  // misleading 0.
  if (speakers < 2 || turns === 0) {
    return { speakers, turns, perSpeaker, fairness: null };
  }

  // Shannon entropy of the turn-share distribution.
  let entropy = 0;
  for (const { count } of perSpeaker) {
    if (count <= 0) continue;
    const p = count / turns;
    entropy -= p * Math.log2(p);
  }
  const maxEntropy = Math.log2(speakers);
  // maxEntropy > 0 here because speakers >= 2.
  const fairness = entropy / maxEntropy;

  return { speakers, turns, perSpeaker, fairness };
}
