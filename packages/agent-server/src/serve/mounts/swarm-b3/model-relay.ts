// Model calls of swarm workers, made by the hub. The provider keys stay here: a worker names a route and sends its
// conversation, and gets back the reply's text, tool calls and usage, never a header, a raw chunk or an error text of the
// provider.
//
// Money is counted in whole micro-USD in one ledger, at four scopes at once: organization, swarm, squad and worker. Core's
// hard spend budget says what a call can cost at most, for every attempt a provider makes. That much is held at all four
// scopes before the attempt is sent, or it is not sent. When it ends, the real charge replaces the hold. An attempt that
// was sent and reported no usage is charged all it held, because the provider may bill it.
//
// A call that does not fit now is refused with backpressure, and the same signal defers new leases in the work queue.
// Calls already running are never ended for it.

import { randomUUID } from "node:crypto";
import {
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  findProviderFileReference,
  knownModelPrice,
  knownSecretValuesNow,
  maskKnownSecretSpellings,
  maskKnownSecretSpellingsInJson,
  ModelProviderHttpError,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OmegaSpendBudgetExceededError,
  secretValueSpellings,
  spendBudgetLedgerForProvider,
  streamModelResponse,
  type ContentPart,
  type JsonObject,
  type JsonValue,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelToolSchema,
  type OmegaModelPrice,
  type OmegaSpendAttemptSettlement,
  type OmegaSpendReservation,
  type WorkPressurePort,
  type WorkPressureSignal,
  withDefaultModelOutputAllowance,
} from "@omega/core";
import { SwarmDatabase } from "../swarm-state.js";
import type { ServeMountContext } from "../types.js";
import {
  SwarmIdentityError,
  type SwarmIdentityRoutes,
  type SwarmIdentityService,
  type SwarmScopePath,
  type SwarmVerifiedRequest,
  type SwarmWorkerIdentity,
} from "./identity.js";
import { SwarmScopePausedError } from "./kill-switch.js";

export const SWARM_MODEL_PATH = "/swarm/v1/model";
export const SWARM_MODEL_BODY_BYTES = 16 * 1024 * 1024;
const MICRO_USD = 1_000_000;
/** What core's budget gets when no scope has a cap: it still prices every call. */
const NO_CAP_MICRO_USD = 1_000_000_000 * MICRO_USD;
const DEFAULT_CALL_MS = 10 * 60_000;
const DEFAULT_RECHECK_MS = 5_000;
/** The most output one call may ask for when neither its route nor its model says: a call holds the price of all of it. */
const DEFAULT_OUTPUT_TOKENS = 64_000;
const DEFAULT_ROUTE_CALLS = 64;
const DEFAULT_WORKER_CALLS = 16;
/** When to ask again if nothing says how long the wait is. */
const RETRY_MS = 1_000;
/** A spent cap only opens when an operator raises it. */
const SPENT_RETRY_MS = 60_000;
const MAX_PROVIDER_PAUSE_MS = 5 * 60_000;
/** How long an ended call waits for its provider to report before the hold is charged in full. */
const SETTLE_GRACE_MS = 1_000;
const EXPIRE_EVERY_MS = 60_000;
const KEEP_ALIVE_MS = 15_000;
const MIN_SECRET_CHARS = 8;
const SECRET_KEY = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const REGEXP_TEST = RegExp.prototype.test;

// ---- The ledger ----

export const SWARM_SPEND_SCOPES = ["org", "swarm", "squad", "worker"] as const;
export type SwarmSpendScope = (typeof SWARM_SPEND_SCOPES)[number];
/** A refusal names the narrowest scope that is full, so one worker over its own cap does not hold the others back. */
const NARROWEST_FIRST: readonly SwarmSpendScope[] = [...SWARM_SPEND_SCOPES].reverse();

/** The most each scope may spend, in whole micro-USD. A scope that is left out has no cap. */
export type SwarmSpendCaps = { readonly [Scope in SwarmSpendScope]?: number };

export interface SwarmSpendBalance {
  readonly committedMicroUsd: number;
  /** Held by calls that are running. */
  readonly reservedMicroUsd: number;
}
export type SwarmSpendBalances = Readonly<Record<SwarmSpendScope, SwarmSpendBalance>>;

/** The most one attempt can cost, held at all four scopes until it is settled. */
export interface SwarmSpendHold extends SwarmScopePath {
  readonly id: string;
  readonly leaseId: string;
  readonly route: string;
  readonly directBilled: boolean;
  readonly amountMicroUsd: number;
  /** A hold still open then belongs to a hub that is gone. It is charged in full. */
  readonly expiresAt: number;
}

export type SwarmSpendReservation =
  | { readonly granted: true; readonly balances: SwarmSpendBalances }
  | {
      readonly granted: false;
      /** `budget_held`: it fits once running calls settle. `budget_spent`: it does not fit any more. */
      readonly reason: "budget_held" | "budget_spent";
      readonly scope: SwarmSpendScope;
    };

export interface SwarmSpendSettlement {
  readonly hold: SwarmSpendHold;
  readonly chargedMicroUsd: number;
  readonly balances: SwarmSpendBalances;
}

/** The one place spend is counted. Each method takes effect at all four scopes or at none. */
export interface SwarmSpendLedger {
  balances(path: SwarmScopePath): Promise<SwarmSpendBalances>;
  reserve(hold: SwarmSpendHold, caps: SwarmSpendCaps): Promise<SwarmSpendReservation>;
  /** Replaces the hold with its charge. Undefined when it was settled before: a hold is charged once. */
  settle(holdId: string, chargedMicroUsd: number): Promise<SwarmSpendSettlement | undefined>;
  /** Charges every hold that ended before `now` in full. */
  expire(now: number): Promise<readonly SwarmSpendSettlement[]>;
}

const LEDGER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS omega_swarm_spend (
     scope_key TEXT PRIMARY KEY, committed INTEGER NOT NULL, reserved INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS omega_swarm_spend_holds (
     id TEXT PRIMARY KEY, org_id TEXT NOT NULL, swarm_id TEXT NOT NULL, squad_id TEXT NOT NULL,
     worker_id TEXT NOT NULL, lease_id TEXT NOT NULL, route TEXT NOT NULL, direct_billed INTEGER NOT NULL,
     amount INTEGER NOT NULL, expires_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS omega_swarm_spend_holds_by_end ON omega_swarm_spend_holds (expires_at)`,
];

/** Worker and squad ids are unique within their swarm only, so each key names the whole path above it. */
function scopeKey(scope: SwarmSpendScope, path: SwarmScopePath): string;
function scopeKey(scope: SwarmSpendScope, path: Partial<SwarmScopePath>): string | undefined;
function scopeKey(scope: SwarmSpendScope, path: Partial<SwarmScopePath>): string | undefined {
  const [orgId, swarmId, squadId, workerId] = (
    ["orgId", "swarmId", "squadId", "workerId"] as const
  ).map((id) => (Object.hasOwn(path, id) ? path[id] : undefined));
  const ids = {
    org: [orgId],
    swarm: [orgId, swarmId],
    squad: [orgId, swarmId, squadId],
    worker: [orgId, swarmId, workerId],
  }[scope];
  return ids.includes(undefined)
    ? undefined
    : [scope, ...ids].map((id) => JSON.stringify(id)).join(",");
}

function assertMicroUsd(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${field} must be a whole, non-negative number of micro-USD.`);
}

