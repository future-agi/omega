/**
 * Society mesh bus (`omega-society-mesh-bus/v0`) — OPEN any→any cross-node communication.
 *
 * The recursive society (society-tree.ts) executes each node in its OWN agent-room, whose `onDeliver`
 * is node-specific (it drives that node's workers). That isolates work-dispatch per node, but it also
 * meant the "lateral peer" plane was dead: `lateralPeer` was a constructor nobody invoked, and a member
 * in one sub-society could not reach a member in another. The owner's model is the opposite — "all can
 * talk to all", like people in different departments DM-ing each other directly.
 *
 * This bus is the shared side-channel that delivers that: ONE bus is created at the tree root and
 * injected into every node, keyed by agent id across the WHOLE tree. Any agent may address any other.
 *
 * OPEN BY DEFAULT, LEASE-AS-FILTER: with no restriction, every (from→to) is delivered. A `restrict`
 * lease can BLOCK specific channels (e.g. tenant isolation) — it never has to be granted to ALLOW a
 * channel, only to DENY one. A blocked send is recorded (not thrown) so the attempt is auditable.
 *
 * SEATS: each node's runtime tells the bus which lanes it still has to run (`seat`), so a sender can address
 * a member seated in ANOTHER node whose lane has not started (`recipients`). A lane reads the messages
 * addressed to its seat when it starts (`read`), and the bus counts read and unread deliveries, so a message
 * nobody read is visible in `stats()` and in the log instead of being reported as cross-branch traffic that
 * influenced nothing.
 *
 * Pure + deterministic: injected clock/id, no Date.now/Math.random. The full delivery log (delivered
 * AND blocked) is retained for trace/proof — this is how a live run proves cross-branch traffic.
 */

import { evaluateChannelMessage, SWARM_CHANNEL_DM, type SwarmChannelPolicy } from "./swarm-channel-policy.js";
import type { JsonObject } from "./types.js";

/** Protocol id of the mesh bus and its log snapshots. */
export const OMEGA_SOCIETY_MESH_BUS_PROTOCOL = "omega-society-mesh-bus/v0" as const;

/** One mesh message — delivered or blocked. Addressed agent-id → agent-id, across the whole tree. */
export interface MeshMessage {
  /** Message id from the bus's id generator. */
  readonly id: string;
  /** Sending agent id. */
  readonly from: string;
  /** Receiving agent id. */
  readonly to: string;
  /** The message text. */
  readonly content: string;
  /** Society node id of the sender (for cross-node proof). */
  readonly nodeFrom?: string;
  /** Society node id of the recipient's seat, when the sender addressed one. A lane in that node reads it. */
  readonly nodeTo?: string;
  /** True when a restriction lease blocked delivery (recorded, not delivered to the inbox). */
  readonly blocked: boolean;
  /** Why it was blocked (the lease's reason), when blocked. */
  readonly blockedReason?: string;
  /**
   * True when sender and recipient live in different society nodes. With both nodes known (from the send or
   * `nodeOf`) it is `nodeFrom !== nodeTo`, and a `crossNode` hint is ignored; otherwise it is the hint, or false.
   */
  readonly crossNode: boolean;
  /** ISO-8601 time the message was sent. */
  readonly at: string;
  /** The lane that read it: set when a lane's input first contained it; absent while it is unread. */
  readonly readBy?: { readonly nodeId?: string; readonly subtaskId: string };
}

/** A lane a node still has to run, so its owner can still read a message before it starts. */
export interface MeshPendingLane {
  /** The lane's member. */
  readonly memberId: string;
  /** The lane's subtask id. */
  readonly subtaskId: string;
}

/** A recipient the bus offers a sender: a member seated in another node with a lane still to run. */
export interface MeshRecipient extends MeshPendingLane {
  /** The node the member is seated in. */
  readonly nodeId: string;
}

/**
 * Lease-as-FILTER: return a reason string to RESTRICT (block) the (from→to) channel; return undefined
 * to ALLOW it. Default (no restriction) ⇒ everything allowed (open mesh). This is the inverse of a
 * fail-closed fence: a lease is only needed to DENY, never to permit.
 */
export type MeshRestriction = (from: string, to: string) => string | undefined;

/**
 * A shared message bus that lets any agent in a society tree message any other, across nodes. Every
 * send is logged, delivered or blocked.
 */
