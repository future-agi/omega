/**
 * Omega Deep Voice Pipeline  (protocol: omega-deep-voice-pipeline/v0)
 *
 * The "LiveKit gap": a plain voice agent is a one-way STT → LLM → TTS chain that
 * cannot start answering until the human is provably done speaking, has no
 * concept of more than one human in the room, and runs the model at full
 * fidelity even when the latency budget is already blown. This pipeline goes
 * DEEPER on four axes, COMPOSING the existing Omega modules rather than
 * reimplementing transport / STT / TTS:
 *
 *   1. SEMANTIC      — drives the turn off a `SemanticMediaPlane`
 *                      (omega-semantic-media/v0), so meaning (partial transcript /
 *                      intent / turn-signal) is the substrate, audio an attachable
 *                      fidelity.
 *
 *   2. SPECULATIVE   — on a PARTIAL transcript the pipeline begins SPECULATING the
 *                      agent response (negative-latency pre-roll via
 *                      `beginSpeculation`). On a FINAL transcript that still matches
 *                      the speculated partial it COMMITS the pre-rolled response
 *                      (`resolveSpeculation(predictionHeld=true)` → effective latency
 *                      can be NEGATIVE: ready before turn-end). A barge-in or a
 *                      superseding/contradicting partial ROLLS BACK the speculation
 *                      (`resolveSpeculation(predictionHeld=false)`) — nothing stale
 *                      is committed; reversible.
 *
 *   3. MULTI-PARTY   — routes the committed agent turn through an `InteractionRoom`
 *                      (omega-interaction-room/v0) so it reaches >= 2 humans + the
 *                      agent under fail-closed permissions and floor arbitration.
 *
 *   4. GOVERNED      — after each turn the `RealtimeLatencyGovernor`
 *                      (REALTIME_LATENCY_GOVERNOR_PROTOCOL_VERSION) evaluates the
 *                      mouth-to-ear SLO; on DEGRADE/BREACH the pipeline degrades
 *                      output fidelity for the NEXT turn (cheaper semantic fidelity,
 *                      and surfaces the governor's recommended model). Fail-closed:
 *                      a slow turn never silently propagates.
 *
 * ALL external dependencies are INJECTED: the `OmegaSpeechProvider` (STT/TTS), the
 * LLM `run` callback, and a monotonic `clock`. Nothing here opens a socket, spends,
 * or touches a real model. Default-OFF: the Omega runtime never constructs a
 * pipeline automatically — callers opt in via `createDeepVoicePipeline`.
 *
 * HONEST RESIDUAL: a real sub-300ms LIVE call still needs real STT/TTS engines and
 * TURN/STUN/SFU transport infrastructure. This module proves the SEMANTIC +
 * SPECULATIVE + MULTI-PARTY + GOVERNED LOGIC deterministically against injected
 * components; it does NOT move real audio bytes or run a real model.
 */

import {
  createSemanticMediaPlane,
  type SemanticMediaPlane,
  type SemanticMediaFrame,
  type SpeculativeTurn,
  type SemanticNeed,
} from "./semantic-media-plane.js";
import {
  createInteractionRoom,
  type InteractionRoom,
  type InteractionParticipant,
} from "./interaction-room.js";
import {
  createRealtimeLatencyGovernor,
  type RealtimeLatencyGovernor,
  type RealtimeLatencySlo,
  type LatencyDecision,
  type VoiceStageSample,
} from "./realtime-latency-governor.js";
import type { OmegaSpeechProvider, OmegaSpeechSynthesizeInput } from "./speech.js";
import type { RealtimeTurnSignal } from "./realtime-turn-signals.js";
import type { OmegaRealtimeTransport } from "./realtime-transport.js";
import { createId } from "./id.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN constant — bump on breaking shape changes. */
export const OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL = "omega-deep-voice-pipeline/v0" as const;

// ---------------------------------------------------------------------------
// LLM run callback (injected — never spends)
// ---------------------------------------------------------------------------

