/**
 * Omega Interaction Room  (protocol: omega-interaction-room/v0)
 *
 * A participant-AGNOSTIC multi-party interaction layer: a shared room where
 * humans and agents are BOTH first-class peers. Supports every configuration —
 * 1 human↔1 agent, 1 human↔N agents, N humans↔1 agent, N humans↔M agents.
 *
 * Key design decisions:
 *
 *  1. PARTICIPANT-AGNOSTIC — `InteractionParticipant` is a single interface
 *     shared by humans and agents. The room does not distinguish them for
 *     routing purposes. `kind` is for labelling/trace only.
 *
 *  2. ROUTING MODES — BROADCAST: a frame reaches every participant who canHear,
 *     except the sender. DIRECTED: a frame reaches only the named addressees.
 *
 *  3. FAIL-CLOSED PERMISSIONS — a sender without canSpeak is blocked before any
 *     delivery attempt. A receiver without canHear is excluded. Addressing a
 *     participant without canAddress is blocked even in directed mode.
 *
 *  4. FLOOR ARBITRATION — FIFO priority queue; one holder at a time. Humans and
 *     agents contend equally. Release passes the floor to the next waiter
 *     deterministically (insertion order).
 *
 *  5. GOVERNED + TRACED — every delivery and permission decision is recorded.
 *     The actual agent-run / human-endpoint is an INJECTED handler; the room
 *     routes and governs, it does NOT run the model.
 *
 *  6. DEFAULT-OFF — nothing in the Omega runtime constructs an InteractionRoom
 *     automatically. Callers opt in by calling `createInteractionRoom`.
 *
 *  7. COMPOSE READ-ONLY — composes SemanticMediaFrame (semantic-media-plane),
 *     RealtimeTurnSignal (realtime-turn-signals), AgentEndpointKind
 *     (agent-communication). Does NOT reimplement them.
 *
 * DETERMINISTIC — accepts an injected `clock` function and `idGen` for tests.
 */

import type { SemanticMediaFrame } from "./semantic-media-plane.js";
import type { RealtimeTurnSignal } from "./realtime-turn-signals.js";
import type { AgentEndpointKind } from "./agent-communication.js";
import { createId } from "./id.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN constant — bump on breaking shape changes. */
export const OMEGA_INTERACTION_ROOM_PROTOCOL = "omega-interaction-room/v0" as const;

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

/**
 * Fine-grained per-participant permissions.
 *
 *  canSpeak  — participant may send frames into the room.
 *  canHear   — participant receives frames addressed to it (broadcast or directed).
 *  canAddress — other participants may address frames directly TO this participant.
 */
export interface InteractionPermissions {
  /** May this participant send frames? */
  readonly canSpeak: boolean;
  /** May this participant receive frames? */
  readonly canHear: boolean;
  /** May other participants address this participant directly (directed routing)? */
  readonly canAddress: boolean;
}

// ---------------------------------------------------------------------------
// InteractionParticipant — the unified human/agent peer
// ---------------------------------------------------------------------------

/**
 * A single participant in an interaction room.
 *
 * Humans and agents share this ONE interface — participant-agnostic.
 * `kind` is informational and used for trace labels; the room routes
 * identically regardless of kind.
 */
export interface InteractionParticipant {
  /** Stable unique id within the room session. */
  readonly id: string;

  /**
   * Whether this participant is a human or an agent.
   * Extends `AgentEndpointKind` so agent sub-kinds ("subagent", "workflow_node"…)
   * are valid, while "human" is the human-side value.
   */
  readonly kind: AgentEndpointKind;

  /** Display name shown in traces and UIs. */
  readonly displayName: string;

  /**
   * Optional role label (e.g. "moderator", "observer", "responder", "support-agent").
   * Informational; does NOT automatically grant extra permissions.
   */
  readonly role?: string;

  /** What this participant is allowed to do in the room. */
  readonly permissions: InteractionPermissions;

