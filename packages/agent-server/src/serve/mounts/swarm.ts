import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createArtifactFs,
  type ArtifactFS,
  createSwarmRelayExchange,
  createTenantLeaseManager,
  createTenantLeasePostgresStore,
  createTenantLeaseSqliteStore,
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  createWorkQueueSqliteEventStore,
  OMEGA_WORK_QUEUE_EVENT_PROTOCOL,
  parseSwarmRelayAnswer,
  parseSwarmRelayAsk,
  shardForKey,
  type JsonObject,
  type SocietyTreeStreamEvent,
  type SwarmAnswerSlice,
  type SwarmRelayExchange,
  type TenantLeaseManager,
  type TenantLeaseRecord,
  type TenantLeaseStore,
  type ShardWorkQueue,
  WorkQueueError,
  type WorkQueueEventStore,
  type WorkQueueItem,
  type WorkQueueItemPriority,
} from "@omega/core";
import type { ServeAuthenticate } from "../auth/actions.js";
import { stampedWorkerBody, SwarmIdentityError } from "./swarm-b3/identity.js";
import { SwarmScopePausedError, type SwarmRequestKind } from "./swarm-b3/kill-switch.js";
import type { SwarmHeldMember, SwarmSecurity, SwarmSecurityHost } from "./swarm-b3/security.js";
import {
  SWARM_BOARD_MEMBER_DELTA_MS,
  createSwarmBoardStore,
  parseSwarmBoardMemberQuery,
  parseSwarmBoardView,
  writeSwarmBoardStream,
  type SwarmBoardMemberPage,
  type SwarmBoardMemberQuery,
  type SwarmBoardStore,
  type SwarmBoardSubscription,
  type SwarmBoardView,
} from "./swarm-board-stream.js";
import {
  SWARM_MEMBER_ACTIONS,
  SWARM_SWARM_ACTIONS,
  SwarmControlLedger,
  type SwarmControlAction,
  type SwarmControlMember,
  type SwarmControlReceipt,
  type SwarmControlScope,
  type SwarmControlStatus,
  type SwarmParking,
  type SwarmSteerNote,
} from "./swarm-control.js";
import {
  createAgentMailboxRoutes,
  keepPrivate,
  type AgentMailboxRoutesOptions,
} from "./swarm-mailbox.js";
import { SwarmDatabase, SwarmResultStore, type SwarmSettledItem } from "./swarm-state.js";
import type { ServeMount, ServeMountContext } from "./types.js";

export type {
  SwarmControlAction,
  SwarmControlReceipt,
  SwarmControlScope,
  SwarmControlStatus,
  SwarmSteerNote,
} from "./swarm-control.js";

export const SWARM_PROTOCOL = "omega-swarm/v1" as const;
export const SWARM_PREFIX = "/swarm/v1";
export const SWARM_LEASE_WAIT_MS = 25_000;
const MAX_BODY_BYTES = 1 << 20;
/** The bodies that carry a member's own text: its input, its answer, and its transcript of up to 8 Mi characters. */
const MAX_TEXT_BODY_BYTES = 32 << 20;
const TEXT_ROUTES: ReadonlySet<string> = new Set(["/swarm/v1/artifacts", "/swarm/v1/complete"]);
/** One answer of the results stream; the caller asks again after the last id it got. */
const RESULTS_PAGE = { members: 256, bytes: 8 << 20 };
const PROGRESS_LINE_CHARS = 200;
/**
 * A worker sends a member's progress at most once per {@link SWARM_BOARD_MEMBER_DELTA_MS}; the hub stores and shows at
 * most two in that window, so network jitter never drops an update while a faster sender is still answered but not stored.
 */
const PROGRESS_MIN_GAP_MS = SWARM_BOARD_MEMBER_DELTA_MS / 2;
/** The latest progress is kept for this many members across all swarms, oldest dropped first. */
const MAX_PROGRESS_MEMBERS = 50_000;
const SWARM_META = "__omegaSwarm";
const SWARM_AUTH_KIND = "swarm-auth";
const SHARD_PREFIX = "swarm:";
/** `lastError` of a member an operator stopped: its board row is the control event, not a failure. */
const STOPPED = "stopped_by_operator";
/** How often the hub sweeps the leases of its shards, so a dead worker is noticed while nobody polls. */
const SWEEP_MS = 1_000;
/** The queue drops its settled history (the results keep it) after this many, or after a minute with any history. */
const CHECKPOINT_SETTLED = 1_000;
const CHECKPOINT_MS = 60_000;
/** A worker counts as there for this long after its last poll or heartbeat: one whose model is away pauses for 60 s. */
const WORKER_HEARD_MS = 90_000;
/** How long another worker may take to come before a member that only another one can run fails. */
const OTHER_WORKER_MS = 30_000;
/** How long the only member left is tried when a model that answered the others gives it no answer. */
const LAST_MEMBER_MS = 120_000;
/** The logs of a shared store: the members of every swarm, and what is kept beside them (one log after another). */
const SHARED_QUEUE_STREAM = "omega-swarm-queue";
const SHARED_STATE_STREAM = "omega-swarm-state";
/** A state log this long is closed and the next one begun, as a store answers with the whole of a log at once. */
const STATE_LOG_BYTES = 16 << 20;
/** How often one state write is tried again after other servers wrote first. */
const STATE_WRITE_TRIES = 50;
/** The only statements a server takes from the shared state log. */
const STATE_WRITE =
  /^\s*(?:INSERT(?: OR (?:IGNORE|REPLACE))? INTO|UPDATE|DELETE FROM) omega_swarm_[a-z]+\b/u;
/** How long a server believes that another one has a shard before it looks again. */
const ELSEWHERE_MS = 1_000;
/** Waiting workers read a shared store together, this often. */
const SHARED_POLL_MS = 250;

/** One member to queue: whose it is, what a worker needs to run it, and how often it may be tried. */
export interface SwarmDispatchInput {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly kind: string;
  readonly payload: JsonObject;
  readonly labels?: Readonly<Record<string, string>>;
  readonly priority?: WorkQueueItemPriority;
  readonly maxAttempts?: number;
  /** Digest of the member's work. A finished or waiting member with another digest runs again under its key. */
  readonly work?: string;
}

/** A queued member, as the worker that leases it gets it. */
export interface SwarmWorkItem {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly kind: string;
  readonly payload: JsonObject;
  readonly labels: Readonly<Record<string, string>>;
  /** Operator steer notes for this member. Each stays with the hub until a heartbeat acknowledges its id. */
  readonly steerNotes?: readonly SwarmSteerNote[];
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly state: WorkQueueItem["state"];
}

export interface SwarmDemandEntry {
  readonly requires: Readonly<Record<string, string>>;
  readonly queued: number;
  readonly leased: number;
}

/** What a worker asks for: a member of this swarm that fits its labels. */
export interface SwarmLeaseRequest {
  readonly swarmId: string;
  readonly workerId: string;
  readonly shard?: number;
  readonly kind?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly waitMs?: number;
  /** False for a worker that cannot take a note once a member runs; the hub then refuses to steer that member. */
  readonly steerable?: boolean;
  /** Ends the wait when the caller has gone away, so no work is leased to nobody. */
  readonly signal?: AbortSignal;
}

/** A member held by one worker. Every later call sends the lease id and the fence, so a lease that ran out is refused. */
export interface SwarmLease {
  readonly item: SwarmWorkItem;
  readonly leaseId: string;
  readonly leaseExpiresAt: number;
  readonly fence: number;
  readonly shard: number;
}

/** How a member ended, in the order members ended (`sequence`). */
export interface SwarmResult {
  readonly sequence: number;
  readonly swarmId: string;
  readonly taskId: string;
  readonly status: "done" | "failed" | "dead";
  readonly at: number;
  readonly result?: JsonObject;
  readonly error?: string;
}

export type {
  SwarmBoardMemberPage,
  SwarmBoardMemberQuery,
  SwarmBoardView,
} from "./swarm-board-stream.js";

export interface SwarmHeartbeat {
  readonly renewed: number;
  readonly lost: number;
  /** Leases the worker no longer holds (stopped, retried, reassigned or expired): abort their members. */
  readonly lostLeases?: readonly string[];
  /** Unacknowledged steer notes for live leases, by lease id: fold them into each member's next input, then ack them. */
  readonly steer?: Readonly<Record<string, readonly SwarmSteerNote[]>>;
}

/** One operator verb. A member target is a subtask id, idempotency key or item id; a squad is `labels.squad` or the node. */
export interface SwarmControlInput {
  readonly swarmId: string;
  readonly scope: SwarmControlScope;
  readonly action: SwarmControlAction;
  readonly actor: string;
  readonly targetId?: string;
  readonly note?: string;
  readonly reason?: string;
  /** Narrows a member named by its subtask id to one node: subtask ids are only unique within their node. */
  readonly nodeId?: string;
  /** For reassign: labels merged over the member's, so a different worker pool takes it. */
  readonly labels?: Readonly<Record<string, string>>;
}

export interface SwarmControlResult {
  readonly swarmId: string;
  readonly scope: SwarmControlScope;
  readonly action: SwarmControlAction;
  readonly status: SwarmControlStatus;
  readonly targetId?: string;
  readonly members: readonly string[];
  readonly receipt: SwarmControlReceipt;
  readonly events: readonly SocietyTreeStreamEvent[];
}

/**
 * What several servers share so that any of them can own a shard: the shard leases, and append-only logs by name. Each
 * call opens a store that the hub closes. The clocks of the servers must agree to a few seconds.
 */
export interface SwarmSharedStore {
  readonly leases: () => TenantLeaseStore;
  readonly log: (streamId: string) => WorkQueueEventStore;
}

/** Where the servers of one deployment meet. */
export interface SwarmPostgresOptions {
  readonly connectionString: string;
  /** Schema of the tables. Default: `public`. */
  readonly schema?: string;
  readonly psqlCommand?: string;
}

/** The shared store of servers on one PostgreSQL database. Nothing connects before a hub opens. */
export function createSwarmPostgresStore(options: SwarmPostgresOptions): SwarmSharedStore {
  return {
    leases: () => createTenantLeasePostgresStore(options),
    log: (streamId) => createWorkQueuePostgresEventStore({ ...options, streamId }),
  };
}

/** Settings of a hub. Without `databasePath` or `shared` it keeps everything in memory. */
export interface SwarmHubOptions {
  readonly shardCount?: number;
  readonly ownerId?: string;
  readonly databasePath?: string;
  readonly queue?: ShardWorkQueue;
  readonly leaseStore?: TenantLeaseStore;
  /**
   * Share the swarms with the other servers on this store: each shard has one owner among them, and when that one is
   * gone another goes on with its members, results and controls. Then only transcripts are kept beside `databasePath`.
   * Not together with `queue` or `leaseStore`.
   */
  readonly shared?: SwarmSharedStore;
  readonly now?: () => number;
  readonly operatorToken?: string;
  /** Where worker transcripts are stored. Default: next to `databasePath`, else a temporary directory removed on close. */
  readonly artifacts?: ArtifactFS;
  readonly board?: {
    readonly ringSize?: number;
    readonly queueSize?: number;
    /** Where board events persist. Defaults to `databasePath`; omitted with no database keeps memory only. */
    readonly databasePath?: string;
  };
}

/** The latest coalesced progress a worker reported for one leased member. */
export interface SwarmProgress {
  readonly swarmId: string;
  readonly taskId: string;
  readonly workerId: string;
  readonly status: "running" | "completed" | "failed";
  readonly lastLine?: string;
  readonly toolName?: string;
  readonly tokens?: { readonly input: number; readonly output: number };
  readonly at: number;
}

/** Fields a worker sends for the lease it holds; the hub refuses them once the lease is gone. */
export interface SwarmHeldLease {
  readonly swarmId: string;
  readonly workerId: string;
  readonly leaseId: string;
  readonly fence: number;
}

