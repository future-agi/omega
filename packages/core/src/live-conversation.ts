/**
 * Omega Live Conversation  (protocol: omega-live-conversation/v0)
 *
 * The MEDIA layer made RUNNABLE: a deterministic, battle-ready driver for a
 * multi-party human↔agent conversation. This module composes — does NOT
 * reimplement — the five MEDIA primitives:
 *
 *   - interaction-room.ts          — participant-agnostic room, routing, floor,
 *                                     fail-closed permissions, delivery log.
 *   - semantic-media-plane.ts      — SemanticMediaFrame production + the
 *                                     speculative (predictive pre-roll) turn model.
 *   - realtime-transport.ts        — the pluggable media-plane port frames ride on.
 *   - realtime-latency-governor.ts — the mouth-to-ear SLO governor that DEGRADEs
 *                                     / BREACHes on budget blow-through.
 *   - realtime-turn-signals.ts     — the turn-detection / interruption evaluator
 *                                     that drives barge-in.
 *
 * WHAT THIS ADDS (the runnable spine)
 * -----------------------------------
 * A `LiveConversation` orchestrates a turn loop:
 *
 *  1. Humans + agents JOIN an interaction-room (any N:M).
 *  2. A speaker's utterance arrives as a stream of `RealtimeTurnSignal`s through
 *     an INJECTED human-endpoint. The turn-signal evaluator decides commit /
 *     interrupt.
 *  3. When the agent predicts the human is finishing, it takes a PREDICTIVE /
 *     SPECULATIVE turn: `beginSpeculation` runs the INJECTED agent-turn handler
 *     to produce a response BEFORE the human's turn-end.
 *  4. On a clean turn-end the speculation COMMITs and the response frame is routed
 *     through the room over the transport. On a barge-in mid-speculation it
 *     ROLLs BACK (reversible — nothing is routed).
 *  5. The latency governor evaluates each committed turn; on DEGRADE/BREACH the
 *     conversation surfaces the decision (fail-closed — never silently slow).
 *  6. The floor arbitrates who may speak; barge-in seizes the floor.
 *
 * INJECTED HANDLERS (the two seams)
 * ---------------------------------
 *  - `agentTurn`     — given the accumulated input + context, produces the agent's
 *                      response text/frame extras. This is the model side; the
 *                      conversation never runs a model itself.
 *  - `humanEndpoint` — optional; lets the room push delivered frames back out to a
 *                      human surface (UI / TTS / phone). Errors are caught and
 *                      surfaced, never crash the loop.
 *
 * HARDENING (adversarial guarantees — see tests)
 * ----------------------------------------------
 *  - Barge-in mid-speculation ROLLS BACK the speculative turn (nothing routed).
 *  - A participant LEAVING mid-turn is handled: floor advances, in-flight
 *    speculation for/by them is rolled back, no throw.
 *  - OUT-OF-ORDER / LATE frames are detected by per-speaker monotonic sequence
 *    and dropped (a stale frame never clobbers newer state).
 *  - A PERMISSION violation is fail-closed (a muted speaker's turn is blocked
 *    before any delivery; surfaced, not thrown).
 *  - BACKPRESSURE: a slow participant's endpoint runs behind a per-participant
 *    bounded queue; it does NOT stall delivery to others (isolated + capped).
 *  - A TRANSPORT error SURFACES via an event, it does not crash the conversation.
 *
 * DETERMINISTIC — injected `clock` + `idGen`. DEFAULT-OFF — nothing constructs a
 * LiveConversation automatically; callers opt in via `createLiveConversation`.
 *
 * KNOWN V0 LIMITATION — SPECULATION INPUT FROZEN AT FIRST PARTIAL
 * ---------------------------------------------------------------
 * When the agent begins a speculative turn on the first qualifying partial signal,
 * the input transcript is frozen at that moment. Later partials accumulate into the
 * speaker's transcript buffer but do NOT re-trigger or update the in-flight
 * speculation — the agent handler sees only the input from the first partial.
 * On commit the frozen speculative response is routed, not a response generated
 * from the complete input. This is an inherent property of predictive pre-roll
 * (latency benefit trades correctness for the common case where the first partial
 * is a good-enough prefix). No re-speculation or input-superseded rollback is
 * implemented in v0.
 */