  /** Optional metadata (agent version, user id, locale, etc.). */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Floor state
// ---------------------------------------------------------------------------

/** Who currently holds the conversational floor, if anyone. */
export interface FloorState {
  /** Id of the participant currently holding the floor, or undefined if no one holds it. */
  readonly holderId: string | undefined;
  /** Ordered list of participant ids waiting for the floor (FIFO). */
  readonly queue: readonly string[];
}

// ---------------------------------------------------------------------------
// Delivery trace
// ---------------------------------------------------------------------------

/** A record of one frame delivery (or block) inside the room. */
export interface RoomDeliveryTrace {
  /** Unique id for this delivery event. */
  readonly deliveryId: string;
  /** The frame's own frameId. */
  readonly frameId: string;
  /** Who sent the frame. */
  readonly fromId: string;
  /** Who received the frame (one entry per recipient). */
  readonly toId: string;
  /** Whether the delivery succeeded or was blocked. */
  readonly status: "delivered" | "blocked";
  /** Human-readable reason the delivery was blocked (only when status="blocked"). */
  readonly blockReason?: string;
  /** Wall-clock timestamp the delivery was recorded (ms since epoch). */
  readonly timestampMs: number;
  /** The `metadata` passed to `route` for this frame, when one was. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Routing options
// ---------------------------------------------------------------------------

/**
 * Options for `InteractionRoom.route`.
 *
 * Default (no `addresseeIds`) → BROADCAST to all who canHear, excluding the sender.
 * When `addresseeIds` is set → DIRECTED delivery, only to named addressees.
 */
export interface RouteOptions {
  /**
   * Explicit addressee ids for DIRECTED routing.
   * If absent or empty, the frame is broadcast to all who canHear (except sender).
   */
  readonly addresseeIds?: readonly string[];

  /**
   * Metadata for this frame's deliveries. It is recorded on every delivery record the call makes
   * (delivered or blocked, in `RouteResult.traces` and `deliveryLog()`), and each recipient's `onDeliver`
   * call receives it on its fifth argument, that delivery's record.
   */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Route result
// ---------------------------------------------------------------------------

/** Summary of what happened when `route` was called. */
export interface RouteResult {
  /** The frame that was routed. */
  readonly frame: SemanticMediaFrame;
  /** The delivery/block records for every intended recipient. */
  readonly traces: readonly RoomDeliveryTrace[];
  /** Number of successful deliveries. */
  readonly deliveredCount: number;
  /** Number of blocked deliveries (permission failures). */
  readonly blockedCount: number;
}

// ---------------------------------------------------------------------------
// InteractionRoom — the room object
// ---------------------------------------------------------------------------

/**
 * A governed multi-party interaction session.
 *
 * DEFAULT-OFF: nothing in the Omega runtime creates this automatically.
 * Callers opt in via `createInteractionRoom`.
 */
export interface InteractionRoom {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_INTERACTION_ROOM_PROTOCOL;

  /** Unique session id. */
  readonly sessionId: string;

  /**
   * Add a participant to the room.
   * Throws if a participant with the same `id` is already joined.
   */
  join(participant: InteractionParticipant): void;

  /**
   * Remove a participant by id.
   * If the participant held the floor, the floor is released to the next waiter.
   * No-op (does not throw) if the id is not in the room.
   */
  leave(id: string): void;

  /**
   * Return a snapshot of all current participants (order: insertion order).
   */
  participants(): readonly InteractionParticipant[];

  /**
   * Route a SemanticMediaFrame from `fromId` to its addressees.
   *
   * BROADCAST (default): delivers to every participant who `canHear`, except
   * the sender.
   *
   * DIRECTED (options.addresseeIds set): delivers only to the named participants;
   * fails-closed if any addressee lacks `canAddress`.
   *
   * Permission gates (fail-closed):
   *  1. Sender must `canSpeak` — else ALL deliveries are blocked.
   *  2. Each recipient must `canHear` — else that recipient is skipped/blocked.
   *  3. In directed mode, each addressee must `canAddress` — else blocked.
   *
   * Every delivery (or block) is recorded in the returned `RouteResult.traces`.
   */
  route(frame: SemanticMediaFrame, fromId: string, options?: RouteOptions): RouteResult;

  /**
   * Request the conversational floor.
   *
   * If no one holds the floor, the requester is immediately granted it.
   * Otherwise the requester is added to a FIFO wait queue (deterministic).
   * No-op if the participant already holds or is already queued.
   * Throws if `id` is not in the room.
   *
   * Returns the floor state after the request.
   */
  requestFloor(id: string): FloorState;

  /**
   * Release the conversational floor.
   *
   * If the releaser holds the floor, the next waiter in FIFO order is granted it.
   * If the releaser is only in the queue, they are removed from it.
   * No-op if the participant is neither holding nor queued.
   * Throws if `id` is not in the room.
   *
   * Returns the floor state after release.
   */
  releaseFloor(id: string): FloorState;

  /**
   * Return the current floor state (snapshot; does not mutate).
   */
  floorState(): FloorState;

  /**
   * All delivery traces recorded since the room was created (append-only).
   */
  deliveryLog(): readonly RoomDeliveryTrace[];