export interface SocietyMeshBus {
  /** Always `OMEGA_SOCIETY_MESH_BUS_PROTOCOL`. */
  readonly protocol: typeof OMEGA_SOCIETY_MESH_BUS_PROTOCOL;
  /**
   * Send any→any. Open by default; a restriction lease may block (recorded, never thrown). Returns the record.
   * `nodeTo` addresses the recipient's seat in that node; `crossNode` is then `nodeFrom !== nodeTo`.
   */
  send(from: string, to: string, content: string, ctx?: { nodeFrom?: string; nodeTo?: string; crossNode?: boolean }): MeshMessage;
  /** Delivered (non-blocked) messages addressed to `agentId`, in send order, read or not. */
  inbox(agentId: string): readonly MeshMessage[];
  /**
   * The messages a lane reads when it starts: delivered ones addressed to `agentId` in `nodeId` (or to
   * `agentId` with no node), in send order. Each one not read before is marked read by this lane.
   * `read`, `seat` and `recipients` are optional so a bus written before them still fits: `runSociety`
   * then puts the member's whole `inbox` in front of its input and posts nothing (no seat is known).
   */
  read?(agentId: string, nodeId: string, subtaskId: string): readonly MeshMessage[];
  /** Replace node `nodeId`'s lanes still to run (an empty list: the node has none left). */
  seat?(nodeId: string, pendingLanes: readonly MeshPendingLane[]): void;
  /**
   * Members seated in OTHER nodes with a lane still to run: other agents first, then `fromAgentId`'s own
   * seats in other nodes (a shared candidate pool seats one agent in several nodes), each group in seat
   * order. Empty when no such seat exists: then a sender has nobody to reach.
   */
  recipients?(fromNodeId: string, fromAgentId: string): readonly MeshRecipient[];
  /** The full delivery log (delivered + blocked) — for trace/proof. */
  log(): readonly MeshMessage[];
  /** The roster of agent ids the bus knows about (the whole-tree membership). */
  roster(): readonly string[];
  /** Register additional agent ids (e.g. members staffed into a sub-society after expand()). */
  register(ids: readonly string[]): void;
  /** Counts for receipts/metrics: `unread` is delivered messages no lane has read (`delivered - read`). */
  stats(): {
    readonly delivered: number;
    readonly blocked: number;
    readonly crossNode: number;
    readonly read?: number;
    readonly unread?: number;
  };
}

/** The bus `createSocietyMeshBus` returns: a {@link SocietyMeshBus} with its seats and read counts. */
export interface SocietySeatedMeshBus extends SocietyMeshBus {
  /** As {@link SocietyMeshBus.read}; always present here. */
  read(agentId: string, nodeId: string, subtaskId: string): readonly MeshMessage[];
  /** As {@link SocietyMeshBus.seat}; always present here. */
  seat(nodeId: string, pendingLanes: readonly MeshPendingLane[]): void;
  /** As {@link SocietyMeshBus.recipients}; always present here. */
  recipients(fromNodeId: string, fromAgentId: string): readonly MeshRecipient[];
  /** As {@link SocietyMeshBus.stats}, with `read` and `unread` always counted. */
  stats(): {
    readonly delivered: number;
    readonly blocked: number;
    readonly crossNode: number;
    readonly read: number;
    readonly unread: number;
  };
}

/**
 * Creates a mesh bus. `runSocietyTree` creates one per tree when `mesh.enabled` is set, and injects it
 * into every node.
 *
 * @param input - The initial roster, an optional agent-to-node map (to mark cross-node messages), an
 * optional `restrict` filter that blocks a channel by returning a reason, an optional swarm `channelPolicy` that
 * denies whatever its plan does not allow, and injectable clock, id generator and delivery hook.
 * @returns The bus. `send` never throws: a blocked message is logged with its reason and not delivered.
 */