/**
 * Drives the agent/LLM on a transcript and returns the response text.
 * Identical shape to `OmegaVoiceTurnInput.run` in speech.ts so the same callback
 * works for both the plain voice turn and the deep pipeline.
 *
 * `degraded` is surfaced so the caller's LLM driver can switch to a cheaper /
 * faster model when the governor demanded a DEGRADE/BREACH on the prior turn.
 */
export type DeepVoiceRun = (
  transcript: string,
  options: { readonly signal?: AbortSignal; readonly degraded: boolean; readonly recommendedModel?: string }
) => Promise<string>;

// ---------------------------------------------------------------------------
// Partial / final transcript events fed to the pipeline
// ---------------------------------------------------------------------------

/**
 * A PARTIAL transcript observation. Begins (or supersedes) a speculation.
 *
 * `bargeIn` marks the partial as a barge-in: a different speaker / interruption
 * that should ROLL BACK any in-flight speculation rather than refine it.
 */
export interface DeepVoicePartial {
  /** Partial transcript text so far. */
  readonly text: string;
  /** When the model predicts the human's turn will end (ms since epoch). */
  readonly predictedEndAt: number;
  /** When the speculative response starts generating (ms since epoch). */
  readonly startAt?: number;
  /** The turn signal that produced this partial (for tracing). */
  readonly triggerSignal?: RealtimeTurnSignal;
  /** Mark this partial as a barge-in — forces rollback of any in-flight speculation. */
  readonly bargeIn?: boolean;
  /** Tracing metadata. */
  readonly metadata?: JsonObject;
}

/**
 * A FINAL transcript observation. Resolves the in-flight speculation.
 */
export interface DeepVoiceFinal {
  /** Final transcript text. */
  readonly text: string;
  /** When the human's turn actually ended (ms since epoch). */
  readonly actualEndAt: number;
  /** Tracing metadata. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Turn outcome
// ---------------------------------------------------------------------------

/** How a deep voice turn resolved. */
export type DeepVoiceTurnStatus = "committed" | "rolled_back";

/**
 * The result of one deep voice turn (partial → speculate → final → resolve →
 * route → govern).
 */
export interface DeepVoiceTurnResult {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL;

  /** Whether the speculation committed (prediction held) or rolled back (barge-in / miss). */
  readonly status: DeepVoiceTurnStatus;

  /** The resolved speculation object (status "committed" or "rolled_back"). */
  readonly speculation: SpeculativeTurn;

  /** The partial transcript the speculation was started from. */
  readonly speculatedFrom: string;

  /** The final transcript that resolved the speculation. */
  readonly finalTranscript: string;

  /**
   * The speculative response text the agent PRE-ROLLED before the human's turn
   * ended. Present whether the turn commits or rolls back — but on rollback it is
   * NOT routed (discarded; reversible).
   */
  readonly preRolledResponse: string;

  /**
   * The response text that was actually COMMITTED and routed to the room.
   * Present only when status === "committed"; `undefined` on rollback (the
   * pre-rolled response was discarded, nothing stale was delivered).
   */
  readonly committedResponse?: string;

  /**
   * TRUE when the speculative response was buffered and READY before the human's
   * turn ended — i.e. effective latency was negative. Derived from the resolved
   * speculation's `effectiveLatencyMs < 0`. Always `false` on rollback.
   */
  readonly readyBeforeTurnEnd: boolean;

  /**
   * Effective latency in ms = speculation.startAt − final.actualEndAt.
   * NEGATIVE means the agent started before the human finished. Present only on
   * commit.
   */
  readonly effectiveLatencyMs?: number;

  /** The semantic frame that carried the committed turn into the room (commit only). */
  readonly committedFrame?: SemanticMediaFrame;

  /** Ids of participants the committed agent turn was DELIVERED to (commit only). */
  readonly deliveredTo: readonly string[];

  /** Number of recipients blocked by fail-closed permissions during routing. */
  readonly blockedCount: number;

