// Who a swarm worker is, proven by a key only that worker holds. The hub signs a join token for one placed worker; the
// worker makes its own Ed25519 key, spends the token once to enroll the public half, and signs every request after that.
// The identity a request acts under is always the enrolled record, never a field the request carries.
//
// A worker sends many requests at once, so its counter is kept per lane: one lane has one request in flight, and each
// lane's counter only grows. The counters are stored with every accepted request, so another hub on the same store
// refuses a replay too.

import {
  createHash,
  createPublicKey,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { JsonObject } from "@omega/core";
import {
  cardSigningKey,
  cardSigningPublicJwks,
  warnIfEphemeralCardSigningKey,
} from "../a2a-card.js";
import { SwarmDatabase } from "../swarm-state.js";
import type { ServeMountContext } from "../types.js";

/** The one header a signed worker request carries. */
export const SWARM_WORKER_PROOF_HEADER = "x-omega-worker-proof";
export const SWARM_JOIN_TOKEN_MAX_MS = 5 * 60_000;
export const SWARM_SESSION_MIN_MS = 10 * 60_000;
export const SWARM_SESSION_MAX_MS = 15 * 60_000;
/** How far a worker's clock may be from the hub's. */
export const SWARM_CLOCK_SKEW_MS = 60_000;
/** Requests one worker may have in flight at once. */
export const SWARM_WORKER_LANES = 1_024;
const SMALL_BODY_BYTES = 16 * 1024;
const REQUEST_BODY_BYTES = 1 << 20;
/** A worker whose token and session both ended this long ago is forgotten. */
const FORGET_AFTER_MS = 24 * 60 * 60_000;
/** How often a store looks for workers to forget. */
const FORGET_EVERY_MS = 10 * 60_000;
// Each signature starts with its own label, so none is valid as another kind, nor as an agent card or a push signature.
const JOIN_FORMAT = "omega-join.v1";
const ENROLLMENT = "omega-swarm-enroll/v1";
const REQUEST = "omega-swarm-request/v1";

/** The scopes a stop can name, widest first: org, swarm, squad, worker. */
export interface SwarmScopePath {
  readonly orgId: string;
  readonly swarmId: string;
  readonly squadId: string;
  readonly workerId: string;
}

/** What a public key is bound to when it enrolls. */
export interface SwarmWorkerSubject extends SwarmScopePath {
  readonly role: string;
}

/** The server-stamped caller of a verified request. */
export interface SwarmWorkerIdentity extends SwarmWorkerSubject {
  /** `orgId` and `workerId` under the names the serve mounts and `authorizeOmegaOperation` use. */
  readonly tenantId: string;
  readonly principal: string;
  readonly sandboxRef: string;
  /** The stop epoch the worker was placed in. */
  readonly epoch: number;
  readonly sessionId: string;
}

/**
 * The stop state that covers a worker. `epoch` grows whenever a stop at any scope on the path takes effect, and never
 * shrinks: a worker placed in an earlier epoch stays refused after a resume. A pause is not a stop.
 */
export interface SwarmScopeState {
  readonly epoch: number;
  readonly stopped: boolean;
}

export type SwarmEpochCheck = (path: SwarmScopePath) => SwarmScopeState | Promise<SwarmScopeState>;

/** The hub's signing keys: the active one signs, and every published one still verifies. */
export interface SwarmJoinKeyring {
  signingKey(): { readonly privateKey: KeyObject; readonly kid: string };
  publicJwks(): readonly Record<string, unknown>[];
}

/**
 * The keyring that signs agent cards. A new key in the file of `OMEGA_A2A_SIGNING_KEY_FILE` is used from the next token
 * on; tokens still open under the old key are then refused, and enrolled workers go on.
 */
export function cardJoinKeyring(env: NodeJS.ProcessEnv = process.env): SwarmJoinKeyring {
  // The card keyring remembers what it read for `process.env` itself, also after the key file changed. A copy is read anew.
  const read = (): NodeJS.ProcessEnv => ({ ...env });
  return {
    signingKey: () => {
      warnIfEphemeralCardSigningKey("swarm join tokens", read());
      return cardSigningKey(read());
    },
    publicJwks: () => cardSigningPublicJwks(read()),
  };
}

/** A worker request the hub refused, with a stable `code` and the HTTP `status` to answer with. */
export class SwarmIdentityError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SwarmIdentityError";
  }
}

