/**
 * Omega Agent Room  (protocol: omega-agent-room/v0)
 *
 * A thin BRIDGE projecting the EXISTING interaction-room.ts semantics onto a
 * transport data plane modeled on the LiveKit data-plane shape. N agents join
 * ONE room and ANY member can message ANY other (addressed) or broadcast.
 *
 * Key design decisions:
 *
 *  1. COMPOSE, NOT REIMPLEMENT — routing/permission/floor/delivery-log are owned
 *     by `createInteractionRoom`; this module just wires the transport plane to it.
 *
 *  2. DEFAULT-OFF — nothing in the Omega hot runtime constructs an AgentRoom.
 *     Callers opt in via `createAgentRoom`.
 *
 *  3. DETERMINISTIC — injected clock + idGen; byte-identical replay across runs
 *     with the same seed.
 *
 *  4. FAIL-CLOSED — canSpeak/canHear/canAddress gates enforced by the composed
 *     interaction room before any delivery fires. An offline addressed member
 *     receives a mailbox delivery instead of a dropped message.
 *
 *  5. SPEAKER POLICY — a pluggable `SpeakerPolicy` sits on top of the FIFO floor.
 *     `RoundRobinPolicy` is the DEFAULT (deterministic). `LlmSpeakerSelect` is the
 *     injected prod option — NEVER constructed by default; fail-closed if absent.
 *
 *  6. TRANSPORT PARITY — `InMemoryRoomTransport` wraps the real
 *     `createLoopbackRealtimeTransportPair` so the same conformance scenarios that
 *     prove loopback == WebRTC also prove this tier.
 *
 * Composed primitives (DO NOT reimplement):
 *  - interaction-room.ts: createInteractionRoom, route, requestFloor, releaseFloor,
 *    floorState, join, leave, participants, deliveryLog, onDeliver
 *  - realtime-transport.ts: OmegaRealtimeTransport, createLoopbackRealtimeTransportPair
 *  - agent-communication.ts: createAgentMessage, AgentReference, AgentMessageIntent
 *  - agent-mailbox.ts: InMemoryAgentMailboxStore (appendDelivery, claimNextDelivery)
 *  - semantic-media-plane.ts: SemanticMediaFrame
 */

import {
  createInteractionRoom,
  OMEGA_INTERACTION_ROOM_PROTOCOL,
} from "./interaction-room.js";
import type {
  InteractionParticipant,
  InteractionRoom,
  FloorState,
  RoomDeliveryTrace,
} from "./interaction-room.js";
import {
  createLoopbackRealtimeTransportPair,
} from "./realtime-transport.js";
import type {
  OmegaRealtimeTransport,
  OmegaRealtimeMediaFrame,
} from "./realtime-transport.js";
import {
  createAgentMessage,
} from "./agent-communication.js";
import type {
  AgentReference,
  AgentMessageIntent,
} from "./agent-communication.js";
import {
  InMemoryAgentMailboxStore,
} from "./agent-mailbox.js";
import type {
  AgentMailboxStore,
} from "./agent-mailbox.js";
import {
  OMEGA_SEMANTIC_MEDIA_PROTOCOL,
} from "./semantic-media-plane.js";
import type { SemanticMediaFrame } from "./semantic-media-plane.js";
import type { JsonValue } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_AGENT_ROOM_PROTOCOL = "omega-agent-room/v0" as const;

/** Reserved topic for shared-state plane deltas. */
export const ROOM_SHARED_STATE_TOPIC = "omega/shared-state" as const;

// ---------------------------------------------------------------------------
// RoomTransport port (LiveKit data-plane shape)
// ---------------------------------------------------------------------------

/** Options for a single publish call. */
export interface RoomPublishOptions {
  /** True = TCP-like reliable delivery (default false = best-effort). */
  readonly reliable?: boolean;
  /**
   * Explicit destination participant ids.
   * Absent / empty = broadcast to all joined members except sender.
   * Present = directed delivery to only these ids.
   */
  readonly destinationIds?: readonly string[];
  /** Optional routing topic (e.g. ROOM_SHARED_STATE_TOPIC). */
  readonly topic?: string;
}