import {
  createInteractionRoom,
  type InteractionRoom,
  type InteractionParticipant,
  type RouteOptions,
  type RouteResult,
  type FloorState,
} from "./interaction-room.js";
import {
  createSemanticMediaPlane,
  type SemanticMediaPlane,
  type SemanticMediaFrame,
  type SemanticNeed,
  type SemanticProsody,
  type SpeculativeTurn,
} from "./semantic-media-plane.js";
import type { OmegaRealtimeTransport, OmegaRealtimeTransportSession } from "./realtime-transport.js";
import {
  type RealtimeLatencyGovernor,
  type LatencyDecision,
  type VoiceStageSample,
} from "./realtime-latency-governor.js";
import {
  evaluateRealtimeTurnSignal,
  type RealtimeTurnSignal,
  type RealtimeTurnSignalAction,
  type RealtimeTurnSignalContext,
  type RealtimeTurnSignalDetectorState,
  type RealtimeTurnSignalHandlingOptions,
} from "./realtime-turn-signals.js";
import { createId } from "./id.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN constant — bump on breaking shape changes. */
export const OMEGA_LIVE_CONVERSATION_PROTOCOL = "omega-live-conversation/v0" as const;

// ---------------------------------------------------------------------------
// Injected agent-turn handler
// ---------------------------------------------------------------------------

/** The accumulated context handed to an injected agent-turn handler. */
export interface AgentTurnContext {
  /** The agent participant that is taking the turn. */
  readonly agentId: string;
  /** The speaker whose utterance triggered this turn. */
  readonly speakerId: string;
  /**
   * The accumulated input transcript at the moment the turn began.
   * For a speculative turn this is the PARTIAL input (the human is not done yet).
   */
  readonly input: string;
  /** Whether this turn is speculative (begun before the human's turn-end). */
  readonly speculative: boolean;
  /** Conversation turn index (monotonic, 0-based). */
  readonly turnIndex: number;
  /** Tracing metadata. */
  readonly metadata?: JsonObject;
}

/** The agent-turn handler's result — the response the agent produced. */
export interface AgentTurnResult {
  /** Response transcript text. */
  readonly text: string;
  /** Optional intent label for the produced frame. */
  readonly intent?: string;
  /** Optional entities for the produced frame. */
  readonly entities?: SemanticMediaFrame["entities"];
  /** Optional prosody for the produced frame. */
  readonly prosody?: SemanticProsody;
  /** Optional raw audio attachment ref for the produced frame. */
  readonly audioAttachmentRef?: string;
  /**
   * Optional per-stage latency samples for THIS turn, fed to the governor.
   * When omitted, the governor is not evaluated for this turn.
   */
  readonly stageSamples?: readonly VoiceStageSample[];
  /** Tracing metadata. */
  readonly metadata?: JsonObject;
}

/**
 * The INJECTED agent-turn handler.
 *
 * Given the context, returns the agent's response. May be async. The
 * conversation never runs a model itself — this is the model seam.
 *
 * For a speculative turn the conversation calls this BEFORE the human's turn
 * actually ends; if a barge-in occurs the result is discarded (rolled back).
 */
export type AgentTurnHandler = (
  context: AgentTurnContext
) => AgentTurnResult | Promise<AgentTurnResult>;

/**
 * The INJECTED human-endpoint. When set, called for every frame delivered TO a
 * human participant (push it to a UI / TTS / phone). Errors are caught and
 * surfaced as an `endpoint_error` event — they never crash the loop.
 */
export type HumanEndpointHandler = (
  participantId: string,
  frame: SemanticMediaFrame
) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Events — the conversation surfaces, never crashes
// ---------------------------------------------------------------------------

/** Discriminated union of everything the conversation surfaces. */
export type LiveConversationEvent =
  | { readonly type: "speculation_begun"; readonly turnIndex: number; readonly agentId: string; readonly speculationId: string; readonly timestampMs: number }
  | { readonly type: "speculation_committed"; readonly turnIndex: number; readonly agentId: string; readonly speculationId: string; readonly effectiveLatencyMs: number; readonly timestampMs: number }
  | { readonly type: "speculation_rolled_back"; readonly turnIndex: number; readonly agentId: string; readonly speculationId: string; readonly reason: string; readonly timestampMs: number }
  | { readonly type: "turn_committed"; readonly turnIndex: number; readonly agentId: string; readonly route: RouteResult; readonly timestampMs: number }
  | { readonly type: "barge_in"; readonly turnIndex: number; readonly interrupterId: string; readonly timestampMs: number }
  | { readonly type: "permission_blocked"; readonly speakerId: string; readonly reason: string; readonly timestampMs: number }
  | { readonly type: "late_frame_dropped"; readonly fromId: string; readonly reason: string; readonly timestampMs: number }
  | { readonly type: "participant_left_mid_turn"; readonly participantId: string; readonly rolledBackSpeculationId?: string; readonly timestampMs: number }
  | { readonly type: "latency_decision"; readonly turnIndex: number; readonly decision: LatencyDecision; readonly timestampMs: number }
  | { readonly type: "backpressure"; readonly participantId: string; readonly queueDepth: number; readonly droppedFrameId?: string; readonly timestampMs: number }
  | { readonly type: "transport_error"; readonly error: string; readonly timestampMs: number }
  | { readonly type: "transport_not_connected"; readonly timestampMs: number }
  | { readonly type: "endpoint_error"; readonly participantId: string; readonly error: string; readonly timestampMs: number };