/** The queue, results, controls and board of the swarms on one server, behind the `/swarm/v1` routes. */
export interface SwarmHub {
  readonly shardCount: number;
  readonly ownerId: string;
  createSwarm(
    swarmId: string,
    token?: string,
  ): { readonly swarmId: string; readonly token: string };
  enqueue(input: SwarmDispatchInput): {
    readonly item: SwarmWorkItem;
    readonly deduped: boolean;
    readonly shard: number;
  };
  lease(request: SwarmLeaseRequest): Promise<SwarmLease | undefined>;
  renew(input: {
    readonly swarmId: string;
    readonly leaseId: string;
    readonly fence: number;
  }): WorkQueueItem;
  complete(input: {
    readonly swarmId: string;
    readonly leaseId: string;
    readonly fence: number;
    readonly result?: JsonObject;
  }): WorkQueueItem;
  fail(input: {
    readonly swarmId: string;
    readonly leaseId: string;
    readonly fence: number;
    readonly error: string;
    readonly retryable?: boolean;
    readonly retryInMs?: number;
    /** The worker could not run the member at all (its model is away): the member waits again, and no run is counted. */
    readonly notRun?: boolean;
    /**
     * With `notRun`: this worker would only be refused again, so another one has to run the member. When there is none,
     * the member fails with this error instead of waiting for ever.
     */
    readonly otherWorker?: boolean;
    /**
     * With `notRun`: a rate limit or a gateway error, which can be the member's own doing. The member fails with this
     * error when the hub sees that the model answers the others and not this one.
     */
    readonly unanswered?: boolean;
    /** With `notRun`: the hub takes the member back itself, so nothing is said of the worker's model. */
    readonly takenBack?: boolean;
  }): WorkQueueItem;
  heartbeat(input: {
    readonly swarmId: string;
    readonly workerId: string;
    readonly leases: readonly {
      readonly leaseId: string;
      readonly fence: number;
      /** Ids of the steer notes the member's input now holds. */
      readonly ack?: readonly number[];
    }[];
    /** Reports a lease that another worker holds as lost. */
    readonly onlyOwn?: boolean;
  }): SwarmHeartbeat;
  /** The live lease as it stands now; it changes nothing. Undefined once it was settled, lost or ran out. */
  readLease(swarmId: string, leaseId: string): SwarmHeldMember | undefined;
  /** Settled members after the sequence `after`, in order. */
  results(swarmId: string, after?: number): readonly SwarmResult[];
  /** As `results`, each read when the caller gets to it, so a page of large answers is never held whole. */
  eachResult(swarmId: string, after?: number): Iterable<SwarmResult>;
  /** The model error of the member last handed back unrun, until a worker's model answers again. */
  modelAway(swarmId: string): string | undefined;
  /** The answers a leased member's input names, in order, from the one at `from`: a page of them. No lease reads others. */
  answers(input: Omit<SwarmHeldLease, "workerId"> & { readonly from?: number }): readonly string[];
  appendEvent(swarmId: string, event: SocietyTreeStreamEvent): boolean;
  createEvent(input: Parameters<SwarmBoardStore["createEvent"]>[0]): SocietyTreeStreamEvent;
  subscribeEvents(swarmId: string, view: SwarmBoardView, after?: string): SwarmBoardSubscription;
  queryMembers(swarmId: string, query?: SwarmBoardMemberQuery): SwarmBoardMemberPage;
  /** Apply one operator verb to the swarm's leases; it emits `agent.control` and writes a chained receipt. */
  control(input: SwarmControlInput): SwarmControlResult;
  /** The planner stopped waiting for this member: end it as `stop` does. False when it is not queued or running. */
  cancel(swarmId: string, idempotencyKey: string): boolean;
  /** The swarm's `agent.control` events, for its board. */
  controlEvents(swarmId: string, after?: number): readonly SocietyTreeStreamEvent[];
  receipts(swarmId: string): readonly SwarmControlReceipt[];
  authorize(swarmId: string, token: string | undefined): boolean;
  /** Whether any swarm has this token: enough to read a request's body, never enough to act on a swarm. */
  knowsToken(token: string | undefined): boolean;
  /** Live queue pressure grouped by each item's `requires` labels, for the worker pool reconciler. */
  demand(swarmId: string): readonly SwarmDemandEntry[];
  /** Workers that hold a live lease: a pool that shrinks must not end these. */
  busyWorkers(swarmId: string): readonly string[];
  owns(swarmId: string, shard: number, fence?: number): boolean;
  /**
   * Record a worker's coalesced progress for a member it holds and show it on the board as one delta. A running update
   * less than half a second after the last one is not accepted; its token counts (running totals) carry into the next.
   */
  progress(input: SwarmHeldLease & Omit<SwarmProgress, "swarmId" | "taskId" | "workerId" | "at">): {
    readonly accepted: boolean;
    readonly progress: SwarmProgress;
  };
  /** The latest progress of every member of a swarm that reported any. */
  progressOf(swarmId: string): readonly SwarmProgress[];
  /** Store a member's transcript for the worker that holds it; returns the artifact id. */
  storeTranscript(
    input: SwarmHeldLease & { readonly content: string },
  ): Promise<{ readonly artifactId: string; readonly sha256: string; readonly sizeBytes: number }>;
  /** A stored transcript of this swarm, or undefined when the swarm stored none under that id at this server. */
  readTranscript(swarmId: string, artifactId: string): Promise<string | undefined>;
  close(): void;
}

class SwarmHubError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SwarmHubError";
  }
}

interface SwarmMeta {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly work?: string;
}

type EncodedPayload = JsonObject & { readonly [SWARM_META]: JsonObject };

function own<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value")
    ? descriptor.value
    : undefined;
}

function text(value: unknown, field: string, max = 256): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new SwarmHubError("invalid_request", 400, `Invalid ${field}.`);
  }
  return value.trim();
}

function swarmId(value: unknown): string {
  const id = text(value, "swarmId", 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id))
    throw new SwarmHubError("invalid_request", 400, "Invalid swarmId.");
  return id;
}

/** The slices of other members' answers in a member's input, which the planner put there. */
function namedAnswers(item: WorkQueueItem): readonly SwarmAnswerSlice[] {
  const { meshInbox } = decodeItem(item).payload;
  const pieces = (Array.isArray(meshInbox) ? meshInbox : []) as readonly (
    | string
    | SwarmAnswerSlice
  )[];
  return pieces.filter((piece) => typeof piece !== "string");
}

/** One id in a request's path. */
function pathId(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new SwarmHubError("invalid_request", 400, "The path holds an id that is not valid.");
  }
}

function shardOf(value: unknown, shardCount: number): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) >= shardCount) {
    throw new SwarmHubError("invalid_request", 400, "Invalid shard.");
  }
  return value as number;
}

function labelsOf(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new SwarmHubError("invalid_request", 400, "labels must be an object.");
  const labels: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (
      !/^[A-Za-z0-9_.-]{1,64}$/u.test(key) ||
      typeof raw !== "string" ||
      raw.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(raw)
    ) {
      throw new SwarmHubError("invalid_request", 400, "Invalid labels.");
    }
    labels[key] = raw;
  }
  return labels;
}

function squadOf(meta: SwarmMeta): string {
  return meta.labels.squad ?? meta.nodeId;
}

/**
 * Labels that describe a member rather than the machine it needs: a worker that names one takes only members that
 * match, and a worker that names none takes any. Every other label on an item is a requirement.
 */
const DESCRIPTIVE_LABELS: ReadonlySet<string> = new Set(["role", "squad"]);

/** The labels an item requires of its worker: all but the descriptive ones. */
function requiredLabels(
  labels: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(labels).filter(([key]) => !DESCRIPTIVE_LABELS.has(key)));
}

function labelsMatch(
  item: Readonly<Record<string, string>>,
  offered: Readonly<Record<string, string>>,
): boolean {
  // A worker takes an item when it carries every label the item requires and names no different value for the rest.
  return Object.entries(item).every(([key, value]) =>
    offered[key] === undefined ? DESCRIPTIVE_LABELS.has(key) : offered[key] === value,
  );
}

function shardKey(swarm: string, shard: number): string {
  return `${SHARD_PREFIX}${swarm}#${shard}`;
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function isLoopbackAddress(address: string | undefined): boolean {
  return (
    address !== undefined &&
    (address === "::1" || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/u.test(address))
  );
}

const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
];

/**
 * Whether the bearer token crossed the network encrypted, as far as this server can prove it: TLS ended here, or the
 * peer is this machine and no proxy stands in between, or the operator serves an `https:` public origin and its proxy
 * says the client used https. The Host header proves nothing: the caller writes it.
 */
function swarmRequestIsSecure(req: IncomingMessage, publicOrigin: string | undefined): boolean {
  const socket = req.socket as
    | { readonly encrypted?: boolean; readonly remoteAddress?: string }
    | undefined;
  if (socket?.encrypted === true) return true;
  const headers = req.headers ?? {};
  if (!FORWARDING_HEADERS.some((name) => Object.hasOwn(headers, name)))
    return isLoopbackAddress(socket?.remoteAddress);
  return (
    publicOrigin?.startsWith("https:") === true &&
    Object.hasOwn(headers, "x-forwarded-proto") &&
    String(headers["x-forwarded-proto"])
      .split(",")
      .every((hop) => hop.trim().toLowerCase() === "https")
  );
}

function encodePayload(
  input: SwarmDispatchInput,
  labels: Readonly<Record<string, string>>,
): EncodedPayload {
  const { work } = input;
  if (Object.hasOwn(input.payload, SWARM_META))
    throw new SwarmHubError("invalid_request", 400, "payload uses a reserved swarm field.");
  return {
    ...input.payload,
    [SWARM_META]: {
      swarmId: input.swarmId,
      nodeId: input.nodeId,
      subtaskId: input.subtaskId,
      labels,
      ...(work === undefined ? {} : { work }),
    } as unknown as JsonObject,
  };
}

function decodeItem(item: WorkQueueItem): {
  readonly meta: SwarmMeta;
  readonly payload: JsonObject;
} {
  const raw = item.payload[SWARM_META];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    throw new SwarmHubError("corrupt_item", 500, "Swarm work item metadata is invalid.");
  const meta = raw as Partial<SwarmMeta>;
  if (
    typeof meta.swarmId !== "string" ||
    typeof meta.nodeId !== "string" ||
    typeof meta.subtaskId !== "string" ||
    meta.labels === undefined
  ) {
    throw new SwarmHubError("corrupt_item", 500, "Swarm work item metadata is invalid.");
  }
  const payload = { ...item.payload };
  delete payload[SWARM_META];
  return {
    meta: {
      swarmId: meta.swarmId,
      nodeId: meta.nodeId,
      subtaskId: meta.subtaskId,
      labels: labelsOf(meta.labels),
      ...(typeof meta.work === "string" ? { work: meta.work } : {}),
    },
    payload,
  };
}

/** A board member is one node's subtask: subtask ids repeat across nodes, so the node is part of the id. */
function memberOf(meta: SwarmMeta): string {
  return `${meta.nodeId}/${meta.subtaskId}`;
}

function publicItem(
  item: WorkQueueItem,
  steerNotes: readonly SwarmSteerNote[] = [],
): SwarmWorkItem {
  const { meta, payload } = decodeItem(item);
  return {
    id: item.id,
    idempotencyKey: item.idempotencyKey,
    swarmId: meta.swarmId,
    nodeId: meta.nodeId,
    subtaskId: meta.subtaskId,
    kind: item.kind,
    payload,
    labels: meta.labels,
    ...(steerNotes.length === 0 ? {} : { steerNotes: [...steerNotes] }),
    attempts: item.attempts,
    maxAttempts: item.maxAttempts,
    state: item.state,
  };
}

function bearer(req: IncomingMessage): string | undefined {
  const authorization = req.headers.authorization;
  if (typeof authorization !== "string") return undefined;
  const match = /^Bearer ([^\s]+)$/u.exec(authorization);
  return match?.[1];
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    // The rest is read and dropped: leaving early closes the connection, and the caller never sees the 413.
    if (size <= maxBytes) chunks.push(bytes);
  }
  if (size > maxBytes) throw new SwarmHubError("body_too_large", 413, "Request body is too large.");
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw new SwarmHubError("invalid_request", 400, "Request body is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new SwarmHubError("invalid_request", 400, "Request body must be an object.");
  return parsed as JsonObject;
}

/** PostgreSQL stores no NUL character in JSON; a member's text that has one is kept with U+FFFD in its place. */
function storable<T>(value: T): T {
  const json = JSON.stringify(value);
  if (!json.includes("\\u0000")) return value;
  // Each escape is taken as one piece, so an escaped backslash before `u0000` stays.
  return JSON.parse(
    json.replace(/\\(?:u0000|.)/gu, (escape) => (escape === "\\u0000" ? "\\ufffd" : escape)),
  ) as T;
}

/** The shared queue log. `assertWriter` is asked before each change of a member, also when the queue tries it again. */
function fencedLog(
  log: WorkQueueEventStore,
  assertWriter: (tenantId: string) => void,
): WorkQueueEventStore {
  type LogEvent = Parameters<WorkQueueEventStore["append"]>[0];
  const checked = (event: LogEvent): LogEvent => {
    if (event.type !== "checkpoint" && Object.hasOwn(event.item, "tenantId"))
      assertWriter(String(event.item.tenantId));
    return storable(event);
  };
  const { appendIfCurrent, appendBatch, replace, loadAfter } = log;
  return {
    load: () => log.load(),
    append: (event) => log.append(checked(event)),
    ...(loadAfter === undefined ? {} : { loadAfter: (seq) => loadAfter.call(log, seq) }),
    ...(appendIfCurrent === undefined
      ? {}
      : { appendIfCurrent: (event, last) => appendIfCurrent.call(log, checked(event), last) }),
    ...(appendBatch === undefined
      ? {}
      : { appendBatch: (events) => appendBatch.call(log, events.map(checked)) }),
    ...(replace === undefined
      ? {}
      : { replace: (events) => replace.call(log, events.map(checked)) }),
    close: () => log.close?.(),
  };
}

/**
 * The shard leases for polls and heartbeats, which would otherwise ask the shared store each time. A lease of this
 * server is certain until it expires, as nobody can take it before; that another server has a shard is believed for
 * {@link ELSEWHERE_MS}. What changes a member is checked against the store itself.
 */
function rememberedLeases(
  store: TenantLeaseStore,
  ownerId: string,
  now: () => number,
): TenantLeaseStore & { forget(tenantId: string): void } {
  const known = new Map<string, { readonly record: TenantLeaseRecord; readonly until: number }>();
  const keep = (
    tenantId: string,
    record: TenantLeaseRecord | undefined,
  ): TenantLeaseRecord | undefined => {
    if (record === undefined) known.delete(tenantId);
    else {
      const until =
        record.ownerId === ownerId
          ? record.expiresAtMs
          : Math.min(record.expiresAtMs, now() + ELSEWHERE_MS);
      known.set(tenantId, { record, until });
    }
    return record;
  };
  const current = (tenantId: string): TenantLeaseRecord | undefined => {
    const entry = known.get(tenantId);
    return entry !== undefined && now() < entry.until ? entry.record : undefined;
  };
  const { renewAsync } = store;
  return {
    kind: store.kind,
    supportsMultiWriter: store.supportsMultiWriter,
    acquire: (input) => {
      const holder = current(input.tenantId);
      if (holder !== undefined && holder.ownerId !== ownerId) return undefined;
      return keep(input.tenantId, store.acquire(input));
    },
    renew: (input) => keep(input.tenantId, store.renew(input)),
    ...(renewAsync === undefined
      ? {}
      : {
          renewAsync: async (input) => {
            const record = await renewAsync.call(store, input);
            // The answer to a lease that was given up or taken anew meanwhile says nothing about the present one.
            if (known.get(input.tenantId)?.record.token === input.token)
              keep(input.tenantId, record);
            return record;
          },
        }),
    release: (input) => {
      known.delete(input.tenantId);
      store.release(input);
    },
    read: (tenantId) => current(tenantId) ?? keep(tenantId, store.read(tenantId)),
    appendFenced: (input) => store.appendFenced(input),
    readFenced: (tenantId, after) => store.readFenced(tenantId, after),
    forget: (tenantId) => void known.delete(tenantId),
    close: () => store.close(),
  };
}

/** One write of the hub's state, as every server repeats it. */
interface StateWrite {
  readonly sql: string;
  readonly params: readonly (string | number | null)[];
}

/**
 * The hub's own state on a shared store. Every write is an entry of a log, and each server applies the entries in their
 * order to a private temporary file, so all have the same rows and the same sequences. A write counts once it is in the
 * log, and it is made on the state after all entries before it. Reads see the state as of the last `catchUp`.
 */
