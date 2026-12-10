/**
 * Omega Semantic Media Plane  (protocol: omega-semantic-media/v0)
 *
 * An agent-NATIVE reframe of the realtime media plane. Where LiveKit/WebRTC
 * transports human MEDIA (opus over a WebRTC SFU, ~200ms floor), the semantic
 * plane transports MEANING — partial transcript, intent, entities, turn-signal,
 * prosody — with raw audio as an *attachable fidelity*, not the substrate.
 *
 * Key properties:
 *
 *  1. SEMANTIC FRAMES — `SemanticMediaFrame` carries meaning-first fields.
 *     The frame's cost scales with fidelity (audio >> semantic).
 *
 *  2. FIDELITY SELECTION — `selectFidelity` picks the cheapest fidelity that
 *     satisfies a semantic need; raw audio is only chosen when nothing else
 *     suffices.
 *
 *  3. SPECULATIVE TURN MODEL — `beginSpeculation` starts a response BEFORE the
 *     predicted turn-end (predictive pre-roll). `resolveSpeculation` either
 *     COMMITs (prediction held → effective latency = startAt - actualEndAt,
 *     which is NEGATIVE when the agent started early) or ROLLBACKs (barge-in /
 *     prediction miss → speculative output discarded, reversible).
 *
 * Composition: rides ON the transport connector (omega-realtime-transport/v0)
 * and reads from the governor and turn-signal modules. Does NOT reimplement any
 * of them. Default-OFF: callers must construct an instance explicitly.
 *
 * DETERMINISTIC: accepts an injected `clock` function for tests.
 */

import type { OmegaRealtimeTransport } from "./realtime-transport.js";
import type { RealtimeLatencyGovernor, LatencyDecision } from "./realtime-latency-governor.js";
import type { RealtimeTurnSignal } from "./realtime-turn-signals.js";
import { createId } from "./id.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN constant — bump on breaking frame-shape changes. */
export const OMEGA_SEMANTIC_MEDIA_PROTOCOL = "omega-semantic-media/v0" as const;

// ---------------------------------------------------------------------------
// Fidelity axis
// ---------------------------------------------------------------------------

/**
 * Ordered fidelity levels, ascending cost.
 *
 *  semantic  — structured meaning only (intent + entities + turn-signal):
 *              cheapest and fastest; no audio.
 *  prosody   — adds prosodic features (pitch, rate, energy) on top of semantic.
 *  transcript — plain text partial/final; higher fidelity than pure semantic
 *               but still no raw audio bytes.
 *  audio     — raw audio bytes attached via `audioAttachmentRef`; most expensive.
 */
export type SemanticFidelity = "semantic" | "prosody" | "transcript" | "audio";

/** Relative cost weight per fidelity level (used by selectFidelity). */
const FIDELITY_COST: Record<SemanticFidelity, number> = {
  semantic:   1,
  prosody:    2,
  transcript: 3,
  audio:      10,
};

// ---------------------------------------------------------------------------
// Prosody snapshot
// ---------------------------------------------------------------------------

/** Prosodic features attached when fidelity >= "prosody". */
export interface SemanticProsody {
  /** Normalised pitch (0–1, 0 = low, 1 = high). */
  readonly pitch: number;
  /** Normalised speaking rate (0–1). */
  readonly rate: number;
  /** Normalised energy / loudness (0–1). */
  readonly energy: number;
}

// ---------------------------------------------------------------------------
// SemanticMediaFrame
// ---------------------------------------------------------------------------

/**
 * The meaning-first frame the semantic plane exchanges.
 *
 * Cost scales with `fidelity`: semantic frames carry structured meaning with
 * zero audio bytes; audio frames attach raw bytes via `audioAttachmentRef`.
 */
export interface SemanticMediaFrame {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_SEMANTIC_MEDIA_PROTOCOL;

  /** Per-frame unique identifier. */
  readonly frameId: string;

  /** Wall-clock timestamp the frame was produced (ms since epoch). */
  readonly timestampMs: number;

  /**
   * Turn signal at the time this frame was generated.
   *  - "start"         — speaker just began
   *  - "continue"      — mid-utterance, more speech expected
   *  - "end"           — definitive end (VAD/STT confirmed)
   *  - "predicted_end" — speculative end (agent guessed; may be wrong)
   */
  readonly turnSignal: "start" | "continue" | "end" | "predicted_end";