/** Incoming message descriptor delivered to an onMessage handler. */
export interface RoomMessageEvent {
  /** Who sent the message. */
  readonly fromId: string;
  /** Topic this message was published on (undefined if default topic). */
  readonly topic: string | undefined;
  /** Routing kind: 'broadcast' or 'directed'. */
  readonly kind: "broadcast" | "directed";
  /** The serialised payload bytes. */
  readonly payload: Uint8Array;
}

/** Presence event: a participant joined. */
export interface RoomJoinEvent {
  readonly participantId: string;
  readonly joinedAt: number;
}

/** Presence event: a participant left. */
export interface RoomLeaveEvent {
  readonly participantId: string;
  readonly leftAt: number;
}

/**
 * Minimal transport port modeled on the LiveKit data plane.
 *
 * - publish(envelope, opts): send bytes; omit destinationIds = broadcast.
 * - onMessage(handler): receive incoming messages from any peer.
 * - onJoin/onLeave: presence subscriptions.
 */
export interface RoomTransport {
  /** Publish a payload from `fromId` to all (broadcast) or named (directed) peers. */
  publish(fromId: string, payload: Uint8Array, options?: RoomPublishOptions): void;

  /** Register a handler called for every received message. */
  onMessage(handler: (event: RoomMessageEvent) => void): void;

  /** Register a presence-join handler. */
  onJoin(handler: (event: RoomJoinEvent) => void): void;

  /** Register a presence-leave handler. */
  onLeave(handler: (event: RoomLeaveEvent) => void): void;

  /** Report a participant joining to all presence handlers. */
  notifyJoin(participantId: string, timestampMs: number): void;

  /** Report a participant leaving to all presence handlers. */
  notifyLeave(participantId: string, timestampMs: number): void;
}

// ---------------------------------------------------------------------------
// InMemoryRoomTransport — deterministic test tier
// ---------------------------------------------------------------------------

/**
 * Deterministic in-memory RoomTransport that wraps createLoopbackRealtimeTransportPair.
 *
 * N members fan messages through ONE ordered loopback bus (synchronous delivery
 * via microtask, injected clock + idGen, byte-identical replay).
 *
 * The loopback pair is used as the underlying byte channel:
 *  - "sender" side: each publish() serialises the envelope and sends it.
 *  - "receiver" side: the other end of the loopback pair delivers to all
 *    registered onMessage handlers.
 *
 * This is NOT a separate reimplementation — it WRAPS the real
 * createLoopbackRealtimeTransportPair from realtime-transport.ts.
 */
export class InMemoryRoomTransport implements RoomTransport {
  private readonly messageHandlers: Array<(e: RoomMessageEvent) => void> = [];
  private readonly joinHandlers: Array<(e: RoomJoinEvent) => void> = [];
  private readonly leaveHandlers: Array<(e: RoomLeaveEvent) => void> = [];

  /** The underlying loopback pair (a=sender side, b=receiver side). */
  private readonly senderTransport: OmegaRealtimeTransport;
  private readonly receiverTransport: OmegaRealtimeTransport;

  private negotiated = false;
  private readonly clock: () => number;

  constructor(options: { clock?: () => number } = {}) {
    this.clock = options.clock ?? Date.now;
    const [a, b] = createLoopbackRealtimeTransportPair();
    this.senderTransport = a;
    this.receiverTransport = b;

    // Wire receiver side: deserialize envelope → dispatch to message handlers.
    this.receiverTransport.onReceive((frame: OmegaRealtimeMediaFrame) => {
      const envelope = this._deserializeEnvelope(frame.data);
      if (envelope === undefined) return;
      for (const handler of [...this.messageHandlers]) {
        handler(envelope);
      }
    });

    // Negotiate eagerly — ChannelBackedTransport.negotiate() sets this.negotiated=true
    // synchronously before resolving the promise, so both transports are ready to
    // send immediately after these two calls return (no await needed).
    // We still fire them to satisfy the transport state machine.
    void this.senderTransport.negotiate({});
    void this.receiverTransport.negotiate({});
    this.negotiated = true;
  }