/** A listener for conversation events. */
export type LiveConversationListener = (event: LiveConversationEvent) => void;

// ---------------------------------------------------------------------------
// Speaker turn input — what a participant pushes in
// ---------------------------------------------------------------------------

/**
 * A single inbound turn-signal from a speaker (human or agent), with ordering
 * metadata used for late/out-of-order detection.
 */
export interface InboundTurnSignal {
  /** Who produced this signal. */
  readonly fromId: string;
  /** The turn signal (composed from realtime-turn-signals). */
  readonly signal: RealtimeTurnSignal;
  /**
   * Monotonic per-speaker sequence number. A signal with a sequence <= the last
   * accepted sequence for that speaker is treated as LATE / out-of-order and
   * dropped.
   */
  readonly sequence: number;
}

/** Result of feeding one inbound signal. */
export interface IngestResult {
  /** Whether the signal was accepted (false = dropped: late/out-of-order, sender not in the room, or conversation closed). */
  readonly accepted: boolean;
  /** The turn-signal actions the evaluator produced (empty when dropped). */
  readonly actions: readonly RealtimeTurnSignalAction[];
  /** Reason when not accepted. */
  readonly droppedReason?: string;
}

// ---------------------------------------------------------------------------
// Per-speaker accumulation state
// ---------------------------------------------------------------------------

interface SpeakerState {
  /** Last accepted sequence number (for late/out-of-order detection). */
  lastSequence: number;
  /** Accumulated transcript for the in-progress turn. */
  transcript: string;
  /** Turn-signal detector state (carried across signals). */
  detectorState: RealtimeTurnSignalDetectorState;
}

/** An in-flight agent speculation tracked by the conversation. */
interface ActiveSpeculation {
  readonly spec: SpeculativeTurn;
  readonly agentId: string;
  readonly speakerId: string;
  readonly turnIndex: number;
  /** The pending response (resolved once the agent handler returns). */
  result: AgentTurnResult | undefined;
  /** Set true once a barge-in or leave has invalidated this speculation. */
  invalidated: boolean;
}

// ---------------------------------------------------------------------------
// Backpressure queue — bounded, per-participant, isolated
// ---------------------------------------------------------------------------

/**
 * A bounded per-participant delivery queue. A slow endpoint drains its own queue
 * independently; a full queue drops the OLDEST frame (and surfaces backpressure)
 * rather than blocking the shared delivery path. This is the mechanism that keeps
 * one slow participant from stalling everyone else.
 */
class BoundedDeliveryQueue {
  private readonly items: SemanticMediaFrame[] = [];
  private draining = false;
  /** flush() callers waiting for the queue to be empty with no delivery in flight. */
  private readonly idleWaiters: Array<() => void> = [];

  constructor(
    readonly participantId: string,
    private readonly capacity: number,
    private readonly deliver: (frame: SemanticMediaFrame) => void | Promise<void>,
    private readonly onError: (participantId: string, error: unknown) => void,
    private readonly onDrop: (participantId: string, depth: number, dropped: SemanticMediaFrame) => void
  ) {}

  /** Enqueue a frame; drops oldest if at capacity (surfaces backpressure). */
  enqueue(frame: SemanticMediaFrame): void {
    if (this.items.length >= this.capacity) {
      const dropped = this.items.shift();
      if (dropped !== undefined) {
        this.onDrop(this.participantId, this.items.length, dropped);
      }
    }
    this.items.push(frame);
    // Kick the drain loop, but do not await it on the hot path — this is the
    // isolation boundary: a slow endpoint never blocks the caller.
    void this.drain();
  }

  /** Current queue depth (for observability + tests). */
  depth(): number {
    return this.items.length;
  }

  /**
   * Await full drain — used by tests / graceful shutdown, not the hot path. Resolves once the queue is
   * empty AND no delivery is in flight: an async endpoint still writing the last frame holds it.
   */
  async flush(): Promise<void> {
    if (!this.draining && this.items.length === 0) return;
    // Register before kicking the loop, so even a drain that finished at once resolves this waiter.
    const idle = new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    if (!this.draining) void this.drain();
    await idle;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.items.length > 0) {
        const next = this.items.shift();
        if (next === undefined) break;
        try {
          await this.deliver(next);
        } catch (error) {
          // A slow / failing endpoint must NOT crash the loop — surface it.
          this.onError(this.participantId, error);
        }
      }
    } finally {
      this.draining = false;
      for (const resolve of this.idleWaiters.splice(0)) resolve();
    }
  }
}