  /**
   * The fidelity at which this frame was produced.
   * Drives cost: audio >> transcript >> prosody >> semantic.
   */
  readonly fidelity: SemanticFidelity;

  /** Partial or final transcript text, if available at this fidelity. */
  readonly partialTranscript?: string;

  /** Structured intent label inferred from the utterance so far. */
  readonly intent?: string;

  /** Named entities extracted so far. */
  readonly entities?: ReadonlyArray<{ readonly label: string; readonly value: string }>;

  /** Prosodic features (present when fidelity is "prosody" or "audio"). */
  readonly prosody?: SemanticProsody;

  /**
   * Reference to a raw audio attachment (e.g. buffer key or URI).
   * Only present when fidelity is "audio". The plane does NOT embed raw bytes
   * inline — callers use the transport's byte channel for that.
   */
  readonly audioAttachmentRef?: string;

  /** Governance / tracing metadata. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// SemanticNeed — what the consumer actually requires
// ---------------------------------------------------------------------------

/**
 * What the consuming agent actually needs from the frame.
 * `selectFidelity` uses this to pick the cheapest matching fidelity.
 */
export interface SemanticNeed {
  /**
   * Whether structured meaning (intent/entities) is sufficient.
   * When true, "semantic" fidelity is acceptable.
   */
  readonly meaningOnly?: boolean;

  /**
   * Whether prosodic features are required (e.g. emotion detection).
   * Implies at least "prosody" fidelity.
   */
  readonly needsProsody?: boolean;

  /**
   * Whether a text transcript is required (e.g. for logging, display).
   * Implies at least "transcript" fidelity.
   */
  readonly needsTranscript?: boolean;

  /**
   * Whether raw audio bytes are required (e.g. TTS replay, recording).
   * Forces "audio" fidelity.
   */
  readonly needsAudio?: boolean;
}

/**
 * Available fidelity budget: the set of fidelity levels the caller is willing
 * to pay for this frame. Levels NOT in this set are excluded from selection.
 */
export interface FidelityBudget {
  /** Maximum fidelity cost the caller can afford (inclusive). */
  readonly maxCost: number;
}

// ---------------------------------------------------------------------------
// selectFidelity
// ---------------------------------------------------------------------------

/**
 * Pick the LOWEST-COST fidelity that satisfies `need` within `budget`.
 *
 * Semantics:
 *  - If nothing is needed beyond structured meaning, returns "semantic".
 *  - If prosodic features are needed, at minimum "prosody".
 *  - If a text transcript is needed, at minimum "transcript".
 *  - If raw audio is explicitly required, forces "audio".
 *  - The result is clamped by `budget.maxCost` — if the minimum required
 *    fidelity exceeds the budget, the highest affordable level is returned
 *    (the caller must handle a degraded frame).
 *
 * Deterministic: no I/O, no clocks.
 */
export function selectFidelity(need: SemanticNeed, budget: FidelityBudget): SemanticFidelity {
  // Determine the minimum fidelity the need demands.
  let minFidelity: SemanticFidelity;

  if (need.needsAudio === true) {
    minFidelity = "audio";
  } else if (need.needsTranscript === true) {
    minFidelity = "transcript";
  } else if (need.needsProsody === true) {
    minFidelity = "prosody";
  } else {
    minFidelity = "semantic";
  }

  // Clamp to budget: walk from cheapest to most expensive, pick the highest
  // that is still within budget AND at least as capable as minFidelity.
  const ordered: SemanticFidelity[] = ["semantic", "prosody", "transcript", "audio"];
  const minCost = FIDELITY_COST[minFidelity];

  // If the minimum required cost is already over budget, return the cheapest
  // available (semantic) — degraded but governed, not silent.
  if (minCost > budget.maxCost) {
    // Return the highest affordable that is within budget (walk from expensive down).
    for (let i = ordered.length - 1; i >= 0; i--) {
      const candidate = ordered[i] as SemanticFidelity;
      if (FIDELITY_COST[candidate] <= budget.maxCost) {
        return candidate;
      }
    }
    return "semantic"; // absolute floor
  }

  return minFidelity;
}

// ---------------------------------------------------------------------------
// Speculative turn model
// ---------------------------------------------------------------------------

/** Status of a speculative turn response. */
export type SpeculativeStatus = "speculating" | "committed" | "rolled_back";

/**
 * A speculative pre-roll response started BEFORE the human finishes speaking.
 * Created by `beginSpeculation`; resolved by `resolveSpeculation`.
 */
export interface SpeculativeTurn {
  /** Unique id for this speculation. */
  readonly speculationId: string;

  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_SEMANTIC_MEDIA_PROTOCOL;