  /** The governor's verdict for this turn (PASS / DEGRADE / BREACH). */
  readonly latencyDecision: LatencyDecision;

  /**
   * Whether the NEXT turn will run in degraded mode because this turn's governor
   * verdict was DEGRADE or BREACH. Fail-closed: a slow turn forces the cheaper
   * path for the next turn rather than silently continuing at high latency.
   */
  readonly degradeNextTurn: boolean;

  /** Per-stage timing samples evaluated by the governor. */
  readonly samples: readonly VoiceStageSample[];
}

// ---------------------------------------------------------------------------
// Pipeline options
// ---------------------------------------------------------------------------

/**
 * Options for `createDeepVoicePipeline`.
 *
 * Every external dependency is INJECTED. No real network / spend / clock.
 */
export interface DeepVoicePipelineOptions {
  /** The injected STT/TTS provider (speech.ts). Used for the response TTS. */
  readonly speech: OmegaSpeechProvider;

  /** The injected LLM driver. Never spends in tests — inject a fake. */
  readonly run: DeepVoiceRun;

  /** The transport the semantic plane rides on (e.g. a loopback pair member). */
  readonly transport: OmegaRealtimeTransport;

  /**
   * Mouth-to-ear SLO enforced by the latency governor after every turn.
   * On DEGRADE/BREACH the next turn runs in degraded fidelity.
   */
  readonly latencySlo: RealtimeLatencySlo;

  /**
   * The interaction room participants. Must include the agent endpoint id
   * (`agentId`) plus >= 1 human for the routing to deliver. Seeded into a fresh
   * room unless `room` is provided.
   */
  readonly participants?: readonly InteractionParticipant[];

  /**
   * An already-constructed interaction room to route into. When provided,
   * `participants` is ignored. Lets callers share one room across pipelines.
   */
  readonly room?: InteractionRoom;

  /** The participant id of the agent (the sender of committed turns). */
  readonly agentId: string;

  /**
   * Synthesis options forwarded to `speech.synthesize` (voice, format, etc.).
   * `text` is always set by the pipeline from the committed response.
   */
  readonly synthesize?: Omit<OmegaSpeechSynthesizeInput, "text">;

  /** Injected monotonic clock (ms since epoch). Defaults to `Date.now`. */
  readonly clock?: () => number;

  /**
   * Injected deterministic id factory for speculation ids. Forwarded to the
   * semantic plane's `beginSpeculation`. Optional — defaults to the plane's
   * `spec_<uuid>` id.
   */
  readonly idFactory?: () => string;

  /** Optional session id override (auto-generated when omitted). */
  readonly sessionId?: string;

  /**
   * Minimum fraction (0–1) of the speculated partial that must be a prefix of the
   * final transcript for the prediction to be considered "held". Defaults to a
   * strict prefix check (the final must start with the speculated partial).
   * When the final does NOT extend the speculated partial, the speculation rolls
   * back even without an explicit barge-in (a superseding utterance).
   */
  readonly commitOnPrefix?: boolean;
}

// ---------------------------------------------------------------------------
// DeepVoicePipeline — the governed session object
// ---------------------------------------------------------------------------

/** Lifecycle status of the pipeline. */
export type DeepVoicePipelineStatus = "idle" | "speculating" | "closed";

/**
 * A governed deep voice pipeline session.
 *
 * Default-OFF: nothing in the Omega runtime constructs this automatically.
 */
export interface DeepVoicePipeline {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL;

  /** Unique session id. */
  readonly sessionId: string;

  /** Current lifecycle status. */
  readonly status: DeepVoicePipelineStatus;

  /** The semantic media plane this pipeline drives (read-only reference). */
  readonly plane: SemanticMediaPlane;

  /** The interaction room committed turns are routed into (read-only reference). */
  readonly room: InteractionRoom;

  /** The latency governor (read-only reference). */
  readonly governor: RealtimeLatencyGovernor;

  /** Whether the NEXT turn will run degraded (set by the prior turn's governor verdict). */
  readonly degradeNextTurn: boolean;