class SharedSwarmDatabase extends SwarmDatabase {
  private log: WorkQueueEventStore;
  private part = 0;
  private next = 0;
  private bytes = 0;
  /** The writes of the transaction that runs now. */
  private writes: StateWrite[] | undefined;

  constructor(
    private readonly openLog: SwarmSharedStore["log"],
    private readonly now: () => number,
  ) {
    super("");
    try {
      this.log = openLog(`${SHARED_STATE_STREAM}/0`);
      this.catchUp();
    } catch (error) {
      super.close();
      throw error;
    }
  }

  /** Apply what other servers wrote. */
  catchUp(): void {
    for (;;) {
      // A whole log can be long, and a store gives `load` the time for it.
      const events =
        (this.next === 0 ? undefined : this.log.loadAfter?.(this.next - 1)) ?? this.log.load();
      let closed = false;
      for (const event of events) {
        if (event.seq < this.next || event.type === "checkpoint") continue;
        const { writes } = event.item.payload as unknown as { writes?: readonly StateWrite[] };
        if (writes === undefined) closed = true;
        else {
          super.transaction(() => {
            for (const { sql, params } of writes) {
              if (!STATE_WRITE.test(sql)) throw new Error("Unknown entry in the swarm state log.");
              super.run(sql, ...params);
            }
          });
          this.bytes += sizeOf(writes);
        }
        this.next = event.seq + 1;
      }
      if (!closed) return;
      const following = this.openLog(`${SHARED_STATE_STREAM}/${this.part + 1}`);
      this.log.close?.();
      this.log = following;
      this.part += 1;
      this.next = 0;
      this.bytes = 0;
    }
  }

  override run(sql: string, ...params: (string | number | null)[]): number {
    if (this.writes === undefined) return this.transaction(() => this.run(sql, ...params));
    const changes = super.run(sql, ...params);
    // What changes nothing here changes nothing on any server.
    if (changes > 0) this.writes.push({ sql, params });
    return changes;
  }

  override transaction<T>(work: () => T): T {
    for (let attempt = 1; ; attempt += 1) {
      this.catchUp();
      const writes: StateWrite[] = [];
      try {
        if (this.bytes >= STATE_LOG_BYTES) {
          this.append({});
          continue;
        }
        this.writes = writes;
        // The entry is stored before the local commit; when that fails, `next` still points at it.
        const out = super.transaction(() => {
          const made = work();
          if (writes.length > 0) this.append({ writes: writes as unknown as JsonObject[] });
          return made;
        });
        if (writes.length > 0) {
          this.next += 1;
          this.bytes += sizeOf(writes);
        }
        return out;
      } catch (error) {
        const lost = error instanceof WorkQueueError && error.code === "append_conflict";
        if (!lost || attempt >= STATE_WRITE_TRIES) throw error;
      } finally {
        this.writes = undefined;
      }
    }
  }

  override close(): void {
    this.log.close?.();
    super.close();
  }

  /** Store the entry after the last one this server knows, or fail with `append_conflict`. */
  private append(payload: JsonObject): void {
    const at = this.now();
    const id = `${SHARED_STATE_STREAM}/${this.part}/${this.next}`;
    const event = {
      protocol: OMEGA_WORK_QUEUE_EVENT_PROTOCOL,
      seq: this.next,
      type: "completed",
      at,
      streamId: `${SHARED_STATE_STREAM}/${this.part}`,
      itemId: id,
      item: {
        id,
        idempotencyKey: id,
        kind: SHARED_STATE_STREAM,
        payload,
        priority: "normal",
        state: "done",
        attempts: 0,
        maxAttempts: 1,
        enqueueAt: at,
      },
    } as const;
    if (this.log.appendIfCurrent?.(event, this.next - 1).appended === false)
      throw new WorkQueueError("append_conflict", "Another server wrote first.");
    if (this.log.appendIfCurrent === undefined) this.log.append(event);
  }
}