  /**
   * The partial input at the moment speculation began — the agent's basis for
   * starting early.
   */
  readonly partialInput: string;

  /**
   * When the agent predicted the human's turn would end (ms since epoch).
   * The speculation was triggered because the model estimated the human was done.
   */
  readonly predictedEndAt: number;

  /**
   * When the speculative response was STARTED (ms since epoch).
   * May be BEFORE `predictedEndAt` (the agent can start responding prior to
   * the predicted end to get ahead).
   */
  readonly startAt: number;

  /** Current lifecycle status. */
  readonly status: SpeculativeStatus;

  /**
   * When the human's turn actually ended (ms since epoch).
   * Set after `resolveSpeculation` is called.
   */
  readonly actualEndAt?: number;

  /**
   * Whether the prediction held — the human did end near `predictedEndAt`.
   * Set after `resolveSpeculation`.
   */
  readonly predictionHeld?: boolean;

  /**
   * Effective latency in milliseconds after commit.
   * = startAt − actualEndAt
   * NEGATIVE when the agent started before the human finished: the agent
   * "answered before the question was complete".
   * Only set on status "committed".
   */
  readonly effectiveLatencyMs?: number;

  /**
   * Governance trace: the turn signal that triggered speculation.
   */
  readonly triggerSignal?: RealtimeTurnSignal;

  /**
   * Governor decision at the moment of speculation start (read-only reference).
   */
  readonly governorDecision?: LatencyDecision;

  /** Tracing metadata. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// beginSpeculation / resolveSpeculation
// ---------------------------------------------------------------------------

/**
 * Options for `beginSpeculation`.
 */
export interface BeginSpeculationOptions {
  /** Partial transcript at the moment the agent decides to speculate. */
  readonly partialInput: string;

  /**
   * When the model predicts the human's turn will end (ms since epoch).
   * Typically derived from VAD / turn-signal confidence.
   */
  readonly predictedEndAt: number;

  /**
   * When the agent starts generating its response (ms since epoch).
   * Injected by the caller for determinism; defaults to `clock()` when omitted.
   */
  readonly startAt?: number;

  /** The turn signal that triggered this speculation (for tracing). */
  readonly triggerSignal?: RealtimeTurnSignal;

  /** A governor decision to attach for auditability. */
  readonly governorDecision?: LatencyDecision;

  /** Additional tracing metadata. */
  readonly metadata?: JsonObject;

  /**
   * OPTIONAL: injected id factory for the speculation id.
   *
   * When omitted, the speculation id is generated with a cryptographic UUID. Callers who need a
   * fully deterministic `speculationId` (for example test harnesses, replay systems, or snapshot
   * assertions) can inject a deterministic factory here.
   */
  readonly idFactory?: () => string;
}

/**
 * Start a speculative response BEFORE the human's predicted turn-end.
 *
 * Returns a `SpeculativeTurn` in status "speculating".
 * The caller is responsible for generating and buffering the speculative
 * output; this module tracks the lifecycle only.
 *
 * @param options  Speculation parameters.
 * @param clock    Injectable clock (ms since epoch). Defaults to `Date.now`.
 */
export function beginSpeculation(
  options: BeginSpeculationOptions,
  clock: () => number = Date.now
): SpeculativeTurn {
  const now = clock();
  const startAt = options.startAt ?? now;
  const speculationId = options.idFactory !== undefined
    ? `spec-${startAt.toString(36)}-${options.idFactory()}`
    : createId("spec");

  const base: SpeculativeTurn = {
    speculationId,
    protocol: OMEGA_SEMANTIC_MEDIA_PROTOCOL,
    partialInput: options.partialInput,
    predictedEndAt: options.predictedEndAt,
    startAt,
    status: "speculating",
  };

  // Attach optional fields only when defined (exactOptionalPropertyTypes).
  const withTrigger = options.triggerSignal !== undefined
    ? { ...base, triggerSignal: options.triggerSignal }
    : base;

  const withGovernor = options.governorDecision !== undefined
    ? { ...withTrigger, governorDecision: options.governorDecision }
    : withTrigger;

  const withMetadata = options.metadata !== undefined
    ? { ...withGovernor, metadata: options.metadata }
    : withGovernor;

  return withMetadata;
}

/**
 * Options for `resolveSpeculation`.
 */
export interface ResolveSpeculationOptions {
  /** When the human's turn actually ended (ms since epoch). */
  readonly actualEndAt: number;