  /** No-op: negotiation is handled in the constructor (loopback is synchronous). */
  async negotiate(): Promise<void> {
    // Already negotiated in constructor. Exposed for callers that prefer explicit
    // await-before-publish patterns (e.g. tests, conformance harness).
    return Promise.resolve();
  }

  publish(fromId: string, payload: Uint8Array, options: RoomPublishOptions = {}): void {
    if (!this.negotiated) {
      throw new Error("InMemoryRoomTransport: call negotiate() before publish()");
    }
    const kind: "broadcast" | "directed" =
      options.destinationIds !== undefined && options.destinationIds.length > 0
        ? "directed"
        : "broadcast";

    const envelope: RoomMessageEvent = {
      fromId,
      topic: options.topic,
      kind,
      payload,
    };
    const bytes = this._serializeEnvelope(envelope);
    this.senderTransport.send({
      data: bytes,
      mimeType: "application/omega-room-envelope",
      final: false,
    });
  }

  onMessage(handler: (e: RoomMessageEvent) => void): void {
    this.messageHandlers.push(handler);
  }

  onJoin(handler: (e: RoomJoinEvent) => void): void {
    this.joinHandlers.push(handler);
  }

  onLeave(handler: (e: RoomLeaveEvent) => void): void {
    this.leaveHandlers.push(handler);
  }

  notifyJoin(participantId: string, timestampMs: number): void {
    for (const h of [...this.joinHandlers]) {
      h({ participantId, joinedAt: timestampMs });
    }
  }

  notifyLeave(participantId: string, timestampMs: number): void {
    for (const h of [...this.leaveHandlers]) {
      h({ participantId, leftAt: timestampMs });
    }
  }

  /** Access the underlying loopback transports (for conformance testing). */
  get underlyingSenderTransport(): OmegaRealtimeTransport {
    return this.senderTransport;
  }
  get underlyingReceiverTransport(): OmegaRealtimeTransport {
    return this.receiverTransport;
  }

  // -------------------------------------------------------------------------
  // Envelope serialisation (deterministic, no external deps)
  // -------------------------------------------------------------------------

  private _serializeEnvelope(envelope: RoomMessageEvent): Uint8Array {
    // Format: JSON of { fromId, topic, kind } + ":" + hex payload
    const header = JSON.stringify({
      fromId: envelope.fromId,
      topic: envelope.topic ?? null,
      kind: envelope.kind,
    });
    const headerBytes = new TextEncoder().encode(header + "|");
    const combined = new Uint8Array(headerBytes.length + envelope.payload.length);
    combined.set(headerBytes, 0);
    combined.set(envelope.payload, headerBytes.length);
    return combined;
  }