// ---------------------------------------------------------------------------
// LiveConversation
// ---------------------------------------------------------------------------

/**
 * A runnable multi-party human↔agent conversation.
 *
 * DEFAULT-OFF: nothing in the Omega runtime constructs this automatically.
 * Callers opt in via `createLiveConversation`.
 */
export interface LiveConversation {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_LIVE_CONVERSATION_PROTOCOL;

  /** Unique conversation id. */
  readonly conversationId: string;

  /** The underlying interaction room (read-only composition). */
  readonly room: InteractionRoom;

  /** The underlying semantic media plane (read-only composition). */
  readonly plane: SemanticMediaPlane;

  /**
   * Negotiate the transport and make the conversation ready to send frames.
   *
   * This MUST be called before any turn produces a committed response that
   * reaches the transport. It calls `transport.negotiate(localOffer)` and
   * resolves with the session descriptor once the transport is ready.
   *
   * If a send is attempted before `connect()` resolves, a `transport_not_connected`
   * event is emitted and the byte-send is skipped (the room-level route still
   * commits, but zero bytes leave). This is an explicit, diagnosable error — not
   * a silent swallow.
   *
   * `connect()` is idempotent: calling it a second time returns the cached session
   * without re-negotiating.
   */
  connect(localOffer?: Record<string, unknown>): Promise<OmegaRealtimeTransportSession>;

  /** Add a participant (delegates to the room). */
  join(participant: InteractionParticipant): void;

  /**
   * Remove a participant. If they hold the floor it advances; any in-flight
   * speculation BY them or FOR them (i.e. responding to them) is rolled back.
   * Never throws for an unknown id.
   */
  leave(id: string): void;

  /** Snapshot of current participants. */
  participants(): readonly InteractionParticipant[];

  /** Current floor state. */
  floorState(): FloorState;

  /**
   * Feed one inbound turn-signal from a speaker. Drives turn detection,
   * speculation, barge-in, commit. Late/out-of-order signals are dropped.
   */
  ingestSignal(inbound: InboundTurnSignal): Promise<IngestResult>;

  /** Subscribe to conversation events. Returns an unsubscribe function. */
  on(listener: LiveConversationListener): () => void;

  /** All events surfaced so far (append-only snapshot). */
  events(): readonly LiveConversationEvent[];

  /**
   * Await all pending per-participant delivery queues to drain. For tests and
   * graceful shutdown — NOT part of the hot path.
   */
  flush(): Promise<void>;

  /** Close the conversation: closes the plane, rolls back any active speculation. */
  close(): void;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Options for `createLiveConversation`. */
export interface LiveConversationOptions {
  /** The transport the conversation rides on. */
  readonly transport: OmegaRealtimeTransport;

  /** The INJECTED agent-turn handler (model seam). */
  readonly agentTurn: AgentTurnHandler;

  /** The INJECTED human-endpoint (UI/TTS/phone seam). Optional. */
  readonly humanEndpoint?: HumanEndpointHandler;

  /** The agent participant id that takes turns. */
  readonly agentId: string;

  /** Optional latency governor; when set, committed turns are evaluated. */
  readonly governor?: RealtimeLatencyGovernor;

  /** Turn-handling config passed to the turn-signal evaluator. */
  readonly turnHandling?: RealtimeTurnSignalHandlingOptions;

  /**
   * What the consuming agent needs from produced frames (drives fidelity).
   * Defaults to `{ needsTranscript: true }`.
   */
  readonly need?: SemanticNeed;

  /** Optional participants to seed the room with. */
  readonly participants?: readonly InteractionParticipant[];

  /** Per-participant delivery-queue capacity (backpressure bound). Default 16. */
  readonly deliveryQueueCapacity?: number;

  /** Optional conversation id override. */
  readonly conversationId?: string;

  /** Injected clock (ms since epoch). Defaults to `Date.now`. */
  readonly clock?: () => number;