const invalid = (field: string): SwarmIdentityError =>
  new SwarmIdentityError("invalid_request", 400, `Invalid ${field}.`);
/** Every refused credential is a 401: the worker client stops on it instead of trying again. */
const refused = (code: string, message: string): SwarmIdentityError =>
  new SwarmIdentityError(code, 401, message);

/** An enrolled worker as the store keeps it. */
export interface SwarmWorkerSession extends SwarmWorkerSubject {
  readonly sessionId: string;
  readonly publicKey: string;
  readonly sandboxRef: string;
  readonly epoch: number;
  readonly expiresAt: number;
  readonly revoked: boolean;
}

type WorkerKey = Pick<SwarmWorkerSubject, "orgId" | "swarmId" | "workerId">;

/** Durable identity state. Each write is one conditional statement, so of two racing callers exactly one gets `true`. */
export interface SwarmIdentityStore {
  /** Keep the worker's one open join token; it replaces an earlier token that was not used. */
  offer(worker: WorkerKey, jti: string, expiresAt: number, now: number): Promise<void>;
  /** Spend the open token `jti` and bind the session's key in the same step. False when the token is not open. */
  enroll(session: Omit<SwarmWorkerSession, "revoked">, jti: string, now: number): Promise<boolean>;
  session(sessionId: string): Promise<SwarmWorkerSession | undefined>;
  /** The worker's latest session, also when it was revoked or ended. */
  current(worker: WorkerKey): Promise<SwarmWorkerSession | undefined>;
  /** Raise a lane's counter. False when the counter is not higher, or the session is no longer live. */
  advance(sessionId: string, lane: number, counter: number, now: number): Promise<boolean>;
  renew(sessionId: string, expiresAt: number, now: number): Promise<boolean>;
  /** End the worker's session and withdraw its unused token. False for a worker that is not known. */
  revoke(worker: WorkerKey, now: number): Promise<boolean>;
}

type Row = Record<string, unknown>;

