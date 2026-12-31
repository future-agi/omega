// One stop for an organization, a swarm, a squad or a worker. Every stop, pause and resume is one receipt in the
// organization's hash chain, and the newest receipt of a scope is that scope's state: a single insert stores both, so no
// stop is without its receipt and two hubs on one store never fork the chain.
//
// A stop's epoch is its receipt's sequence number, and a worker's epoch is the highest one on its path. Every stop
// therefore raises it, no number comes twice, and what was placed before a stop stays refused after the resume. For that
// reason no receipt is ever deleted.
//
// Nothing is cached: each check reads the store, so a stop made on one hub holds on all of them once it is written, and
// a store that does not answer refuses. Revoking and destroying come after that and are only the backstop.

import { createHash } from "node:crypto";
import { canonicalJson, type AgentReference } from "@omega/core";
import { SwarmDatabase } from "../swarm-state.js";
import {
  SwarmIdentityError,
  type SwarmIdentityService,
  type SwarmPostgresClient,
  type SwarmScopePath,
  type SwarmScopeState,
} from "./identity.js";

/** When a paused worker should ask again. */
export const SWARM_PAUSE_RETRY_MS = 5_000;
export const SWARM_REVOKE_TIMEOUT_MS = 5_000;
export const SWARM_DESTROY_TIMEOUT_MS = 30_000;
/** Sandboxes destroyed, and sessions revoked, at the same time. */
export const SWARM_STOP_WIDTH = 32;
const MAX_REASON_CHARS = 280;
const PAGE_ROWS = 1_000;

/** What a stop, a pause or a resume names. A worker is named without its squad: moving it to another one is no way out. */
export type SwarmStopScope =
  | { readonly level: "org"; readonly orgId: string }
  | { readonly level: "swarm"; readonly orgId: string; readonly swarmId: string }
  | {
      readonly level: "squad";
      readonly orgId: string;
      readonly swarmId: string;
      readonly squadId: string;
    }
  | {
      readonly level: "worker";
      readonly orgId: string;
      readonly swarmId: string;
      readonly workerId: string;
    };

export type SwarmStopAction = "stop" | "pause" | "resume";
export type SwarmScopeMode = "running" | "paused" | "stopped";

const MODE_AFTER: Readonly<Record<SwarmStopAction, SwarmScopeMode>> = {
  stop: "stopped",
  pause: "paused",
  resume: "running",
};

/** Whether a pause holds each kind of worker request. A stop refuses all of them. */
const HELD_BY_PAUSE = {
  claim: true,
  model: true,
  message: false,
  secret: false,
  settle: false,
  renew: false,
} as const;
export type SwarmRequestKind = keyof typeof HELD_BY_PAUSE;
export const SWARM_REQUEST_KINDS = Object.keys(HELD_BY_PAUSE) as readonly SwarmRequestKind[];

/** One control as it is stored. `previousHash` is the hash of the organization's receipt before it. */
export interface SwarmStopReceipt {
  /** 1, 2, 3 and so on within the organization. */
  readonly seq: number;
  readonly scope: SwarmStopScope;
  readonly action: SwarmStopAction;
  /** The scope's own epoch after this control: `seq` for a stop, unchanged for a pause or a resume. */
  readonly epoch: number;
  readonly actor: string;
  readonly reason?: string;
  readonly at: string;
  readonly previousHash: string | null;
  readonly hash: string;
}

/** One scope's own state. A scope above it can be stopped while this one runs. */
export interface SwarmScopeStatus {
  readonly scope: SwarmStopScope;
  readonly mode: SwarmScopeMode;
  readonly epoch: number;
  /** What a resume has to name: it changes with every control of this scope. 0 before the first one. */
  readonly version: number;
  /** Who set this state, why and when. */
  readonly last?: SwarmStopReceipt;
}

/** A sandbox the hub placed a worker in, with the stop epoch it was placed in. */
export interface SwarmPlacedWorker extends SwarmScopePath {
  readonly sandboxRef: string;
  readonly epoch: number;
}

/** The record of one sandbox's destruction. */
export interface SwarmSandboxStop {
  readonly worker: SwarmPlacedWorker;
  /** The worker's stop epoch at the last attempt. */
  readonly stopEpoch: number;
  readonly state: "running" | "destroyed" | "failed";
  readonly attempts: number;
  readonly updatedAt: number;
}