function byScope<T>(of: (scope: SwarmSpendScope) => T): Record<SwarmSpendScope, T> {
  return {
    org: of("org"),
    swarm: of("swarm"),
    squad: of("squad"),
    worker: of("worker"),
  };
}

function holdOf(row: Record<string, unknown>): SwarmSpendHold {
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    swarmId: String(row.swarm_id),
    squadId: String(row.squad_id),
    workerId: String(row.worker_id),
    leaseId: String(row.lease_id),
    route: String(row.route),
    directBilled: Number(row.direct_billed) === 1,
    amountMicroUsd: Number(row.amount),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Keeps the ledger in the hub's own database file, for every hub process on that file. The caller closes it.
 *
 * Writes are not synced one by one, so that a call never waits for the disk. A crash of the hub loses nothing; a power
 * cut can lose the last charges. A database that replicates its writes is refused, as for worker identities.
 */
export function createSqliteSwarmSpendLedger(database: SwarmDatabase): SwarmSpendLedger {
  if (Object.getPrototypeOf(database) !== SwarmDatabase.prototype)
    throw new TypeError("Hubs on a shared store need a spend ledger on that store.");
  for (const statement of LEDGER_SCHEMA) database.all(statement);

  const read = (path: SwarmScopePath): SwarmSpendBalances =>
    byScope((scope) => {
      const row = database.get(
        "SELECT committed, reserved FROM omega_swarm_spend WHERE scope_key = ?",
        scopeKey(scope, path),
      );
      return {
        committedMicroUsd: Number(row?.committed ?? 0),
        reservedMicroUsd: Number(row?.reserved ?? 0),
      };
    });
  const add = (path: SwarmScopePath, committed: number, reserved: number): void => {
    for (const scope of SWARM_SPEND_SCOPES)
      database.run(
        `INSERT INTO omega_swarm_spend (scope_key, committed, reserved) VALUES (?, ?, ?)
         ON CONFLICT (scope_key)
         DO UPDATE SET committed = committed + excluded.committed, reserved = reserved + excluded.reserved`,
        scopeKey(scope, path),
        committed,
        reserved,
      );
  };
  const charge = (row: Record<string, unknown>, chargedMicroUsd?: number): SwarmSpendSettlement => {
    const hold = holdOf(row);
    const charged = chargedMicroUsd ?? hold.amountMicroUsd;
    add(hold, charged, -hold.amountMicroUsd);
    return { hold, chargedMicroUsd: charged, balances: read(hold) };
  };

  return {
    balances: async (path) => read(path),
    async reserve(hold, caps) {
      assertMicroUsd(hold.amountMicroUsd, "A hold");
      return database.transaction((): SwarmSpendReservation => {
        const balances = read(hold);
        const without = (held: "reservedMicroUsd" | undefined) =>
          NARROWEST_FIRST.find((scope) => {
            const cap = caps[scope];
            const { committedMicroUsd } = balances[scope];
            const used = committedMicroUsd + (held === undefined ? 0 : balances[scope][held]);
            return cap !== undefined && used + hold.amountMicroUsd > cap;
          });
        const spent = without(undefined);
        if (spent !== undefined) return { granted: false, reason: "budget_spent", scope: spent };
        const held = without("reservedMicroUsd");
        if (held !== undefined) return { granted: false, reason: "budget_held", scope: held };
        database.run(
          `INSERT INTO omega_swarm_spend_holds
             (id, org_id, swarm_id, squad_id, worker_id, lease_id, route, direct_billed, amount, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          hold.id,
          hold.orgId,
          hold.swarmId,
          hold.squadId,
          hold.workerId,
          hold.leaseId,
          hold.route,
          hold.directBilled ? 1 : 0,
          hold.amountMicroUsd,
          hold.expiresAt,
        );
        add(hold, 0, hold.amountMicroUsd);
        return { granted: true, balances: read(hold) };
      });
    },
    async settle(holdId, chargedMicroUsd) {
      assertMicroUsd(chargedMicroUsd, "A charge");
      return database.transaction(() => {
        const [row] = database.all(
          "DELETE FROM omega_swarm_spend_holds WHERE id = ? RETURNING *",
          holdId,
        );
        return row === undefined ? undefined : charge(row, chargedMicroUsd);
      });
    },
    expire: async (now) =>
      database.transaction(() =>
        database
          .all("DELETE FROM omega_swarm_spend_holds WHERE expires_at <= ? RETURNING *", now)
          .map((row) => charge(row)),
      ),
  };
}

/** For one process: what was spent is forgotten with it. */
export function createMemorySwarmSpendLedger(): SwarmSpendLedger {
  return createSqliteSwarmSpendLedger(new SwarmDatabase());
}

/** Whole micro-USD, rounded up. The noise of the multiplication does not count as a part of one. */
function microUsdOf(usd: number): number {
  return Math.ceil(Number((usd * MICRO_USD).toFixed(6)));
}

// ---- What the relay tells the hub ----

/** Why a call was not started, and when to ask again. */
export interface SwarmBackpressure {
  readonly status: 429 | 503;
  readonly reason: "concurrency" | "rate" | "provider_limit" | "budget_held" | "budget_spent";
  /** False when waiting alone does not help: the cap is spent. */
  readonly retryable: boolean;
  readonly retryAfterMs: number;
  /** The scope that is full, for a budget and for one worker's calls. */
  readonly scope?: SwarmSpendScope;
  readonly route: string;
}

interface SwarmSpendPlace extends SwarmScopePath {
  readonly leaseId: string;
  readonly route: string;
  readonly at: number;
}

export interface SwarmSpendSettledEvent extends SwarmSpendPlace {
  readonly kind: "settled";
  readonly reservationId: string;
  readonly reservedMicroUsd: number;
  readonly chargedMicroUsd: number;
  readonly outcome: OmegaSpendAttemptSettlement["outcome"] | "expired";
  /** The provider reported no complete usage: the charge is the most the attempt can have cost. */
  readonly estimated: boolean;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** This worker also holds the provider's key itself, so the ledger does not see all it spends. */
  readonly directBilled: boolean;
  readonly balances: SwarmSpendBalances;
}

/** One change of a member's spend, as it happens. The `settled` charges of a worker add up to its ledger balance. */
export type SwarmSpendEvent =
  | (SwarmSpendPlace & {
      readonly kind: "reserved";
      readonly reservationId: string;
      readonly reservedMicroUsd: number;
      readonly directBilled: boolean;
      readonly balances: SwarmSpendBalances;
    })
  | SwarmSpendSettledEvent
  | (SwarmSpendPlace & { readonly kind: "refused"; readonly backpressure: SwarmBackpressure });

/** A call that cost more than was held for it: the provider passed the limit it was given. */
export interface SwarmSpendOverrun {
  readonly event: SwarmSpendSettledEvent;
  readonly overByMicroUsd: number;
  /** The scopes that are now above their cap. */
  readonly overCap: readonly SwarmSpendScope[];
}

/** The spend fields of an `agent.task.progress` event for the society board. Undefined when nothing was charged. */
export function swarmSpendBoardMetadata(event: SwarmSpendEvent): JsonObject | undefined {
  if (event.kind !== "settled" || event.outcome === "not_dispatched") return undefined;
  return {
    tokensDelta: event.inputTokens + event.outputTokens,
    usdDelta: event.chargedMicroUsd / MICRO_USD,
    ...(event.directBilled ? { billing: "direct-billed" } : {}),
  };
}

export class SwarmModelRelayError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly backpressure?: SwarmBackpressure,
  ) {
    super(message);
    this.name = "SwarmModelRelayError";
  }
}

const invalid = (message: string): SwarmModelRelayError =>
  new SwarmModelRelayError("invalid_request", 400, message);

const BACKPRESSURE_TEXT: Readonly<Record<SwarmBackpressure["reason"], string>> = {
  concurrency: "Too many model calls are running.",
  rate: "Model calls arrive faster than this route allows.",
  provider_limit: "The model provider is limiting calls.",
  budget_held: "The budget is held by calls that are still running.",
  budget_spent: "The budget is spent.",
};

// ---- What a worker may send ----

interface SwarmModelCall {
  readonly route: string;
  readonly leaseId: string;
  readonly fence: number;
  readonly request: Omit<ModelRequest, "agent">;
}

/**
 * The request fields a worker decides. Everything else is the hub's: a stored response or file of the hub's provider
 * account, attribution, a dearer speed tier, and the hooks and metadata of the hub's own runtime.
 */
const REQUEST_FIELDS = [
  "toolChoice",
  "parallelToolCalls",
  "truncation",
  "logprobs",
  "topLogprobs",
  "topP",
  "seed",
  "stop",
  "frequencyPenalty",
  "presencePenalty",
  "temperature",
  "maxOutputTokens",
  "outputByteLimit",
  "reasoningEffort",
  "thinkingBudget",
  "responseFormat",
  "promptCache",
] as const satisfies readonly (keyof ModelRequest)[];
const ROLES: ReadonlySet<unknown> = new Set(["system", "user", "assistant", "tool", "developer"]);
/** Files at this host are read with the hub's key. */
const PROVIDER_FILE_HOST = "generativelanguage.googleapis.com";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function pick<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  const held = keys.filter((key) => Object.hasOwn(value, key) && value[key] !== undefined);
  return Object.fromEntries(held.map((key) => [key, value[key]])) as Pick<T, K>;
}

/** The provider opens some URLs with the hub's own account (`s3://`, `gs://`, its file store): only public ones pass. */
function assertPublicUrl(url: unknown): void {
  let parsed: URL | undefined;
  try {
    parsed = new URL(String(url));
  } catch {
    throw invalid("A content part has an invalid url.");
  }
  if (
    parsed.protocol !== "data:" &&
    (parsed.protocol !== "https:" || parsed.hostname.replace(/\.$/u, "") === PROVIDER_FILE_HOST)
  )
    throw invalid("A content part's url must be public https or a data: URL.");
}

function messageOf(value: unknown): Message {
  if (!isObject(value) || !ROLES.has(value.role)) throw invalid("Every message needs a role.");
  const { content } = value;
  if (typeof content !== "string" && !(Array.isArray(content) && content.every(isObject)))
    throw invalid("A message's content is text or a list of parts.");
  if (value.toolCalls !== undefined && !Array.isArray(value.toolCalls))
    throw invalid("A message's toolCalls must be a list.");
  const parts =
    typeof content === "string"
      ? content
      : content.map(({ metadata: _dropped, ...part }) => {
          if (Object.hasOwn(part, "url") && part.url !== undefined) assertPublicUrl(part.url);
          return part as unknown as ContentPart;
        });
  const message = value as unknown as Message;
  return { ...pick(message, ["role", "name", "toolCalls", "toolCallId"]), content: parts };
}

function toolOf(value: unknown): ModelToolSchema {
  if (!isObject(value) || typeof value.name !== "string" || !isObject(value.inputSchema))
    throw invalid("Every tool needs a name and an inputSchema.");
  const tool = value as unknown as ModelToolSchema;
  const { description } = value;
  return {
    ...pick(tool, ["name", "inputSchema", "format"]),
    description: typeof description === "string" ? description : "",
  };
}

function callOf(body: Buffer): SwarmModelCall {
  let sent: unknown;
  try {
    sent = JSON.parse(body.toString("utf8"));
  } catch {
    throw invalid("Request body is not valid JSON.");
  }
  if (!isObject(sent) || !isObject(sent.request)) throw invalid("A model call needs a request.");
  const { route, leaseId, fence, request } = sent;
  if (typeof route !== "string" || typeof leaseId !== "string" || !Number.isSafeInteger(fence))
    throw invalid("A model call needs a route, a leaseId and a fence.");
  const { messages, tools = [], modalities = ["text"] } = request;
  if (!Array.isArray(messages) || messages.length === 0 || !Array.isArray(tools))
    throw invalid("A model request needs messages, and its tools must be a list.");
  if (!Array.isArray(modalities)) throw invalid("modalities must be a list.");
  const { maxOutputTokens = 1 } = request;
  if (!Number.isSafeInteger(maxOutputTokens) || (maxOutputTokens as number) < 1)
    throw invalid("maxOutputTokens must be a positive whole number.");
  if (findProviderFileReference(request) !== undefined)
    throw invalid("A model request must not name a file of the provider's account.");
  return {
    route,
    leaseId,
    fence: fence as number,
    request: {
      ...pick(request as unknown as ModelRequest, REQUEST_FIELDS),
      messages: messages.map(messageOf),
      tools: tools.map(toolOf),
      modalities,
    },
  };
}

// ---- What a worker gets back ----

/** The part of core's stream events a worker receives, so its own `ModelProvider` can yield them as they are. */
export type SwarmModelEvent = Pick<
  ModelStreamEvent,
  "kind" | "content" | "toolCall" | "toolCallDelta" | "handoff" | "response"
>;

const RESPONSE_FIELDS = [
  "content",
  "toolCalls",
  "handoff",
  "usage",
  "reasoning",
  "citations",
  "logprobs",
  "decline",
  "truncation",
] as const satisfies readonly (keyof ModelResponse)[];
const TOOL_CALL_FIELDS = ["id", "name", "arguments", "argumentsError", "providerMetadata"] as const;

/** Only the named fields go on. A provider's raw chunks, metadata, evidence and error texts stay on the hub. */
function workerEvent(event: ModelStreamEvent): SwarmModelEvent | undefined {
  const { kind, content, toolCall, toolCallDelta, handoff, response } = event;
  switch (kind) {
    case "model.stream.delta":
    case "model.stream.reasoning":
      return content === undefined ? undefined : { kind, content };
    case "model.stream.tool_call_delta":
      return toolCallDelta === undefined
        ? undefined
        : { kind, toolCallDelta: pick(toolCallDelta, ["index", "id", "name", "argumentsDelta"]) };
    case "model.stream.tool_call":
      return toolCall === undefined
        ? undefined
        : { kind, toolCall: pick(toolCall, TOOL_CALL_FIELDS) };
    case "model.stream.handoff":
      return handoff === undefined ? undefined : { kind, handoff };
    case "model.stream.truncated":
    case "model.stream.retracted":
      return { kind };
    case "model.stream.completed":
      if (response === undefined) return undefined;
      return {
        kind,
        response: {
          ...pick(response, RESPONSE_FIELDS),
          ...(response.toolCalls === undefined
            ? {}
            : { toolCalls: response.toolCalls.map((call) => pick(call, TOOL_CALL_FIELDS)) }),
        },
      };
    default:
      return undefined;
  }
}

/**
 * Masks the hub's credentials in everything a worker receives. Streamed text that ends like the start of a credential is
 * held back until more of it arrives, so a credential cut into two chunks does not pass either.
 */
class CredentialMask {
  private readonly spellings: readonly string[];
  private readonly firstChars: ReadonlySet<string>;
  private readonly longest: number;
  /** Held text by the stream it belongs to, with the event that carries it on. */
  private readonly held = new Map<
    string,
    { readonly text: string; readonly event: (text: string) => SwarmModelEvent }
  >();

  constructor(secrets: readonly string[]) {
    if (secrets.some((secret) => secret.length < MIN_SECRET_CHARS))
      throw new RangeError("A provider credential is too short to be masked.");
    this.spellings = secretValueSpellings(secrets);
    this.firstChars = new Set(this.spellings.map((spelling) => spelling.charAt(0)));
    this.longest = Math.max(0, ...this.spellings.map((spelling) => spelling.length));
  }

  text(value: string): string {
    return maskKnownSecretSpellings(value, this.spellings);
  }

  /** The events to pass on for one event of the provider. */
  events(event: SwarmModelEvent): SwarmModelEvent[] {
    const { kind, content, toolCallDelta } = event;
    if (toolCallDelta !== undefined)
      return this.streamed(
        `${kind} ${toolCallDelta.index}`,
        toolCallDelta.argumentsDelta,
        (text) => ({ kind, toolCallDelta: { ...toolCallDelta, argumentsDelta: text } }),
      );
    if (typeof content === "string")
      return this.streamed(kind, content, (text) => ({ kind, content: text }));
    if (kind === "model.stream.retracted") this.held.clear();
    const before = kind === "model.stream.completed" ? this.flush() : [];
    return [...before, this.checked(event)];
  }

  private flush(): SwarmModelEvent[] {
    const rest = [...this.held.values()].map(({ text, event }) => this.checked(event(text)));
    this.held.clear();
    return rest;
  }

  private streamed(
    stream: string,
    added: string,
    event: (text: string) => SwarmModelEvent,
  ): SwarmModelEvent[] {
    const text = this.text((this.held.get(stream)?.text ?? "") + added);
    const cut = text.length - this.openEnd(text);
    if (cut === text.length) this.held.delete(stream);
    else this.held.set(stream, { text: text.slice(cut), event });
    return cut === 0 ? [] : [this.checked(event(text.slice(0, cut)))];
  }

  /** How many characters at the end of `text` can be the start of a credential. */
  private openEnd(text: string): number {
    for (let length = Math.min(this.longest - 1, text.length); length > 0; length -= 1) {
      if (!this.firstChars.has(text.charAt(text.length - length))) continue;
      const end = text.slice(-length);
      if (this.spellings.some((spelling) => spelling.length > length && spelling.startsWith(end)))
        return length;
    }
    return 0;
  }

  /** Core's JSON mask leaves object keys as they are, and a model names the keys of a tool call. Such an event is refused. */
  private checked(event: SwarmModelEvent): SwarmModelEvent {
    const plain = JSON.parse(JSON.stringify(event)) as JsonValue;
    const masked = maskKnownSecretSpellingsInJson(plain, this.spellings);
    const text = JSON.stringify(masked);
    if (this.text(text) !== text) throw new Error("A credential was withheld from a worker.");
    return masked as unknown as SwarmModelEvent;
  }
}

// ---- The relay ----

/**
 * What the relay needs of the swarm secret broker, whose `SwarmSecretCheck` has this shape. No answer holds a value.
 */
export interface SwarmRelaySecretCheck {
  checkSecret(
    access: {
      readonly swarmId: string;
      readonly workerId: string;
      readonly enrollmentId: string;
      readonly leaseId: string;
      readonly fence: number;
    },
    key: string,
  ): Promise<
    | { readonly allowed: true; readonly scopeKind: "worker" | "role" }
    | { readonly allowed: false; readonly reason: string }
  >;
}

/** One model a worker can name. */
export interface SwarmModelRoute {
  /** Built on the hub, with the hub's key. */
  readonly provider: ModelProvider;
  /** The variable that would hold this provider's key in a sandbox. A worker with a grant for it is direct-billed. */
  readonly secretKey: string;
  /** Prices by provider id, in place of the built-in list. */
  readonly priceTable?: Readonly<Record<string, OmegaModelPrice>>;
  readonly maxInFlight?: number;
  /** The most output one call may ask for. By default the model's own limit, or 64,000 tokens. */
  readonly maxOutputTokens?: number;
  /** Calls per second on average, and how many may start at once. */
  readonly rate?: { readonly perSecond: number; readonly burst: number };
}

export interface SwarmModelRelayOptions {
  readonly routes: Readonly<Record<string, SwarmModelRoute>>;
  readonly ledger: SwarmSpendLedger;
  readonly identity: Pick<SwarmIdentityService, "assertCurrent">;
  readonly secrets: SwarmRelaySecretCheck;
  /** The `enrollmentId` the broker's authority keeps for a worker. By default its session id. */
  readonly enrollmentIdOf?: (identity: SwarmWorkerIdentity) => string;
  /** Every credential the routes' providers hold, read anew for each call. They are masked in all that leaves the relay. */
  readonly providerSecrets: () => readonly string[];
  /** Read anew for each call, so a raised cap counts at once. */
  readonly capsOf: (path: SwarmScopePath) => SwarmSpendCaps | Promise<SwarmSpendCaps>;
  readonly onSpend?: (event: SwarmSpendEvent) => void;
  /** For the tripwire that pauses a worker whose spend outran its reservation. */
  readonly onOverrun?: (overrun: SwarmSpendOverrun) => void;
  /** For the operator: what a worker is not told. Credentials are masked. */
  readonly log?: (line: string) => void;
  readonly maxInFlightPerWorker?: number;
  readonly maxCallMs?: number;
  /** How often a running call checks that its worker may go on. */
  readonly recheckMs?: number;
  readonly now?: () => number;
}

/** Where queued work would spend. What is not known yet, such as the worker, is left out. */
export interface SwarmRelayPlace extends Partial<SwarmScopePath> {
  readonly route?: string;
}

/** Calls the model for workers, so provider keys stay on the hub and each call is held against its budgets. */
export interface SwarmModelRelay {
  /**
   * One model call of a verified worker. It throws before the first event when the call is refused. Leaving the loop or
   * aborting `signal` ends the provider's call and settles its spend.
   */
  call(request: SwarmVerifiedRequest, signal?: AbortSignal): AsyncGenerator<SwarmModelEvent, void>;
  /** Whether work at this place would be refused now. It reads what the relay remembers and never waits. */
  pressureOf(place: SwarmRelayPlace): WorkPressureSignal;
  /** The queue's `pressureOf`. An item `placeOf` does not know is not held back. */
  queuePressure(
    placeOf: (item: Parameters<WorkPressurePort>[0]) => SwarmRelayPlace | undefined,
  ): WorkPressurePort;
  /** Ends every running call and waits until its spend is settled. Close the ledger's database after it. */
  close(): Promise<void>;
}

type Pressure = Omit<SwarmBackpressure, "route">;
const busy = (scope?: SwarmSpendScope): Pressure => ({
  status: 503,
  reason: "concurrency",
  retryable: true,
  retryAfterMs: RETRY_MS,
  ...(scope === undefined ? {} : { scope }),
});
const overBudget = (reason: "budget_held" | "budget_spent", scope: SwarmSpendScope): Pressure => ({
  status: 429,
  reason,
  retryable: reason === "budget_held",
  retryAfterMs: reason === "budget_held" ? RETRY_MS : SPENT_RETRY_MS,
  scope,
});

/** What one route has room for: calls at once, calls per second, and a pause the provider asked for. */
class RouteGate {
  private inFlight = 0;
  private tokens: number;
  private filledAt: number;
  private pausedUntil = 0;
  private readonly maxInFlight: number;

  constructor(
    readonly route: SwarmModelRoute,
    private readonly now: () => number,
  ) {
    const { rate } = route;
    this.maxInFlight = route.maxInFlight ?? DEFAULT_ROUTE_CALLS;
    if (!Number.isSafeInteger(this.maxInFlight) || this.maxInFlight < 1)
      throw new RangeError("maxInFlight must be a positive whole number.");
    if (rate !== undefined && !(rate.perSecond > 0 && rate.burst >= 1))
      throw new RangeError("A rate needs a positive perSecond and a burst of 1 or more.");
    this.tokens = rate?.burst ?? 0;
    this.filledAt = now();
  }

  pressure(): Pressure | undefined {
    const at = this.now();
    if (this.pausedUntil > at)
      return {
        status: 503,
        reason: "provider_limit",
        retryable: true,
        retryAfterMs: this.pausedUntil - at,
      };
    if (this.inFlight >= this.maxInFlight) return busy();
    const { rate } = this.route;
    if (rate === undefined) return undefined;
    const added = (Math.max(0, at - this.filledAt) * rate.perSecond) / 1_000;
    this.tokens = Math.min(rate.burst, this.tokens + added);
    this.filledAt = at;
    // Many small additions leave a little noise, which must not cost a caller another millisecond.
    const missing = 1 - this.tokens - 1e-9;
    if (missing <= 0) return undefined;
    const retryAfterMs = Math.ceil((missing * 1_000) / rate.perSecond);
    return { status: 429, reason: "rate", retryable: true, retryAfterMs };
  }

  enter(): void {
    this.inFlight += 1;
    this.tokens -= 1;
  }

  /** `unused`: nothing was sent to the provider, so the call does not count against the rate. */
  leave(unused: boolean): void {
    this.inFlight -= 1;
    if (unused) this.tokens += 1;
  }

  pause(ms: number): number {
    const wait = Math.min(Math.max(1, Math.ceil(ms)), MAX_PROVIDER_PAUSE_MS);
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + wait);
    return wait;
  }
}

/** A route that every call would be refused on is refused when the hub starts. */
function assertUsable(name: string, { provider, priceTable, secretKey }: SwarmModelRoute): void {
  if (!Reflect.apply(REGEXP_TEST, SECRET_KEY, [secretKey]))
    throw new TypeError(`Model route ${name} needs the name of its provider's key variable.`);
  if (spendBudgetLedgerForProvider(provider) !== undefined)
    throw new TypeError(`Model route ${name} already has a spend budget of its own.`);
  // A provider made of others is checked at each of them, when it calls it.
  if (provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP] !== undefined) return;
  if (provider.honorsMaxOutputTokens !== true || provider.hardBudget === undefined)
    throw new TypeError(`Model route ${name} cannot bound what a call costs.`);
  const price = priceTable === undefined ? knownModelPrice(provider.id) : priceTable[provider.id];
  if (provider.billing !== "free" && price === undefined)
    throw new TypeError(`Model route ${name} has no price for ${provider.id}.`);
}

/** Why the broker's answer means that this worker may not call at all. `not_granted` is the normal answer. */
function standingRefusal(reason: string): SwarmModelRelayError | undefined {
  switch (reason) {
    case "not_enrolled":
    case "worker_revoked":
    case "epoch_changed":
      return new SwarmModelRelayError("worker_revoked", 401, "This worker may not call models.");
    case "lease_not_held":
    case "lease_lost":
    case "lease_expired":
      return new SwarmModelRelayError("lease_not_held", 409, "The worker does not hold the lease.");
    case "invalid_request":
      return invalid("The lease could not be checked as it was sent.");
    case "authority_unavailable":
      return new SwarmModelRelayError(
        "authority_unavailable",
        503,
        "The lease could not be checked.",
      );
    default:
      return undefined;
  }
}

function httpErrorOf(error: unknown): ModelProviderHttpError | undefined {
  let current = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    if (current instanceof ModelProviderHttpError) return current;
    current = current.cause;
  }
  return undefined;
}

function wait(ms: number): { readonly over: Promise<void>; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  const over = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { over, cancel: () => clearTimeout(timer) };
}

interface OpenHold {
  readonly hold: SwarmSpendHold;
  readonly estimate: OmegaSpendReservation["estimate"];
  readonly settled: Promise<void>;
  readonly close: () => void;
}

export function createSwarmModelRelay(options: SwarmModelRelayOptions): SwarmModelRelay {
  const { ledger } = options;
  const now = options.now ?? Date.now;
  const maxCallMs = options.maxCallMs ?? DEFAULT_CALL_MS;
  const maxPerWorker = options.maxInFlightPerWorker ?? DEFAULT_WORKER_CALLS;
  const gates = new Map<string, RouteGate>();
  for (const [name, route] of Object.entries(options.routes)) {
    assertUsable(name, route);
    gates.set(name, new RouteGate(route, now));
  }
  const callsByWorker = new Map<string, number>();
  /** Scopes whose budget refused a call, until it is worth asking again. */
  const fullScopes = new Map<string, { readonly pressure: Pressure; readonly until: number }>();
  const running = new Set<{
    readonly end: (reason: Error) => void;
    readonly done: Promise<void>;
  }>();
  let expiredAt = Number.NEGATIVE_INFINITY;
  let closed = false;

  const maskNow = (): CredentialMask =>
    new CredentialMask([...new Set([...options.providerSecrets(), ...knownSecretValuesNow()])]);
  const report = (what: string, error: unknown): void => {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    try {
      options.log?.(maskNow().text(`swarm model relay: ${what}: ${detail}`));
    } catch {
      // A line that cannot be masked, or a log that fails, must not end a call.
    }
  };
  /** What listens to spend never changes a call. */
  const notify = <T>(listener: ((value: T) => void) | undefined, value: T): void => {
    try {
      listener?.(value);
    } catch (error) {
      report("a spend listener failed", error);
    }
  };

  const remember = (path: SwarmScopePath, pressure: Pressure): void => {
    const scope = Object.hasOwn(pressure, "scope") ? pressure.scope : undefined;
    if (scope === undefined) return;
    const at = now();
    if (fullScopes.size > 10_000)
      for (const [key, { until }] of fullScopes) if (until <= at) fullScopes.delete(key);
    const until = at + pressure.retryAfterMs;
    fullScopes.set(scopeKey(scope, path), { pressure, until });
  };
  /**
   * A scope counts as spent for the queue when less than a hundredth of its cap is left. A refused call alone does not say
   * so: it may only have asked for too much.
   */
  const rememberSpent = (
    path: SwarmScopePath,
    caps: SwarmSpendCaps,
    balances: SwarmSpendBalances,
  ): void => {
    for (const scope of SWARM_SPEND_SCOPES) {
      const cap = caps[scope];
      if (cap !== undefined && balances[scope].committedMicroUsd >= cap * 0.99)
        remember(path, overBudget("budget_spent", scope));
    }
  };
  const settledEvent = (
    { hold, chargedMicroUsd, balances }: SwarmSpendSettlement,
    details: Pick<SwarmSpendSettledEvent, "outcome" | "estimated" | "inputTokens" | "outputTokens">,
  ): SwarmSpendSettledEvent => {
    const { orgId, swarmId, squadId, workerId, leaseId, route, directBilled } = hold;
    for (const scope of SWARM_SPEND_SCOPES) {
      const key = scopeKey(scope, hold);
      if (fullScopes.get(key)?.pressure.reason === "budget_held") fullScopes.delete(key);
    }
    return {
      kind: "settled",
      orgId,
      swarmId,
      squadId,
      workerId,
      leaseId,
      route,
      at: now(),
      reservationId: hold.id,
      reservedMicroUsd: hold.amountMicroUsd,
      chargedMicroUsd,
      directBilled,
      balances,
      ...details,
    };
  };
  const chargeExpired = async (): Promise<void> => {
    const at = now();
    if (at - expiredAt < EXPIRE_EVERY_MS) return;
    expiredAt = at;
    for (const settlement of await ledger.expire(at))
      notify(
        options.onSpend,
        settledEvent(settlement, {
          outcome: "expired",
          estimated: true,
          inputTokens: 0,
          outputTokens: 0,
        }),
      );
  };

  /** Whether the worker may call now, and whether it also holds the provider's key itself. */
  const directBilledNow = async (
    identity: SwarmWorkerIdentity,
    { leaseId, fence }: SwarmModelCall,
    { secretKey }: SwarmModelRoute,
  ): Promise<boolean> => {
    await options.identity.assertCurrent(identity);
    const { swarmId, workerId } = identity;
    const enrollmentId = options.enrollmentIdOf?.(identity) ?? identity.sessionId;
    const decision = await options.secrets.checkSecret(
      { swarmId, workerId, enrollmentId, leaseId, fence },
      secretKey,
    );
    if (decision.allowed) return decision.scopeKind === "worker";
    const refusal = standingRefusal(decision.reason);
    if (refusal !== undefined) throw refusal;
    return false;
  };

  async function* call(
    { identity, body }: SwarmVerifiedRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<SwarmModelEvent, void> {
    const modelCall = callOf(body);
    const gate = gates.get(modelCall.route);
    if (gate === undefined)
      throw new SwarmModelRelayError("unknown_route", 404, "This hub has no such model route.");
    const { route } = gate;
    const { orgId, swarmId, squadId, workerId } = identity;
    const path = { orgId, swarmId, squadId, workerId };
    const place = { ...path, leaseId: modelCall.leaseId, route: modelCall.route };
    const refuse = (pressure: Pressure): SwarmModelRelayError => {
      const backpressure = { ...pressure, route: modelCall.route };
      if (pressure.reason === "budget_held") remember(path, pressure);
      notify(options.onSpend, { kind: "refused", ...place, at: now(), backpressure });
      const { status, reason } = pressure;
      return new SwarmModelRelayError(reason, status, BACKPRESSURE_TEXT[reason], backpressure);
    };

    const directBilled = await directBilledNow(identity, modelCall, route);
    const mask = maskNow();
    await chargeExpired();
    const caps = pick(await options.capsOf(path), SWARM_SPEND_SCOPES);
    for (const scope of SWARM_SPEND_SCOPES) assertMicroUsd(caps[scope] ?? 0, `The ${scope} cap`);
    const balances = await ledger.balances(path);
    rememberSpent(path, caps, balances);
    const left = (scope: SwarmSpendScope): number =>
      (caps[scope] ?? NO_CAP_MICRO_USD) - balances[scope].committedMicroUsd;
    const tightest = NARROWEST_FIRST.reduce((least, scope) =>
      left(scope) < left(least) ? scope : least,
    );
    if (left(tightest) <= 0) throw refuse(overBudget("budget_spent", tightest));

    // No await from here until the call has its place.
    if (closed || signal?.aborted === true)
      throw new SwarmModelRelayError("call_ended", 503, "The call ended before it started.");
    const workerKey = scopeKey("worker", path);
    const ofWorker = callsByWorker.get(workerKey) ?? 0;
    const full = ofWorker >= maxPerWorker ? busy("worker") : gate.pressure();
    if (full !== undefined) throw refuse(full);

    const abort = new AbortController();
    const end = (reason: Error): void => abort.abort(reason);
    const holds = new Map<string, OpenHold>();
    let sent = false;
    /** Core refused an attempt after it was charged: it cost more than it was allowed. */
    let overran = false;
    /** The answer to the worker once it is decided, whatever error the provider's wrappers make of it. */
    let failure: Error | undefined;

    const settle = async (
      open: OpenHold,
      chargedMicroUsd: number,
      details: Parameters<typeof settledEvent>[1],
    ): Promise<void> => {
      const settlement = await ledger.settle(open.hold.id, chargedMicroUsd);
      open.close();
      if (settlement === undefined) return;
      const event = settledEvent(settlement, details);
      const overCap = SWARM_SPEND_SCOPES.filter(
        (scope) => settlement.balances[scope].committedMicroUsd > (caps[scope] ?? Infinity),
      );
      rememberSpent(path, caps, settlement.balances);
      notify(options.onSpend, event);
      const overByMicroUsd = chargedMicroUsd - open.hold.amountMicroUsd;
      if (overByMicroUsd > 0) notify(options.onOverrun, { event, overByMicroUsd, overCap });
    };

    const budget = createSpendBudgetLedger({
      // Sized by what is not spent yet: a call never asks for more than could ever fit its scopes.
      policy: {
        maxRunUsd: left(tightest) / MICRO_USD,
        ...(route.priceTable === undefined ? {} : { priceTable: route.priceTable }),
      },
      onReserve: async (reservation) => {
        abort.signal.throwIfAborted();
        const hold: SwarmSpendHold = {
          ...place,
          id: randomUUID(),
          directBilled,
          amountMicroUsd: microUsdOf(reservation.reservedSpend.usd),
          expiresAt: now() + maxCallMs + EXPIRE_EVERY_MS,
        };
        const answer = await ledger.reserve(hold, caps);
        if (!answer.granted) {
          failure = refuse(overBudget(answer.reason, answer.scope));
          throw failure;
        }
        let close!: () => void;
        const settled = new Promise<void>((resolve) => {
          close = () => {
            holds.delete(reservation.id);
            resolve();
          };
        });
        // A provider made of others may have gone on to a cheaper one after a refusal.
        failure = undefined;
        holds.set(reservation.id, { hold, estimate: reservation.estimate, settled, close });
        sent = true;
        notify(options.onSpend, {
          kind: "reserved",
          ...place,
          at: now(),
          reservationId: hold.id,
          reservedMicroUsd: hold.amountMicroUsd,
          directBilled,
          balances: answer.balances,
        });
      },
      onSettle: async ({ reservation, outcome, chargedSpend, chargedUsage, conservative }) => {
        const open = holds.get(reservation.id);
        if (open === undefined) return;
        // The money is spent either way. A worker that was stopped meanwhile is charged, and does not get the answer.
        if (outcome === "completed")
          await directBilledNow(identity, modelCall, route).catch((error: unknown) => {
            failure ??= errorFor(error);
          });
        await settle(open, microUsdOf(chargedSpend.usd), {
          outcome,
          estimated: outcome !== "not_dispatched" && conservative,
          inputTokens: chargedUsage.inputTokens,
          outputTokens: chargedUsage.outputTokens,
        });
      },
    });

    budget.subscribe((event) => {
      if (event.kind === "blocked") overran = event.phase === "settlement";
    });

    /** The error a worker sees. It never holds a text of the provider. */
    const errorFor = (error: unknown): Error => {
      if (error instanceof SwarmModelRelayError || error instanceof SwarmIdentityError)
        return error;
      if (error instanceof OmegaSpendBudgetExceededError) {
        if (overran) {
          report("a call cost more than it was allowed", error);
          return new SwarmModelRelayError(
            "spend_overrun",
            502,
            "The call cost more than it was allowed.",
          );
        }
        if (error.projected > error.limit) return refuse(overBudget("budget_spent", tightest));
        report(`route ${modelCall.route} cannot be budgeted`, error);
        return new SwarmModelRelayError("route_unavailable", 500, "This model route is not ready.");
      }
      const http = httpErrorOf(error);
      if (http !== undefined && [429, 503, 529].includes(http.status))
        return refuse({
          status: 503,
          reason: "provider_limit",
          retryable: true,
          retryAfterMs: gate.pause(http.retryAfterMs ?? RETRY_MS),
        });
      report(`a call on route ${modelCall.route} failed`, error);
      return new SwarmModelRelayError(
        "model_failed",
        502,
        http === undefined
          ? "The model call failed."
          : `The model provider answered HTTP ${http.status}.`,
      );
    };

    const provider = createSpendBudgetedModelProvider(route.provider, budget);
    const { maxOutputTokens } = modelCall.request;
    const mostOutput =
      route.maxOutputTokens ?? route.provider.limits?.outputTokens?.value ?? DEFAULT_OUTPUT_TOKENS;
    const asked: ModelRequest = {
      ...modelCall.request,
      ...(maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: Math.min(maxOutputTokens, mostOutput) }),
      agent: { id: workerId, name: workerId, instructions: "", model: route.provider.id },
      signal: abort.signal,
    };
    const request =
      route.maxOutputTokens === undefined
        ? asked
        : withDefaultModelOutputAllowance(asked, route.maxOutputTokens);
    const events = streamModelResponse(provider, request)[Symbol.asyncIterator]();

    let finished: Promise<void> | undefined;
    /** Gives back what the call holds. It runs when the call is aborted, also while nobody reads its events. */
    const finish = (): Promise<void> => {
      finished ??= (async () => {
        clearTimeout(deadline);
        clearInterval(recheck);
        signal?.removeEventListener("abort", workerLeft);
        const returned = Promise.resolve(events.return?.()).catch(() => undefined);
        const grace = wait(SETTLE_GRACE_MS);
        await Promise.race([
          returned.then(() => Promise.all([...holds.values()].map(({ settled }) => settled))),
          grace.over,
        ]);
        grace.cancel();
        for (const open of [...holds.values()])
          await settle(open, open.hold.amountMicroUsd, {
            outcome: "outcome_unknown",
            estimated: true,
            inputTokens: open.estimate.inputTokens,
            outputTokens: open.estimate.reservedOutputTokens,
          }).catch((error: unknown) => report("a call could not be settled", error));
        gate.leave(!sent);
        const others = (callsByWorker.get(workerKey) ?? 1) - 1;
        if (others > 0) callsByWorker.set(workerKey, others);
        else callsByWorker.delete(workerKey);
        running.delete(entry);
        done();
      })();
      return finished;
    };
    let done!: () => void;
    const entry = { end, done: new Promise<void>((resolve) => (done = resolve)) };
    gate.enter();
    callsByWorker.set(workerKey, ofWorker + 1);
    running.add(entry);
    const workerLeft = (): void =>
      end(new SwarmModelRelayError("call_ended", 499, "The worker ended the call."));
    signal?.addEventListener("abort", workerLeft, { once: true });
    const deadline = setTimeout(
      () => end(new SwarmModelRelayError("call_timeout", 504, "The model call took too long.")),
      maxCallMs,
    );
    let checking = false;
    const recheck = setInterval(() => {
      if (checking) return;
      checking = true;
      directBilledNow(identity, modelCall, route)
        .catch((error: unknown) => {
          const refusedNow =
            (error instanceof SwarmModelRelayError || error instanceof SwarmIdentityError) &&
            error.status < 500;
          // A store that does not answer for a moment ends no call: the check before the settlement decides.
          if (refusedNow) end(error);
          else report("a running call could not be checked", error);
        })
        .finally(() => {
          checking = false;
        });
    }, options.recheckMs ?? DEFAULT_RECHECK_MS);
    abort.signal.addEventListener("abort", () => void finish(), { once: true });

    try {
      for (;;) {
        // Core ends this wait when the call is aborted, also when the provider does not react.
        const next = await events.next();
        abort.signal.throwIfAborted();
        if (failure !== undefined) throw failure;
        if (next.done === true) return;
        const event = workerEvent(next.value);
        if (event !== undefined) yield* mask.events(event);
      }
    } catch (error) {
      throw failure ?? errorFor(abort.signal.aborted ? abort.signal.reason : error);
    } finally {
      end(new SwarmModelRelayError("call_ended", 499, "The call ended."));
      await finish();
    }
  }

  const pressureOf = (place: SwarmRelayPlace): WorkPressureSignal => {
    const at = now();
    const waits = SWARM_SPEND_SCOPES.map((scope) => {
      const key = scopeKey(scope, place);
      return key === undefined ? 0 : (fullScopes.get(key)?.until ?? 0) - at;
    });
    const named = place.route === undefined ? undefined : gates.get(place.route);
    const usable = named === undefined ? [...gates.values()] : [named];
    // Work that names no route waits only while every route is full.
    waits.push(Math.min(...usable.map((gate) => gate.pressure()?.retryAfterMs ?? 0)));
    const retryInMs = Math.max(...waits);
    return retryInMs > 0 && Number.isFinite(retryInMs)
      ? { throttled: true, retryInMs }
      : { throttled: false };
  };

  return {
    call,
    pressureOf,
    queuePressure: (placeOf) => (item) => {
      const place = placeOf(item);
      return place === undefined ? { throttled: false } : pressureOf(place);
    },
    async close() {
      closed = true;
      const open = [...running];
      for (const { end } of open)
        end(new SwarmModelRelayError("hub_closing", 503, "The hub is shutting down."));
      await Promise.all(open.map(({ done }) => done));
    },
  };
}

// ---- The route ----

export interface SwarmModelRelayRoutesOptions {
  readonly relay: Pick<SwarmModelRelay, "call">;
  readonly authenticate: SwarmIdentityRoutes["authenticate"];
  readonly maxBodyBytes?: number;
}

export interface SwarmModelRelayRoutes {
  matches(pathname: string): boolean;
  /**
   * Answers `POST /swarm/v1/model` with server-sent events: one `data` line for each {@link SwarmModelEvent}. A refusal
   * before the first event has its own HTTP status; a later one is an `error` event. A stream without
   * `model.stream.completed` or `error` was cut.
   */
  handle(context: ServeMountContext): Promise<void>;
}

interface ErrorBody extends Record<string, unknown> {
  readonly code: string;
  readonly message: string;
}

function errorAnswer(error: unknown): { readonly status: number; readonly body: ErrorBody } {
  if (error instanceof SwarmModelRelayError)
    return {
      status: error.status,
      body: {
        code: error.code,
        message: error.message,
        ...(error.backpressure === undefined ? {} : { backpressure: error.backpressure }),
      },
    };
  if (error instanceof SwarmIdentityError)
    return { status: error.status, body: { code: error.code, message: error.message } };
  return { status: 500, body: { code: "server_error", message: "The model call failed." } };
}

export function createSwarmModelRelayRoutes(
  options: SwarmModelRelayRoutesOptions,
): SwarmModelRelayRoutes {
  return {
    matches: (pathname) => pathname === SWARM_MODEL_PATH,
    async handle(context) {
      const { req, res } = context;
      const headers = { ...context.cors, "cache-control": "no-store" };
      const gone = new AbortController();
      const onClose = (): void => gone.abort();
      res.once("close", onClose);
      const open = (): void => {
        if (!res.headersSent)
          res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
      };
      const write = async (text: string): Promise<void> => {
        open();
        if (res.write(text) || gone.signal.aborted) return;
        await new Promise<void>((resolve) => {
          const go = (): void => {
            res.off("drain", go);
            res.off("close", go);
            resolve();
          };
          res.once("drain", go);
          res.once("close", go);
        });
      };
      let keepAlive: NodeJS.Timeout | undefined;
      try {
        if (context.method !== "POST")
          throw new SwarmModelRelayError("method_not_allowed", 405, "Use POST.");
        const verified = await options.authenticate(context, {
          maxBytes: options.maxBodyBytes ?? SWARM_MODEL_BODY_BYTES,
        });
        // A model can think for minutes before its first word: the connection must not look idle.
        keepAlive = setInterval(() => {
          if (gone.signal.aborted || res.writableNeedDrain) return;
          open();
          res.write(": keep-alive\n\n");
        }, KEEP_ALIVE_MS);
        for await (const event of options.relay.call(verified, gone.signal))
          await write(`data: ${JSON.stringify(event)}\n\n`);
        open();
        res.end();
      } catch (error) {
        req.resume();
        if (gone.signal.aborted) return;
        const { status, body } = errorAnswer(error);
        if (res.headersSent) {
          res.end(`event: error\ndata: ${JSON.stringify({ error: body })}\n\n`);
          return;
        }
        const retryAfterMs =
          error instanceof SwarmModelRelayError
            ? error.backpressure?.retryAfterMs
            : error instanceof SwarmScopePausedError
              ? error.retryAfterMs
              : undefined;
        context.sendJson(status, { error: body }, false, {
          ...headers,
          ...(retryAfterMs === undefined
            ? {}
            : { "retry-after": String(Math.ceil(retryAfterMs / 1_000)) }),
        });
      } finally {
        clearInterval(keepAlive);
        res.off("close", onClose);
      }
    },
  };
}