interface SqlDriver {
  create(statement: string): Promise<void>;
  read(sql: string, values: (string | number)[]): Promise<Row[]>;
  /** How many rows the statement changed. `synced`: it has to survive a power cut before this returns. */
  write(sql: string, values: (string | number)[], synced?: boolean): Promise<number>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS omega_swarm_workers (
     org_id TEXT NOT NULL, swarm_id TEXT NOT NULL, worker_id TEXT NOT NULL,
     join_jti TEXT, join_expires_at BIGINT NOT NULL,
     session_id TEXT UNIQUE, public_key TEXT, squad_id TEXT, role TEXT, sandbox_ref TEXT, epoch BIGINT,
     session_expires_at BIGINT NOT NULL DEFAULT 0, revoked_at BIGINT,
     PRIMARY KEY (org_id, swarm_id, worker_id)
   )`,
  `CREATE TABLE IF NOT EXISTS omega_swarm_counters (
     session_id TEXT NOT NULL, lane INTEGER NOT NULL, counter BIGINT NOT NULL,
     PRIMARY KEY (session_id, lane)
   )`,
];

function sessionOf(row: Row | undefined): SwarmWorkerSession | undefined {
  if (row === undefined || row.session_id === null) return undefined;
  return {
    sessionId: String(row.session_id),
    orgId: String(row.org_id),
    swarmId: String(row.swarm_id),
    squadId: String(row.squad_id),
    workerId: String(row.worker_id),
    role: String(row.role),
    publicKey: String(row.public_key),
    sandboxRef: String(row.sandbox_ref),
    epoch: Number(row.epoch),
    expiresAt: Number(row.session_expires_at),
    revoked: row.revoked_at !== null,
  };
}

/** The statements run unchanged on SQLite and PostgreSQL. The number of changed rows says whether a write took effect. */
function sqlStore(driver: SqlDriver): SwarmIdentityStore {
  const create = async (): Promise<void> => {
    // When hubs start together, PostgreSQL can fail a `CREATE TABLE IF NOT EXISTS`; once it did, the table is there.
    for (const statement of SCHEMA)
      await driver.create(statement).catch(() => driver.create(statement));
  };
  let created: Promise<void> | undefined;
  const ready = (): Promise<void> =>
    (created ??= create().catch((error: unknown) => {
      created = undefined;
      throw error;
    }));
  const write: SqlDriver["write"] = async (...statement) => {
    await ready();
    return driver.write(...statement);
  };
  let forgotAt = Number.NEGATIVE_INFINITY;
  const forget = async (now: number): Promise<void> => {
    if (now - forgotAt < FORGET_EVERY_MS) return;
    forgotAt = now;
    const before = now - FORGET_AFTER_MS;
    await write(
      "DELETE FROM omega_swarm_workers WHERE join_expires_at < ? AND session_expires_at < ?",
      [before, before],
    );
    await write(
      `DELETE FROM omega_swarm_counters WHERE NOT EXISTS
         (SELECT 1 FROM omega_swarm_workers w WHERE w.session_id = omega_swarm_counters.session_id)`,
      [],
    );
  };
  return {
    async offer({ orgId, swarmId, workerId }, jti, expiresAt, now) {
      await forget(now);
      await write(
        `INSERT INTO omega_swarm_workers (org_id, swarm_id, worker_id, join_jti, join_expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (org_id, swarm_id, worker_id)
         DO UPDATE SET join_jti = excluded.join_jti, join_expires_at = excluded.join_expires_at`,
        [orgId, swarmId, workerId, jti, expiresAt],
      );
    },
    async enroll(session, jti, now) {
      const changed = await write(
        `UPDATE omega_swarm_workers
         SET join_jti = NULL, session_id = ?, public_key = ?, squad_id = ?, role = ?, sandbox_ref = ?, epoch = ?,
             session_expires_at = ?, revoked_at = NULL
         WHERE org_id = ? AND swarm_id = ? AND worker_id = ? AND join_jti = ? AND join_expires_at > ?`,
        [
          session.sessionId,
          session.publicKey,
          session.squadId,
          session.role,
          session.sandboxRef,
          session.epoch,
          session.expiresAt,
          session.orgId,
          session.swarmId,
          session.workerId,
          jti,
          now,
        ],
        true,
      );
      return changed === 1;
    },
    async session(sessionId) {
      await ready();
      const [row] = await driver.read("SELECT * FROM omega_swarm_workers WHERE session_id = ?", [
        sessionId,
      ]);
      return sessionOf(row);
    },
    async current({ orgId, swarmId, workerId }) {
      await ready();
      const [row] = await driver.read(
        "SELECT * FROM omega_swarm_workers WHERE org_id = ? AND swarm_id = ? AND worker_id = ?",
        [orgId, swarmId, workerId],
      );
      return sessionOf(row);
    },
    // Not synced: that would hold up every request. A crash of the hub loses nothing. A power cut can lose the counters
    // since the last synced write to the file; a request captured then passes once more until its timestamp is too old.
    async advance(sessionId, lane, counter, now) {
      const changed = await write(
        `INSERT INTO omega_swarm_counters (session_id, lane, counter)
         SELECT session_id, CAST(? AS INTEGER), CAST(? AS BIGINT) FROM omega_swarm_workers
         WHERE session_id = ? AND revoked_at IS NULL AND session_expires_at > ?
         ON CONFLICT (session_id, lane) DO UPDATE SET counter = excluded.counter
         WHERE omega_swarm_counters.counter < excluded.counter`,
        [lane, counter, sessionId, now],
      );
      return changed === 1;
    },
    async renew(sessionId, expiresAt, now) {
      const changed = await write(
        `UPDATE omega_swarm_workers SET session_expires_at = ?
         WHERE session_id = ? AND revoked_at IS NULL AND session_expires_at > ?`,
        [expiresAt, sessionId, now],
      );
      return changed === 1;
    },
    async revoke({ orgId, swarmId, workerId }, now) {
      const changed = await write(
        `UPDATE omega_swarm_workers SET revoked_at = ?, join_jti = NULL
         WHERE org_id = ? AND swarm_id = ? AND worker_id = ?`,
        [now, orgId, swarmId, workerId],
        true,
      );
      return changed === 1;
    },
  };
}

/**
 * Keeps identities in the hub's own database file. The caller closes it.
 *
 * A database that replicates its writes is refused: a hub that starts repeats all of them before this store could make
 * its tables, and would not start. Hubs on a shared store keep identities in PostgreSQL.
 */
export function createSqliteSwarmIdentityStore(database: SwarmDatabase): SwarmIdentityStore {
  if (Object.getPrototypeOf(database) !== SwarmDatabase.prototype)
    throw new TypeError("Hubs on a shared store need the PostgreSQL worker identity store.");
  return sqlStore({
    create: async (statement) => void database.all(statement),
    read: async (sql, values) => database.all(sql, ...values),
    write: async (sql, values, synced) =>
      synced === true
        ? database.transaction(() => database.run(sql, ...values), true)
        : database.run(sql, ...values),
  });
}

/** For one process: every identity ends with it. */
export function createMemorySwarmIdentityStore(): SwarmIdentityStore {
  return createSqliteSwarmIdentityStore(new SwarmDatabase());
}

/** The part of a node-postgres pool or client this store uses. */
export interface SwarmPostgresClient {
  query(
    text: string,
    values: unknown[],
  ): Promise<{ readonly rows: Row[]; readonly rowCount: number | null }>;
}

/** For several hubs on one database. The caller owns the client and picks the schema with its `search_path`. */
export function createPostgresSwarmIdentityStore(client: SwarmPostgresClient): SwarmIdentityStore {
  const query = (sql: string, values: (string | number)[]) => {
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

/** The strict base64url bytes of `value`: one spelling for each byte string, so no altered copy of a token passes. */
function decode(value: unknown, field: string, size?: number): Buffer {
  if (typeof value !== "string") throw invalid(field);
  const bytes = Buffer.from(value, "base64url");
  if (
    value === "" ||
    bytes.toString("base64url") !== value ||
    (size !== undefined && bytes.length !== size)
  )
    throw invalid(field);
  return bytes;
}

const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("base64url");

/** An id as it is given: never trimmed, so what is signed is what is stored. */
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

/** Every Ed25519 point of small order, without its sign bit. Signatures that hold for such a key need no private key. */
const SMALL_ORDER_KEYS: ReadonlySet<string> = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

function isSmallOrder(publicKey: Buffer): boolean {
  const point = Buffer.from(publicKey);
  point.writeUInt8(point.readUInt8(31) & 0x7f, 31);
  return SMALL_ORDER_KEYS.has(point.toString("hex"));
}

function verifiedBy(publicKey: unknown, message: string, signature: Buffer): boolean {
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: String(publicKey) },
      format: "jwk",
    });
    return verify(null, Buffer.from(message, "utf8"), key, signature);
  } catch {
    return false; // not a key
  }
}

function objectOf(bytes: Buffer): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new SwarmIdentityError("invalid_request", 400, "Request body is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new SwarmIdentityError("invalid_request", 400, "Request body must be an object.");
  return parsed as JsonObject;
}

const own = (value: object, key: string): unknown =>
  Object.hasOwn(value, key) ? (value as Row)[key] : undefined;

interface JoinClaims extends SwarmWorkerSubject {
  readonly kid: string;
  readonly jti: string;
  readonly sandboxRef: string;
  readonly epoch: number;
  readonly exp: number;
}

export interface SwarmJoinTokenInput extends SwarmWorkerSubject {
  /** The sandbox this worker is placed in, as its provider names it. */
  readonly sandboxRef: string;
  /** At most, and by default, {@link SWARM_JOIN_TOKEN_MAX_MS}. */
  readonly ttlMs?: number;
}

export interface SwarmJoinToken {
  readonly joinToken: string;
  readonly expiresAt: number;
}

/** What a worker sends to enroll, before any of it is checked. */
export interface SwarmEnrollmentInput {
  readonly joinToken: unknown;
  readonly publicKey: unknown;
  readonly nonce: unknown;
  readonly timestamp: unknown;
  readonly signature: unknown;
}

export interface SwarmEnrollment {
  readonly sessionId: string;
  readonly expiresAt: number;
  readonly worker: SwarmWorkerSubject;
}

/** Where a request arrived. The hub fills this in from its own settings and route, never from the request's body. */
export interface SwarmRequestTarget {
  readonly orgId: string;
  /** Leave out only when the route names no swarm; the verified identity then says which one it is. */
  readonly swarmId?: string;
}

export interface SwarmSignedRequest extends SwarmRequestTarget {
  readonly method: string;
  /** The path the hub acts on, with its query string. */
  readonly target: string;
  readonly proof: unknown;
  /** Reads the exact bytes of the body. It is called only after the signature and the counter are accepted. */
  readonly readBody: () => Promise<Uint8Array>;
}

export interface SwarmVerifiedRequest {
  readonly identity: SwarmWorkerIdentity;
  readonly body: Buffer;
}

export interface SwarmIdentityOptions {
  readonly store: SwarmIdentityStore;
  /** The stop state of a scope path. A hub without a kill switch has to say so. */
  readonly epoch: SwarmEpochCheck;
  readonly keyring?: SwarmJoinKeyring;
  /** Between {@link SWARM_SESSION_MIN_MS}, the default, and {@link SWARM_SESSION_MAX_MS}. */
  readonly sessionTtlMs?: number;
  readonly now?: () => number;
}

export interface SwarmIdentityService {
  issueJoinToken(input: SwarmJoinTokenInput): Promise<SwarmJoinToken>;
  /** Binds the worker's public key. A refused proof leaves the token unspent. */
  enroll(
    expected: Required<SwarmRequestTarget>,
    input: SwarmEnrollmentInput,
  ): Promise<SwarmEnrollment>;
  authenticate(request: SwarmSignedRequest): Promise<SwarmVerifiedRequest>;
  /** Throws once the worker is stopped, revoked, replaced or expired. For work that outlives its request's check. */
  assertCurrent(identity: SwarmWorkerIdentity): Promise<void>;
  /** Extends the session. Call it where the worker's lease is renewed. */
  renew(identity: SwarmWorkerIdentity): Promise<{ readonly expiresAt: number }>;
  revoke(worker: WorkerKey): Promise<boolean>;
}

const PROOF =
  /^v1\.([\w-]{22})\.([\w-]{1,1400})\.(\d{1,4})\.([1-9]\d{0,15})\.([1-9]\d{0,15})\.([\w-]{43})\.([\w-]{86})$/u;

export function createSwarmIdentity(options: SwarmIdentityOptions): SwarmIdentityService {
  const { store, epoch } = options;
  const now = options.now ?? Date.now;
  const keyring = options.keyring ?? cardJoinKeyring();
  const sessionTtlMs = options.sessionTtlMs ?? SWARM_SESSION_MIN_MS;
  if (!(sessionTtlMs >= SWARM_SESSION_MIN_MS && sessionTtlMs <= SWARM_SESSION_MAX_MS))
    throw new RangeError("A worker session lasts 10 to 15 minutes.");

  const runningEpoch = async (path: SwarmScopePath): Promise<number> => {
    const { orgId, swarmId, squadId, workerId } = path;
    const state = await epoch({ orgId, swarmId, squadId, workerId });
    if (state.stopped !== false || !Number.isSafeInteger(state.epoch))
      throw refused("scope_stopped", "This worker's scope is stopped.");
    return state.epoch;
  };
  const assertEpoch = async (worker: SwarmScopePath & { readonly epoch: number }) => {
    if ((await runningEpoch(worker)) !== worker.epoch)
      throw refused("stale_epoch", "This worker was placed before the last stop.");
  };
  const assertLive = (session: SwarmWorkerSession | undefined): SwarmWorkerSession => {
    if (session === undefined) throw refused("unknown_session", "The worker is not enrolled.");
    if (session.revoked) throw refused("worker_revoked", "This worker's key was revoked.");
    if (session.expiresAt <= now())
      throw refused("session_expired", "This worker's session ended.");
    return session;
  };
  const assertClock = (timestamp: unknown): void => {
    if (!(Math.abs(now() - Number(timestamp)) <= SWARM_CLOCK_SKEW_MS))
      throw refused("clock_skew", "The request's time is too far from the hub's.");
  };
  const assertTarget = (worker: SwarmScopePath, expected: SwarmRequestTarget): void => {
    if (
      worker.orgId !== expected.orgId ||
      (expected.swarmId !== undefined && worker.swarmId !== expected.swarmId)
    )
      throw refused("wrong_swarm", "This credential belongs to another swarm.");
  };

  const joinClaims = (token: unknown): JoinClaims => {
    const bad = refused("join_token_invalid", "The join token is not valid.");
    if (typeof token !== "string" || token.length > 8_192) throw bad;
    const [name, version, payload, signature, ...rest] = token.split(".");
    if (`${name}.${version}` !== JOIN_FORMAT || rest.length > 0) throw bad;
    let claims: JoinClaims;
    let signed: Buffer;
    try {
      claims = objectOf(decode(payload, "join token")) as unknown as JoinClaims;
      signed = decode(signature, "join token", 64);
    } catch {
      throw bad;
    }
    const kid = own(claims, "kid");
    const keys = keyring.publicJwks().filter((jwk) => own(jwk, "kid") === kid);
    if (keys.length !== 1 || !verifiedBy(own(keys[0]!, "x"), `${JOIN_FORMAT}.${payload}`, signed))
      throw bad;
    return claims; // this hub wrote them: the signature covers every claim
  };

  const assertCurrent = async (identity: SwarmWorkerIdentity): Promise<void> => {
    assertLive(await store.session(identity.sessionId));
    await assertEpoch(identity);
  };

  return {
    async issueJoinToken(input) {
      const ttlMs = input.ttlMs ?? SWARM_JOIN_TOKEN_MAX_MS;
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > SWARM_JOIN_TOKEN_MAX_MS)
        throw invalid("ttlMs");
      const worker = {
        orgId: idOf(input.orgId, "orgId"),
        swarmId: idOf(input.swarmId, "swarmId"),
        squadId: idOf(input.squadId, "squadId"),
        workerId: idOf(input.workerId, "workerId"),
        role: idOf(input.role, "role"),
        sandboxRef: idOf(input.sandboxRef, "sandboxRef"),
      };
      const { privateKey, kid } = keyring.signingKey();
      const placedIn = await runningEpoch(worker);
      const issuedAt = now();
      const claims: JoinClaims = {
        ...worker,
        kid,
        jti: randomBytes(16).toString("base64url"),
        epoch: placedIn,
        exp: issuedAt + ttlMs,
      };
      const signed = `${JOIN_FORMAT}.${Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")}`;
      const signature = sign(null, Buffer.from(signed, "utf8"), privateKey).toString("base64url");
      await store.offer(worker, claims.jti, claims.exp, issuedAt);
      return { joinToken: `${signed}.${signature}`, expiresAt: claims.exp };
    },

    async enroll(expected, input) {
      const claims = joinClaims(input.joinToken);
      assertTarget(claims, expected);
      if (claims.exp <= now()) throw refused("join_token_expired", "The join token expired.");
      if (isSmallOrder(decode(input.publicKey, "publicKey", 32))) throw invalid("publicKey");
      decode(input.nonce, "nonce", 16);
      const { publicKey, nonce, timestamp } = input;
      const proof = JSON.stringify([
        ENROLLMENT,
        sha256(String(input.joinToken)),
        publicKey,
        nonce,
        timestamp,
      ]);
      if (!verifiedBy(publicKey, proof, decode(input.signature, "signature", 64)))
        throw refused("wrong_key", "The proof was not signed with the key it enrolls.");
      assertClock(timestamp);
      await assertEpoch(claims);
      const { orgId, swarmId, squadId, workerId, role, sandboxRef } = claims;
      const worker = { orgId, swarmId, squadId, workerId, role };
      const sessionId = randomBytes(16).toString("base64url");
      const enrolledAt = now();
      const expiresAt = enrolledAt + sessionTtlMs;
      const session = {
        ...worker,
        sandboxRef,
        epoch: claims.epoch,
        sessionId,
        publicKey: String(publicKey),
        expiresAt,
      };
      if (!(await store.enroll(session, claims.jti, enrolledAt)))
        throw refused("join_token_spent", "The join token was used, replaced or withdrawn.");
      return { sessionId, expiresAt, worker };
    },

    async authenticate(request) {
      const match = typeof request.proof === "string" ? PROOF.exec(request.proof) : null;
      if (match === null) throw refused("proof_required", "A signed worker request is required.");
      const [, sessionId, encodedId, lane, counter, timestamp, digest, signature] =
        match as unknown as string[] & { readonly length: 8 };
      const session = await store.session(sessionId!);
      const message = JSON.stringify([
        REQUEST,
        sessionId,
        encodedId,
        request.method,
        request.target,
        digest,
        Number(lane),
        Number(counter),
        Number(timestamp),
      ]);
      // Before the signature holds, the caller learns nothing about the session.
      if (
        session === undefined ||
        !verifiedBy(session.publicKey, message, Buffer.from(signature!, "base64url"))
      )
        throw refused("bad_signature", "The request is not signed by an enrolled worker.");
      if (encodedId !== Buffer.from(session.workerId, "utf8").toString("base64url"))
        throw refused("wrong_worker", "The request names another worker.");
      assertLive(session);
      assertTarget(session, request);
      assertClock(timestamp);
      if (Number(lane) >= SWARM_WORKER_LANES || !Number.isSafeInteger(Number(counter)))
        throw invalid("worker proof");
      if (!(await store.advance(session.sessionId, Number(lane), Number(counter), now()))) {
        await assertEpoch(session); // a stopped worker that repeats a request learns of the stop
        throw refused("counter_replayed", "The request's counter was already used.");
      }
      const body = Buffer.from(await request.readBody());
      if (sha256(body) !== digest)
        throw refused("body_mismatch", "The body is not the one that was signed.");
      const { orgId, swarmId, squadId, workerId, role, sandboxRef } = session;
      const identity: SwarmWorkerIdentity = {
        tenantId: orgId,
        principal: workerId,
        orgId,
        swarmId,
        squadId,
        workerId,
        role,
        sandboxRef,
        epoch: session.epoch,
        sessionId: session.sessionId,
      };
      await assertCurrent(identity); // the body can take long enough to arrive for a stop to land in between
      return { identity, body };
    },

    assertCurrent,

    async renew(identity) {
      await assertEpoch(identity);
      const renewedAt = now();
      const expiresAt = renewedAt + sessionTtlMs;
      if (!(await store.renew(identity.sessionId, expiresAt, renewedAt)))
        throw refused("session_expired", "This worker's session ended.");
      return { expiresAt };
    },

    revoke: (worker) => store.revoke(worker, now()),
  };
}

const IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  "orgId",
  "tenantId",
  "swarmId",
  "squadId",
  "workerId",
  "principal",
  "role",
  "sandboxRef",
  "sessionId",
  "epoch",
]);

/** The request's JSON body with who sent it taken from the verified identity; what the body says about that is dropped. */
export function stampedWorkerBody({ identity, body }: SwarmVerifiedRequest): JsonObject {
  const sent = body.length === 0 ? {} : objectOf(body);
  return {
    ...Object.fromEntries(Object.entries(sent).filter(([key]) => !IDENTITY_FIELDS.has(key))),
    swarmId: identity.swarmId,
    workerId: identity.workerId,
  };
}

async function readBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    // The rest is read and dropped: leaving early closes the connection, and the caller never sees the 413.
    if (size <= maxBytes) chunks.push(bytes);
  }
  if (size > maxBytes)
    throw new SwarmIdentityError("body_too_large", 413, "Request body is too large.");
  return Buffer.concat(chunks, size);
}

export interface SwarmIdentityRoutesOptions {
  readonly identity: SwarmIdentityService;
  /** The one organization this server belongs to. */
  readonly orgId: string;
  /** Whether the caller holds the hub's operator credential. Only an operator places and revokes workers. */
  readonly isOperator: (context: ServeMountContext) => boolean;
  /** Whether the request crossed the network encrypted, or never left this machine. A join token is a bearer secret. */
  readonly isSecure: (context: ServeMountContext) => boolean;
}