  /**
   * Injected delivery handler.
   *
   * When set, called for EVERY successfully delivered frame+recipient pair.
   * The room is the router and governor; the handler is the execution side.
   * Optional — callers may instead read `deliveryLog()` after the fact.
   * `delivery` is the delivery record of this recipient, with the route's `metadata` when one was given;
   * `route` never passes a `turnSignal`.
   */
  readonly onDeliver?: (
    frame: SemanticMediaFrame,
    from: InteractionParticipant,
    to: InteractionParticipant,
    turnSignal?: RealtimeTurnSignal,
    delivery?: RoomDeliveryTrace
  ) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// InteractionRoomOptions — factory inputs
// ---------------------------------------------------------------------------

/**
 * Options for `createInteractionRoom`.
 */
export interface InteractionRoomOptions {
  /** Optional stable session id (auto-generated when omitted). */
  readonly sessionId?: string;

  /**
   * Optional participants to seed the room with on creation.
   * Equivalent to calling `join` for each before the room is handed to the caller.
   */
  readonly participants?: readonly InteractionParticipant[];

  /**
   * Optional delivery handler injected into the room.
   * Called for every successful delivery.
   */
  readonly onDeliver?: InteractionRoom["onDeliver"];

  /** Injected clock (ms since epoch). Defaults to `Date.now`. */
  readonly clock?: () => number;