function sizeOf(writes: readonly StateWrite[]): number {
  let size = 0;
  for (const { sql, params } of writes) size += sql.length + String(params).length;
  return size;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resultOf({ item, sequence, at }: SwarmSettledItem): SwarmResult {
  const { meta } = decodeItem(item);
  return {
    sequence,
    swarmId: meta.swarmId,
    taskId: item.idempotencyKey,
    status: item.state === "done" ? "done" : item.state === "dead" ? "dead" : "failed",
    at,
    ...(item.result === undefined ? {} : { result: item.result }),
    ...(item.lastError === undefined ? {} : { error: item.lastError }),
  };
}

/** Creates a hub. With a `databasePath` it goes on with the swarms an earlier hub left there. */
export function createSwarmHub(options: SwarmHubOptions = {}): SwarmHub {
  return openSwarmHub(options).hub;
}

interface OpenSwarmHub {
  readonly hub: SwarmHub;
  /** Whether a swarm here has work that goes on without a request: a queued or running member, or an end not yet kept or shown. */
  unfinished(): boolean;
}

function openSwarmHub(options: SwarmHubOptions): OpenSwarmHub {
  const opened: (() => void)[] = [];
  try {
    return startSwarmHub(options, opened);
  } catch (error) {
    // A later request tries again, so what opened before the failure must not stay open.
    for (const close of opened.reverse()) close();
    throw error;
  }
}

function startSwarmHub(options: SwarmHubOptions, opened: (() => void)[]): OpenSwarmHub {
  const shardCount = Math.max(1, Math.min(10_000, Math.floor(options.shardCount ?? 1)));
  const now = options.now ?? Date.now;
  const shared = Object.hasOwn(options, "shared") ? options.shared : undefined;
  if (shared !== undefined && (options.queue !== undefined || options.leaseStore !== undefined))
    throw new Error("A swarm hub takes a shared store, or a queue and a lease store, not both.");
  const ownerId = text(
    (Object.hasOwn(options, "ownerId") ? options.ownerId : undefined) ??
      // Two machines can give their servers the same process id.
      `omega-serve-${process.pid}${shared === undefined ? "" : `-${randomBytes(8).toString("hex")}`}`,
    "ownerId",
  );
  const databasePath = shared === undefined ? options.databasePath : undefined;
  if (databasePath !== undefined && databasePath !== ":memory:") keepPrivate(databasePath);
  /** On a shared store: each shard this server has made its own, with the fence it did so under. */
  const ready = new Map<string, number>();
  const queueStore =
    shared !== undefined
      ? fencedLog(shared.log(SHARED_QUEUE_STREAM), (tenantId) => assertWriter(tenantId))
      : options.queue === undefined && databasePath !== undefined
        ? createWorkQueueSqliteEventStore({ databasePath })
        : undefined;
  opened.push(() => queueStore?.close?.());
  const sharedLeases = shared?.leases();
  const remembered =
    sharedLeases === undefined ? undefined : rememberedLeases(sharedLeases, ownerId, now);
  const leaseStore =
    options.leaseStore ??
    remembered ??
    (databasePath === undefined
      ? createTenantLeaseSqliteStore({ databasePath: ":memory:" })
      : createTenantLeaseSqliteStore({ databasePath }));
  if (options.leaseStore === undefined) opened.push(() => leaseStore.close());
  /**
   * The one place that decides who writes a shard of a shared store. It asks the store, not this server's memory, so a
   * server that slept through a takeover is refused. One that was asked just before the takeover loses as well: the new
   * owner's checkpoint is then in the log, and the queue comes here again before it repeats the write.
   */
  const assertWriter = (tenantId: string): void => {
    if (!tenantId.startsWith(SHARD_PREFIX)) return;
    const current = sharedLeases?.read(tenantId);
    if (current?.ownerId === ownerId && current.token === ready.get(tenantId)) return;
    remembered?.forget(tenantId);
    throw new SwarmHubError("shard_not_owned", 409, "This server does not own the swarm shard.");
  };
  const openQueue = (): ShardWorkQueue =>
    options.queue ??
    createWorkQueue({
      takeoverGrace: true,
      ...(shared === undefined ? {} : { now, streamId: SHARED_QUEUE_STREAM }),
      ...(queueStore === undefined ? {} : { eventStore: queueStore }),
    });
  let queue = openQueue();
  if (options.queue === undefined) opened.push(() => queue.close?.());
  const manager: TenantLeaseManager = createTenantLeaseManager({
    store: leaseStore,
    ownerId,
    clock: now,
  });
  opened.push(() => manager.close());
  const state = shared === undefined ? undefined : new SharedSwarmDatabase(shared.log, now);
  const database = state ?? new SwarmDatabase(databasePath);
  opened.push(() => database.close());
  const results = new SwarmResultStore(database);
  const tokens = new Map<string, string>();
  const authDigests = new Map<string, string>();
  const resultWaiters = new Map<string, Set<() => void>>();
  /** Settled items the queue still holds whose result is kept, so each is looked at once. */
  const kept = new Set<string>();
  let settledSinceCheckpoint = 0;
  let checkpointAt = now();
  /** Per member: its latest progress, and the running token total its current lease reported (the board adds growth). */
  const progressByItem = new Map<
    string,
    { readonly progress: SwarmProgress; readonly leaseId: string; readonly tokens: number }
  >();
  let artifactDir: string | undefined;
  let artifactStore = options.artifacts;
  const artifacts = (): ArtifactFS => {
    if (artifactStore !== undefined) return artifactStore;
    const root =
      options.databasePath !== undefined && options.databasePath !== ":memory:"
        ? `${options.databasePath}.artifacts`
        : (artifactDir = mkdtempSync(path.join(tmpdir(), "omega-swarm-artifacts-")));
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return (artifactStore = createArtifactFs({ root }));
  };
  const itemOfLease = (leaseId: string): WorkQueueItem | undefined => {
    const item = queue.getByLease(leaseId);
    if (item !== undefined || shared === undefined) return item;
    queue.refresh(); // another server may have granted it
    return queue.getByLease(leaseId);
  };
  // The lease a worker names must still be live, in its swarm, under the shard fence it was issued with.
  const heldLease = (
    input: Omit<SwarmHeldLease, "workerId">,
  ): { readonly item: WorkQueueItem; readonly meta: SwarmMeta } => {
    const id = swarmId(input.swarmId);
    const leaseId = text(input.leaseId, "leaseId");
    if (!Number.isInteger(input.fence))
      throw new SwarmHubError("invalid_request", 400, "fence must be an integer.");
    const item = itemOfLease(leaseId);
    if (item === undefined) throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
    const { meta } = decodeItem(item);
    if (meta.swarmId !== id) throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
    assertOwned(id, shardForKey(meta.nodeId, shardCount), input.fence);
    if (item.leaseExpiresAt !== undefined && now() > item.leaseExpiresAt)
      throw new SwarmHubError("lease_expired", 409, "The swarm lease has expired.");
    return { item, meta };
  };
  const boardDatabasePath =
    options.board?.databasePath ?? (databasePath === ":memory:" ? undefined : databasePath);
  const board = createSwarmBoardStore({
    now,
    ...(options.board?.ringSize === undefined ? {} : { ringSize: options.board.ringSize }),
    ...(options.board?.queueSize === undefined ? {} : { queueSize: options.board.queueSize }),
    ...(boardDatabasePath === undefined ? {} : { databasePath: boardDatabasePath }),
  });
  opened.push(() => board.close());
  // Control events are minted by the board, so they continue the swarm's one run and sequence with its task events.
  const ledger = new SwarmControlLedger(database, (input) => board.createEvent(input));
  const boardEvent = (
    swarm: string,
    kind: SocietyTreeStreamEvent["kind"],
    nodeId: string,
    metadata: JsonObject,
  ): boolean => {
    try {
      return board.append(swarm, board.createEvent({ swarmId: swarm, kind, nodeId, metadata }));
    } catch {
      // The board is a view of the queue: a failed board write never undoes or fails the queue transition.
      return false;
    }
  };

  /** Whether the shard is this server's; on a shared store only once it has taken over what was left there. */
  const isOwn = (key: string, current: TenantLeaseRecord | undefined): boolean =>
    current?.ownerId === ownerId && (shared === undefined || ready.get(key) === current.token);
  const owned = (swarm: string, shard: number, fence?: number): boolean => {
    const key = shardKey(swarm, shard);
    const current = leaseStore.read(key);
    return isOwn(key, current) && (fence === undefined || current?.token === fence);
  };
  const assertOwned = (swarm: string, shard: number, fence?: number): number => {
    const key = shardKey(swarm, shard);
    const current = leaseStore.read(key);
    if (current === undefined || !isOwn(key, current))
      throw shared !== undefined && fence !== undefined && current?.token === fence
        ? // The lease is good, only not here: a 409 would make the worker drop its member.
          new SwarmHubError("shard_not_owned", 503, "Another server owns the swarm shard.")
        : new SwarmHubError("shard_not_owned", 409, "This server does not own the swarm shard.");
    if (fence !== undefined && current.token !== fence)
      throw new SwarmHubError("stale_fence", 409, "The swarm shard fence is stale.");
    return current.token;
  };
  /** Become the owner of a shard, if no other server is. */
  const take = (key: string): boolean => {
    const before = ready.get(key);
    ready.delete(key);
    const held = manager.tryAcquire(key);
    if (held === undefined) return false;
    // The fence grows by one with each owner. A shard that was somebody else's since is taken over: read all that was
    // written, give its running members a fresh lease window, and end the old owner's writes with a checkpoint.
    if (state !== undefined && held.token !== 1 && held.token - 1 !== before) {
      state.catchUp();
      queue = openQueue();
      // The log has no heartbeats: without this the members of the shards that this server had already would run out.
      for (const { leaseId } of queue.list({ state: "leased" }))
        if (leaseId !== undefined) queue.heartbeat(leaseId, { now: now() });
      checkpoint();
    }
    ready.set(key, held.token);
    return true;
  };
  let followedAt = Number.NEGATIVE_INFINITY;
  /** On a shared store: see what the other servers did, unless that was looked at less than `maxAgeMs` ago. */
  const follow = (maxAgeMs = 0): void => {
    if (state === undefined || now() - followedAt < maxAgeMs) return;
    queue.refresh();
    state.catchUp();
    followedAt = now();
  };
  const ensureOwnership = (swarm: string, shard: number): number => {
    const key = shardKey(swarm, shard);
    const current = leaseStore.read(key);
    if (current !== undefined && isOwn(key, current) && manager.isHeld(key)) return current.token;
    if (!take(key))
      throw new SwarmHubError("shard_not_owned", 409, "This server does not own the swarm shard.");
    return assertOwned(swarm, shard);
  };
  const authDigestFor = (swarm: string): string | undefined => {
    if (state !== undefined) {
      const row = state.get("SELECT digest FROM omega_swarm_tokens WHERE swarm_id = ?", swarm);
      return row === undefined ? undefined : String(row.digest);
    }
    const local = authDigests.get(swarm);
    if (local !== undefined) return local;
    for (let shard = 0; shard < shardCount; shard += 1) {
      const entries = leaseStore.readFenced(shardKey(swarm, shard));
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const payload = entries[index]?.payload;
        if (
          payload !== null &&
          typeof payload === "object" &&
          !Array.isArray(payload) &&
          (payload as Record<string, unknown>).kind === SWARM_AUTH_KIND &&
          (payload as Record<string, unknown>).swarmId === swarm &&
          typeof (payload as Record<string, unknown>).tokenDigest === "string"
        ) {
          const digest = (payload as Record<string, unknown>).tokenDigest as string;
          authDigests.set(swarm, digest);
          return digest;
        }
      }
    }
    return undefined;
  };
  const rememberToken = (swarm: string, token: string): void => {
    const digest = tokenDigest(token);
    results.setToken(swarm, digest);
    if (shared !== undefined) return; // every server reads it there
    authDigests.set(swarm, digest);
    for (let shard = 0; shard < shardCount; shard += 1) {
      const key = shardKey(swarm, shard);
      if (!manager.isHeld(key)) continue;
      const entries = leaseStore.readFenced(key);
      const current = entries[entries.length - 1]?.payload;
      if (
        current !== null &&
        typeof current === "object" &&
        !Array.isArray(current) &&
        (current as Record<string, unknown>).kind === SWARM_AUTH_KIND &&
        (current as Record<string, unknown>).tokenDigest === digest
      )
        return;
      try {
        manager.write(key, { kind: SWARM_AUTH_KIND, swarmId: swarm, tokenDigest: digest });
      } catch {
        // Ownership may move between the check and the append. The next owner can still read the prior digest.
      }
      return;
    }
  };
  const wake = (swarm: string): void => {
    const waiters = resultWaiters.get(swarm);
    if (waiters === undefined) return;
    resultWaiters.delete(swarm);
    for (const resolve of waiters) resolve();
  };
  const waitForWork = (swarm: string, timeoutMs: number): Promise<void> => {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = resultWaiters.get(swarm) ?? new Set<() => void>();
      waiters.add(resolve);
      resultWaiters.set(swarm, waiters);
      void wait(timeoutMs).then(() => {
        if (!waiters.delete(resolve)) return;
        if (waiters.size === 0) resultWaiters.delete(swarm);
        resolve();
      });
    });
  };
  /** Show a settled member's end on the board; the hub's timer retries one whose write failed. */
  const boardSettled = ({ sequence, item }: SwarmSettledItem): void => {
    const { meta } = decodeItem(item);
    const written = boardEvent(meta.swarmId, "agent.task.completed", meta.nodeId, {
      memberId: memberOf(meta),
      taskId: item.idempotencyKey,
      ok: item.state === "done",
      ...(item.state === "done" ? {} : { summary: (item.lastError ?? "failed").slice(0, 200) }),
    });
    if (written && shared === undefined) results.boarded(sequence);
  };
  /**
   * Keep what a settled member leaves behind: its result first, then its board row, so a crash in between shows it
   * late, never not at all. Safe to repeat.
   */
  const settle = (item: WorkQueueItem): void => {
    kept.add(item.id);
    handedBack.delete(item.id);
    const { meta } = decodeItem(item);
    const stopped = item.lastError === STOPPED;
    const added = results.add(
      { ...meta, squad: squadOf(meta) },
      item,
      now(),
      stopped || shared !== undefined, // each server has a board of its own then
    );
    if (added === undefined) return;
    if (shared !== undefined) shown.set(item.id, SETTLED);
    settledSinceCheckpoint += 1;
    ledger.settle(meta.swarmId, item.idempotencyKey);
    if (!stopped) boardSettled(added);
    wake(meta.swarmId);
  };
  const shardOfTenant = (tenantId: string): { readonly swarm: string; readonly shard: number } => {
    const at = tenantId.lastIndexOf("#");
    return {
      swarm: tenantId.slice(SHARD_PREFIX.length, at),
      shard: Number(tenantId.slice(at + 1)),
    };
  };
  const tenantOf = (item: WorkQueueItem): string | undefined =>
    Object.hasOwn(item, "tenantId") ? item.tenantId : undefined;
  const ownsItem = (item: WorkQueueItem): boolean => {
    const tenantId = tenantOf(item);
    if (tenantId?.startsWith(SHARD_PREFIX) !== true) return false;
    const { swarm, shard } = shardOfTenant(tenantId);
    return owned(swarm, shard);
  };
  /** Settled items of the shards this server owns whose result is not kept yet: a crash or another path left them. */
  const settleUnkept = (tenantId?: string): void => {
    const latest = new Map<string, WorkQueueItem>();
    for (const state of ["done", "failed", "dead"] as const)
      for (const item of queue.list({ state, ...(tenantId === undefined ? {} : { tenantId }) })) {
        if (kept.has(item.id)) continue;
        const key = JSON.stringify([tenantOf(item), item.idempotencyKey]);
        const other = latest.get(key);
        // An older attempt's end says nothing about a member that ran again since.
        if (
          queue.getLiveByIdempotencyKey(item.idempotencyKey, tenantOf(item))?.id !== undefined &&
          state !== "done"
        )
          kept.add(item.id);
        else if (other === undefined || other.enqueueAt <= item.enqueueAt) {
          if (other !== undefined) kept.add(other.id);
          latest.set(key, item);
        } else kept.add(item.id);
      }
    for (const item of latest.values()) if (ownsItem(item)) settle(item);
  };
  const boardDelegated = (item: WorkQueueItem): void => {
    const { meta } = decodeItem(item);
    const { role, placement } = meta.labels;
    show(item);
    boardEvent(meta.swarmId, "agent.task.delegated", meta.nodeId, {
      memberId: memberOf(meta),
      taskId: item.idempotencyKey,
      objective: item.kind,
      ...(role === undefined ? {} : { role }),
      ...(placement === undefined ? {} : { placement }),
    });
  };
  const boardLeased = (item: WorkQueueItem, workerId: string, placement = "remote"): void => {
    const { meta } = decodeItem(item);
    show(item);
    boardEvent(meta.swarmId, "agent.task.progress", meta.nodeId, {
      memberId: memberOf(meta),
      taskId: item.idempotencyKey,
      attempt: item.attempts,
      placement,
      text: `leased by ${workerId}`,
    });
  };
  /**
   * On a shared store: what this server's board shows of each live member, and up to which result. A board is not
   * shared, so each server shows by `mirror` what the others did.
   */
  const shown = new Map<string, string>();
  let shownResult = -1;
  const SETTLED = "settled";
  const lookOf = (item: WorkQueueItem): string => `${item.state}:${item.attempts}`;
  const show = (item: WorkQueueItem): void => {
    if (shared !== undefined) shown.set(item.id, lookOf(item));
  };
  const mirror = (): void => {
    if (state === undefined) return;
    for (const status of ["queued", "leased"] as const)
      for (const item of queue.list({ state: status })) {
        const before = shown.get(item.id);
        if (before === lookOf(item)) continue;
        if (before === undefined) boardDelegated(item);
        if (status === "leased") boardLeased(item, String(item.leaseFence?.worker));
        else if (before !== undefined) boardRetry(item);
      }
    for (const { seq, swarm_id: swarm } of state.all(
      "SELECT seq, swarm_id FROM omega_swarm_results WHERE seq > ? ORDER BY seq",
      shownResult,
    )) {
      shownResult = Number(seq);
      const settled = results.at(String(swarm), shownResult);
      if (settled === undefined) continue;
      const before = shown.get(settled.item.id);
      if (before === undefined) boardDelegated(settled.item);
      if (before !== SETTLED) boardSettled(settled);
      shown.delete(settled.item.id);
    }
  };
  const boardRetry = (item: WorkQueueItem): void => {
    const { meta } = decodeItem(item);
    show(item);
    boardEvent(meta.swarmId, "agent.task.progress", meta.nodeId, {
      memberId: memberOf(meta),
      taskId: item.idempotencyKey,
      attempt: item.attempts,
      text: `retrying: ${(item.lastError ?? "").slice(0, 200)}`,
    });
  };
  /**
   * Take back the expired leases of one owned shard. Only its owner may: heartbeats live in the owner's memory, so to
   * any other server every live lease looks expired.
   */
  const sweptAt = new Map<string, number>();
  const sweep = (swarm: string, shard: number): void => {
    if (shared !== undefined) {
      // A sweep that finds nothing still asks a shared store.
      const key = shardKey(swarm, shard);
      if (now() - (sweptAt.get(key) ?? Number.NEGATIVE_INFINITY) < SHARED_POLL_MS) return;
      sweptAt.set(key, now());
    }
    const swept = queue.expireLeases({ now: now(), tenantId: shardKey(swarm, shard) });
    for (const item of swept) {
      if (item.state === "dead") settle(item);
      else boardRetry(item);
    }
    if (swept.length > 0) wake(swarm);
  };
  const eachResult = (inputSwarmId: string, after = -1): Iterable<SwarmResult> => {
    const id = swarmId(inputSwarmId);
    if (!Number.isSafeInteger(after))
      throw new SwarmHubError("invalid_request", 400, "after must be an integer.");
    follow();
    for (let shard = 0; shard < shardCount; shard += 1) settleUnkept(shardKey(id, shard));
    return (function* () {
      for (const settled of results.after(id, after)) yield resultOf(settled);
    })();
  };
  // Settled work leaves the queue once its result is kept, so its memory and its log follow the live work only.
  const checkpoint = (): void => {
    settleUnkept();
    queue.checkpoint({ now: now(), keep: (item) => !kept.has(item.id) && !results.has(item.id) });
    for (const id of kept) if (queue.get(id) === undefined) kept.delete(id);
    settledSinceCheckpoint = 0;
    checkpointAt = now();
  };
  const checkpointWhenDue = (): void => {
    if (options.queue !== undefined) return; // the caller's queue: its owner compacts it
    const settled =
      settledSinceCheckpoint >= CHECKPOINT_SETTLED && 2 * settledSinceCheckpoint >= queue.size();
    if (settled || (now() - checkpointAt >= CHECKPOINT_MS && queue.listEvents().length > 0))
      checkpoint();
  };
  /**
   * The members handed back unrun. The worker that did so last gets the member again only when it can have no other.
   * `unanswered` has the workers whose model gave it no answer, each since when.
   */
  const handedBack = new Map<
    string,
    { readonly last: string; readonly unanswered: ReadonlyMap<string, number> }
  >();
  interface HeardWorker {
    at: number;
    labels?: SwarmLeaseRequest["labels"];
    /** Since when it can run nothing it takes. */
    refusedSince?: number;
    /** When the last member that its model answered was leased. */
    answeredFrom?: number;
  }
  /** By swarm, each worker heard from. */
  const heardWorkers = new Map<string, Map<string, HeardWorker>>();
  const heard = (swarm: string, workerId: string, labels?: SwarmLeaseRequest["labels"]): void => {
    const workers = heardWorkers.get(swarm) ?? new Map();
    heardWorkers.set(swarm, workers);
    if (!workers.has(workerId))
      for (const [id, worker] of workers)
        if (now() - worker.at > WORKER_HEARD_MS) workers.delete(id);
    workers.set(workerId, { ...workers.get(workerId), at: now(), ...(labels ? { labels } : {}) });
  };
  /** The other workers that are there and may run the member: their labels fit, and their model does not refuse them. */
  const otherWorkers = (meta: SwarmMeta, workerId: string): readonly string[] => {
    const workers = heardWorkers.get(meta.swarmId) ?? new Map<string, HeardWorker>();
    const others: string[] = [];
    for (const [id, worker] of workers) {
      if (id === workerId) continue;
      if (now() - worker.at > WORKER_HEARD_MS) workers.delete(id);
      else if (
        worker.refusedSince === undefined &&
        labelsMatch(meta.labels, worker.labels ?? meta.labels)
      )
        others.push(id);
    }
    return others;
  };
  /** Whether `workerId`, which can run nothing itself, had to wait long enough for another worker that can. */
  const noOtherWorker = (meta: SwarmMeta, workerId: string): boolean => {
    const workers = heardWorkers.get(meta.swarmId) ?? new Map<string, HeardWorker>();
    const own = workers.get(workerId) ?? { at: now() };
    own.refusedSince ??= now();
    workers.set(workerId, own);
    return otherWorkers(meta, workerId).length === 0 && now() - own.refusedSince >= OTHER_WORKER_MS;
  };
  /**
   * Whether the model answers the others and not this member. Shown by a member that this worker took after its model
   * gave this one no answer, and that was answered. The last member has no such other: it is tried for a while, and by
   * every worker that is there. While others are open too, the model may be away for all of them.
   */
  const onlyThisUnanswered = (
    meta: SwarmMeta,
    item: WorkQueueItem,
    workerId: string,
    unanswered: ReadonlyMap<string, number>,
  ): boolean => {
    const answeredFrom = heardWorkers.get(meta.swarmId)?.get(workerId)?.answeredFrom;
    if (answeredFrom !== undefined && answeredFrom > unanswered.get(workerId)!) return true;
    if (now() - Math.min(...unanswered.values()) < LAST_MEMBER_MS) return false;
    if (liveMembers(meta.swarmId).some((other) => other.item.id !== item.id)) return false;
    if (otherWorkers(meta, workerId).some((id) => !unanswered.has(id))) return false;
    for (const { status } of eachResult(meta.swarmId)) if (status === "done") return true;
    return false;
  };
  /** By swarm, why a member was last handed back unrun. */
  const modelErrors = new Map<string, string>();
  /** The worker's model read a member: whatever refused it before is over. */
  const modelAnswered = (meta: SwarmMeta, { leaseFence }: WorkQueueItem): void => {
    modelErrors.delete(meta.swarmId);
    const worker = heardWorkers.get(meta.swarmId)?.get(String(leaseFence?.worker));
    if (worker === undefined) return;
    delete worker.refusedSince;
    worker.answeredFrom = Math.max(worker.answeredFrom ?? 0, Number(leaseFence?.at ?? 0));
  };
  const findCandidate = (
    request: SwarmLeaseRequest,
    shards: readonly number[],
  ):
    | { readonly item: WorkQueueItem; readonly shard: number; readonly fence: number }
    | undefined => {
    let parking: SwarmParking | undefined;
    let last: ReturnType<typeof findCandidate>;
    let here = 0;
    follow(SHARED_POLL_MS);
    for (const shard of shards) {
      let fence: number;
      try {
        fence = ensureOwnership(request.swarmId, shard);
      } catch (error) {
        if (error instanceof SwarmHubError && error.code === "shard_not_owned") continue;
        throw error;
      }
      here += 1;
      sweep(request.swarmId, shard);
      const candidates = queue.list({
        state: "queued",
        tenantId: shardKey(request.swarmId, shard),
        ...(request.kind === undefined ? {} : { kind: request.kind }),
      });
      if (candidates.length === 0) continue;
      parking ??= ledger.parking(request.swarmId);
      if (parking.held || parking.stopped) return undefined;
      const at = now();
      for (const item of candidates) {
        if (item.notBefore !== undefined && item.notBefore > at) continue;
        const { meta } = decodeItem(item);
        if (
          !labelsMatch(meta.labels, request.labels ?? {}) ||
          parking.members.has(item.idempotencyKey) ||
          parking.squads.has(squadOf(meta))
        )
          continue;
        if (handedBack.get(item.id)?.last !== request.workerId) return { item, shard, fence };
        last ??= { item, shard, fence };
      }
    }
    // No work can come to this worker here, so it asks again, perhaps another server, instead of waiting in vain.
    if (shared !== undefined && here === 0)
      throw new SwarmHubError("shard_not_owned", 503, "Another server owns the swarm shard.");
    return last;
  };

  interface Located {
    readonly item: WorkQueueItem;
    readonly shard: number;
    readonly meta: SwarmMeta;
  }
  /** Every queued or leased member of a swarm. */
  const liveMembers = (swarm: string): readonly Located[] => {
    const out: Located[] = [];
    for (let shard = 0; shard < shardCount; shard += 1)
      for (const state of ["queued", "leased"] as const)
        for (const item of queue.list({ state, tenantId: shardKey(swarm, shard) }))
          out.push({ item, shard, meta: decodeItem(item).meta });
    return out;
  };
  // The newest item of each member the target names: its live one, else the one it settled with.
  // A member is named by its idempotency key, item id, or subtask id (with its node when two nodes share one).
  const locate = (
    swarm: string,
    scope: "member" | "squad",
    target: string,
    nodeId?: string,
  ): readonly Located[] => {
    const latest = new Map<string, Located>();
    for (const { item } of results.find(swarm, scope, target, nodeId)) {
      const { meta } = decodeItem(item);
      latest.set(item.idempotencyKey, { item, shard: shardForKey(meta.nodeId, shardCount), meta });
    }
    for (const entry of liveMembers(swarm)) {
      const { item, meta } = entry;
      if (
        scope === "squad"
          ? squadOf(meta) === target
          : item.idempotencyKey === target ||
            item.id === target ||
            memberOf(meta) === target ||
            (meta.subtaskId === target && (nodeId === undefined || meta.nodeId === nodeId))
      )
        latest.set(item.idempotencyKey, entry);
    }
    const found = [...latest.values()];
    if (scope === "member" && found.length > 1)
      throw new SwarmHubError(
        "ambiguous_member",
        409,
        "Several nodes have this member; name its node.",
      );
    return found;
  };
  const isLive = ({ item }: Located): boolean => item.state === "queued" || item.state === "leased";
  /** Whether the member can still take a steer note: a worker that runs it must have said it can. */
  const steerable = ({ item }: Located): boolean => item.leaseFence?.steerable !== false;
  // End a live member as failed, never retryable: a leased one loses its lease (its worker sees that on its next
  // heartbeat). One queue event, under the shard fence, and an expired lease is no obstacle.
  const stopMember = (swarm: string, entry: Located): void => {
    const fence = ensureOwnership(swarm, entry.shard);
    settle(queue.cancel(entry.item.id, STOPPED, { now: now() }));
    assertOwned(swarm, entry.shard, fence);
  };
  // Run the member again under its same idempotency key and node (so the same shard), optionally relabelled. A live
  // member goes back to the queue as the same item in one event, so its planner keeps waiting for the one result; a
  // settled one starts a new item.
  const rerun = (
    swarm: string,
    entry: Located,
    reason: string,
    labels = entry.meta.labels,
  ): void => {
    const fence = ensureOwnership(swarm, entry.shard);
    const { payload: input } = decodeItem(entry.item);
    const { idempotencyKey, kind, priority, maxAttempts } = entry.item;
    const payload = encodePayload({ ...entry.meta, kind, payload: input }, labels);
    if (isLive(entry)) queue.requeue(entry.item.id, reason, { now: now(), payload });
    else {
      results.forget(swarm, idempotencyKey);
      queue.enqueue(
        {
          idempotencyKey,
          kind,
          payload,
          tenantId: shardKey(swarm, entry.shard),
          priority,
          maxAttempts,
        },
        { now: now() },
      );
    }
    assertOwned(swarm, entry.shard, fence);
  };
  /**
   * What one verb will do: the members it reaches, what it parks (stored with its receipt), and its queue changes
   * (made after the receipt).
   */
  const planControl = (
    swarm: string,
    input: SwarmControlInput,
    entries: readonly Located[],
  ): {
    readonly status: SwarmControlStatus;
    readonly reached: readonly Located[];
    readonly park?: () => void;
    readonly change?: (entry: Located) => void;
  } => {
    const live = entries.filter(isLive);
    const reaching = (
      members: readonly Located[],
      plan: { readonly park?: () => void; readonly change?: (entry: Located) => void },
      status: SwarmControlStatus = "delivered",
    ) =>
      members.length === 0
        ? { status: "not_running" as const, reached: [] }
        : { status, reached: members, ...plan };
    switch (input.action) {
      case "hold":
        return {
          status: "delivered",
          reached: [],
          park: () => ledger.park(swarm, "held", "", true),
        };
      case "release":
        return {
          status: "delivered",
          reached: [],
          park: () => {
            ledger.park(swarm, "held", "", false);
            ledger.park(swarm, "stopped", "", false);
          },
        };
      case "pause":
      case "resume": {
        const on = input.action === "pause";
        return reaching(live, {
          park: () => {
            if (input.scope === "squad") ledger.park(swarm, "squad", input.targetId!, on);
            else for (const { item } of live) ledger.park(swarm, "member", item.idempotencyKey, on);
          },
        });
      }
      case "stop": {
        const change = (entry: Located): void => stopMember(swarm, entry);
        if (input.scope !== "swarm") return reaching(live, { change });
        // The stored stop refuses new work and new leases everywhere; a shard another server owns is emptied by it.
        return {
          status: "delivered",
          reached: live,
          park: () => ledger.park(swarm, "stopped", "", true),
          change: (entry) => {
            if (owned(swarm, entry.shard)) change(entry);
          },
        };
      }
      case "steer": {
        const able = live.filter(steerable);
        if (live.length > 0 && able.length === 0)
          throw new SwarmHubError(
            "steer_unsupported",
            409,
            "The worker running this member cannot take a steer note.",
          );
        return reaching(
          able,
          {
            park: () => {
              for (const { item } of able)
                ledger.queueSteer(swarm, item.idempotencyKey, input.note!, input.actor);
            },
          },
          "queued",
        );
      }
      case "retry":
      case "reassign": {
        const { action, labels } = input;
        return reaching(
          entries.filter(({ item }) => item.state !== "done"),
          {
            change: (entry) => {
              if (entry.item.state === "queued" && action === "retry") return;
              rerun(
                swarm,
                entry,
                action === "retry" ? "retried_by_operator" : "reassigned_by_operator",
                labels === undefined ? entry.meta.labels : { ...entry.meta.labels, ...labels },
              );
            },
          },
        );
      }
    }
  };

  /**
   * What no request does by itself: notice dead workers, finish a stop on this server's shards, keep results another
   * path left behind, retry board rows, and compact the queue.
   */
  const tend = (): void => {
    if (shared === undefined) queue.refresh();
    else follow();
    const tenants = new Set<string>();
    for (const state of ["queued", "leased", "done", "failed", "dead"] as const)
      for (const item of queue.list({ state })) {
        const tenantId = tenantOf(item);
        if (tenantId?.startsWith(SHARD_PREFIX) === true && !kept.has(item.id))
          tenants.add(tenantId);
      }
    for (const tenantId of tenants) {
      const { swarm, shard } = shardOfTenant(tenantId);
      if (!Number.isInteger(shard) || shard < 0 || shard >= shardCount) continue;
      if (!owned(swarm, shard) && !take(tenantId)) continue;
      sweep(swarm, shard);
      if (ledger.stopped(swarm))
        for (const entry of liveMembers(swarm)) if (entry.shard === shard) stopMember(swarm, entry);
    }
    settleUnkept();
    for (const row of results.unboarded()) if (ownsItem(row.item)) boardSettled(row);
    mirror();
    checkpointWhenDue();
  };
  const tender = setInterval(() => {
    try {
      tend();
    } catch {
      // A busy database or a shard that moved: the next turn tries again.
    }
  }, SWEEP_MS);
  tender.unref();
  opened.push(() => clearInterval(tender));

  for (let shard = 0; shard < shardCount; shard += 1) {
    // A server starts by attempting every shard. A second server can still acquire a shard after its
    // first owner releases or expires; lease() re-checks the store on every poll.
    manager.tryAcquire(shardKey("default", shard));
  }
  manager.startHeartbeat();

  const unfinished = (): boolean => {
    queue.refresh();
    return (
      queue.list({ state: "queued" }).length > 0 ||
      queue.list({ state: "leased" }).length > 0 ||
      (["done", "failed", "dead"] as const).some((state) =>
        queue.list({ state }).some((item) => !results.has(item.id)),
      ) ||
      results.unboarded().length > 0
    );
  };
  const hub: SwarmHub = {
    shardCount,
    ownerId,

    createSwarm(inputSwarmId, inputToken): { readonly swarmId: string; readonly token: string } {
      const id = swarmId(inputSwarmId);
      follow();
      const last = tokens.get(id);
      // Another server may have given the swarm a new token since.
      const existing =
        last !== undefined && authDigestFor(id) === tokenDigest(last) ? last : undefined;
      // Only a token's digest is stored, so after a restart the hub cannot return it, and a new one would lock out the
      // workers that hold it.
      if (inputToken === undefined && existing === undefined && authDigestFor(id) !== undefined)
        throw new SwarmHubError(
          "swarm_exists",
          409,
          "This swarm already has a token; send that token, or a new one to replace it.",
        );
      const token =
        inputToken === undefined && existing !== undefined
          ? existing
          : inputToken === undefined
            ? randomBytes(24).toString("base64url")
            : text(inputToken, "token", 512);
      tokens.set(id, token);
      board.ensure(id);
      ledger.park(id, "stopped", "", false); // a new run of a stopped swarm starts open
      for (let shard = 0; shard < shardCount; shard += 1) take(shardKey(id, shard));
      rememberToken(id, token);
      return { swarmId: id, token };
    },

    enqueue(input): {
      readonly item: SwarmWorkItem;
      readonly deduped: boolean;
      readonly shard: number;
    } {
      const id = swarmId(input.swarmId);
      const nodeId = text(input.nodeId, "nodeId");
      if (nodeId.includes("/"))
        // it would make two members' keys the same
        throw new SwarmHubError("invalid_request", 400, "nodeId must not contain a slash.");
      const subtaskId = text(input.subtaskId, "subtaskId");
      const kind = text(input.kind, "kind");
      const { maxAttempts = 0 } = input;
      if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 0)
        throw new SwarmHubError("invalid_request", 400, "maxAttempts must be a whole number.");
      if (
        input.payload === null ||
        typeof input.payload !== "object" ||
        Array.isArray(input.payload)
      )
        throw new SwarmHubError("invalid_request", 400, "payload must be an object.");
      const labels = labelsOf(input.labels);
      const shard = shardForKey(nodeId, shardCount);
      follow();
      const fence = ensureOwnership(id, shard);
      const idempotencyKey = `${id}/${nodeId}/${subtaskId}`;
      const work = input.work === undefined ? undefined : text(input.work, "work");
      const otherWork = (item: WorkQueueItem): boolean => {
        const before = decodeItem(item).meta.work;
        return work !== undefined && before !== undefined && before !== work;
      };
      // A done member stays done after the queue forgot it: the same key never runs the same work twice.
      const done = results.done(id, idempotencyKey);
      if (done !== undefined && !otherWork(done.item))
        return { item: publicItem(done.item), deduped: true, shard };
      if (ledger.stopped(id))
        throw new SwarmHubError("swarm_stopped", 409, "This swarm is stopped; release it first.");
      const payload = encodePayload(
        {
          swarmId: id,
          nodeId,
          subtaskId,
          kind,
          payload: input.payload,
          ...(work === undefined ? {} : { work }),
        },
        labels,
      );
      const live = queue.getLiveByIdempotencyKey(idempotencyKey, shardKey(id, shard));
      if (live === undefined) results.forget(id, idempotencyKey);
      else if (otherWork(live) && live.state !== "done")
        queue.requeue(live.id, "its work changed", { now: now(), payload });
      else if (otherWork(live)) {
        // The queue would answer the key with the finished item, so that one leaves it first. A checkpoint keeps what
        // settled at its own time or later, also by the clock of another server.
        const settledAt = queue
          .listEvents()
          .reduce(
            (last, { itemId, at }) => (itemId === live.id ? Math.max(last, at) : last),
            now(),
          );
        results.forget(id, idempotencyKey);
        queue.checkpoint({ now: settledAt + 1, keep: (item) => item.id !== live.id });
        kept.delete(live.id);
      }
      const result = queue.enqueue(
        {
          idempotencyKey,
          kind,
          payload,
          tenantId: shardKey(id, shard),
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
        },
        { now: now() },
      );
      // Verify after the append as well: a takeover cannot make a stale writer appear authoritative.
      assertOwned(id, shard, fence);
      if (!result.deduped) boardDelegated(result.item);
      wake(id);
      return { item: publicItem(result.item), deduped: result.deduped, shard };
    },

    async lease(request): Promise<SwarmLease | undefined> {
      const id = swarmId(request.swarmId);
      const workerId = text(request.workerId, "workerId");
      const wantedShards =
        request.shard === undefined
          ? Array.from({ length: shardCount }, (_, index) => index)
          : [shardOf(request.shard, shardCount)];
      const waitMs = request.waitMs === undefined ? SWARM_LEASE_WAIT_MS : request.waitMs;
      if (typeof waitMs !== "number" || !Number.isFinite(waitMs))
        throw new SwarmHubError("invalid_request", 400, "waitMs must be a number.");
      heard(id, workerId, request.labels ?? {});
      const deadline = now() + Math.min(SWARM_LEASE_WAIT_MS, Math.max(0, Math.floor(waitMs)));
      while (request.signal?.aborted !== true) {
        const candidate = findCandidate({ ...request, swarmId: id, workerId }, wantedShards);
        if (candidate !== undefined) {
          const lease = queue.lease(workerId, {
            tenantId: shardKey(id, candidate.shard),
            ...(request.kind === undefined ? {} : { kind: request.kind }),
            idempotencyKey: candidate.item.idempotencyKey,
            now: now(),
            fenceFor: () => ({
              epoch: candidate.fence,
              shard: candidate.shard,
              worker: workerId,
              at: now(),
              ...(request.steerable === false ? { steerable: false } : {}),
            }),
          });
          if (lease !== undefined) {
            boardLeased(lease.item, workerId, request.labels?.placement);
            return {
              item: publicItem(lease.item, ledger.pendingSteer(id, lease.item.idempotencyKey)),
              leaseId: lease.leaseId,
              leaseExpiresAt: lease.item.leaseExpiresAt!,
              fence: candidate.fence,
              shard: candidate.shard,
            };
          }
          continue;
        }
        const remaining = Math.max(0, deadline - now());
        if (remaining === 0) return undefined;
        await waitForWork(id, Math.min(remaining, 250));
      }
      return undefined;
    },

    renew(input): WorkQueueItem {
      const { item } = heldLease(input);
      return queue.renewLease(item.leaseId!, { now: now() });
    },

    complete(input): WorkQueueItem {
      const { item, meta } = heldLease(input);
      modelAnswered(meta, item);
      const done = queue.complete(item.leaseId!, {
        now: now(),
        ...(input.result === undefined ? {} : { result: input.result }),
      });
      settle(done);
      checkpointWhenDue();
      return done;
    },

    fail(input): WorkQueueItem {
      const error = text(input.error, "error", 4096);
      const { item, meta } = heldLease(input);
      const holder = String(item.leaseFence?.worker);
      const retryable =
        input.retryable === true &&
        ["lease_expired", "worker_lost", "worker_revoked"].some((reason) => error.includes(reason));
      const again = {
        now: now(),
        ...(input.retryInMs === undefined ? {} : { retryInMs: input.retryInMs }),
      };
      // A model that cannot be reached at all is never the member's doing, so that starts the count again.
      const before = input.unanswered || input.otherWorker ? handedBack.get(item.id) : undefined;
      const unanswered = new Map(before?.unanswered);
      if (input.unanswered === true && !unanswered.has(holder)) unanswered.set(holder, now());
      const waits =
        input.notRun === true &&
        !(input.otherWorker === true && noOtherWorker(meta, holder)) &&
        !(input.unanswered === true && onlyThisUnanswered(meta, item, holder, unanswered));
      if (waits && input.takenBack !== true) modelErrors.set(meta.swarmId, error);
      else if (input.notRun !== true && !retryable) modelAnswered(meta, item);
      const failed = waits
        ? queue.defer(item.leaseId!, error, again)
        : queue.fail(item.leaseId!, error, { ...again, retryable });
      // A retried attempt is still running work; only a settled failure fails the member.
      if (failed.state === "queued") {
        if (waits) handedBack.set(failed.id, { last: holder, unanswered });
        boardRetry(failed);
        wake(meta.swarmId);
      } else {
        settle(failed);
        checkpointWhenDue();
      }
      return failed;
    },

    heartbeat(input): SwarmHeartbeat {
      const id = swarmId(input.swarmId);
      const workerId = text(input.workerId, "workerId");
      let renewed = 0;
      const lostLeases: string[] = [];
      const steer: Record<string, readonly SwarmSteerNote[]> = {};
      for (const lease of input.leases) {
        if (
          lease === null ||
          typeof lease !== "object" ||
          !Number.isInteger(lease.fence) ||
          (lease.ack !== undefined &&
            !(Array.isArray(lease.ack) && lease.ack.every((ack) => Number.isSafeInteger(ack))))
        )
          throw new SwarmHubError("invalid_request", 400, "Invalid lease in the heartbeat.");
      }
      for (const lease of input.leases) {
        try {
          const { item } = heldLease({ swarmId: id, leaseId: lease.leaseId, fence: lease.fence });
          if (input.onlyOwn === true && item.leaseFence?.worker !== workerId)
            throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
          // Heartbeats stay in memory; a takeover gives live leases a fresh grace window instead.
          queue.heartbeat(lease.leaseId, { now: now() });
          renewed += 1;
          if (lease.ack !== undefined) ledger.ackSteer(id, item.idempotencyKey, lease.ack);
          const notes = ledger.pendingSteer(id, item.idempotencyKey);
          if (notes.length > 0) steer[lease.leaseId] = notes;
        } catch (error) {
          // The lease is held, at another server: not lost, and the next heartbeat may reach that one.
          if (error instanceof SwarmHubError && error.status === 503) throw error;
          lostLeases.push(lease.leaseId);
        }
      }
      heard(id, workerId);
      return {
        renewed,
        lost: lostLeases.length,
        ...(lostLeases.length === 0 ? {} : { lostLeases }),
        ...(Object.keys(steer).length === 0 ? {} : { steer }),
      };
    },

    readLease(inputSwarmId, leaseId): SwarmHeldMember | undefined {
      const { leaseFence } = itemOfLease(text(leaseId, "leaseId")) ?? {};
      if (leaseFence === undefined) return undefined;
      const fence = Number(leaseFence.epoch);
      try {
        const { item } = heldLease({ swarmId: inputSwarmId, leaseId, fence });
        return {
          taskId: item.idempotencyKey,
          workerId: String(leaseFence.worker),
          fence,
          expiresAt: item.leaseExpiresAt ?? 0,
        };
      } catch (error) {
        // Held at another server is not lost: the caller has to ask again.
        if (error instanceof SwarmHubError && error.status !== 503) return undefined;
        throw error;
      }
    },

    results: (inputSwarmId, after) => [...eachResult(inputSwarmId, after)],
    modelAway: (inputSwarmId) => modelErrors.get(swarmId(inputSwarmId)),
    eachResult,

    answers({ from = 0, ...lease }): readonly string[] {
      follow();
      const { item, meta } = heldLease(lease);
      if (!Number.isSafeInteger(from) || from < 0)
        throw new SwarmHubError("invalid_request", 400, "from must be a whole number.");
      const texts: string[] = [];
      let chars = 0;
      let last: { readonly answer: number; readonly artifact: string } | undefined;
      for (const slice of namedAnswers(item).slice(from)) {
        if (last?.answer !== slice.answer) {
          const artifact = results.at(meta.swarmId, slice.answer)?.item.result?.artifact;
          if (typeof artifact !== "string")
            throw new SwarmHubError("answer_gone", 410, "An answer this member needs is gone.");
          last = { answer: slice.answer, artifact };
        }
        texts.push(last.artifact.slice(slice.from, slice.to));
        chars += texts.at(-1)!.length;
        if (chars >= RESULTS_PAGE.bytes) break;
      }
      return texts;
    },

    appendEvent(inputSwarmId, event): boolean {
      return board.append(swarmId(inputSwarmId), event);
    },

    createEvent(input): SocietyTreeStreamEvent {
      return board.createEvent({ ...input, swarmId: swarmId(input.swarmId) });
    },

    subscribeEvents(inputSwarmId, view, after): SwarmBoardSubscription {
      follow();
      mirror();
      return board.subscribe(swarmId(inputSwarmId), view, after);
    },

    queryMembers(inputSwarmId, query = {}): SwarmBoardMemberPage {
      follow();
      mirror();
      return board.members(swarmId(inputSwarmId), query);
    },

    control(input): SwarmControlResult {
      const id = swarmId(input.swarmId);
      const scope = input.scope;
      const action = input.action;
      const allowed = scope === "swarm" ? SWARM_SWARM_ACTIONS : SWARM_MEMBER_ACTIONS;
      if ((scope !== "member" && scope !== "squad" && scope !== "swarm") || !allowed.has(action))
        throw new SwarmHubError("invalid_request", 400, `${action} is not a ${scope} control.`);
      const targetId =
        scope === "swarm"
          ? undefined
          : text(input.targetId, scope === "squad" ? "squad" : "member");
      const note = action === "steer" ? text(input.note, "note", 8_192) : undefined;
      const reason = input.reason === undefined ? undefined : text(input.reason, "reason", 1_024);
      const labels = input.labels === undefined ? undefined : labelsOf(input.labels);
      if (action === "reassign" && (labels === undefined || Object.keys(labels).length === 0))
        throw new SwarmHubError("invalid_request", 400, "reassign needs the labels to move to.");
      const actor = text(input.actor, "actor", 256);
      const nodeId =
        scope === "member" && input.nodeId !== undefined ? text(input.nodeId, "nodeId") : undefined;
      follow();
      // An expired lease nobody swept yet is not running: take it back first, so the verb acts on what is true now.
      for (let shard = 0; shard < shardCount; shard += 1) if (owned(id, shard)) sweep(id, shard);
      settleUnkept();
      const entries =
        targetId === undefined
          ? action === "stop"
            ? liveMembers(id)
            : []
          : locate(id, scope as "member" | "squad", targetId, nodeId);
      const { status, reached, park, change } = planControl(
        id,
        {
          ...input,
          actor,
          ...(targetId === undefined ? {} : { targetId }),
          ...(note === undefined ? {} : { note }),
          ...(labels === undefined ? {} : { labels }),
        },
        entries,
      );
      const members: SwarmControlMember[] = reached.map(({ item, meta }) => ({
        memberId: memberOf(meta),
        subtaskId: meta.subtaskId,
        taskId: item.idempotencyKey,
        nodeId: meta.nodeId,
        squad: squadOf(meta),
      }));
      // A control that changes the queue needs the shard: refuse it before anything is written down.
      if (change !== undefined && scope !== "swarm")
        for (const entry of reached) ensureOwnership(id, entry.shard);
      const recorded = ledger.record(
        {
          swarmId: id,
          scope,
          action,
          actor,
          status,
          ...(targetId === undefined ? {} : { targetId }),
          members,
          ...(reason === undefined ? {} : { reason }),
          ...(note === undefined ? {} : { note }),
          at: new Date(now()).toISOString(),
        },
        park,
      );
      if (change !== undefined) for (const entry of reached) change(entry);
      for (const event of recorded.events) {
        try {
          board.append(id, event);
        } catch {
          // The receipt is the record of the control; a failed board write never fails it.
        }
      }
      wake(id);
      checkpointWhenDue();
      return {
        swarmId: id,
        scope,
        action,
        status,
        ...(targetId === undefined ? {} : { targetId }),
        members: members.map((member) => member.taskId),
        receipt: recorded.receipt,
        events: recorded.events,
      };
    },

    cancel(inputSwarmId, idempotencyKey): boolean {
      const id = swarmId(inputSwarmId);
      follow();
      if (!liveMembers(id).some(({ item }) => item.idempotencyKey === idempotencyKey)) return false;
      const { status } = this.control({
        swarmId: id,
        scope: "member",
        action: "stop",
        actor: "planner",
        targetId: idempotencyKey,
        reason: "the planner stopped waiting",
      });
      return status === "delivered";
    },

    controlEvents(inputSwarmId, after = -1): readonly SocietyTreeStreamEvent[] {
      follow();
      return ledger.events(swarmId(inputSwarmId), after);
    },

    receipts(inputSwarmId): readonly SwarmControlReceipt[] {
      follow();
      return ledger.receipts(swarmId(inputSwarmId));
    },

    authorize(inputSwarmId, token): boolean {
      const id = swarmId(inputSwarmId);
      if (token === undefined) return false;
      const digest = tokenDigest(token);
      if (authDigestFor(id) === digest) return true;
      if (state === undefined) return false;
      state.catchUp(); // another server may have just made the swarm
      return authDigestFor(id) === digest;
    },

    knowsToken(token): boolean {
      if (token === undefined) return false;
      const digest = tokenDigest(token);
      if (results.hasToken(digest)) return true;
      if (state === undefined) return false;
      state.catchUp();
      return results.hasToken(digest);
    },

    demand(inputSwarmId): readonly SwarmDemandEntry[] {
      const id = swarmId(inputSwarmId);
      follow();
      const groups = new Map<
        string,
        { requires: Readonly<Record<string, string>>; queued: number; leased: number }
      >();
      for (let shard = 0; shard < shardCount; shard += 1) {
        for (const state of ["queued", "leased"] as const) {
          for (const item of queue.list({ tenantId: shardKey(id, shard), state })) {
            const requires = requiredLabels(decodeItem(item).meta.labels);
            const key = JSON.stringify(
              Object.entries(requires).sort(([a], [b]) => a.localeCompare(b)),
            );
            const group = groups.get(key) ?? { requires, queued: 0, leased: 0 };
            group[state] += 1;
            groups.set(key, group);
          }
        }
      }
      return [...groups.values()];
    },

    busyWorkers(inputSwarmId): readonly string[] {
      const id = swarmId(inputSwarmId);
      const workers = new Set<string>();
      for (let shard = 0; shard < shardCount; shard += 1)
        for (const { leaseFence } of queue.list({ tenantId: shardKey(id, shard), state: "leased" }))
          if (typeof leaseFence?.worker === "string") workers.add(leaseFence.worker);
      return [...workers];
    },

    owns(inputSwarmId, shard, fence): boolean {
      const id = swarmId(inputSwarmId);
      return shard >= 0 && shard < shardCount && owned(id, shard, fence);
    },

    progress(input) {
      const { item, meta } = heldLease(input);
      if (!["running", "completed", "failed"].includes(input.status))
        throw new SwarmHubError("invalid_request", 400, "Invalid progress status.");
      const last = progressByItem.get(item.id);
      const previous = last?.progress;
      const at = now();
      if (
        previous !== undefined &&
        input.status === "running" &&
        previous.status === "running" &&
        at - previous.at < PROGRESS_MIN_GAP_MS
      )
        return { accepted: false, progress: previous };
      const lastLine =
        typeof input.lastLine === "string"
          ? input.lastLine
              .replace(/[\u0000-\u001f\u007f]+/gu, " ")
              .trim()
              .slice(0, PROGRESS_LINE_CHARS)
          : undefined;
      const tokens = input.tokens;
      if (
        tokens !== undefined &&
        (tokens === null ||
          typeof tokens !== "object" ||
          !Number.isSafeInteger(tokens.input) ||
          !Number.isSafeInteger(tokens.output) ||
          tokens.input < 0 ||
          tokens.output < 0)
      )
        throw new SwarmHubError("invalid_request", 400, "Invalid progress tokens.");
      const progress: SwarmProgress = {
        swarmId: meta.swarmId,
        taskId: item.idempotencyKey,
        workerId: text(input.workerId, "workerId"),
        status: input.status,
        ...(lastLine === undefined || lastLine.length === 0 ? {} : { lastLine }),
        ...(input.toolName === undefined
          ? {}
          : { toolName: text(input.toolName, "toolName", 128) }),
        ...(tokens === undefined ? {} : { tokens: { input: tokens.input, output: tokens.output } }),
        at,
      };
      // Token counts are running totals for this lease; the board adds only their growth, so a retry adds its own spend.
      const reported = last?.leaseId === input.leaseId ? last.tokens : 0;
      const total =
        tokens === undefined ? reported : Math.max(reported, tokens.input + tokens.output);
      progressByItem.delete(item.id);
      progressByItem.set(item.id, { progress, leaseId: input.leaseId, tokens: total });
      if (progressByItem.size > MAX_PROGRESS_MEMBERS)
        progressByItem.delete(progressByItem.keys().next().value!);
      const line =
        progress.lastLine ??
        (progress.toolName === undefined ? undefined : `using ${progress.toolName}`);
      boardEvent(meta.swarmId, "agent.task.progress", meta.nodeId, {
        memberId: memberOf(meta),
        taskId: item.idempotencyKey,
        ...(line === undefined ? {} : { text: line }),
        ...(total > reported ? { tokensDelta: total - reported } : {}),
      });
      return { accepted: true, progress };
    },

    progressOf(inputSwarmId): readonly SwarmProgress[] {
      const id = swarmId(inputSwarmId);
      return [...progressByItem.values()]
        .map(({ progress }) => progress)
        .filter((progress) => progress.swarmId === id);
    },

    async storeTranscript(input) {
      const { meta } = heldLease(input);
      if (typeof input.content !== "string")
        throw new SwarmHubError("invalid_request", 400, "content must be a string.");
      const ref = await artifacts().put(input.content, {
        kind: "text",
        mediaType: "text/plain; charset=utf-8",
        label: "worker-transcript",
      });
      results.addTranscript(meta.swarmId, ref);
      return {
        artifactId: ref.id,
        sha256: ref.sha256 ?? "",
        sizeBytes: ref.sizeBytes ?? Buffer.byteLength(input.content),
      };
    },

    async readTranscript(inputSwarmId, artifactId) {
      follow();
      const ref = results.transcript(swarmId(inputSwarmId), artifactId);
      if (ref === undefined) return undefined;
      // The servers share which transcripts there are; each keeps the texts that it was sent.
      if (shared !== undefined && (await artifacts().verify(ref)).status === "missing")
        return undefined;
      return artifacts().getText(ref);
    },

    close(): void {
      clearInterval(tender);
      manager.close();
      board.close();
      database.close();
      if (options.queue === undefined) queue.close?.();
      if (options.leaseStore === undefined) leaseStore.close();
      if (artifactDir !== undefined) rmSync(artifactDir, { recursive: true, force: true });
    },
  };
  return { hub, unfinished };
}