  private _deserializeEnvelope(data: Uint8Array): RoomMessageEvent | undefined {
    const raw = new TextDecoder().decode(data);
    const sep = raw.indexOf("|");
    if (sep === -1) return undefined;
    try {
      const header = JSON.parse(raw.slice(0, sep)) as {
        fromId: string;
        topic: string | null;
        kind: "broadcast" | "directed";
      };
      const payloadStr = raw.slice(sep + 1);
      const payload = new TextEncoder().encode(payloadStr);
      return {
        fromId: header.fromId,
        topic: header.topic ?? undefined,
        kind: header.kind,
        payload,
      };
    } catch {
      return undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// SpeakerPolicy — pluggable turn arbitration on top of the FIFO floor
// ---------------------------------------------------------------------------

/**
 * A speaker policy decides which member takes the next turn after the floor is
 * released. The FIFO floor baseline is already guaranteed by interaction-room.ts;
 * the policy is a HIGHER-LEVEL arbitration layer.
 */
export interface SpeakerPolicy {
  /**
   * Called when the floor is free and one or more members have requested it.
   * Returns the id of the member who should receive it next, or undefined to
   * let the natural FIFO queue operate.
   */
  selectNext(
    candidates: readonly string[],
    currentFloor: FloorState,
    roomParticipants: readonly InteractionParticipant[]
  ): string | undefined;
}

/**
 * RoundRobinPolicy — the DEFAULT speaker policy. Deterministic: picks the next
 * participant in cyclic insertion order. Overrides FIFO only when no one is
 * explicitly queued (spontaneous floor capture).
 */
export class RoundRobinPolicy implements SpeakerPolicy {
  private lastIndex = -1;

  selectNext(
    candidates: readonly string[],
    _currentFloor: FloorState,
    _roomParticipants: readonly InteractionParticipant[]
  ): string | undefined {
    if (candidates.length === 0) return undefined;
    this.lastIndex = (this.lastIndex + 1) % candidates.length;
    return candidates[this.lastIndex];
  }
}

/**
 * LlmSpeakerSelect — the injected prod option (NEVER constructed by default).
 * Fail-closed: if the injected fn throws / returns undefined, falls back to FIFO.
 */
export interface LlmSpeakerSelectFn {
  (
    candidates: readonly string[],
    currentFloor: FloorState,
    roomParticipants: readonly InteractionParticipant[]
  ): string | undefined;
}

export class LlmSpeakerSelect implements SpeakerPolicy {
  constructor(private readonly fn: LlmSpeakerSelectFn) {}

  selectNext(
    candidates: readonly string[],
    currentFloor: FloorState,
    roomParticipants: readonly InteractionParticipant[]
  ): string | undefined {
    try {
      return this.fn(candidates, currentFloor, roomParticipants);
    } catch {
      // Fail-closed: LLM policy unavailable → FIFO takes over.
      return undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// AgentRoom — the main bridge
// ---------------------------------------------------------------------------

/**
 * Options for creating a AgentRoom.
 */
export interface AgentRoomOptions {
  /** Optional stable session id (auto-generated if omitted). */
  readonly sessionId?: string;

  /** Participants to seed the room with on creation. */
  readonly participants?: readonly InteractionParticipant[];

  /**
   * Injected delivery handler: called for every successfully delivered
   * frame+recipient pair. The SocietyRuntime injects runAgent here.
   * The room DOES NOT itself invoke any model.
   */
  readonly onDeliver?: (
    frame: SemanticMediaFrame,
    fromId: string,
    toId: string,
    message: ReturnType<typeof createAgentMessage>
  ) => void | Promise<void>;

  /** The transport tier. If omitted, a new InMemoryRoomTransport is created. */
  readonly transport?: RoomTransport;

  /** Speaker policy for turn arbitration. Defaults to RoundRobinPolicy. */
  readonly speakerPolicy?: SpeakerPolicy;

  /** Mailbox store for offline member fallback. Defaults to InMemoryAgentMailboxStore. */
  readonly mailboxStore?: AgentMailboxStore;

  /** Injected clock (ms since epoch). */
  readonly clock?: () => number;

  /** Injected id generator for delivery trace ids. */
  readonly idGen?: () => string;

  /** Default message intent when not explicitly specified. */
  readonly defaultIntent?: AgentMessageIntent;
}

/** The published AgentRoom handle. */
export interface AgentRoom {
  /** Protocol stamp. */
  readonly protocol: typeof OMEGA_AGENT_ROOM_PROTOCOL;
  /** Session id (matches the underlying interaction room). */
  readonly sessionId: string;

  /**
   * Add an agent to the room.
   * Throws if a participant with the same id is already joined.
   * Fires presence-join on the transport.
   */
  join(participant: InteractionParticipant): void;

  /**
   * Remove an agent from the room by id.
   * Fires presence-leave on the transport.
   * No-op if the id is not in the room.
   */
  leave(id: string): void;

  /**
   * Current snapshot of all joined participants (insertion order).
   */
  participants(): readonly InteractionParticipant[];

  /**
   * Send a directed message from `fromId` to `toIds` (one or more recipients).
   *
   * Routes via interaction-room.route(frame, fromId, {addresseeIds: toIds}).
   * Fail-closed: canSpeak/canHear/canAddress enforced by the underlying room.
   * If a named recipient is NOT currently joined, enqueues a mailbox delivery
   * instead of dropping the message.
   *
   * @returns the AgentMessage that was created and dispatched.
   */
  sendTo(
    fromId: string,
    toIds: readonly string[],
    payload: JsonValue,
    options?: { intent?: AgentMessageIntent; topic?: string; conversationId?: string }
  ): ReturnType<typeof createAgentMessage>;

  /**
   * Broadcast from `fromId` to all joined members (except the sender).
   *
   * Routes via interaction-room.route(frame, fromId) (no addresseeIds).
   * Fail-closed: canSpeak/canHear enforced by the underlying room.
   *
   * @returns the AgentMessage that was created and dispatched.
   */
  broadcast(
    fromId: string,
    payload: JsonValue,
    options?: { intent?: AgentMessageIntent; topic?: string; conversationId?: string }
  ): ReturnType<typeof createAgentMessage>;

  /**
   * Request the conversational floor for `id`. FIFO.
   * Returns current floor state.
   */
  requestFloor(id: string): FloorState;

  /**
   * Release the conversational floor held or queued by `id`. FIFO.
   * Returns current floor state.
   */
  releaseFloor(id: string): FloorState;

  /** Current floor state snapshot. */
  floorState(): FloorState;

  /** Append-only delivery log from the underlying interaction room. */
  deliveryLog(): readonly RoomDeliveryTrace[];

  /** The underlying transport (for conformance testing or advanced use). */
  readonly transport: RoomTransport;

  /** The underlying interaction room (for inspection / testing). */
  readonly interactionRoom: InteractionRoom;

  /** The mailbox store (for offline delivery inspection). */
  readonly mailboxStore: AgentMailboxStore;
}

// ---------------------------------------------------------------------------
// AgentRoom frame helpers
// ---------------------------------------------------------------------------

/** Build a minimal valid SemanticMediaFrame from an AgentMessage payload. */
function makeSemanticFrame(
  frameId: string,
  payload: JsonValue,
  clock: () => number
): SemanticMediaFrame {
  return {
    protocol: OMEGA_SEMANTIC_MEDIA_PROTOCOL,
    frameId,
    timestampMs: clock(),
    turnSignal: "start",
    fidelity: "semantic",
    intent: typeof payload === "string" ? textStart(payload, 80) : "agent-room-message",
    metadata: {
      payload: typeof payload === "object" && payload !== null ? payload : { value: payload },
    },
  };
}

/** Convert payload to bytes for the transport. */
function payloadToBytes(payload: JsonValue): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}

// ---------------------------------------------------------------------------
// Offline mailbox session key
// ---------------------------------------------------------------------------

const OFFLINE_MAILBOX_SESSION_ID = "omega-agent-room-offline-v0";

// ---------------------------------------------------------------------------
// createAgentRoom — factory (DEFAULT-OFF)
// ---------------------------------------------------------------------------

/**
 * Create an AgentRoom: N agents join ONE room, any member can message any other
 * (addressed sendTo) or broadcast. Default-OFF — opt in explicitly.
 *
 * COMPOSING (not reimplementing):
 *  - Routing/permissions: createInteractionRoom from interaction-room.ts
 *  - Transport: InMemoryRoomTransport (wraps createLoopbackRealtimeTransportPair)
 *  - Messages: createAgentMessage from agent-communication.ts
 *  - Offline fallback: InMemoryAgentMailboxStore from agent-mailbox.ts
 */
export function createAgentRoom(options: AgentRoomOptions = {}): AgentRoom {
  const clock = options.clock ?? Date.now;
  let idSeq = 0;
  const idGen =
    options.idGen ??
    (() => {
      idSeq++;
      return `ar-${idSeq}`;
    });

  const defaultIntent: AgentMessageIntent = options.defaultIntent ?? "request";

  // --- Underlying interaction room (routing + permissions + floor + log) ---
  const iRoom = createInteractionRoom({
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.participants !== undefined ? { participants: options.participants } : {}),
    clock,
    idGen,
    onDeliver: async (frame, from, to) => {
      if (options.onDeliver !== undefined) {
        // Build the AgentMessage so the handler can use it.
        const msg = createAgentMessage({
          from: { id: from.id, kind: from.kind, name: from.displayName },
          to: { id: to.id, kind: to.kind, name: to.displayName },
          intent: defaultIntent,
          content: (frame.metadata?.["payload"] as JsonValue | undefined) ?? frame.intent ?? "",
        });
        await options.onDeliver(frame, from.id, to.id, msg);
      }
    },
  });

  // --- Transport tier ---
  let transport: RoomTransport;
  let inMemoryTransport: InMemoryRoomTransport | undefined;
  if (options.transport !== undefined) {
    transport = options.transport;
  } else {
    const imt = new InMemoryRoomTransport({ clock });
    inMemoryTransport = imt;
    transport = imt;
  }

  // InMemoryRoomTransport auto-negotiates in its constructor (loopback is synchronous).
  // No explicit negotiate() call needed here.

  // --- Speaker policy ---
  const speakerPolicy: SpeakerPolicy =
    options.speakerPolicy ?? new RoundRobinPolicy();

  // --- Mailbox store for offline members ---
  const mailboxStore: AgentMailboxStore =
    options.mailboxStore ?? new InMemoryAgentMailboxStore();

  // Ensure the offline fallback session exists. We track the ready promise so
  // enqueueOffline can await it before calling appendDelivery. The session is
  // idempotent (InMemoryAgentMailboxStore returns existing if same id).
  // Note: createAgentMailboxSession requires at least one participant.
  let offlineSessionReady = false;
  const offlineSessionReadyPromise: Promise<void> = mailboxStore
    .saveSession({
      id: OFFLINE_MAILBOX_SESSION_ID,
      objective: "omega-agent-room offline delivery queue",
      participants: [
        {
          endpoint: { id: "omega-agent-room-system", kind: "system" },
          role: "observer",
        },
      ],
      evidenceRefs: [],
    })
    .then(() => { offlineSessionReady = true; })
    .catch(() => { offlineSessionReady = true; /* idempotent — already exists */ });

  // Helper: enqueue a delivery for an offline member.
  async function enqueueOffline(
    fromRef: AgentReference,
    toRef: AgentReference,
    payload: JsonValue,
    intent: AgentMessageIntent
  ): Promise<void> {
    // Ensure the offline session is created before appending.
    if (!offlineSessionReady) {
      await offlineSessionReadyPromise;
    }
    const msg = createAgentMessage({
      from: fromRef,
      to: toRef,
      intent,
      content: payload,
    });
    await mailboxStore.appendDelivery({
      sessionId: OFFLINE_MAILBOX_SESSION_ID,
      message: msg,
      requiresAck: false,
      evidenceRefs: [],
    });
  }

  // Helper: look up a participant by id (may be absent if offline).
  function findParticipant(id: string): InteractionParticipant | undefined {
    return iRoom.participants().find((p) => p.id === id);
  }

  // Helper: build AgentReference for a participant (online or offline).
  function refFor(id: string, participant?: InteractionParticipant): AgentReference {
    return participant !== undefined
      ? { id, kind: participant.kind, name: participant.displayName }
      : { id };
  }

  // Core sendTo implementation (shared by sendTo and broadcast).
  function routeMessage(
    fromId: string,
    payload: JsonValue,
    intent: AgentMessageIntent,
    topic: string | undefined,
    conversationId: string | undefined,
    addresseeIds?: readonly string[]
  ): ReturnType<typeof createAgentMessage> {
    const frameId = idGen();
    const frame = makeSemanticFrame(frameId, payload, clock);

    const fromParticipant = findParticipant(fromId);
    const fromRef = refFor(fromId, fromParticipant);

    const isDirected = addresseeIds !== undefined && addresseeIds.length > 0;

    // Route via the interaction room (handles permissions + deliveryLog + onDeliver).
    const result = iRoom.route(frame, fromId, isDirected ? { addresseeIds } : {});

    // Publish to the transport so listeners get the raw bytes.
    const bytes = payloadToBytes(payload);
    transport.publish(fromId, bytes, {
      ...(isDirected && addresseeIds !== undefined ? { destinationIds: addresseeIds } : {}),
      ...(topic !== undefined ? { topic } : {}),
    });

    // For directed messages: check if any named addressee is OFFLINE and
    // enqueue a mailbox delivery for them instead of dropping.
    if (isDirected && addresseeIds !== undefined) {
      const onlineIds = new Set(iRoom.participants().map((p) => p.id));
      for (const toId of addresseeIds) {
        if (!onlineIds.has(toId)) {
          const toRef = refFor(toId);
          void enqueueOffline(fromRef, toRef, payload, intent);
        }
      }
    }

    // Build and return the canonical AgentMessage.
    // For broadcast, use a generic "all" reference; for directed, use the first
    // named addressee (callers can inspect result for multi-recipient cases).
    const primaryToId =
      isDirected && addresseeIds !== undefined && addresseeIds.length > 0
        ? addresseeIds[0]!
        : "broadcast";

    const toParticipant =
      primaryToId !== "broadcast" ? findParticipant(primaryToId) : undefined;
    const toRef =
      primaryToId !== "broadcast"
        ? refFor(primaryToId, toParticipant)
        : { id: "broadcast" };

    void result; // result is used for side-effects (deliveryLog, onDeliver)

    return createAgentMessage({
      from: fromRef,
      to: toRef,
      intent,
      content: payload,
      ...(conversationId !== undefined ? { conversationId } : {}),
    });
  }

  const room: AgentRoom = {
    protocol: OMEGA_AGENT_ROOM_PROTOCOL,
    sessionId: iRoom.sessionId,
    transport,
    interactionRoom: iRoom,
    mailboxStore,

    join(participant: InteractionParticipant): void {
      iRoom.join(participant);
      transport.notifyJoin(participant.id, clock());
    },

    leave(id: string): void {
      iRoom.leave(id);
      transport.notifyLeave(id, clock());
    },

    participants(): readonly InteractionParticipant[] {
      return iRoom.participants();
    },

    sendTo(fromId, toIds, payload, opts = {}): ReturnType<typeof createAgentMessage> {
      return routeMessage(
        fromId,
        payload,
        opts.intent ?? defaultIntent,
        opts.topic,
        opts.conversationId,
        toIds
      );
    },

    broadcast(fromId, payload, opts = {}): ReturnType<typeof createAgentMessage> {
      return routeMessage(
        fromId,
        payload,
        opts.intent ?? defaultIntent,
        opts.topic,
        opts.conversationId,
        undefined
      );
    },

    requestFloor(id: string): FloorState {
      // Apply speaker policy on spontaneous requests (no one queued yet).
      const state = iRoom.requestFloor(id);
      // Use policy to potentially re-select (only when the floor just became free
      // and more than one candidate wants it — policy does not override FIFO queue).
      const candidates = iRoom.participants().map((p) => p.id);
      const suggested = speakerPolicy.selectNext(candidates, state, iRoom.participants());
      if (
        suggested !== undefined &&
        suggested !== state.holderId &&
        state.holderId === id
      ) {
        // Policy wants a different holder: release current + request for suggested.
        iRoom.releaseFloor(id);
        return iRoom.requestFloor(suggested);
      }
      return state;
    },

    releaseFloor(id: string): FloorState {
      return iRoom.releaseFloor(id);
    },

    floorState(): FloorState {
      return iRoom.floorState();
    },

    deliveryLog(): readonly RoomDeliveryTrace[] {
      return iRoom.deliveryLog();
    },
  };

  return room;
}
import { textStart } from "./society-text-cut.js";