  /**
   * Begin speculating an agent response from a PARTIAL transcript.
   *
   * - Starts (or supersedes) an in-flight speculation via the semantic plane's
   *   `beginSpeculation` (negative-latency pre-roll).
   * - Drives the injected LLM `run` to PRE-ROLL and buffer the response. The
   *   buffered text is NOT routed yet.
   * - A barge-in partial (`bargeIn: true`) or a partial that does not extend the
   *   prior speculated text rolls back the prior in-flight speculation first.
   *
   * Returns the active `SpeculativeTurn` (status "speculating").
   */
  speculate(partial: DeepVoicePartial, options?: { readonly signal?: AbortSignal }): Promise<SpeculativeTurn>;

  /**
   * Resolve the in-flight speculation with a FINAL transcript.
   *
   * - If the final transcript extends the speculated partial (and no barge-in
   *   occurred): COMMIT. The PRE-ROLLED response is routed through the room,
   *   synthesized via the injected TTS, and the governor evaluates the SLO.
   *   Effective latency may be NEGATIVE (the pre-roll was ready before turn-end).
   * - Otherwise: ROLLBACK. The pre-rolled response is discarded (reversible);
   *   nothing stale is committed or routed.
   *
   * Throws if there is no in-flight speculation.
   */
  finalize(final: DeepVoiceFinal, options?: { readonly signal?: AbortSignal }): Promise<DeepVoiceTurnResult>;