function jsonResponse(context: ServeMountContext, status: number, value: unknown): void {
  context.sendJson(status, value, false, { ...context.cors, "cache-control": "no-store" });
}

function errorResponse(context: ServeMountContext, error: unknown): void {
  if (error instanceof SwarmHubError) {
    context.sendError(error.status, error.code, error.message, {
      ...context.cors,
      "cache-control": "no-store",
    });
    return;
  }
  if (error instanceof SwarmIdentityError) {
    context.sendError(error.status, error.code, error.message, {
      ...context.cors,
      "cache-control": "no-store",
      ...(error instanceof SwarmScopePausedError
        ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1_000)) }
        : {}),
    });
    return;
  }
  context.sendError(500, "server_error", "Swarm operation failed.", {
    ...context.cors,
    "cache-control": "no-store",
  });
}

const CONTROL_ROUTE =
  /^\/swarm\/v1\/swarms\/([^/]+)\/(?:(members|squads)\/([^/]+)\/(pause|resume|stop|steer|retry|reassign)|(hold|release|stop))$/u;
const RELAYS_ROUTE = /^\/swarm\/v1\/swarms\/([^/]+)\/relays$/u;
const RECEIPTS_ROUTE = /^\/swarm\/v1\/swarms\/([^/]+)\/receipts$/u;