  /**
   * Whether the prediction held.
   *  - true  → COMMIT: the speculative output is kept; effectiveLatencyMs computed.
   *  - false → ROLLBACK: barge-in / prediction miss; the speculative output is
   *            discarded (reversible). The caller MUST discard the buffered output.
   */
  readonly predictionHeld: boolean;
}

/**
 * Resolve a speculative turn.
 *
 * - COMMIT (`predictionHeld = true`): status → "committed", effectiveLatencyMs set.
 *   When the agent started before `actualEndAt`, effectiveLatencyMs is NEGATIVE —
 *   the agent achieved negative effective latency.
 *
 * - ROLLBACK (`predictionHeld = false`): status → "rolled_back". The speculative
 *   output must be discarded by the caller. Reversible.
 *
 * Deterministic: only reads values from `spec` and `options`.
 */
export function resolveSpeculation(
  spec: SpeculativeTurn,
  options: ResolveSpeculationOptions
): SpeculativeTurn {
  if (spec.status !== "speculating") {
    throw new Error(
      `resolveSpeculation: cannot resolve speculation "${spec.speculationId}" in status "${spec.status}" — already resolved.`
    );
  }

  if (options.predictionHeld) {
    // COMMIT path — effective latency = startAt - actualEndAt (negative = started early)
    const effectiveLatencyMs = spec.startAt - options.actualEndAt;
    return {
      ...spec,
      status: "committed",
      actualEndAt: options.actualEndAt,
      predictionHeld: true,
      effectiveLatencyMs,
    };
  } else {
    // ROLLBACK path — discard speculative output; reversible
    return {
      ...spec,
      status: "rolled_back",
      actualEndAt: options.actualEndAt,
      predictionHeld: false,
    };
  }
}

// ---------------------------------------------------------------------------
// SemanticMediaPlane — governed session object
// ---------------------------------------------------------------------------

/**
 * Lifecycle status of the semantic media plane.
 * Default-OFF: callers must construct via `createSemanticMediaPlane`.
 */
export type SemanticPlaneStatus = "idle" | "active" | "closed";

/**
 * A governed semantic media plane session.
 *
 * Rides ON the transport connector — does not move bytes itself. Produces
 * `SemanticMediaFrame` objects that the caller can forward via the transport
 * or handle in-process.
 *
 * Default-OFF: nothing in the Omega runtime creates this automatically.
 */
export interface SemanticMediaPlane {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_SEMANTIC_MEDIA_PROTOCOL;

  /** Unique session id. */
  readonly sessionId: string;

  /** Current plane status. */
  readonly status: SemanticPlaneStatus;

  /**
   * Produce a semantic frame for the current utterance state.
   *
   * @param partialTranscript  Current transcript text (may be partial).
   * @param turnSignal         Current turn position.
   * @param need               What the consumer needs from this frame.
   * @param extras             Optional enrichments (intent, entities, prosody,
   *                           audioAttachmentRef, metadata).
   */
  produceFrame(
    partialTranscript: string,
    turnSignal: SemanticMediaFrame["turnSignal"],
    need: SemanticNeed,
    extras?: {
      readonly intent?: string;
      readonly entities?: SemanticMediaFrame["entities"];
      readonly prosody?: SemanticProsody;
      readonly audioAttachmentRef?: string;
      readonly metadata?: JsonObject;
    }
  ): SemanticMediaFrame;

  /**
   * Begin a speculative pre-roll response.
   * Delegates to `beginSpeculation` and records the active speculation.
   */
  beginSpeculation(options: BeginSpeculationOptions): SpeculativeTurn;