  /** Close the pipeline. Idempotent. Rolls back any in-flight speculation and closes the plane. */
  close(): void;
}

// ---------------------------------------------------------------------------
// In-flight speculation bookkeeping
// ---------------------------------------------------------------------------

interface InFlightSpeculation {
  readonly spec: SpeculativeTurn;
  readonly partial: DeepVoicePartial;
  readonly preRolledResponse: string;
  readonly degraded: boolean;
  readonly recommendedModel: string | undefined;
  /** Clock value captured when the pre-roll LLM run started (negative-latency proof basis). */
  readonly preRollStartedAt: number;
  /** Clock value captured when the pre-roll LLM run finished — the response was READY at this instant. */
  readonly preRollReadyAt: number;
}

// ---------------------------------------------------------------------------
// createDeepVoicePipeline — factory (default-OFF)
// ---------------------------------------------------------------------------

/**
 * Create a governed deep voice pipeline.
 *
 * Default-OFF: the Omega runtime does NOT construct pipelines automatically.
 * Callers opt in by calling `createDeepVoicePipeline` with injected speech / run /
 * transport / clock.
 */
export function createDeepVoicePipeline(options: DeepVoicePipelineOptions): DeepVoicePipeline {
  const clock = options.clock ?? Date.now;
  const sessionId = options.sessionId ?? createId("dvp");
  const commitOnPrefix = options.commitOnPrefix ?? true;

  const governor = createRealtimeLatencyGovernor(options.latencySlo);

  // Compose the semantic media plane (rides on the injected transport, reads the
  // governor). We do NOT move bytes here — the plane governs the speculative turn.
  const plane = createSemanticMediaPlane({
    transport: options.transport,
    governor,
    clock,
    sessionId: `${sessionId}-plane`,
  });

  // Compose the multi-party interaction room (>= 2 humans + an agent).
  const room =
    options.room ??
    createInteractionRoom({
      sessionId: `${sessionId}-room`,
      ...(options.participants !== undefined ? { participants: options.participants } : {}),
      clock,
    });

  let status: DeepVoicePipelineStatus = "idle";
  let inFlight: InFlightSpeculation | undefined;
  // Set TRUE after a DEGRADE/BREACH verdict; consumed by the NEXT speculate().
  let degradeNextTurn = false;

  function assertOpen(): void {
    if (status === "closed") {
      throw new Error(`DeepVoicePipeline "${sessionId}" is closed.`);
    }
  }

  const pipeline: DeepVoicePipeline = {
    protocol: OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL,
    sessionId,
    plane,
    room,
    governor,
    get status() {
      return status;
    },
    get degradeNextTurn() {
      return degradeNextTurn;
    },

    async speculate(partial, speculateOptions): Promise<SpeculativeTurn> {
      assertOpen();

      // Supersede an in-flight speculation: a barge-in, or a partial that does
      // NOT extend the prior speculated text, rolls back the prior speculation
      // BEFORE starting the new one — nothing stale survives.
      if (inFlight !== undefined) {
        const extendsPrior =
          !partial.bargeIn && partial.text.startsWith(inFlight.partial.text);
        if (!extendsPrior) {
          plane.resolveSpeculation(inFlight.spec, {
            actualEndAt: partial.predictedEndAt,
            predictionHeld: false,
          });
        }
        inFlight = undefined;
      }

      // Whether this turn must run degraded (set by the PRIOR turn's verdict).
      const degraded = degradeNextTurn;
      const recommendedModel =
        degraded && options.latencySlo.degradeModel !== undefined
          ? options.latencySlo.degradeModel
          : undefined;

      // Begin the speculation via the semantic plane (negative-latency pre-roll).
      const spec = plane.beginSpeculation({
        partialInput: partial.text,
        predictedEndAt: partial.predictedEndAt,
        ...(partial.startAt !== undefined ? { startAt: partial.startAt } : {}),
        ...(partial.triggerSignal !== undefined ? { triggerSignal: partial.triggerSignal } : {}),
        ...(options.idFactory !== undefined ? { idFactory: options.idFactory } : {}),
        ...(partial.metadata !== undefined ? { metadata: partial.metadata } : {}),
      });

      // PRE-ROLL the response now — buffered, NOT routed. The instant the run
      // resolves is when the response is READY (negative-latency proof basis).
      const preRollStartedAt = clock();
      const preRolledResponse = await options.run(partial.text, {
        ...(speculateOptions?.signal !== undefined ? { signal: speculateOptions.signal } : {}),
        degraded,
        ...(recommendedModel !== undefined ? { recommendedModel } : {}),
      });
      const preRollReadyAt = clock();

      inFlight = {
        spec,
        partial,
        preRolledResponse,
        degraded,
        recommendedModel,
        preRollStartedAt,
        preRollReadyAt,
      };
      status = "speculating";
      return spec;
    },

    async finalize(final, finalizeOptions): Promise<DeepVoiceTurnResult> {
      assertOpen();
      const active = inFlight;
      if (active === undefined) {
        throw new Error(
          `DeepVoicePipeline "${sessionId}": finalize called with no in-flight speculation.`
        );
      }
      inFlight = undefined;
      status = "idle";

      // Prediction held iff the final transcript extends the speculated partial
      // (prefix match) and the prior partial was not a barge-in.
      const predictionHeld = commitOnPrefix
        ? !active.partial.bargeIn && final.text.startsWith(active.partial.text)
        : !active.partial.bargeIn && final.text === active.partial.text;

      const resolved = plane.resolveSpeculation(active.spec, {
        actualEndAt: final.actualEndAt,
        predictionHeld,
      });

      // ROLLBACK path — discard the pre-rolled response; route NOTHING.
      if (!predictionHeld) {
        // Still evaluate the governor on the work that WAS done (pre-roll), so a
        // slow rolled-back turn is not silently ignored.
        const samples = buildSamples(active);
        const latencyDecision = governor.evaluate(samples);
        degradeNextTurn = latencyDecision.kind !== "PASS";
        return {
          protocol: OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL,
          status: "rolled_back",
          speculation: resolved,
          speculatedFrom: active.partial.text,
          finalTranscript: final.text,
          preRolledResponse: active.preRolledResponse,
          readyBeforeTurnEnd: false,
          deliveredTo: [],
          blockedCount: 0,
          latencyDecision,
          degradeNextTurn,
          samples,
        };
      }

      // COMMIT path — the pre-rolled response is kept and routed.
      const committedResponse = active.preRolledResponse;

      // Synthesize the committed response (injected TTS). The audio is attached as
      // an audioAttachmentRef on the semantic frame (the plane never embeds bytes).
      let audioRef: string | undefined;
      const ttsStart = clock();
      const tts = await options.speech.synthesize({
        text: committedResponse,
        ...(options.synthesize ?? {}),
        ...(finalizeOptions?.signal !== undefined ? { signal: finalizeOptions.signal } : {}),
      });
      const ttsEnd = clock();
      audioRef = `${sessionId}-tts-${resolved.speculationId}`;

      // Produce the committed semantic frame. Need audio fidelity so the TTS
      // attachment rides along; the plane selects fidelity within budget.
      const need: SemanticNeed = { needsAudio: true };
      const committedFrame = plane.produceFrame(committedResponse, "end", need, {
        audioAttachmentRef: audioRef,
        metadata: {
          deepVoiceTurn: "committed",
          audioFormat: tts.format,
          audioContentType: tts.contentType,
          audioByteLength: tts.audio.byteLength,
        },
      });

      // Route the committed turn through the multi-party room (broadcast to all who
      // canHear, except the agent sender). Fail-closed permissions apply.
      const routeResult = room.route(committedFrame, options.agentId);
      const deliveredTo = routeResult.traces
        .filter((t) => t.status === "delivered")
        .map((t) => t.toId);

      // Negative-latency proof: the pre-rolled response was READY at
      // active.preRollReadyAt, which is BEFORE the human's actual turn-end when the
      // pre-roll completed early. effectiveLatencyMs (from the plane) =
      // startAt − actualEndAt.
      const effectiveLatencyMs = resolved.effectiveLatencyMs;
      const readyBeforeTurnEnd =
        active.preRollReadyAt <= final.actualEndAt ||
        (effectiveLatencyMs !== undefined && effectiveLatencyMs < 0);

      // Govern: real stage samples (the pre-roll LLM work + the TTS work).
      const samples = buildSamples(active, ttsEnd - ttsStart);
      const latencyDecision = governor.evaluate(samples);
      degradeNextTurn = latencyDecision.kind !== "PASS";

      return {
        protocol: OMEGA_DEEP_VOICE_PIPELINE_PROTOCOL,
        status: "committed",
        speculation: resolved,
        speculatedFrom: active.partial.text,
        finalTranscript: final.text,
        preRolledResponse: active.preRolledResponse,
        committedResponse,
        readyBeforeTurnEnd,
        ...(effectiveLatencyMs !== undefined ? { effectiveLatencyMs } : {}),
        committedFrame,
        deliveredTo,
        blockedCount: routeResult.blockedCount,
        latencyDecision,
        degradeNextTurn,
        samples,
      };
    },

    close(): void {
      if (status === "closed") return;
      if (inFlight !== undefined) {
        // Roll back any in-flight speculation on close (reversible).
        plane.resolveSpeculation(inFlight.spec, {
          actualEndAt: clock(),
          predictionHeld: false,
        });
        inFlight = undefined;
      }
      status = "closed";
      plane.close();
    },
  };

  return pipeline;
}

// ---------------------------------------------------------------------------
// Stage sample construction (governor input)
// ---------------------------------------------------------------------------

/**
 * Build per-stage timing samples from a pre-rolled speculation.
 *
 * The LLM stage is the measured pre-roll duration; the TTS stage is added on
 * commit (the synthesis happens only when the turn commits). Deterministic given
 * an injected clock.
 */
function buildSamples(active: InFlightSpeculation, ttsElapsedMs?: number): VoiceStageSample[] {
  const samples: VoiceStageSample[] = [
    { stage: "llm", elapsedMs: Math.max(0, active.preRollReadyAt - active.preRollStartedAt) },
  ];
  if (ttsElapsedMs !== undefined) {
    samples.push({ stage: "tts", elapsedMs: Math.max(0, ttsElapsedMs) });
  }
  return samples;
}