export interface SwarmIdentityRoutes {
  matches(pathname: string): boolean;
  /** Answers `POST /swarm/v1/swarms/{swarmId}/workers/{join-tokens|enroll|renew|revoke}`. */
  handle(context: ServeMountContext): Promise<void>;
  /** Verifies any other worker route. It reads the body, so use the bytes it returns. */
  authenticate(
    context: ServeMountContext,
    options?: { readonly swarmId?: string; readonly maxBytes?: number },
  ): Promise<SwarmVerifiedRequest>;
}

const ROUTE = /^\/swarm\/v1\/swarms\/([^/]+)\/workers\/(join-tokens|enroll|renew|revoke)$/u;

export function createSwarmIdentityRoutes(
  options: SwarmIdentityRoutesOptions,
): SwarmIdentityRoutes {
  const { identity, orgId } = options;
  const authenticate: SwarmIdentityRoutes["authenticate"] = async (context, limits = {}) => {
    if (!options.isSecure(context))
      throw new SwarmIdentityError("insecure_transport", 400, "Swarm requests need HTTPS.");
    return identity.authenticate({
      orgId,
      ...(limits.swarmId === undefined ? {} : { swarmId: limits.swarmId }),
      method: context.method,
      target: `${context.pathname}${context.search ?? ""}`,
      // Node joins a header sent twice with a comma, which no proof contains.
      proof: own(context.req.headers, SWARM_WORKER_PROOF_HEADER),
      readBody: () => readBytes(context.req, limits.maxBytes ?? REQUEST_BODY_BYTES),
    });
  };

  const answer = async (
    context: ServeMountContext,
    swarmId: string,
    action: string,
  ): Promise<{ readonly status: number; readonly value: object }> => {
    if (action === "renew") {
      const request = await authenticate(context, { swarmId, maxBytes: SMALL_BODY_BYTES });
      return { status: 200, value: await identity.renew(request.identity) };
    }
    if (!options.isSecure(context))
      throw new SwarmIdentityError("insecure_transport", 400, "Swarm requests need HTTPS.");
    if (action !== "enroll" && !options.isOperator(context))
      throw refused("unauthorized", "A hub operator credential is required.");
    const body = objectOf(await readBytes(context.req, SMALL_BODY_BYTES));
    if (action === "enroll") {
      const enrolled = await identity.enroll(
        { orgId, swarmId },
        {
          joinToken: own(body, "joinToken"),
          publicKey: own(body, "publicKey"),
          nonce: own(body, "nonce"),
          timestamp: own(body, "timestamp"),
          signature: own(body, "signature"),
        },
      );
      return { status: 201, value: enrolled };
    }
    const workerId = idOf(own(body, "workerId"), "workerId");
    if (action === "revoke")
      return {
        status: 200,
        value: { revoked: await identity.revoke({ orgId, swarmId, workerId }) },
      };
    const ttlMs = own(body, "ttlMs");
    const issued = await identity.issueJoinToken({
      orgId,
      swarmId,
      workerId,
      squadId: idOf(own(body, "squadId"), "squadId"),
      role: idOf(own(body, "role"), "role"),
      sandboxRef: idOf(own(body, "sandboxRef"), "sandboxRef"),
      ...(ttlMs === undefined ? {} : { ttlMs: ttlMs as number }),
    });
    return { status: 201, value: issued };
  };

  return {
    matches: (pathname) => ROUTE.test(pathname),
    authenticate,
    async handle(context) {
      const headers = { ...context.cors, "cache-control": "no-store" };
      const [, encoded, action] = ROUTE.exec(context.pathname) ?? [];
      try {
        if (context.method !== "POST" || encoded === undefined || action === undefined)
          throw new SwarmIdentityError("method_not_allowed", 405, "Use POST.");
        let swarmId: string;
        try {
          swarmId = decodeURIComponent(encoded);
        } catch {
          throw invalid("swarmId");
        }
        const { status, value } = await answer(context, swarmId, action);
        context.sendJson(status, value, false, headers);
      } catch (error) {
        context.req.resume();
        if (error instanceof SwarmIdentityError)
          context.sendError(error.status, error.code, error.message, headers);
        else context.sendError(500, "server_error", "Swarm operation failed.", headers);
      }
    },
  };
}