export function createSocietyMeshBus(input: {
  readonly roster?: readonly string[];
  /** Maps an agent id → its society node id, so cross-node delivery can be detected. Optional. */
  readonly nodeOf?: (agentId: string) => string | undefined;
  readonly restrict?: MeshRestriction;
  /**
   * The compiled rules of a swarm plan (`compileSwarmChannelPolicy`), after `restrict`. With them the mesh is closed by
   * default: a message the plan does not allow is blocked with the policy's reason, and a delivered text has its secrets
   * redacted. Without them the mesh stays open.
   */
  readonly channelPolicy?: SwarmChannelPolicy;
  readonly nowIso?: () => string;
  readonly idGen?: () => string;
  /** Fired synchronously for each delivered message, never for a blocked one. */
  readonly onDelivered?: (message: MeshMessage) => void;
}): SocietySeatedMeshBus {
  const nowIso = input.nowIso ?? (() => new Date().toISOString());
  let counter = 0;
  const idGen = input.idGen ?? (() => `mesh-${(counter += 1)}`);
  const messages: MeshMessage[] = [];
  const inboxByAgent = new Map<string, MeshMessage[]>();
  const known = new Set<string>(input.roster ?? []);
  const nodeOf = input.nodeOf;
  const channelPolicy = Object.hasOwn(input, "channelPolicy") ? input.channelPolicy : undefined;
  const seats = new Map<string, readonly MeshPendingLane[]>();
  const readBy = new Map<string, { readonly nodeId?: string; readonly subtaskId: string }>();
  let deliveredCount = 0;
  let blockedCount = 0;
  let crossNodeCount = 0;
  let readCount = 0;
  const withRead = (m: MeshMessage): MeshMessage => {
    const by = readBy.get(m.id);
    return by === undefined ? m : { ...m, readBy: by };
  };

  return {
    protocol: OMEGA_SOCIETY_MESH_BUS_PROTOCOL,
    send(from, to, content, ctx) {
      known.add(from);
      known.add(to);
      const checkedAt = channelPolicy === undefined ? undefined : nowIso();
      const restricted = input.restrict?.(from, to);
      const decision = restricted !== undefined || channelPolicy === undefined || checkedAt === undefined
        ? undefined
        : evaluateChannelMessage(channelPolicy, { ...channelPolicy.scope, from, to, channel: SWARM_CHANNEL_DM, kind: "event", content }, { nowMs: Date.parse(checkedAt) });
      const blockedReason = restricted ?? (decision?.allowed === false ? decision.reason ?? "authorization_denied" : undefined);
      const text = decision?.allowed === true ? String(decision.envelope?.content ?? "") : content;
      const nodeFrom = ctx?.nodeFrom ?? nodeOf?.(from);
      const nodeTo = ctx?.nodeTo ?? nodeOf?.(to);
      // crossNode is counted by the recipient's node: with both nodes known they decide it; otherwise the
      // sender's hint, or false.
      const crossNode = nodeFrom !== undefined && nodeTo !== undefined ? nodeFrom !== nodeTo : (ctx?.crossNode ?? false);
      const msg: MeshMessage = {
        id: idGen(),
        from,
        to,
        content: text,
        ...(nodeFrom !== undefined ? { nodeFrom } : {}),
        ...(ctx?.nodeTo !== undefined ? { nodeTo: ctx.nodeTo } : {}),
        blocked: blockedReason !== undefined,
        ...(blockedReason !== undefined ? { blockedReason } : {}),
        crossNode,
        at: checkedAt ?? nowIso(),
      };
      messages.push(msg);
      if (msg.blocked) {
        blockedCount += 1;
      } else {
        deliveredCount += 1;
        if (msg.crossNode) crossNodeCount += 1;
        let bucket = inboxByAgent.get(to);
        if (bucket === undefined) {
          bucket = [];
          inboxByAgent.set(to, bucket);
        }
        bucket.push(msg);
        input.onDelivered?.(msg);
      }
      return msg;
    },
    inbox(agentId) {
      const bucket = inboxByAgent.get(agentId);
      if (bucket === undefined || bucket.length === 0) return [];
      return bucket.map(withRead);
    },
    read(agentId, nodeId, subtaskId) {
      const bucket = inboxByAgent.get(agentId);
      if (bucket === undefined || bucket.length === 0) return [];
      const mine: MeshMessage[] = [];
      for (const m of bucket) {
        if (m.nodeTo !== undefined && m.nodeTo !== nodeId) continue;
        if (!readBy.has(m.id)) {
          readBy.set(m.id, { nodeId, subtaskId });
          readCount += 1;
        }
        mine.push(withRead(m));
      }
      return mine;
    },
    seat(nodeId, pendingLanes) {
      if (pendingLanes.length === 0) seats.delete(nodeId);
      else seats.set(nodeId, pendingLanes.map((lane) => ({ memberId: lane.memberId, subtaskId: lane.subtaskId })));
    },
    recipients(fromNodeId, fromAgentId) {
      const others: MeshRecipient[] = [];
      const self: MeshRecipient[] = [];
      for (const [nodeId, lanes] of seats) {
        if (nodeId === fromNodeId) continue;
        for (const lane of lanes) (lane.memberId === fromAgentId ? self : others).push({ nodeId, ...lane });
      }
      return [...others, ...self];
    },
    log() {
      return messages.map(withRead);
    },
    roster() {
      return [...known];
    },
    register(ids) {
      for (const id of ids) known.add(id);
    },
    stats() {
      return { delivered: deliveredCount, blocked: blockedCount, crossNode: crossNodeCount, read: readCount, unread: deliveredCount - readCount };
    },
  };
}

/** Render an agent's mesh inbox as a compact context block to prepend to its worker input. */
export function renderMeshInbox(inbox: readonly MeshMessage[]): string {
  if (inbox.length === 0) return "";
  const lines = inbox.map((m) => `- ${m.from}${m.crossNode ? " (other team)" : ""}: ${m.content}`);
  return `Messages from peers across the society:\n${lines.join("\n")}`;
}

/** A JSON-safe snapshot of the bus log for receipts/traces. */
export function meshBusLogToJson(bus: SocietyMeshBus): JsonObject {
  return {
    protocol: OMEGA_SOCIETY_MESH_BUS_PROTOCOL,
    stats: bus.stats(),
    messages: bus.log().map((m) => ({
      id: m.id,
      from: m.from,
      to: m.to,
      ...(m.nodeFrom !== undefined ? { nodeFrom: m.nodeFrom } : {}),
      ...(m.nodeTo !== undefined ? { nodeTo: m.nodeTo } : {}),
      blocked: m.blocked,
      crossNode: m.crossNode,
      read: m.readBy !== undefined,
      ...(m.readBy !== undefined ? { readBy: m.readBy.subtaskId } : {}),
      ...(m.blockedReason !== undefined ? { blockedReason: m.blockedReason } : {}),
      content: textStart(m.content, 200),
    })),
  } as JsonObject;
}
import { textStart } from "./society-text-cut.js";