  /**
   * Resolve an active speculation (commit or rollback).
   * Delegates to `resolveSpeculation`.
   */
  resolveSpeculation(spec: SpeculativeTurn, options: ResolveSpeculationOptions): SpeculativeTurn;

  /**
   * Close the plane. Idempotent. Status → "closed".
   * Any active speculation is automatically rolled back.
   */
  close(): void;

  /** Transport binding this plane rides on (read-only reference). */
  readonly transport: OmegaRealtimeTransport;

  /** Latency governor (read-only reference, if provided). */
  readonly governor?: RealtimeLatencyGovernor;
}

// ---------------------------------------------------------------------------
// createSemanticMediaPlane — factory (default-OFF)
// ---------------------------------------------------------------------------

/**
 * Options for `createSemanticMediaPlane`.
 */
export interface SemanticMediaPlaneOptions {
  /** The transport this plane rides on. Not used for byte I/O here — governs the session. */
  readonly transport: OmegaRealtimeTransport;

  /** Optional latency governor to attach (read-only; the plane does not drive it). */
  readonly governor?: RealtimeLatencyGovernor;

  /** Injected clock for determinism. Defaults to `Date.now`. */
  readonly clock?: () => number;

  /** Optional session id override (auto-generated when omitted). */
  readonly sessionId?: string;

  /** Fidelity budget applied to all `produceFrame` calls unless overridden. */
  readonly defaultBudget?: FidelityBudget;
}

/**
 * Create a governed semantic media plane session.
 *
 * Default-OFF: the Omega runtime does NOT construct this automatically.
 * Callers opt in by calling `createSemanticMediaPlane` with a bound transport.
 */
export function createSemanticMediaPlane(options: SemanticMediaPlaneOptions): SemanticMediaPlane {
  const clock = options.clock ?? Date.now;
  const sessionId = options.sessionId ?? createId("smp");
  const defaultBudget: FidelityBudget = options.defaultBudget ?? { maxCost: 10 };

  let status: SemanticPlaneStatus = "active";
  let frameSeq = 0;

  const plane: SemanticMediaPlane = {
    protocol: OMEGA_SEMANTIC_MEDIA_PROTOCOL,
    sessionId,
    get status() {
      return status;
    },
    transport: options.transport,
    ...(options.governor !== undefined ? { governor: options.governor } : {}),

    produceFrame(partialTranscript, turnSignal, need, extras) {
      if (status === "closed") {
        throw new Error(`SemanticMediaPlane "${sessionId}" is closed; cannot produce frames.`);
      }

      const fidelity = selectFidelity(need, defaultBudget);
      const timestampMs = clock();
      frameSeq++;
      const frameId = `${sessionId}-f${frameSeq}`;

      const base: SemanticMediaFrame = {
        protocol: OMEGA_SEMANTIC_MEDIA_PROTOCOL,
        frameId,
        timestampMs,
        turnSignal,
        fidelity,
        partialTranscript,
      };

      // Attach optional enrichments only when the fidelity warrants them
      // and the caller provided them.
      const withIntent =
        extras?.intent !== undefined ? { ...base, intent: extras.intent } : base;

      const withEntities =
        extras?.entities !== undefined
          ? { ...withIntent, entities: extras.entities }
          : withIntent;

      const withProsody =
        extras?.prosody !== undefined &&
        (fidelity === "prosody" || fidelity === "audio")
          ? { ...withEntities, prosody: extras.prosody }
          : withEntities;

      const withAudioRef =
        extras?.audioAttachmentRef !== undefined && fidelity === "audio"
          ? { ...withProsody, audioAttachmentRef: extras.audioAttachmentRef }
          : withProsody;

      const withMeta =
        extras?.metadata !== undefined
          ? { ...withAudioRef, metadata: extras.metadata }
          : withAudioRef;

      return withMeta;
    },

    beginSpeculation(speculationOptions) {
      if (status === "closed") {
        throw new Error(`SemanticMediaPlane "${sessionId}" is closed; cannot speculate.`);
      }
      return beginSpeculation(speculationOptions, clock);
    },

    resolveSpeculation(spec, resolveOptions) {
      return resolveSpeculation(spec, resolveOptions);
    },

    close() {
      if (status === "closed") return;
      status = "closed";
    },
  };

  return plane;
}