  /** Injected id generator. Defaults to a deterministic counter. */
  readonly idGen?: () => string;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a runnable multi-party human↔agent conversation.
 *
 * DEFAULT-OFF: callers must call this explicitly with their transport and the
 * two injected handlers.
 */
export function createLiveConversation(options: LiveConversationOptions): LiveConversation {
  const clock = options.clock ?? Date.now;

  let idSeq = 0;
  const idGen =
    options.idGen ??
    (() => {
      idSeq++;
      return `lc-${idSeq}`;
    });

  const conversationId = options.conversationId ?? createId("lc");

  const need: SemanticNeed = options.need ?? { needsTranscript: true };
  const queueCapacity = options.deliveryQueueCapacity ?? 16;

  // Event plumbing.
  const log: LiveConversationEvent[] = [];
  const listeners = new Set<LiveConversationListener>();
  function emit(event: LiveConversationEvent): void {
    log.push(event);
    for (const l of [...listeners]) {
      try {
        l(event);
      } catch {
        // A listener throwing must NOT crash the conversation.
      }
    }
  }

  // Per-participant bounded delivery queues (backpressure isolation).
  const deliveryQueues = new Map<string, BoundedDeliveryQueue>();
  function queueFor(participantId: string): BoundedDeliveryQueue {
    let q = deliveryQueues.get(participantId);
    if (q === undefined) {
      q = new BoundedDeliveryQueue(
        participantId,
        queueCapacity,
        async (frame) => {
          // Only humans get pushed to the human-endpoint; agents read via the
          // delivery log / their own ingestion.
          if (options.humanEndpoint !== undefined) {
            await options.humanEndpoint(participantId, frame);
          }
        },
        (pid, error) => {
          emit({
            type: "endpoint_error",
            participantId: pid,
            error: error instanceof Error ? error.message : String(error),
            timestampMs: clock(),
          });
        },
        (pid, depth, dropped) => {
          emit({
            type: "backpressure",
            participantId: pid,
            queueDepth: depth,
            droppedFrameId: dropped.frameId,
            timestampMs: clock(),
          });
        }
      );
      deliveryQueues.set(participantId, q);
    }
    return q;
  }

  // The interaction room. onDeliver fans frames into per-participant queues so a
  // slow human endpoint never stalls the shared route() call.
  const room = createInteractionRoom({
    ...(options.conversationId !== undefined ? { sessionId: `${conversationId}-room` } : {}),
    ...(options.participants !== undefined ? { participants: options.participants } : {}),
    clock,
    idGen,
    onDeliver: (frame, _from, to) => {
      if (to.kind === "human") {
        queueFor(to.id).enqueue(frame);
      }
    },
  });

  // The semantic media plane (frame production + speculation lifecycle).
  const plane = createSemanticMediaPlane({
    transport: options.transport,
    ...(options.governor !== undefined ? { governor: options.governor } : {}),
    clock,
    sessionId: `${conversationId}-plane`,
  });

  // Transport connection state.
  // connect() must be awaited before any send is attempted; if a send fires before
  // connect() resolves, a transport_not_connected event is emitted (explicit error,
  // not a silent swallow of a never-negotiated transport).
  let transportConnected = false;
  let cachedSession: OmegaRealtimeTransportSession | undefined;
  let connectPromise: Promise<OmegaRealtimeTransportSession> | undefined;

  // Surface transport errors instead of crashing: register a receive handler that
  // is defensive, and wrap sends in try/catch.
  try {
    options.transport.onReceive(() => {
      /* inbound transport frames are observed by the binding owner; no-op here */
    });
  } catch (error) {
    emit({
      type: "transport_error",
      error: error instanceof Error ? error.message : String(error),
      timestampMs: clock(),
    });
  }

  // Per-speaker accumulation state.
  const speakerStates = new Map<string, SpeakerState>();
  function speakerState(id: string): SpeakerState {
    let s = speakerStates.get(id);
    if (s === undefined) {
      s = { lastSequence: -Infinity, transcript: "", detectorState: { signalCount: 0 } };
      speakerStates.set(id, s);
    }
    return s;
  }

  // Conversation turn counter.
  let turnIndex = 0;

  // The single in-flight agent speculation, if any.
  let active: ActiveSpeculation | undefined;

  /** Roll back the active speculation (reversible — nothing is routed). */
  function rollbackActive(reason: string): void {
    if (active === undefined) return;
    const a = active;
    a.invalidated = true;
    const resolved = plane.resolveSpeculation(a.spec, {
      actualEndAt: clock(),
      predictionHeld: false,
    });
    emit({
      type: "speculation_rolled_back",
      turnIndex: a.turnIndex,
      agentId: a.agentId,
      speculationId: resolved.speculationId,
      reason,
      timestampMs: clock(),
    });
    active = undefined;
  }

  /**
   * Route the agent's committed response through the room over the transport.
   * Transport errors are surfaced, not thrown.
   */
  function routeAgentResponse(result: AgentTurnResult, agentId: string): RouteResult | undefined {
    // A hang-up while the agent was still answering: the answer reaches no one, and the closed plane must not throw.
    if (closed) return undefined;
    // Permission gate is fail-closed inside room.route(); but we ALSO guard the
    // agent participant being absent (left mid-turn).
    const agent = room.participants().find((p) => p.id === agentId);
    if (agent === undefined) {
      emit({
        type: "permission_blocked",
        speakerId: agentId,
        reason: "agent_not_in_room",
        timestampMs: clock(),
      });
      return undefined;
    }

    // Produce the response frame. The first positional arg is the transcript.
    const responseFrame = plane.produceFrame(result.text, "end", need, {
      ...(result.intent !== undefined ? { intent: result.intent } : {}),
      ...(result.entities !== undefined ? { entities: result.entities } : {}),
      ...(result.prosody !== undefined ? { prosody: result.prosody } : {}),
      ...(result.audioAttachmentRef !== undefined ? { audioAttachmentRef: result.audioAttachmentRef } : {}),
      ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
    });

    let route: RouteResult;
    try {
      route = room.route(responseFrame, agentId);
    } catch (error) {
      emit({
        type: "transport_error",
        error: error instanceof Error ? error.message : String(error),
        timestampMs: clock(),
      });
      return undefined;
    }

    // If the agent could not speak, surface a fail-closed permission block and
    // do NOT report a committed turn — the response reached no one.
    if (route.deliveredCount === 0 && route.blockedCount > 0) {
      const reason = route.traces.find((t) => t.status === "blocked")?.blockReason ?? "blocked";
      emit({
        type: "permission_blocked",
        speakerId: agentId,
        reason,
        timestampMs: clock(),
      });
      return undefined;
    }

    // Forward over the transport (the byte-mover); surface errors, never crash.
    // If connect() has not been called yet, surface a clear transport_not_connected
    // event — do NOT silently swallow the "negotiate() must be called before send()"
    // throw that the real loopback transport produces.
    if (!transportConnected) {
      emit({ type: "transport_not_connected", timestampMs: clock() });
    } else {
      try {
        options.transport.send({
          data: new TextEncoder().encode(result.text),
          mimeType: "text/plain",
          timestampMs: clock(),
          final: true,
        });
      } catch (error) {
        emit({
          type: "transport_error",
          error: error instanceof Error ? error.message : String(error),
          timestampMs: clock(),
        });
      }
    }

    return route;
  }

  /** Evaluate the governor for a committed turn (fail-closed surfacing). */
  function evaluateGovernor(result: AgentTurnResult, idx: number, agentId: string): void {
    if (options.governor === undefined || result.stageSamples === undefined) return;
    const decision = options.governor.evaluate(result.stageSamples);
    emit({
      type: "latency_decision",
      turnIndex: idx,
      decision,
      timestampMs: clock(),
    });
  }

  /** Commit the active speculation: route its response + evaluate governor. */
  async function commitActive(actualEndAt: number): Promise<void> {
    if (active === undefined) return;
    const a = active;

    // The agent handler may still be resolving for a speculative turn — but in
    // our deterministic loop we always await it before commit (see ingest).
    const result = a.result;
    if (result === undefined) {
      // Nothing was produced (handler failed earlier) — roll back instead.
      rollbackActive("agent_produced_nothing");
      return;
    }

    const resolved = plane.resolveSpeculation(a.spec, { actualEndAt, predictionHeld: true });
    emit({
      type: "speculation_committed",
      turnIndex: a.turnIndex,
      agentId: a.agentId,
      speculationId: resolved.speculationId,
      effectiveLatencyMs: resolved.effectiveLatencyMs ?? 0,
      timestampMs: clock(),
    });

    const route = routeAgentResponse(result, a.agentId);
    if (route !== undefined) {
      emit({
        type: "turn_committed",
        turnIndex: a.turnIndex,
        agentId: a.agentId,
        route,
        timestampMs: clock(),
      });
    }
    evaluateGovernor(result, a.turnIndex, a.agentId);

    active = undefined;
  }

  /** Begin a speculative agent turn for `speakerId`'s in-progress utterance. */
  async function beginAgentSpeculation(speakerId: string, partialInput: string, triggerSignal: RealtimeTurnSignal): Promise<void> {
    // Only the configured agent speculates, and only if it is in the room and
    // allowed to speak.
    const agent = room.participants().find((p) => p.id === options.agentId);
    if (agent === undefined) return;

    const now = clock();
    const idx = turnIndex;
    const spec = plane.beginSpeculation({
      partialInput,
      predictedEndAt: now,
      startAt: now,
      triggerSignal,
    });

    active = {
      spec,
      agentId: options.agentId,
      speakerId,
      turnIndex: idx,
      result: undefined,
      invalidated: false,
    };

    emit({
      type: "speculation_begun",
      turnIndex: idx,
      agentId: options.agentId,
      speculationId: spec.speculationId,
      timestampMs: now,
    });

    // Run the injected agent-turn handler. Errors are caught + surface as a
    // rollback; they never crash the loop.
    let result: AgentTurnResult;
    try {
      result = await options.agentTurn({
        agentId: options.agentId,
        speakerId,
        input: partialInput,
        speculative: true,
        turnIndex: idx,
      });
    } catch (error) {
      emit({
        type: "endpoint_error",
        participantId: options.agentId,
        error: error instanceof Error ? error.message : String(error),
        timestampMs: clock(),
      });
      rollbackActive("agent_turn_threw");
      return;
    }

    // The speculation may have been invalidated (barge-in / leave) WHILE the
    // handler was running. If so, the result is discarded — reversible.
    if (active === undefined || active.spec.speculationId !== spec.speculationId || active.invalidated) {
      // Already rolled back by the interrupting path; nothing to route.
      return;
    }
    active.result = result;
  }

  let closed = false;
  const conversation: LiveConversation = {
    protocol: OMEGA_LIVE_CONVERSATION_PROTOCOL,
    conversationId,
    room,
    plane,

    connect(localOffer?: Record<string, unknown>): Promise<OmegaRealtimeTransportSession> {
      // Idempotent: return cached session if already negotiated.
      if (cachedSession !== undefined) {
        return Promise.resolve(cachedSession);
      }
      // Deduplicate concurrent connect() calls.
      if (connectPromise !== undefined) {
        return connectPromise;
      }
      connectPromise = options.transport
        .negotiate(localOffer ?? {})
        .then((session) => {
          transportConnected = true;
          cachedSession = session;
          return session;
        })
        .catch((error: unknown) => {
          connectPromise = undefined;
          emit({
            type: "transport_error",
            error: error instanceof Error ? error.message : String(error),
            timestampMs: clock(),
          });
          throw error;
        });
      return connectPromise;
    },

    join(participant: InteractionParticipant): void {
      room.join(participant);
    },

    leave(id: string): void {
      // If the leaver is involved in the active speculation, roll it back.
      let rolledBackSpeculationId: string | undefined;
      if (active !== undefined && (active.agentId === id || active.speakerId === id)) {
        rolledBackSpeculationId = active.spec.speculationId;
        rollbackActive(active.agentId === id ? "agent_left_mid_turn" : "speaker_left_mid_turn");
      }
      room.leave(id);
      speakerStates.delete(id);
      deliveryQueues.delete(id);
      emit({
        type: "participant_left_mid_turn",
        participantId: id,
        ...(rolledBackSpeculationId !== undefined ? { rolledBackSpeculationId } : {}),
        timestampMs: clock(),
      });
    },

    participants(): readonly InteractionParticipant[] {
      return room.participants();
    },

    floorState(): FloorState {
      return room.floorState();
    },

    async ingestSignal(inbound: InboundTurnSignal): Promise<IngestResult> {
      // A closed conversation takes no more input, and a sender who is not in the room has no voice in it:
      // neither may open a speculation or take the floor.
      if (closed) {
        return { accepted: false, actions: [], droppedReason: "conversation_closed" };
      }
      if (!room.participants().some((p) => p.id === inbound.fromId)) {
        emit({ type: "permission_blocked", speakerId: inbound.fromId, reason: "not_in_room", timestampMs: clock() });
        return { accepted: false, actions: [], droppedReason: "not_in_room" };
      }
      const state = speakerState(inbound.fromId);

      // HARDENING: late / out-of-order detection. A stale sequence never
      // clobbers newer accumulated state.
      if (inbound.sequence <= state.lastSequence) {
        emit({
          type: "late_frame_dropped",
          fromId: inbound.fromId,
          reason: `sequence ${inbound.sequence} <= last ${state.lastSequence}`,
          timestampMs: clock(),
        });
        return { accepted: false, actions: [], droppedReason: "out_of_order" };
      }
      state.lastSequence = inbound.sequence;

      // Accumulate transcript text from partial/final transcript signals.
      const text = inbound.signal.text;
      if (text !== undefined && text.trim().length > 0) {
        state.transcript = state.transcript.length > 0 ? `${state.transcript} ${text.trim()}` : text.trim();
      }

      // Build the turn-signal evaluator context.
      //
      // `activeResponse` drives barge-in detection in the evaluator: it fires an
      // `interrupt_response` action only when a response is active. We want a
      // DIFFERENT speaker speaking over the agent to barge in, but the ORIGINAL
      // speaker (the one the agent is responding to) must still be able to
      // COMMIT their turn. So `activeResponse` is true ONLY when the in-flight
      // speculation belongs to someone other than the current signal's sender.
      const agentRespondingToOther = active !== undefined && active.speakerId !== inbound.fromId;
      const context: RealtimeTurnSignalContext = {
        status: agentRespondingToOther ? "responding" : "active",
        pendingInputCount: state.transcript.length > 0 ? 1 : 0,
        activeResponse: agentRespondingToOther,
        ...(options.turnHandling !== undefined ? { turnHandling: options.turnHandling } : {}),
        state: state.detectorState,
      };

      const evaluation = evaluateRealtimeTurnSignal(inbound.signal, context);
      state.detectorState = evaluation.state;

      const hasInterrupt = evaluation.actions.some((a) => a.kind === "interrupt_response");
      const hasCommit = evaluation.actions.some((a) => a.kind === "commit_turn");

      // HARDENING: barge-in mid-speculation rolls it back (reversible).
      if (hasInterrupt && active !== undefined && active.speakerId !== inbound.fromId) {
        // A DIFFERENT participant barged in while the agent was responding to the
        // original speaker → roll back the speculative turn.
        emit({
          type: "barge_in",
          turnIndex: active.turnIndex,
          interrupterId: inbound.fromId,
          timestampMs: clock(),
        });
        // Seize the floor for the interrupter (floor arbitration).
        try {
          room.requestFloor(inbound.fromId);
        } catch {
          /* interrupter may not be in room; ignore */
        }
        rollbackActive("barge_in");
        // Also signal the transport that we are interrupting.
        try {
          options.transport.interrupt();
        } catch (error) {
          emit({
            type: "transport_error",
            error: error instanceof Error ? error.message : String(error),
            timestampMs: clock(),
          });
        }
        return { accepted: true, actions: evaluation.actions };
      }

      // Predictive turn: when the speaker is mid-utterance and the agent is not
      // already speculating, begin a speculative turn on a "continue"/partial.
      if (
        active === undefined &&
        inbound.fromId !== options.agentId &&
        (inbound.signal.kind === "transcript.partial" || inbound.signal.kind === "speech") &&
        state.transcript.length > 0
      ) {
        await beginAgentSpeculation(inbound.fromId, state.transcript, inbound.signal);
      }

      // Commit: the speaker's turn ended cleanly. Commit the active speculation
      // (if it is FOR this speaker) or run a fresh non-speculative turn.
      if (hasCommit) {
        // Grant the floor to the speaker for their completed turn.
        try {
          room.requestFloor(inbound.fromId);
        } catch {
          /* ignore unknown speaker */
        }

        if (active !== undefined && active.speakerId === inbound.fromId) {
          // Ensure the handler finished (it was awaited in beginAgentSpeculation;
          // if it's still pending due to a race the result is undefined and we
          // roll back instead of routing partial state).
          await commitActive(inbound.signal.timestampMs ?? clock());
        } else if (inbound.fromId !== options.agentId) {
          // No speculation was running — run a fresh, non-speculative turn.
          await runNonSpeculativeTurn(inbound.fromId, state.transcript);
        }

        // Reset the speaker's accumulation for the next turn + release floor.
        state.transcript = "";
        state.detectorState = { signalCount: 0 };
        try {
          room.releaseFloor(inbound.fromId);
        } catch {
          /* ignore */
        }
        turnIndex++;
      }

      return { accepted: true, actions: evaluation.actions };
    },

    on(listener: LiveConversationListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    events(): readonly LiveConversationEvent[] {
      return [...log];
    },

    async flush(): Promise<void> {
      await Promise.all([...deliveryQueues.values()].map((q) => q.flush()));
    },

    close(): void {
      closed = true;
      rollbackActive("conversation_closed");
      plane.close();
    },
  };

  /** Run a fresh, non-speculative agent turn (used when no speculation ran). */
  async function runNonSpeculativeTurn(speakerId: string, input: string): Promise<void> {
    const agent = room.participants().find((p) => p.id === options.agentId);
    if (agent === undefined) return;
    const idx = turnIndex;
    let result: AgentTurnResult;
    try {
      result = await options.agentTurn({
        agentId: options.agentId,
        speakerId,
        input,
        speculative: false,
        turnIndex: idx,
      });
    } catch (error) {
      emit({
        type: "endpoint_error",
        participantId: options.agentId,
        error: error instanceof Error ? error.message : String(error),
        timestampMs: clock(),
      });
      return;
    }
    const route = routeAgentResponse(result, options.agentId);
    if (route !== undefined) {
      emit({
        type: "turn_committed",
        turnIndex: idx,
        agentId: options.agentId,
        route,
        timestampMs: clock(),
      });
    }
    evaluateGovernor(result, idx, options.agentId);
  }

  return conversation;
}