  /**
   * Injected id generator for delivery trace ids.
   * Defaults to an incrementing counter (deterministic in tests).
   */
  readonly idGen?: () => string;
}

// ---------------------------------------------------------------------------
// createInteractionRoom — factory (default-OFF)
// ---------------------------------------------------------------------------

/**
 * Create a governed multi-party interaction room.
 *
 * DEFAULT-OFF: the Omega runtime does NOT construct rooms automatically.
 * Callers opt in by calling `createInteractionRoom` with their participants
 * and optional delivery handler.
 */
export function createInteractionRoom(options: InteractionRoomOptions = {}): InteractionRoom {
  const clock = options.clock ?? Date.now;

  // Deterministic id generation for delivery traces.
  let idSeq = 0;
  const idGen =
    options.idGen ??
    (() => {
      idSeq++;
      return `dr-${idSeq}`;
    });

  const sessionId = options.sessionId ?? createId("ir");

  // Participant registry (insertion-ordered).
  const participantMap = new Map<string, InteractionParticipant>();

  // Floor state.
  let floorHolder: string | undefined = undefined;
  const floorQueue: string[] = []; // FIFO wait list

  // Delivery log (append-only).
  const log: RoomDeliveryTrace[] = [];

  /** Helper — record a delivery trace. */
  function recordTrace(
    frameId: string,
    fromId: string,
    toId: string,
    status: "delivered" | "blocked",
    blockReason?: string,
    metadata?: JsonObject
  ): RoomDeliveryTrace {
    const trace: RoomDeliveryTrace = {
      deliveryId: idGen(),
      frameId,
      fromId,
      toId,
      status,
      timestampMs: clock(),
      ...(blockReason !== undefined ? { blockReason } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };
    log.push(trace);
    return trace;
  }

  /** Helper — get a participant or throw. */
  function mustGet(id: string): InteractionParticipant {
    const p = participantMap.get(id);
    if (p === undefined) {
      throw new Error(
        `InteractionRoom "${sessionId}": participant "${id}" is not in the room.`
      );
    }
    return p;
  }

  /** Helper — advance the floor to the next waiter when the holder leaves. */
  function advanceFloor(): void {
    const next = floorQueue.shift();
    floorHolder = next;
  }

  // Seed initial participants.
  for (const p of options.participants ?? []) {
    participantMap.set(p.id, p);
  }

  const room: InteractionRoom = {
    protocol: OMEGA_INTERACTION_ROOM_PROTOCOL,
    sessionId,
    ...(options.onDeliver !== undefined ? { onDeliver: options.onDeliver } : {}),

    join(participant: InteractionParticipant): void {
      if (participantMap.has(participant.id)) {
        throw new Error(
          `InteractionRoom "${sessionId}": participant "${participant.id}" is already in the room.`
        );
      }
      participantMap.set(participant.id, participant);
    },

    leave(id: string): void {
      if (!participantMap.has(id)) return; // no-op
      participantMap.delete(id);

      // Release floor if the leaver held it.
      if (floorHolder === id) {
        floorHolder = undefined;
        advanceFloor();
      }

      // Remove from queue if present.
      const qi = floorQueue.indexOf(id);
      if (qi !== -1) {
        floorQueue.splice(qi, 1);
      }
    },

    participants(): readonly InteractionParticipant[] {
      return Array.from(participantMap.values());
    },

    route(frame: SemanticMediaFrame, fromId: string, options: RouteOptions = {}): RouteResult {
      const sender = mustGet(fromId);
      const traces: RoomDeliveryTrace[] = [];
      const metadata = options.metadata;

      // Gate 1 — sender must canSpeak (fail-closed: block everything).
      if (!sender.permissions.canSpeak) {
        // We still need a recipient list to produce blocked traces for each.
        // In broadcast mode we record a single blocked trace against every canHear participant.
        // In directed mode we record a blocked trace for each addressee.
        const targetIds =
          options.addresseeIds && options.addresseeIds.length > 0
            ? [...options.addresseeIds]
            : Array.from(participantMap.keys()).filter((id) => id !== fromId);

        for (const toId of targetIds) {
          traces.push(
            recordTrace(
              frame.frameId,
              fromId,
              toId,
              "blocked",
              "sender_cannot_speak",
              metadata
            )
          );
        }

        return { frame, traces, deliveredCount: 0, blockedCount: traces.length };
      }

      const isDirected =
        options.addresseeIds !== undefined && options.addresseeIds.length > 0;

      if (isDirected) {
        // DIRECTED routing.
        for (const toId of options.addresseeIds!) {
          const recipient = participantMap.get(toId);

          // Recipient not in room.
          if (recipient === undefined) {
            traces.push(
              recordTrace(
                frame.frameId,
                fromId,
                toId,
                "blocked",
                "recipient_not_in_room",
                metadata
              )
            );
            continue;
          }

          // Gate: recipient must canAddress (directed permission).
          if (!recipient.permissions.canAddress) {
            traces.push(
              recordTrace(
                frame.frameId,
                fromId,
                toId,
                "blocked",
                "recipient_cannot_be_addressed",
                metadata
              )
            );
            continue;
          }

          // Gate: recipient must canHear.
          if (!recipient.permissions.canHear) {
            traces.push(
              recordTrace(
                frame.frameId,
                fromId,
                toId,
                "blocked",
                "recipient_cannot_hear",
                metadata
              )
            );
            continue;
          }

          // Deliver.
          const delivery = recordTrace(frame.frameId, fromId, toId, "delivered", undefined, metadata);
          traces.push(delivery);
          if (room.onDeliver !== undefined) {
            void room.onDeliver(frame, sender, recipient, undefined, delivery);
          }
        }
      } else {
        // BROADCAST routing — every canHear participant except the sender.
        for (const [pid, participant] of participantMap) {
          if (pid === fromId) continue; // never echo to sender

          if (!participant.permissions.canHear) {
            traces.push(
              recordTrace(
                frame.frameId,
                fromId,
                pid,
                "blocked",
                "recipient_cannot_hear",
                metadata
              )
            );
            continue;
          }

          // Deliver.
          const delivery = recordTrace(frame.frameId, fromId, pid, "delivered", undefined, metadata);
          traces.push(delivery);
          if (room.onDeliver !== undefined) {
            void room.onDeliver(frame, sender, participant, undefined, delivery);
          }
        }
      }

      const deliveredCount = traces.filter((t) => t.status === "delivered").length;
      const blockedCount = traces.filter((t) => t.status === "blocked").length;
      return { frame, traces, deliveredCount, blockedCount };
    },

    requestFloor(id: string): FloorState {
      mustGet(id); // throws if not in room

      // Already holds or already queued — no-op.
      if (floorHolder === id) {
        return room.floorState();
      }
      if (floorQueue.includes(id)) {
        return room.floorState();
      }

      if (floorHolder === undefined) {
        // Floor is free — grant immediately.
        floorHolder = id;
      } else {
        // Add to FIFO wait queue.
        floorQueue.push(id);
      }

      return room.floorState();
    },

    releaseFloor(id: string): FloorState {
      mustGet(id); // throws if not in room

      if (floorHolder === id) {
        floorHolder = undefined;
        advanceFloor();
        return room.floorState();
      }

      // In queue but not holding — just dequeue.
      const qi = floorQueue.indexOf(id);
      if (qi !== -1) {
        floorQueue.splice(qi, 1);
      }

      return room.floorState();
    },

    floorState(): FloorState {
      return {
        holderId: floorHolder,
        queue: [...floorQueue],
      };
    },

    deliveryLog(): readonly RoomDeliveryTrace[] {
      return [...log];
    },
  };

  return room;
}