/** Durable stop state. Each write is one conditional statement, so of two racing callers exactly one gets `true`. */
export interface SwarmStopStore {
  /** The organization's newest receipt. */
  head(orgId: string): Promise<SwarmStopReceipt | undefined>;
  /** The newest receipt of each named scope that has one. All scopes are of one organization. */
  latest(scopes: readonly SwarmStopScope[]): Promise<readonly SwarmStopReceipt[]>;
  /** The newest receipt of every scope of the organization. */
  latestOfAll(orgId: string): Promise<readonly SwarmStopReceipt[]>;
  /** Whether anyone but `actor` stopped the scope since it last ran. */
  stoppedByOther(scope: SwarmStopScope, actor: string): Promise<boolean>;
  /** False when the organization already has a receipt with this sequence number. */
  append(receipt: SwarmStopReceipt): Promise<boolean>;
  /** Receipts after `seq`, oldest first, at most 1,000. */
  receipts(orgId: string, seq: number): Promise<readonly SwarmStopReceipt[]>;
  /** Take the destruction of one sandbox until `until`. False when it is destroyed or another caller has it. */
  claimSandbox(
    worker: SwarmPlacedWorker,
    stopEpoch: number,
    now: number,
    until: number,
  ): Promise<boolean>;
  /** Record how a claimed destruction ended. A failed one can be claimed again at once. */
  settleSandbox(
    worker: SwarmPlacedWorker,
    state: "destroyed" | "failed",
    now: number,
  ): Promise<void>;
  /** The latest destructions, newest first, at most 1,000. */
  sandboxStops(orgId: string): Promise<readonly SwarmSandboxStop[]>;
}

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