/** The request's authenticated principal; an inherited one is never a caller. */
function principalOf(context: ServeMountContext): ServeMountContext["principal"] {
  return Object.hasOwn(context, "principal") ? context.principal : undefined;
}

/** Whether the request carries the serve credential. A hub with no operator token admits only the token principal. */
function isOperator(context: ServeMountContext, operatorToken: string | undefined): boolean {
  return (
    principalOf(context)?.kind === "token" ||
    (operatorToken !== undefined && bearer(context.req) === operatorToken)
  );
}

/**
 * The user the server's own sign-in finds in the request. The hub routes are open to it, as a swarm's workers have no
 * account there, so nobody asked before.
 */
async function signedInUser(
  { method, pathname, req }: ServeMountContext,
  authenticate: ServeAuthenticate,
): Promise<string | undefined> {
  try {
    const user: unknown = await authenticate({ method, pathname, headers: req.headers });
    if (user === null || typeof user !== "object") return undefined;
    const { kind, id } = user as { readonly kind?: unknown; readonly id?: unknown };
    // As on every other route: no user has the name of a dispatch or a service.
    return kind === "user" &&
      typeof id === "string" &&
      id.trim() !== "" &&
      !/^(?:dispatch:|\s*service:)/iu.test(id)
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Who may steer a swarm: the operator (the serve credential), or a signed-in user named as an approver. A worker's
 * swarm token is never enough, and the actor is taken from the credential, never from the request.
 */
async function controlActor(
  context: ServeMountContext,
  { operatorToken, approvers = [], authenticate }: SwarmMountOptions,
): Promise<string> {
  const principal = principalOf(context);
  if (principal?.kind !== "user" && isOperator(context, operatorToken)) return "operator";
  const user =
    principal?.kind === "user"
      ? principal.id
      : principal === undefined && authenticate !== undefined && approvers.length > 0
        ? await signedInUser(context, authenticate)
        : undefined;
  if (user === undefined)
    throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
  if (approvers.includes(user)) return user;
  throw new SwarmHubError("forbidden", 403, "Only a named approver may control a swarm.");
}

/** What each worker route is to a stop or a pause. */
const REQUEST_KINDS: ReadonlyMap<string, SwarmRequestKind> = new Map([
  ["/swarm/v1/lease", "claim"],
  ["/swarm/v1/relay", "message"],
  ["/swarm/v1/answers", "message"],
  ["/swarm/v1/renew", "renew"],
  ["/swarm/v1/heartbeat", "renew"],
  ["/swarm/v1/progress", "renew"],
  ["/swarm/v1/complete", "settle"],
  ["/swarm/v1/fail", "settle"],
  ["/swarm/v1/artifacts", "settle"],
]);

async function handleSwarm(
  context: ServeMountContext,
  lazy: LazySwarmHub,
  options: SwarmMountOptions,
  relays: SwarmRelayExchange,
  security: SwarmSecurity | undefined,
): Promise<void> {
  const { operatorToken } = options;
  const headers = { ...context.cors, "cache-control": "no-store" };
  try {
    if (!swarmRequestIsSecure(context.req, options.publicOrigin?.()))
      throw new SwarmHubError(
        "insecure_transport",
        400,
        "Swarm requests need HTTPS off loopback. Behind a TLS proxy, set the server's public origin to its https:// URL and have the proxy send X-Forwarded-Proto.",
      );
    // Before anything reads the body: a worker's signature covers its exact bytes.
    if (security?.matches(context.pathname) === true) {
      await security.handle(context);
      return;
    }
    const demandMatch = /^\/swarm\/v1\/swarms\/([^/]+)\/demand$/u.exec(context.pathname);
    if (demandMatch !== null && context.method === "GET") {
      const id = pathId(demandMatch[1]!);
      const hub = lazy.existing(bearer(context.req));
      if (hub?.authorize(id, bearer(context.req)) !== true)
        throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
      context.req.resume();
      jsonResponse(context, 200, { demand: hub.demand(id), busyWorkers: hub.busyWorkers(id) });
      return;
    }
    if (context.pathname === "/swarm/v1/swarms" && context.method === "POST") {
      if (!isOperator(context, operatorToken))
        throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
      const body = await readJson(context.req);
      const token = Object.hasOwn(body, "token") ? body.token : undefined;
      const created = lazy
        .open()
        .createSwarm(body.swarmId as string, typeof token === "string" ? token : undefined);
      jsonResponse(context, 201, created);
      return;
    }
    const enqueueMatch = /^\/swarm\/v1\/swarms\/([^/]+)\/enqueue$/u.exec(context.pathname);
    if (enqueueMatch !== null && context.method === "POST") {
      if (!isOperator(context, operatorToken))
        throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
      const body = await readJson(context.req, MAX_TEXT_BODY_BYTES);
      const labels = body.labels === undefined ? undefined : labelsOf(body.labels);
      const input = {
        swarmId: pathId(enqueueMatch[1]!),
        nodeId: body.nodeId,
        subtaskId: body.subtaskId,
        kind: body.kind,
        payload: body.payload,
        ...(labels === undefined ? {} : { labels }),
        ...(body.priority === undefined ? {} : { priority: body.priority }),
        ...(body.maxAttempts === undefined ? {} : { maxAttempts: body.maxAttempts }),
        ...(body.work === undefined ? {} : { work: body.work }),
      } as SwarmDispatchInput;
      if (
        input.payload === null ||
        typeof input.payload !== "object" ||
        Array.isArray(input.payload)
      )
        throw new SwarmHubError("invalid_request", 400, "payload must be an object.");
      jsonResponse(context, 202, lazy.open().enqueue(input));
      return;
    }
    const control = context.method === "POST" ? CONTROL_ROUTE.exec(context.pathname) : null;
    if (control !== null) {
      const actor = await controlActor(context, options);
      const body = await readJson(context.req);
      const member = control[2] === undefined ? undefined : pathId(control[3]!);
      const result = lazy.open().control({
        swarmId: pathId(control[1]!),
        scope: control[2] === undefined ? "swarm" : control[2] === "members" ? "member" : "squad",
        action: (control[4] ?? control[5]) as SwarmControlAction,
        actor,
        ...(member === undefined ? {} : { targetId: member }),
        ...(typeof body.note === "string" ? { note: body.note } : {}),
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        ...(typeof body.nodeId === "string" ? { nodeId: body.nodeId } : {}),
        ...(body.labels === undefined ? {} : { labels: labelsOf(body.labels) }),
      });
      jsonResponse(context, 200, result);
      return;
    }
    const relaysMatch = RELAYS_ROUTE.exec(context.pathname);
    if (relaysMatch !== null && (context.method === "GET" || context.method === "POST")) {
      if (!isOperator(context, operatorToken))
        throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
      const id = swarmId(pathId(relaysMatch[1]!));
      if (context.method === "GET") {
        context.req.resume();
        jsonResponse(context, 200, { relays: relays.open(id) });
        return;
      }
      const body = await readJson(context.req, MAX_TEXT_BODY_BYTES);
      const answer = parseSwarmRelayAnswer(own(body, "answer"));
      if (answer === undefined)
        throw new SwarmHubError("invalid_request", 400, "answer must be a reply or an error.");
      const ask = {
        taskId: text(own(body, "taskId"), "taskId", 1_024),
        relayId: text(own(body, "relayId"), "relayId"),
      };
      jsonResponse(context, 200, { taken: relays.answer(id, ask, answer) });
      return;
    }
    const receipts = context.method === "GET" ? RECEIPTS_ROUTE.exec(context.pathname) : null;
    if (receipts !== null) {
      await controlActor(context, options);
      context.req.resume();
      jsonResponse(context, 200, { receipts: lazy.open().receipts(pathId(receipts[1]!)) });
      return;
    }
    const match = /^\/swarm\/v1\/swarms\/([^/]+)\/results$/u.exec(context.pathname);
    if (match !== null && context.method === "GET") {
      const id = pathId(match[1]!);
      // every member's answer: for the planner, not for a worker, which reads what its own member needs
      if (!isOperator(context, operatorToken))
        throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
      context.req.resume();
      const after = new URLSearchParams(context.search ?? "").get("after");
      const hub = lazy.open();
      const results = hub.eachResult(
        id,
        after === null || after.trim() === "" ? -1 : Number(after),
      );
      if (context.res.headersSent === false)
        context.res.writeHead(200, {
          ...headers,
          "content-type": "text/event-stream",
          connection: "keep-alive",
        });
      let bytes = 0;
      let members = 0;
      for (const result of results) {
        const event = `id: ${result.sequence}\nevent: result\ndata: ${JSON.stringify(result)}\n\n`;
        context.res.write(event);
        bytes += event.length;
        members += 1;
        if (members >= RESULTS_PAGE.members || bytes >= RESULTS_PAGE.bytes) break;
      }
      const error = hub.modelAway(id);
      if (error !== undefined)
        context.res.write(`event: model-away\ndata: ${JSON.stringify({ error })}\n\n`);
      context.res.end();
      return;
    }
    const boardMatch = /^\/swarm\/v1\/swarms\/([^/]+)\/(events|members)$/u.exec(context.pathname);
    if (boardMatch !== null && context.method === "GET") {
      const id = pathId(boardMatch[1]!);
      const hub = lazy.existing(bearer(context.req));
      if (hub?.authorize(id, bearer(context.req)) !== true)
        throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
      context.req.resume();
      const params = new URLSearchParams(context.search ?? "");
      let view: SwarmBoardView | undefined;
      let query: SwarmBoardMemberQuery | undefined;
      try {
        if (boardMatch[2] === "events") view = parseSwarmBoardView(params.get("view"));
        else query = parseSwarmBoardMemberQuery(params);
      } catch (error) {
        throw new SwarmHubError("invalid_request", 400, (error as Error).message);
      }
      if (view === undefined) {
        jsonResponse(context, 200, hub.queryMembers(id, query));
        return;
      }
      const header = context.req.headers["last-event-id"];
      const after = typeof header === "string" && header.trim() !== "" ? header.trim() : undefined;
      await writeSwarmBoardStream(context.res, headers, hub.subscribeEvents(id, view, after));
      return;
    }
    // A caller without any swarm's token is refused before its body is read; the body then names the swarm.
    // A hub with security takes no swarm bearer here: a stop could not reach whoever holds it.
    const maxBytes = TEXT_ROUTES.has(context.pathname) ? MAX_TEXT_BODY_BYTES : MAX_BODY_BYTES;
    const signed = await security?.authenticate(context, { maxBytes });
    const worker = signed?.identity;
    const hub = signed === undefined ? lazy.existing(bearer(context.req)) : lazy.open();
    if (hub === undefined || (signed === undefined && !hub.knowsToken(bearer(context.req))))
      throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
    const body =
      signed === undefined ? await readJson(context.req, maxBytes) : stampedWorkerBody(signed);
    const inputSwarm = body.swarmId;
    if (
      typeof inputSwarm !== "string" ||
      (signed === undefined && !hub.authorize(inputSwarm, bearer(context.req)))
    )
      throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
    const kind = REQUEST_KINDS.get(context.pathname);
    if (security !== undefined && worker !== undefined && kind !== undefined)
      await security.admit(worker, kind);
    const holds = (leaseId: unknown): boolean =>
      worker === undefined ||
      hub.readLease(inputSwarm, String(leaseId))?.workerId === worker.workerId;
    if (body.leaseId !== undefined && !holds(body.leaseId))
      throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
    if (context.pathname === "/swarm/v1/lease" && context.method === "POST") {
      const gone = new AbortController();
      context.res.once("close", () => gone.abort());
      const lease = await hub.lease({
        swarmId: inputSwarm,
        workerId: body.workerId as string,
        signal: gone.signal,
        ...(body.steerable === false ? { steerable: false } : {}),
        ...(body.shard === undefined ? {} : { shard: body.shard as number }),
        ...(body.kind === undefined ? {} : { kind: body.kind as string }),
        ...(body.labels === undefined ? {} : { labels: labelsOf(body.labels) }),
        ...(body.waitMs === undefined ? {} : { waitMs: body.waitMs as number }),
      });
      if (lease !== undefined && security !== undefined && worker !== undefined) {
        try {
          await security.admit(worker, "claim"); // a stop or a pause may have come during the wait
        } catch (error) {
          const { leaseId, fence } = lease;
          const taken = { error: "the worker may not run it now", notRun: true, takenBack: true };
          hub.fail({ swarmId: inputSwarm, leaseId, fence, ...taken });
          throw error;
        }
        security.observe(worker, "leased");
      }
      jsonResponse(context, 200, {
        lease: lease === undefined ? null : { ...lease, item: { ...lease.item } },
      });
      return;
    }
    if (context.pathname === "/swarm/v1/relay" && context.method === "POST") {
      const ask = parseSwarmRelayAsk(body);
      if (ask === undefined)
        throw new SwarmHubError("invalid_request", 400, "The question for a member is not valid.");
      const held = hub.readLease(inputSwarm, body.leaseId as string);
      if (held === undefined || held.fence !== body.fence)
        throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
      if (worker !== undefined) security?.observe(worker, "message");
      const gone = new AbortController();
      context.res.once("close", () => gone.abort());
      const answer = await relays.ask(
        inputSwarm,
        { ...ask, taskId: held.taskId },
        { waitMs: Number(body.waitMs ?? 0), signal: gone.signal },
      );
      if (worker !== undefined) await security?.identity.assertCurrent(worker);
      jsonResponse(context, 200, { answer: answer ?? null });
      return;
    }
    if (context.pathname === "/swarm/v1/answers" && context.method === "POST") {
      const texts = hub.answers({
        swarmId: inputSwarm,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
        ...(body.from === undefined ? {} : { from: body.from as number }),
      });
      jsonResponse(context, 200, { texts });
      return;
    }
    if (context.pathname === "/swarm/v1/renew" && context.method === "POST") {
      const item = hub.renew({
        swarmId: inputSwarm,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
      });
      if (worker !== undefined) await security?.identity.renew(worker);
      jsonResponse(context, 200, { item: publicItem(item) });
      return;
    }
    if (context.pathname === "/swarm/v1/complete" && context.method === "POST") {
      const item = hub.complete({
        swarmId: inputSwarm,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
        ...(body.result === undefined ? {} : { result: body.result as JsonObject }),
      });
      jsonResponse(context, 200, { item: publicItem(item) });
      return;
    }
    if (context.pathname === "/swarm/v1/fail" && context.method === "POST") {
      const item = hub.fail({
        swarmId: inputSwarm,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
        error: body.error as string,
        ...(body.retryable === undefined ? {} : { retryable: body.retryable as boolean }),
        ...(body.retryInMs === undefined ? {} : { retryInMs: body.retryInMs as number }),
        ...(body.notRun === undefined ? {} : { notRun: body.notRun as boolean }),
        ...(body.otherWorker === undefined ? {} : { otherWorker: body.otherWorker as boolean }),
        ...(body.unanswered === undefined ? {} : { unanswered: body.unanswered as boolean }),
      });
      jsonResponse(context, 200, { item: publicItem(item) });
      return;
    }
    if (context.pathname === "/swarm/v1/heartbeat" && context.method === "POST") {
      const leases = Array.isArray(body.leases) ? body.leases : [];
      const heartbeat = hub.heartbeat({
        swarmId: inputSwarm,
        workerId: body.workerId as string,
        leases: leases as unknown as Parameters<SwarmHub["heartbeat"]>[0]["leases"],
        ...(worker === undefined ? {} : { onlyOwn: true }),
      });
      if (worker !== undefined) {
        await security?.identity.renew(worker);
        if (heartbeat.renewed > 0) security?.observe(worker, "heartbeat");
      }
      jsonResponse(context, 200, heartbeat);
      return;
    }
    if (
      (context.pathname === "/swarm/v1/progress" || context.pathname === "/swarm/v1/artifacts") &&
      context.method === "POST"
    ) {
      const held: SwarmHeldLease = {
        swarmId: inputSwarm,
        workerId: body.workerId as string,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
      };
      if (context.pathname === "/swarm/v1/artifacts") {
        jsonResponse(
          context,
          201,
          await hub.storeTranscript({ ...held, content: body.content as string }),
        );
        return;
      }
      const answer = hub.progress({
        ...held,
        status: (Object.hasOwn(body, "status")
          ? body.status
          : undefined) as SwarmProgress["status"],
        ...(body.lastLine === undefined ? {} : { lastLine: body.lastLine as string }),
        ...(body.toolName === undefined ? {} : { toolName: body.toolName as string }),
        ...(body.tokens === undefined
          ? {}
          : { tokens: body.tokens as unknown as NonNullable<SwarmProgress["tokens"]> }),
      });
      if (worker !== undefined) security?.observe(worker, "progress");
      jsonResponse(context, 200, answer);
      return;
    }
    throw new SwarmHubError("not_found", 404, "Swarm route not found.");
  } catch (error) {
    context.req.resume();
    errorResponse(context, error);
  }
}

/** Settings of the `/swarm/v1` routes of `omega serve`. */
export interface SwarmMountOptions extends SwarmHubOptions {
  readonly operatorToken?: string;
  /** Signed-in users who may control a swarm, besides the operator credential. */
  readonly approvers?: readonly string[];
  /** The server's sign-in, which finds the user of a control request. Without it only the operator is known. */
  readonly authenticate?: ServeAuthenticate;
  /**
   * The origin workers reach this server at, read per request. An `https:` one says a TLS proxy stands in front, and
   * only then is that proxy's `X-Forwarded-Proto` believed. Without it, only loopback requests may be plain http.
   */
  readonly publicOrigin?: () => string | undefined;
  /**
   * Guards the worker routes: signed requests instead of the swarm bearer, stops and pauses, secrets, tripwires and the
   * model relay (`createSwarmSecurity`). Without it workers use the swarm bearer, and none of its routes exists.
   */
  readonly security?: (host: SwarmSecurityHost) => SwarmSecurity;
  /** The /agent-mailboxes routes; their log defaults to the hub's SQLite file. */
  readonly mailbox?: AgentMailboxRoutesOptions;
}

/** How long a caller without the operator's token gets the last failure again: each try may wait for a locked file. */
const STORE_RETRY_MS = 5_000;

/** The mount's one hub, opened when it is first needed. Opening is one synchronous step, so requests never open two. */
interface LazySwarmHub {
  open(): SwarmHub;
  /**
   * The hub, if there is one or its file is there. A swarm's token is known nowhere else, so a refused caller makes no
   * file. Whether a shared store knows a token shows only when it is open; a caller without any token never opens it.
   */
  existing(token: string | undefined): SwarmHub | undefined;
}

/**
 * The `/swarm/v1` and mailbox routes. A server where nobody uses a swarm has no file and no timer from them: the hub
 * opens with the first request that needs it, or here when an earlier server left a swarm with work to finish. `warn`
 * hears of a file that could not be read here; the server starts, and the swarm routes try again and answer the error.
 *
 * With two servers on one file or one shared store, one without an open hub takes over nothing of the other: the
 * take-back of a dead worker's member, and the board rows, wait there for the first swarm request that opens its hub.
 *
 * With a shared store, a file that an earlier server left with work to finish is finished first, by this server alone.
 */
export function createSwarmMount(
  options: SwarmMountOptions = {},
  warn: (message: string) => void = () => undefined,
): {
  readonly mount: ServeMount;
  readonly hub: SwarmHub;
  readonly mailbox: ReturnType<typeof createAgentMailboxRoutes>;
  /** What `security` made. The caller closes it, before this mount. */
  readonly security?: SwarmSecurity;
  close(): void;
} {
  const file = options.databasePath === ":memory:" ? undefined : options.databasePath;
  const { shared, ...local } = options;
  let hub: SwarmHub | undefined;
  let closed = false;
  const open = (): SwarmHub => {
    if (hub === undefined && closed)
      throw new SwarmHubError("closing", 503, "This server is stopping.");
    return (hub ??= createSwarmHub(options));
  };
  // What a caller is told: the reason's code, never the path of the file.
  const failed = (error: unknown): string => {
    const code = (error as { readonly code?: unknown } | undefined)?.code;
    return `The swarm store could not be opened${typeof code === "string" ? ` (${code})` : ""}.`;
  };
  let failure: { readonly at: number; readonly error: SwarmHubError } | undefined;
  const refusal = (error: unknown): SwarmHubError => {
    if (error instanceof SwarmHubError) return error;
    const refused = new SwarmHubError("store_unavailable", 503, failed(error));
    failure = { at: performance.now(), error: refused };
    return refused;
  };
  const answering = (): SwarmHub => {
    try {
      return open();
    } catch (error) {
      throw refusal(error);
    }
  };
  const lazy: LazySwarmHub = {
    open: answering,
    existing: (token) => {
      if (hub !== undefined) return hub;
      if (shared === undefined ? file === undefined || !existsSync(file) : token === undefined)
        return undefined;
      if (failure !== undefined && performance.now() - failure.at < STORE_RETRY_MS)
        throw failure.error;
      return answering();
    },
  };
  if (options.queue !== undefined || options.leaseStore !== undefined) {
    open(); // the caller's own stores may hold work already
  } else if (file !== undefined && existsSync(file)) {
    let found: OpenSwarmHub | undefined;
    try {
      found = openSwarmHub(local);
      if (found.unfinished()) {
        hub = found.hub;
        if (shared !== undefined)
          warn(
            "The local swarm file has work left, so this server finishes it there and shares no swarm. Restart it after that.",
          );
      }
    } catch (error) {
      warn(refusal(error).message);
    } finally {
      if (hub === undefined) found?.hub.close();
    }
  }
  const mailbox = createAgentMailboxRoutes({
    ...(options.databasePath === undefined ? {} : { databasePath: options.databasePath }),
    ...options.mailbox,
  });
  const relays = createSwarmRelayExchange();
  const security = options.security?.({
    readLease: (swarm, leaseId) => answering().readLease(swarm, leaseId),
    isOperator: (context) => isOperator(context, options.operatorToken),
    isSecure: ({ req }) => swarmRequestIsSecure(req, options.publicOrigin?.()),
  });
  const mount: ServeMount = {
    name: "swarm",
    matches: ({ pathname }) => pathname.startsWith(`${SWARM_PREFIX}/`) || mailbox.matches(pathname),
    // The mailbox routes take the serve credential; the hub routes a swarm bearer.
    access: ({ pathname }) => (mailbox.matches(pathname) ? "token" : "open"),
    handle: (context) =>
      mailbox.matches(context.pathname)
        ? mailbox.handle(context)
        : handleSwarm(context, lazy, options, relays, security),
  };
  return {
    mount,
    get hub() {
      return open();
    },
    mailbox,
    ...(security === undefined ? {} : { security }),
    close: () => {
      if (closed) return;
      closed = true;
      mailbox.close();
      hub?.close();
    },
  };
}

export const swarmMount: ServeMount = createSwarmMount().mount;