interface SqlDriver {
  create(statement: string): Promise<void>;
  read(sql: string, values: SqlValue[]): Promise<Row[]>;
  /** How many rows the statement changed. `synced`: it has to survive a power cut before this returns. */
  write(sql: string, values: SqlValue[], synced?: boolean): Promise<number>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS omega_swarm_stop_receipts (
     org_id TEXT NOT NULL, seq BIGINT NOT NULL,
     level TEXT NOT NULL, swarm_id TEXT NOT NULL, target_id TEXT NOT NULL,
     action TEXT NOT NULL, epoch BIGINT NOT NULL, made_by TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL,
     previous_hash TEXT, hash TEXT NOT NULL,
     PRIMARY KEY (org_id, seq)
   )`,
  `CREATE INDEX IF NOT EXISTS omega_swarm_stop_receipts_by_scope
     ON omega_swarm_stop_receipts (org_id, level, swarm_id, target_id, seq)`,
  `CREATE TABLE IF NOT EXISTS omega_swarm_sandbox_stops (
     org_id TEXT NOT NULL, swarm_id TEXT NOT NULL, squad_id TEXT NOT NULL, worker_id TEXT NOT NULL,
     sandbox_ref TEXT NOT NULL, epoch BIGINT NOT NULL,
     stop_epoch BIGINT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL,
     claimed_until BIGINT NOT NULL, updated_at BIGINT NOT NULL,
     PRIMARY KEY (org_id, swarm_id, worker_id, sandbox_ref, epoch)
   )`,
];

const ONE_SCOPE = "org_id = ? AND level = ? AND swarm_id = ? AND target_id = ?";
const ONE_SANDBOX =
  "org_id = ? AND swarm_id = ? AND worker_id = ? AND sandbox_ref = ? AND epoch = ?";

/** The scope as its key columns hold it. No id is empty, so an empty one marks a level that has none. */
function scopeKey(scope: SwarmStopScope): [string, string, string, string] {
  const { level, orgId } = scope;
  switch (level) {
    case "org":
      return [orgId, level, "", ""];
    case "swarm":
      return [orgId, level, scope.swarmId, ""];
    case "squad":
      return [orgId, level, scope.swarmId, scope.squadId];
    case "worker":
      return [orgId, level, scope.swarmId, scope.workerId];
  }
}

/** A stored number. Anything else is damage, and damage must not read as "running". */
function numberOf(value: unknown): number {
  const number = value === null || value === "" ? Number.NaN : Number(value);
  if (!Number.isSafeInteger(number) || number < 0)
    throw new Error("The swarm stop state is not readable.");
  return number;
}

function receiptOf(row: Row): SwarmStopReceipt {
  const [orgId, swarmId, targetId] = [row.org_id, row.swarm_id, row.target_id].map(String) as [
    string,
    string,
    string,
  ];
  const scopes: Readonly<Record<string, SwarmStopScope>> = {
    org: { level: "org", orgId },
    swarm: { level: "swarm", orgId, swarmId },
    squad: { level: "squad", orgId, swarmId, squadId: targetId },
    worker: { level: "worker", orgId, swarmId, workerId: targetId },
  };
  const level = String(row.level);
  const action = String(row.action);
  if (!Object.hasOwn(scopes, level) || !Object.hasOwn(MODE_AFTER, action))
    throw new Error("The swarm stop state is not readable.");
  return {
    seq: numberOf(row.seq),
    scope: scopes[level]!,
    action: action as SwarmStopAction,
    epoch: numberOf(row.epoch),
    actor: String(row.made_by),
    ...(row.reason === null ? {} : { reason: String(row.reason) }),
    at: String(row.created_at),
    previousHash: row.previous_hash === null ? null : String(row.previous_hash),
    hash: String(row.hash),
  };
}

/** The statements run unchanged on SQLite and PostgreSQL. The number of changed rows says whether a write took effect. */
function sqlStore(driver: SqlDriver): SwarmStopStore {
  const create = async (): Promise<void> => {
    // When hubs start together, PostgreSQL can fail a `CREATE ... IF NOT EXISTS`; once it did, the relation is there.
    for (const statement of SCHEMA)
      await driver.create(statement).catch(() => driver.create(statement));
  };
  let created: Promise<void> | undefined;
  const ready = (): Promise<void> =>
    (created ??= create().catch((error: unknown) => {
      created = undefined;
      throw error;
    }));
  const read = async (sql: string, values: SqlValue[]): Promise<Row[]> => {
    await ready();
    return driver.read(sql, values);
  };
  const write: SqlDriver["write"] = async (...statement) => {
    await ready();
    return driver.write(...statement);
  };
  const receipts = async (sql: string, values: SqlValue[]) =>
    (await read(sql, values)).map(receiptOf);
  const sandboxKey = ({ orgId, swarmId, workerId, sandboxRef, epoch }: SwarmPlacedWorker) => [
    orgId,
    swarmId,
    workerId,
    sandboxRef,
    epoch,
  ];
  return {
    async head(orgId) {
      const [newest] = await receipts(
        "SELECT * FROM omega_swarm_stop_receipts WHERE org_id = ? ORDER BY seq DESC LIMIT 1",
        [orgId],
      );
      return newest;
    },
    async latest(scopes) {
      const [first] = scopes;
      if (first === undefined) return [];
      const newest = `(SELECT MAX(seq) FROM omega_swarm_stop_receipts WHERE ${ONE_SCOPE})`;
      return receipts(
        `SELECT * FROM omega_swarm_stop_receipts
         WHERE org_id = ? AND seq IN (${scopes.map(() => newest).join(", ")})`,
        [first.orgId, ...scopes.flatMap(scopeKey)],
      );
    },
    latestOfAll: (orgId) =>
      receipts(
        `SELECT * FROM omega_swarm_stop_receipts WHERE org_id = ? AND seq IN
           (SELECT MAX(seq) FROM omega_swarm_stop_receipts WHERE org_id = ?
            GROUP BY level, swarm_id, target_id)`,
        [orgId, orgId],
      ),
    async stoppedByOther(scope, actor) {
      const key = scopeKey(scope);
      const found = await read(
        `SELECT 1 AS found FROM omega_swarm_stop_receipts
         WHERE ${ONE_SCOPE} AND action = 'stop' AND made_by <> ? AND seq > COALESCE(
           (SELECT MAX(seq) FROM omega_swarm_stop_receipts WHERE ${ONE_SCOPE} AND action = 'resume'), 0)
         LIMIT 1`,
        [...key, actor, ...key],
      );
      return found.length > 0;
    },
    async append(receipt) {
      const { seq, scope, action, epoch, actor, reason, at, previousHash, hash } = receipt;
      const changed = await write(
        `INSERT INTO omega_swarm_stop_receipts
           (org_id, level, swarm_id, target_id, seq, action, epoch, made_by, reason, created_at, previous_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (org_id, seq) DO NOTHING`,
        [...scopeKey(scope), seq, action, epoch, actor, reason ?? null, at, previousHash, hash],
        true,
      );
      return changed === 1;
    },
    receipts: (orgId, seq) =>
      receipts(
        `SELECT * FROM omega_swarm_stop_receipts WHERE org_id = ? AND seq > ? ORDER BY seq LIMIT ${PAGE_ROWS}`,
        [orgId, seq],
      ),
    async claimSandbox(worker, stopEpoch, now, until) {
      const changed = await write(
        `INSERT INTO omega_swarm_sandbox_stops
           (org_id, swarm_id, worker_id, sandbox_ref, epoch, squad_id, stop_epoch, state, attempts, claimed_until, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', 1, ?, ?)
         ON CONFLICT (org_id, swarm_id, worker_id, sandbox_ref, epoch) DO UPDATE SET
           stop_epoch = excluded.stop_epoch, state = 'running', attempts = omega_swarm_sandbox_stops.attempts + 1,
           claimed_until = excluded.claimed_until, updated_at = excluded.updated_at
         WHERE omega_swarm_sandbox_stops.state <> 'destroyed'
           AND omega_swarm_sandbox_stops.claimed_until <= excluded.updated_at`,
        [...sandboxKey(worker), worker.squadId, stopEpoch, until, now],
      );
      return changed === 1;
    },
    async settleSandbox(worker, state, now) {
      await write(
        `UPDATE omega_swarm_sandbox_stops SET state = ?, claimed_until = 0, updated_at = ?
         WHERE ${ONE_SANDBOX} AND state <> 'destroyed'`,
        [state, now, ...sandboxKey(worker)],
      );
    },
    async sandboxStops(orgId) {
      const rows = await read(
        `SELECT * FROM omega_swarm_sandbox_stops WHERE org_id = ?
         ORDER BY updated_at DESC, swarm_id, worker_id LIMIT ${PAGE_ROWS}`,
        [orgId],
      );
      return rows.map((row) => ({
        worker: {
          orgId,
          swarmId: String(row.swarm_id),
          squadId: String(row.squad_id),
          workerId: String(row.worker_id),
          sandboxRef: String(row.sandbox_ref),
          epoch: numberOf(row.epoch),
        },
        stopEpoch: numberOf(row.stop_epoch),
        state: String(row.state) as SwarmSandboxStop["state"],
        attempts: numberOf(row.attempts),
        updatedAt: numberOf(row.updated_at),
      }));
    },
  };
}

/**
 * Keeps the stop state in the hub's own database file. The caller closes it. As with worker identities, a database that
 * replicates its writes is refused: hubs on a shared store keep the stop state in PostgreSQL.
 */
export function createSqliteSwarmStopStore(database: SwarmDatabase): SwarmStopStore {
  if (Object.getPrototypeOf(database) !== SwarmDatabase.prototype)
    throw new TypeError("Hubs on a shared store need the PostgreSQL swarm stop store.");
  return sqlStore({
    create: async (statement) => void database.all(statement),
    read: async (sql, values) => database.all(sql, ...values),
    write: async (sql, values, synced) =>
      synced === true
        ? database.transaction(() => database.run(sql, ...values), true)
        : database.run(sql, ...values),
  });
}

/** For one process: a stop ends with it. */
export function createMemorySwarmStopStore(): SwarmStopStore {
  return createSqliteSwarmStopStore(new SwarmDatabase());
}

/** For several hubs on one database. The caller owns the client and picks the schema with its `search_path`. */
export function createPostgresSwarmStopStore(client: SwarmPostgresClient): SwarmStopStore {
  const query = (sql: string, values: SqlValue[]) => {
    let index = 0;
    const text = sql.replace(/\?/gu, () => `$${++index}`);
    return client.query(text, values);
  };
  return sqlStore({
    create: async (statement) => void (await query(statement, [])),
    read: async (sql, values) => (await query(sql, values)).rows,
    write: async (sql, values) => (await query(sql, values)).rowCount ?? 0,
  });
}

function receiptHash({ hash: _, ...body }: SwarmStopReceipt): string {
  return `sha256:${createHash("sha256").update(canonicalJson(body), "utf8").digest("hex")}`;
}

/** Whether these receipts are one unbroken, unchanged piece of a chain. `after` is the receipt before the first of them. */
export function verifySwarmStopReceipts(
  receipts: readonly SwarmStopReceipt[],
  after?: SwarmStopReceipt,
): boolean {
  let previous = after;
  for (const receipt of receipts) {
    if (
      receipt.seq !== (previous?.seq ?? 0) + 1 ||
      receipt.previousHash !== (previous?.hash ?? null) ||
      receipt.hash !== receiptHash(receipt)
    )
      return false;
    previous = receipt;
  }
  return true;
}

/** A pause holds this request: the worker keeps its place and asks again after `retryAfterMs`. */
export class SwarmScopePausedError extends SwarmIdentityError {
  constructor(readonly retryAfterMs: number) {
    super("scope_paused", 429, "This worker's scope is paused.");
    this.name = "SwarmScopePausedError";
  }
}

const invalid = (field: string): SwarmIdentityError =>
  new SwarmIdentityError("invalid_request", 400, `Invalid ${field}.`);
const conflict = (code: string, message: string): SwarmIdentityError =>
  new SwarmIdentityError(code, 409, message);

/** An id by the same rule worker identities use, so a scope cannot be spelled in a way that no worker matches. */
function idOf(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value === "" ||
    value.length > 256 ||
    value.trim() !== value ||
    /\p{C}/u.test(value)
  )
    throw invalid(field);
  return value;
}

function checkedScope(scope: SwarmStopScope): SwarmStopScope {
  const orgId = idOf(scope.orgId, "orgId");
  if (scope.level === "org") return { level: "org", orgId };
  const swarmId = idOf(scope.swarmId, "swarmId");
  switch (scope.level) {
    case "swarm":
      return { level: "swarm", orgId, swarmId };
    case "squad":
      return { level: "squad", orgId, swarmId, squadId: idOf(scope.squadId, "squadId") };
    case "worker":
      return { level: "worker", orgId, swarmId, workerId: idOf(scope.workerId, "workerId") };
    default:
      throw invalid("level");
  }
}

function scopesOn(path: SwarmScopePath): readonly SwarmStopScope[] {
  const { orgId, swarmId, squadId, workerId } = path;
  return [
    { level: "org", orgId },
    { level: "swarm", orgId, swarmId },
    { level: "squad", orgId, swarmId, squadId },
    { level: "worker", orgId, swarmId, workerId },
  ];
}

interface Standing extends SwarmScopeState {
  readonly paused: boolean;
}

/** What the newest receipts of the scopes on one path say about it. */
function standingOf(receipts: readonly SwarmStopReceipt[]): Standing {
  const modes = receipts.map(({ action }) => MODE_AFTER[action]);
  return {
    epoch: Math.max(0, ...receipts.map(({ epoch }) => epoch)),
    stopped: modes.includes("stopped"),
    paused: modes.includes("paused"),
  };
}

/** Runs `work` with a limit; its signal aborts when the limit passes, whether or not `work` listens. */
async function within<T>(ms: number, work: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
  const limit = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`No answer within ${ms} ms.`);
      reject(error);
      limit.abort(error);
    }, ms);
    timer.unref();
  });
  try {
    return await Promise.race([(async () => work(limit.signal))(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `work` for every item, a few at a time. SQLite answers without waiting, so each item first lets requests through. */
async function forEach<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  const lane = async (): Promise<void> => {
    for (const item of queue) {
      await new Promise((resolve) => setImmediate(resolve));
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: SWARM_STOP_WIDTH }, lane));
}

/** The part of the swarm secret broker a stop uses. */
export interface SwarmGrantRevoker {
  revokeWorker(worker: { readonly swarmId: string; readonly workerId: string }): Promise<void>;
  revalidate(): Promise<{ readonly unchecked: number }>;
}

/** The identity service and the broker read this switch, so pass them as closures: they are made after it. */
export interface SwarmKillSwitchOptions {
  readonly store: SwarmStopStore;
  /**
   * Every sandbox in the scope that was placed and has not ended, with the epoch {@link SwarmKillSwitch.check} gave when
   * it was placed. List a sandbox from before it is created, or a stop at that moment misses it until the next `enforce`.
   */
  readonly workersIn: (
    scope: SwarmStopScope,
  ) => readonly SwarmPlacedWorker[] | Promise<readonly SwarmPlacedWorker[]>;
  /** Ends a worker's session and open join token: `SwarmIdentityService.revoke`. */
  readonly revokeSession: SwarmIdentityService["revoke"];
  /** This hub's secret broker of the organization; undefined when it has none. */
  readonly secrets: (orgId: string) => SwarmGrantRevoker | undefined;
  /**
   * Destroys one sandbox. It runs again after a failure, a timeout or a crash of the hub, so a sandbox that is already
   * gone has to count as destroyed.
   */
  readonly onDestroySandbox: (
    worker: SwarmPlacedWorker,
    signal: AbortSignal,
  ) => void | Promise<void>;
  readonly revokeTimeoutMs?: number;
  readonly destroyTimeoutMs?: number;
  readonly now?: () => number;
}

export interface SwarmControlInput {
  readonly scope: SwarmStopScope;
  /** Who asks, taken from the verified credential and never from the request's body. Only a human may. */
  readonly by: AgentReference;
  readonly reason?: string;
}

export interface SwarmStopInput extends SwarmControlInput {
  /** The operator's `--yes`. A stop of a swarm or an organization needs it. */
  readonly confirmed?: boolean;
}

export interface SwarmResumeInput extends SwarmControlInput {
  /** The {@link SwarmScopeStatus.version} the operator saw, so a resume never lifts a newer stop. */
  readonly version: number;
  /** The operator's `--yes`. Lifting a stop that somebody else made needs it. */
  readonly confirmed?: boolean;
}

export interface SwarmStopFailure {
  readonly step: "list-workers" | "revoke-grants" | "revoke-session" | "destroy-sandbox";
  readonly worker?: SwarmPlacedWorker;
  /** What the hook threw. It may quote a provider's answer, so it is not stored. */
  readonly error: unknown;
}

/** What one round of revoking and destroying did. Whatever failed is tried again by the next `enforce`. */
export interface SwarmEnforcement {
  /** Listed sandboxes whose worker is refused. */
  readonly fenced: number;
  readonly revokedSessions: number;
  readonly destroyed: number;
  readonly failures: readonly SwarmStopFailure[];
}

export interface SwarmStopped extends SwarmScopeStatus {
  /** The revoking and destroying that this stop started. It never rejects. */
  readonly enforcement: Promise<SwarmEnforcement>;
}

/** One stop, pause and resume for an organization, a swarm, a squad or a worker, which holds on every hub that shares the store. */
export interface SwarmKillSwitch {
  /** The `SwarmEpochCheck` that worker identities ask. */
  check(path: SwarmScopePath): Promise<SwarmScopeState>;
  /** Throws unless the worker may make this kind of request now. Call it where the request takes effect. */
  assertAllowed(
    worker: SwarmScopePath & { readonly epoch: number },
    kind: SwarmRequestKind,
  ): Promise<void>;
  /**
   * The secret broker's `readStopEpoch`, for one organization. `squadOf` finds the squad of an enrolled worker; without
   * one the read fails and the broker denies.
   */
  stopEpochReader(
    orgId: string,
    squadOf: (worker: {
      readonly swarmId: string;
      readonly workerId: string;
    }) => string | undefined | Promise<string | undefined>,
  ): (target: { readonly swarmId: string; readonly workerId?: string }) => Promise<number>;
  status(scope: SwarmStopScope): Promise<SwarmScopeStatus>;
  /** Resolves once the stop is stored: from then on every hub refuses the scope. The enforcement goes on by itself. */
  stop(input: SwarmStopInput): Promise<SwarmStopped>;
  /** Holds claims and model calls. It changes no epoch and ends nothing. */
  pause(input: SwarmControlInput): Promise<SwarmScopeStatus>;
  /** Lifts a pause, or a stop for workers placed from now on. */
  resume(input: SwarmResumeInput): Promise<SwarmScopeStatus>;
  /**
   * Revokes and destroys every stopped or outdated worker of the scope. Call it for the organization when the hub starts
   * and on its lease sweep: it finishes what a crash or a failed hook left, and ends what this hub's own broker granted
   * when another hub made the stop.
   */
  enforce(scope: SwarmStopScope): Promise<SwarmEnforcement>;
  /** Resolves when no enforcement is running. */
  settled(): Promise<void>;
  /** The organization's receipts after `seq`, oldest first, at most 1,000. */
  receipts(orgId: string, seq?: number): Promise<readonly SwarmStopReceipt[]>;
  sandboxStops(orgId: string): Promise<readonly SwarmSandboxStop[]>;
}

export function createSwarmKillSwitch(options: SwarmKillSwitchOptions): SwarmKillSwitch {
  const { store } = options;
  const now = options.now ?? Date.now;
  const revokeTimeoutMs = options.revokeTimeoutMs ?? SWARM_REVOKE_TIMEOUT_MS;
  const destroyTimeoutMs = options.destroyTimeoutMs ?? SWARM_DESTROY_TIMEOUT_MS;
  const enforcing = new Set<Promise<unknown>>();
  const revoking = new Set<Promise<unknown>>();
  const track = <T>(running: Set<Promise<unknown>>, work: Promise<T>): Promise<T> => {
    running.add(work);
    void work.finally(() => running.delete(work));
    return work;
  };

  const standing = async (path: SwarmScopePath): Promise<Standing> => {
    // A path with a missing id would match no stop.
    const checked = {
      orgId: idOf(path.orgId, "orgId"),
      swarmId: idOf(path.swarmId, "swarmId"),
      squadId: idOf(path.squadId, "squadId"),
      workerId: idOf(path.workerId, "workerId"),
    };
    return standingOf(await store.latest(scopesOn(checked)));
  };

  const statusOf = (
    scope: SwarmStopScope,
    last: SwarmStopReceipt | undefined,
  ): SwarmScopeStatus => ({
    scope,
    mode: last === undefined ? "running" : MODE_AFTER[last.action],
    epoch: last?.epoch ?? 0,
    version: last?.seq ?? 0,
    ...(last === undefined ? {} : { last }),
  });
  const readStatus = async (scope: SwarmStopScope): Promise<SwarmScopeStatus> =>
    statusOf(scope, (await store.latest([scope]))[0]);

  const humanOf = ({ by }: SwarmControlInput): string => {
    if (by.kind !== "human")
      throw new SwarmIdentityError("human_required", 403, "Only a person may control a swarm.");
    return idOf(by.id, "actor");
  };
  const reasonOf = ({ reason }: SwarmControlInput): string | undefined => {
    if (
      reason !== undefined &&
      (typeof reason !== "string" || reason.length > MAX_REASON_CHARS || /\p{C}/u.test(reason))
    )
      throw invalid("reason");
    return reason;
  };

  /** Applies one control. `decide` sees the scope as it is right before the receipt and says whether one is needed. */
  const control = async (
    action: SwarmStopAction,
    input: SwarmControlInput,
    decide: (status: SwarmScopeStatus, actor: string) => boolean | Promise<boolean>,
  ): Promise<SwarmScopeStatus> => {
    const actor = humanOf(input);
    const reason = reasonOf(input);
    const scope = checkedScope(input.scope);
    for (;;) {
      // The newest receipt is read first: whatever is written after that takes the next number, and this insert fails.
      const head = await store.head(scope.orgId);
      const status = await readStatus(scope);
      if (!(await decide(status, actor))) return status;
      const seq = (head?.seq ?? 0) + 1;
      const body = {
        seq,
        scope,
        action,
        epoch: action === "stop" ? seq : status.epoch,
        actor,
        ...(reason === undefined ? {} : { reason }),
        at: new Date(now()).toISOString(),
        previousHash: head?.hash ?? null,
      };
      const receipt = { ...body, hash: receiptHash({ ...body, hash: "" }) };
      if (await store.append(receipt)) return statusOf(scope, receipt);
    }
  };

  const enforce = async (scope: SwarmStopScope): Promise<SwarmEnforcement> => {
    const failures: SwarmStopFailure[] = [];
    const count = { revokedSessions: 0, destroyed: 0 };
    const attempt = async (
      step: SwarmStopFailure["step"],
      work: () => Promise<void>,
      worker?: SwarmPlacedWorker,
    ): Promise<void> => {
      try {
        await work();
      } catch (error) {
        failures.push({ step, error, ...(worker === undefined ? {} : { worker }) });
      }
    };

    const fenced: { readonly worker: SwarmPlacedWorker; readonly stopEpoch: number }[] = [];
    const revocable = new Map<string, SwarmPlacedWorker>();
    const findFenced = async (): Promise<void> => {
      const placed = await options.workersIn(scope);
      // Read after the list: a worker placed since then is not in it, so none is judged by an older state than its own.
      const receipts = new Map(
        (await store.latestOfAll(scope.orgId)).map((receipt) => [
          JSON.stringify(scopeKey(receipt.scope)),
          receipt,
        ]),
      );
      const current = new Set<string>();
      for (const worker of placed) {
        if (worker.orgId !== scope.orgId) continue;
        const { epoch, stopped } = standingOf(
          scopesOn(worker).flatMap((on) => receipts.get(JSON.stringify(scopeKey(on))) ?? []),
        );
        const key = JSON.stringify([worker.swarmId, worker.workerId]);
        if (!stopped && worker.epoch >= epoch) current.add(key);
        else {
          fenced.push({ worker, stopEpoch: epoch });
          // After a resume the old epoch alone keeps this worker out, and its id may be enrolled anew.
          if (stopped) revocable.set(key, worker);
        }
      }
      // Sessions and grants are named by worker, not by sandbox: one that was placed again keeps its new ones.
      for (const key of current) revocable.delete(key);
    };

    const revoke = async (): Promise<void> => {
      let broker: SwarmGrantRevoker | undefined;
      await attempt("revoke-grants", async () => {
        broker = options.secrets(scope.orgId);
      });
      const revalidate = async (): Promise<void> => {
        const checked = await within(revokeTimeoutMs, () => broker?.revalidate());
        if (checked !== undefined && checked.unchecked > 0)
          throw new Error(`${checked.unchecked} grants or execs could not be checked.`);
      };
      // This needs no list, so grants end and execs are aborted even when the workers cannot be listed.
      await Promise.all([
        attempt("revoke-grants", revalidate),
        attempt("list-workers", () => within(revokeTimeoutMs, findFenced)),
      ]);
      const workers = [...revocable.values()];
      await Promise.all(
        workers.map((worker) =>
          attempt(
            "revoke-grants",
            () => within(revokeTimeoutMs, () => broker?.revokeWorker(worker)),
            worker,
          ),
        ),
      );
    };
    const revokeSessions = (): Promise<void> =>
      forEach([...revocable.values()], (worker) =>
        attempt(
          "revoke-session",
          async () => {
            // Another hub may have resumed the scope since the list was read.
            if (!(await standing(worker)).stopped) return;
            if (await within(revokeTimeoutMs, () => options.revokeSession(worker)))
              count.revokedSessions += 1;
          },
          worker,
        ),
      );
    const destroy = (): Promise<void> =>
      forEach(fenced, ({ worker, stopEpoch }) =>
        attempt(
          "destroy-sandbox",
          async () => {
            const claimedAt = now();
            // Twice the hook's own limit, so that only a crashed hub loses its claim.
            const until = claimedAt + 2 * destroyTimeoutMs;
            if (!(await store.claimSandbox(worker, stopEpoch, claimedAt, until))) return;
            try {
              await within(destroyTimeoutMs, (signal) => options.onDestroySandbox(worker, signal));
            } catch (error) {
              await store.settleSandbox(worker, "failed", now());
              throw error;
            }
            await store.settleSandbox(worker, "destroyed", now());
            count.destroyed += 1;
          },
          worker,
        ),
      );

    const grantsRevoked = revoke();
    const sessionsRevoked = track(revoking, grantsRevoked.then(revokeSessions));
    await Promise.all([sessionsRevoked, grantsRevoked.then(destroy)]);
    return { fenced: fenced.length, ...count, failures };
  };

  return {
    async check(path) {
      const { epoch, stopped } = await standing(path);
      return { epoch, stopped };
    },

    async assertAllowed(worker, kind) {
      const { epoch, stopped, paused } = await standing(worker);
      if (stopped)
        throw new SwarmIdentityError("scope_stopped", 401, "This worker's scope is stopped.");
      if (worker.epoch !== epoch)
        throw new SwarmIdentityError(
          "stale_epoch",
          401,
          "This worker was placed before the last stop.",
        );
      if (!Object.hasOwn(HELD_BY_PAUSE, kind)) throw invalid("request kind");
      if (paused && HELD_BY_PAUSE[kind]) throw new SwarmScopePausedError(SWARM_PAUSE_RETRY_MS);
    },

    stopEpochReader: (orgId, squadOf) => async (target) => {
      const { swarmId, workerId } = target;
      if (workerId !== undefined) {
        const squadId = idOf(await squadOf({ swarmId, workerId }), "squadId");
        return (await standing({ orgId, swarmId, squadId, workerId })).epoch;
      }
      const scopes = [
        checkedScope({ level: "org", orgId }),
        checkedScope({ level: "swarm", orgId, swarmId }),
      ];
      return standingOf(await store.latest(scopes)).epoch;
    },

    status: async (scope) => readStatus(checkedScope(scope)),

    async stop(input) {
      const { level } = input.scope;
      const status = await control("stop", input, ({ mode, last }, actor) => {
        if (level !== "worker" && level !== "squad" && input.confirmed !== true)
          throw conflict(
            "confirmation_required",
            `This stops every worker of the ${level === "org" ? "organization" : "swarm"} for good. Repeat with --yes to confirm.`,
          );
        // Someone else's stop is stored too: the first actor alone must not lift both.
        return mode !== "stopped" || last?.actor !== actor;
      });
      return { ...status, enforcement: track(enforcing, enforce(status.scope)) };
    },

    pause: (input) =>
      control("pause", input, ({ mode }) => {
        if (mode === "stopped")
          throw conflict("scope_stopped", "The scope is stopped; a pause would lift that.");
        return mode === "running";
      }),

    async resume(input) {
      // A worker placed again right after the resume must not lose its new session to the stop before it.
      await Promise.all(revoking);
      return control("resume", input, async ({ scope, mode, version }, actor) => {
        if (mode === "running") return false;
        if (input.version !== version)
          throw conflict(
            "version_stale",
            "The scope was changed since you read it. Read it again, then resume.",
          );
        if (
          mode === "stopped" &&
          input.confirmed !== true &&
          (await store.stoppedByOther(scope, actor))
        )
          throw conflict(
            "confirmation_required",
            "Somebody else stopped this scope. Review that stop, then repeat with --yes to confirm.",
          );
        return true;
      });
    },

    enforce: async (scope) => track(enforcing, enforce(checkedScope(scope))),

    async settled() {
      while (enforcing.size > 0) await Promise.all(enforcing);
    },

    receipts: async (orgId, seq = 0) => store.receipts(idOf(orgId, "orgId"), seq),
    sandboxStops: async (orgId) => store.sandboxStops(idOf(orgId, "orgId")),
  };
}
