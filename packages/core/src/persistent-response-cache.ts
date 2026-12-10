import { sha256Hex } from "./canonical-json.js";
import type { ModelResponse } from "./types.js";
import type { ModelResponseCache } from "./model-response-cache.js";
import { ownField } from "./own-fields.js";

/** Redis commands with decoded replies; the same structural client the Redis stores accept. */
export interface PersistentCacheRedisClient {
  /** Run one raw command; a missing key replies null. */
  command(args: readonly string[]): Promise<unknown>;
}

/** Structural node:sqlite DatabaseSync-like handle; the caller owns its lifecycle. */
export interface PersistentCacheSqliteDatabase {
  /** Execute SQL, including transaction and schema statements. */
  exec(sql: string): void;
  /** Prepare a statement with positional parameter bindings. */
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

/** Reason a persistent response cache refused or failed an operation. */
export type PersistentResponseCacheErrorCode = "invalid_option" | "invalid_input" | "store_failed" | "corrupt_entry";

/** Operation that raised a {@link PersistentResponseCacheError}. */
export type PersistentResponseCacheOperation = "initialize" | "get" | "set" | "search" | "add";

/**
 * Payload-free failure of a persistent response cache. The message is fixed from the code and
 * operation; it does not carry a key, partition, vector, response, SQL, reply or driver error,
 * and the original error is not retained as `cause`.
 */
export class PersistentResponseCacheError extends Error {
  /** Create the fixed message for a code and operation. */
  constructor(readonly code: PersistentResponseCacheErrorCode, readonly operation: PersistentResponseCacheOperation) {
    super(`Persistent response cache ${operation} failed: ${code}.`);
    this.name = "PersistentResponseCacheError";
  }
}

/** Options shared by every persistent response cache. */
interface CommonOptions {
  /** Namespace, 1 to 64 characters of A-Z a-z 0-9 : _ -; default "default". Separates tenants on one backend. */
  readonly namespace?: string;
  /** Entry lifetime in seconds, 1 to 31,536,000; default 604,800. */
  readonly ttlSeconds?: number;
  /** Largest stored response, in UTF-8 bytes of its JSON, 1,024 to 16,777,216; default 1,048,576. */
  readonly maxResponseBytes?: number;
  /** When true (default) a store failure is a miss on read and a no-op on write; false throws store_failed. Any other value is a TypeError. */
  readonly failOpen?: boolean;
}

/** Options for {@link RedisModelResponseCache}. */
export interface RedisModelResponseCacheOptions extends CommonOptions {
  /** Redis client; the caller owns its lifecycle. */
  readonly client: PersistentCacheRedisClient;
  /** Key prefix, 1 to 64 characters of A-Z a-z 0-9 : _ -; default "omega". */
  readonly prefix?: string;
}

/** Options for {@link SqliteModelResponseCache}. */
export interface SqliteModelResponseCacheOptions extends CommonOptions {
  /** SQLite handle; the caller owns its lifecycle. */
  readonly database: PersistentCacheSqliteDatabase;
  /** Table name, 1 to 63 characters, letter or _ first; default "omega_model_response_cache". */
  readonly table?: string;
  /** Create the table when missing; default true. */
  readonly createTable?: boolean;
  /** Most entries kept per namespace, 1 to 10,000,000; default 100,000. Oldest writes go first. */
  readonly maxEntries?: number;
  /** Clock in milliseconds; default Date.now. */
  readonly now?: () => number;
}

/** Options for {@link RedisSemanticCacheStore}. */
export interface RedisSemanticCacheStoreOptions extends CommonOptions {
  /** Redis client; the caller owns its lifecycle. */
  readonly client: PersistentCacheRedisClient;
  /** Key prefix, 1 to 64 characters of A-Z a-z 0-9 : _ -; default "omega". */
  readonly prefix?: string;
  /** Most entries kept per partition, 1 to 10,000; default 1,000. */
  readonly maxEntriesPerPartition?: number;
}

/** Options for {@link SqliteSemanticCacheStore}. */
export interface SqliteSemanticCacheStoreOptions extends CommonOptions {
  /** SQLite handle; the caller owns its lifecycle. */
  readonly database: PersistentCacheSqliteDatabase;
  /** Table name, 1 to 63 characters, letter or _ first; default "omega_semantic_response_cache". */
  readonly table?: string;
  /** Create the table when missing; default true. */
  readonly createTable?: boolean;
  /** Most entries kept per partition, 1 to 10,000; default 1,000. */
  readonly maxEntriesPerPartition?: number;
  /** Clock in milliseconds; default Date.now. */
  readonly now?: () => number;
}

// Module-private semantic store shape: structural, so a later semantic wrapper can plug in.
interface SemanticSearchHit { id: string; score: number; response: ModelResponse }
interface SemanticStoreShape {
  search(partition: string, vector: readonly number[], options: { readonly k: number; readonly minScore: number }): Promise<SemanticSearchHit[]>;
  add(partition: string, entry: { id: string; vector: number[]; response: ModelResponse }): Promise<void>;
}

const DEFAULT_TTL = 604_800, MAX_TTL = 31_536_000;
const DEFAULT_BYTES = 1_048_576, MIN_BYTES = 1_024, MAX_BYTES = 16_777_216;
const MAX_WALK_DEPTH = 64, MAX_WALK_NODES = 1_000_000;

/** Options count only as own fields: an Object.create base never supplies a setting. */
function optionField(options: object, key: string): unknown {
  return Object.hasOwn(options, key) ? ownField(options, key as never) as unknown : undefined;
}

const invalidOption = (): PersistentResponseCacheError => new PersistentResponseCacheError("invalid_option", "initialize");

function nameChar(code: number, allowSeparators: boolean): boolean {
  const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  const digit = code >= 48 && code <= 57;
  return letter || digit || code === 95 || (allowSeparators && (code === 58 || code === 45));
}

/** Namespace and prefix: 1 to 64 characters of A-Z a-z 0-9 : _ - (character loop, no regex). */
function labelOption(options: object, key: string, fallback: string): string {
  const value = optionField(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length < 1 || value.length > 64) throw invalidOption();
  for (let index = 0; index < value.length; index += 1) {
    if (!nameChar(value.charCodeAt(index), true)) throw invalidOption();
  }
  return value;
}

/** Table identifier: 1 to 63 characters, letter or _ first, then letters, digits, _. */
function tableOption(options: object, fallback: string): string {
  const value = optionField(options, "table");
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length < 1 || value.length > 63) throw invalidOption();
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (!nameChar(code, false) || (index === 0 && code >= 48 && code <= 57)) throw invalidOption();
  }
  return value;
}

function integerOption(options: object, key: string, fallback: number, min: number, max: number): number {
  const value = optionField(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw invalidOption();
  return value;
}

/** A boolean switch: undefined is the default (true); anything but true or false is a TypeError naming only the class and option. */
function booleanOption(options: object, key: string, factory: string): boolean {
  const value = optionField(options, key);
  if (value === undefined) return true;
  if (typeof value !== "boolean") throw new TypeError(`${factory}: ${key} must be true or false.`);
  return value;
}

function clockOption(options: object): () => number {
  const value = optionField(options, "now");
  if (value === undefined) return Date.now;
  if (typeof value !== "function") throw invalidOption();
  return value as () => number;
}

function optionsObject(options: unknown): object {
  if (options === null || typeof options !== "object") throw invalidOption();
  return options;
}

interface Common { namespace: string; ttlSeconds: number; maxResponseBytes: number; failOpen: boolean }
function commonOptions(options: object, factory: string): Common {
  return {
    namespace: labelOption(options, "namespace", "default"),
    ttlSeconds: integerOption(options, "ttlSeconds", DEFAULT_TTL, 1, MAX_TTL),
    maxResponseBytes: integerOption(options, "maxResponseBytes", DEFAULT_BYTES, MIN_BYTES, MAX_BYTES),
    failOpen: booleanOption(options, "failOpen", factory)
  };
}

function sqliteHandle(options: object): PersistentCacheSqliteDatabase {
  const database = optionField(options, "database");
  if (database === null || typeof database !== "object") throw invalidOption();
  return database as PersistentCacheSqliteDatabase;
}

function redisHandle(options: object): PersistentCacheRedisClient {
  const client = optionField(options, "client");
  if (client === null || typeof client !== "object" || typeof ownField(client, "command" as never) !== "function") throw invalidOption();
  return client as PersistentCacheRedisClient;
}

function invalidInput(operation: PersistentResponseCacheOperation): PersistentResponseCacheError {
  return new PersistentResponseCacheError("invalid_input", operation);
}

function checkText(value: unknown, max: number, operation: PersistentResponseCacheOperation): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw invalidInput(operation);
  return value;
}

function checkVector(value: unknown, operation: PersistentResponseCacheOperation): number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8_192) throw invalidInput(operation);
  const copy: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    if (typeof item !== "number" || !Number.isFinite(item)) throw invalidInput(operation);
    copy.push(item);
  }
  return copy;
}

/**
 * Run one backend operation. Driver failures and corrupt entries become a miss or a no-op under
 * failOpen, else a payload-free typed error. Invalid input must be thrown before calling this.
 */
async function guarded<T>(failOpen: boolean, operation: PersistentResponseCacheOperation, fallback: T, run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (caught) {
    if (failOpen) return fallback;
    if (caught instanceof PersistentResponseCacheError) throw new PersistentResponseCacheError(caught.code, operation);
    throw new PersistentResponseCacheError("store_failed", operation);
  }
}

class Unstorable extends Error {}

// Bounded walk that accepts only plain objects, arrays, strings, finite numbers, booleans and null.
// Copy of the idea behind isolatedResponse in model-response-cache.ts (kept private there): own
// fields are read with ownField so nothing inherited from Object.prototype is trusted.
function walk(value: unknown, depth: number, budget: { nodes: number }): unknown {
  budget.nodes += 1;
  if (budget.nodes > MAX_WALK_NODES || depth > MAX_WALK_DEPTH) throw new Unstorable();
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Unstorable();
    return value;
  }
  if (typeof value !== "object") throw new Unstorable();
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new Unstorable();
    const copy: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw new Unstorable();
      const item = ownField(value, index);
      if (item === undefined) throw new Unstorable();
      copy.push(walk(item, depth + 1, budget));
    }
    return copy;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Unstorable();
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    const item = ownField(value, key);
    if (item !== undefined) copy[key] = walk(item, depth + 1, budget);
  }
  return copy;
}

const CONTRACT_FIELDS = ["content", "toolCalls", "handoff", "learningSignals", "usage", "decline", "gatewayEvidence",
  "metadata", "raw", "logprobs"];

/** Plain-JSON copy of a response, or undefined when it cannot be stored faithfully. */
function plainResponse(response: unknown): Record<string, unknown> | undefined {
  if (response === null || typeof response !== "object") return undefined;
  try {
    const budget = { nodes: 0 };
    const fields = Object.create(null) as Record<string, unknown>;
    for (const key of new Set([...Object.keys(response), ...CONTRACT_FIELDS])) {
      const value = ownField(response, key as never) as unknown;
      if (value === undefined) continue;
      try {
        fields[key] = walk(value, 1, budget);
      } catch (caught) {
        if (!(caught instanceof Unstorable) || key !== "raw") throw caught;
      }
    }
    const content = fields.content;
    return typeof content === "string" || Array.isArray(content) ? fields : undefined;
  } catch {
    return undefined;
  }
}

function responseJson(response: unknown, maxBytes: number): string | undefined {
  const plain = plainResponse(response);
  if (plain === undefined) return undefined;
  const json = JSON.stringify(plain);
  return Buffer.byteLength(json, "utf8") > maxBytes ? undefined : json;
}

function decodeResponse(raw: unknown, maxBytes: number): ModelResponse | undefined {
  // UTF-8 bytes are never fewer than UTF-16 code units, so this bounds the parse input.
  if (typeof raw !== "string" || raw.length > maxBytes) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  return responseOf(parsed);
}

function responseOf(parsed: unknown): ModelResponse | undefined {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const content = field(parsed, "content");
  return typeof content === "string" || Array.isArray(content) ? parsed as ModelResponse : undefined;
}

const corrupt = (operation: PersistentResponseCacheOperation): PersistentResponseCacheError =>
  new PersistentResponseCacheError("corrupt_entry", operation);

const digestOf = (value: string): string => sha256Hex(value);

/**
 * Model response cache on Redis: one string key per response, `SET key json EX ttl`.
 * Keys reach Redis only as a SHA-256 digest of namespace and key. The caller owns the client.
 */
export class RedisModelResponseCache implements ModelResponseCache {
  private readonly client: PersistentCacheRedisClient;
  private readonly base: string;
  private readonly settings: Common;

  /** Validate every option before any command runs; out-of-range values throw invalid_option, a non-boolean failOpen a TypeError. */
  constructor(options: RedisModelResponseCacheOptions) {
    const own = optionsObject(options);
    this.client = redisHandle(own);
    this.base = `${labelOption(own, "prefix", "omega")}:model-response:`;
    this.settings = commonOptions(own, "RedisModelResponseCache");
  }

  /** Return a fresh response or undefined on a miss, expiry, or (failOpen) a failed or corrupt read. */
  async get(key: string): Promise<ModelResponse | undefined> {
    const name = this.redisKey(checkText(key, 512, "get"));
    return guarded(this.settings.failOpen, "get", undefined, async () => {
      const raw = await this.client.command(["GET", name]);
      if (raw === null || raw === undefined) return undefined;
      const response = decodeResponse(raw, this.settings.maxResponseBytes);
      if (response === undefined && !this.settings.failOpen) throw corrupt("get");
      return response;
    });
  }

  /** Store a response; an unstorable or oversize response resolves without writing. */
  async set(key: string, response: ModelResponse): Promise<void> {
    const name = this.redisKey(checkText(key, 512, "set"));
    const json = responseJson(response, this.settings.maxResponseBytes);
    if (json === undefined) return;
    await guarded(this.settings.failOpen, "set", undefined, async () => {
      await this.client.command(["SET", name, json, "EX", String(this.settings.ttlSeconds)]);
    });
  }

  private redisKey(key: string): string {
    return `${this.base}${digestOf(`${this.settings.namespace}\u0000${key}`)}`;
  }
}

const SQLITE_RESPONSE_INDEX = (table: string): string => `"omega_resp_${digestOf(table).slice(0, 40)}_idx"`;

interface SqliteBase { database: PersistentCacheSqliteDatabase; relation: string; index: string; createTable: boolean; now: () => number }
function sqliteBase(options: object, defaultTable: string, factory: string): SqliteBase {
  const database = sqliteHandle(options);
  const table = tableOption(options, defaultTable);
  const createTable = booleanOption(options, "createTable", factory);
  return { database, relation: `"${table}"`, index: SQLITE_RESPONSE_INDEX(table), createTable, now: clockOption(options) };
}

function transaction(database: PersistentCacheSqliteDatabase, body: () => void): void {
  let began = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    began = true;
    body();
    database.exec("COMMIT");
  } catch (caught) {
    // A failed BEGIN may mean the caller owns a transaction: never roll that one back.
    if (began) {
      try { database.exec("ROLLBACK"); } catch { /* Never expose rollback errors. */ }
    }
    throw caught;
  }
}

function field(row: unknown, key: string): unknown {
  return row !== null && typeof row === "object" ? ownField(row, key as never) as unknown : undefined;
}

function milliseconds(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error();
  return value;
}

/**
 * Model response cache on SQLite (node:sqlite or any structurally similar handle).
 * Rows hold SHA-256 digests of namespace and key plus the response JSON. Writes own their
 * transaction and must not run inside a caller's active transaction. Synchronous database work
 * sits behind the asynchronous cache contract. The caller owns the database lifecycle.
 */
export class SqliteModelResponseCache implements ModelResponseCache {
  private readonly base: SqliteBase;
  private readonly settings: Common;
  private readonly maxEntries: number;

  /** Validate every option before any statement runs; out-of-range values throw invalid_option, a non-boolean failOpen or createTable a TypeError. */
  constructor(options: SqliteModelResponseCacheOptions) {
    const own = optionsObject(options);
    this.base = sqliteBase(own, "omega_model_response_cache", "SqliteModelResponseCache");
    this.settings = commonOptions(own, "SqliteModelResponseCache");
    this.maxEntries = integerOption(own, "maxEntries", 100_000, 1, 10_000_000);
  }

  /** Return a fresh response or undefined on a miss, expiry (the row is deleted), or a failed or corrupt read. */
  async get(key: string): Promise<ModelResponse | undefined> {
    const keyDigest = digestOf(checkText(key, 512, "get"));
    const namespace = digestOf(this.settings.namespace);
    return guarded(this.settings.failOpen, "get", undefined, () => {
      this.ensureTable();
      const { database, relation, now } = this.base;
      const rows = database.prepare(`SELECT "response", "expires_at" FROM ${relation} WHERE "namespace" = ? AND "key" = ?`)
        .all(namespace, keyDigest);
      if (rows.length === 0) return undefined;
      const expiresAt = milliseconds(field(rows[0], "expires_at"));
      const current = now();
      if (expiresAt <= current) {
        // Only an expired row: a fresh one another writer stored since the SELECT stays.
        database.prepare(`DELETE FROM ${relation} WHERE "namespace" = ? AND "key" = ? AND "expires_at" <= ?`)
          .run(namespace, keyDigest, current);
        return undefined;
      }
      const response = decodeResponse(field(rows[0], "response"), this.settings.maxResponseBytes);
      if (response === undefined && !this.settings.failOpen) throw corrupt("get");
      return response;
    });
  }

  /** Upsert a response, drop expired rows, and delete this namespace's oldest rows beyond maxEntries, in one transaction. */
  async set(key: string, response: ModelResponse): Promise<void> {
    const keyDigest = digestOf(checkText(key, 512, "set"));
    const json = responseJson(response, this.settings.maxResponseBytes);
    if (json === undefined) return;
    const namespace = digestOf(this.settings.namespace);
    await guarded(this.settings.failOpen, "set", undefined, () => {
      this.ensureTable();
      const { database, relation, now } = this.base;
      const written = now();
      transaction(database, () => {
        database.prepare(`DELETE FROM ${relation} WHERE "namespace" = ? AND "expires_at" <= ?`).run(namespace, written);
        // Delete then insert, so rowid order is write order and eviction drops the oldest write.
        database.prepare(`DELETE FROM ${relation} WHERE "namespace" = ? AND "key" = ?`).run(namespace, keyDigest);
        database.prepare(`INSERT INTO ${relation} ("namespace", "key", "response", "written_at", "expires_at") VALUES (?, ?, ?, ?, ?)`)
          .run(namespace, keyDigest, json, written, written + this.settings.ttlSeconds * 1000);
        database.prepare(`DELETE FROM ${relation} WHERE "namespace" = ? AND rowid IN `
          + `(SELECT rowid FROM ${relation} WHERE "namespace" = ? ORDER BY rowid DESC LIMIT -1 OFFSET ?)`)
          .run(namespace, namespace, this.maxEntries);
      });
    });
  }

  private ensureTable(): void {
    if (!this.base.createTable) return;
    const { database, relation, index } = this.base;
    // DDL can be rolled back by a caller transaction; recheck rather than cache its completion.
    database.exec(`CREATE TABLE IF NOT EXISTS ${relation} ("namespace" TEXT NOT NULL, "key" TEXT NOT NULL, "response" TEXT NOT NULL, `
      + `"written_at" INTEGER NOT NULL, "expires_at" INTEGER NOT NULL, PRIMARY KEY ("namespace", "key"))`);
    database.exec(`CREATE INDEX IF NOT EXISTS ${index} ON ${relation} ("namespace", "expires_at")`);
  }
}

/** Lua for one atomic list update; ARGV: entry JSON, max entries, ttl seconds. */
const REDIS_SEMANTIC_ADD_SCRIPT = `
redis.call('LPUSH', KEYS[1], ARGV[1])
redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[2]) - 1)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return 1`;

interface SemanticEntry { id: string; vector: number[]; response: ModelResponse }

function checkSearch(partition: string, vector: readonly number[], options: { readonly k: number; readonly minScore: number }) {
  checkText(partition, 256, "search");
  const checked = checkVector(vector, "search");
  const k: unknown = options === null || typeof options !== "object" ? undefined : ownField(options, "k");
  const minScore: unknown = options === null || typeof options !== "object" ? undefined : ownField(options, "minScore");
  if (typeof k !== "number" || !Number.isInteger(k) || k < 1 || k > 100) throw invalidInput("search");
  if (typeof minScore !== "number" || !(minScore >= -1 && minScore <= 1)) throw invalidInput("search");
  return { vector: checked, k, minScore };
}

function checkAdd(partition: string, entry: { id: string; vector: number[]; response: ModelResponse }, maxBytes: number) {
  checkText(partition, 256, "add");
  if (entry === null || typeof entry !== "object") throw invalidInput("add");
  const id = checkText(ownField(entry, "id"), 256, "add");
  const vector = checkVector(ownField(entry, "vector"), "add");
  return { id, vector, json: responseJson(ownField(entry, "response"), maxBytes) };
}

function cosine(a: readonly number[], b: readonly number[]): number | undefined {
  if (a.length !== b.length) return undefined;
  let dot = 0, normA = 0, normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    normA += a[index]! * a[index]!;
    normB += b[index]! * b[index]!;
  }
  if (normA === 0 || normB === 0) return undefined;
  const score = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : undefined;
}

/** Scan oldest-first entries; best first, ties keep insertion order (stable sort). */
function rank(entries: readonly SemanticEntry[], vector: readonly number[], k: number, minScore: number): SemanticSearchHit[] {
  const hits: SemanticSearchHit[] = [];
  for (const entry of entries) {
    const score = cosine(vector, entry.vector);
    if (score !== undefined && score >= minScore) hits.push({ id: entry.id, score, response: entry.response });
  }
  hits.sort((left, right) => right.score - left.score);
  return hits.slice(0, k);
}

function vectorOf(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8_192) return undefined;
  for (const item of value) if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
  return value as number[];
}

function decodeEntry(raw: unknown, maxBytes: number): SemanticEntry | undefined {
  // The entry holds a vector besides the response, so allow it room over the response cap.
  if (typeof raw !== "string" || raw.length > maxBytes + 8_192 * 32) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const id = field(parsed, "id");
  const vector = vectorOf(field(parsed, "vector"));
  const response = responseOf(field(parsed, "response"));
  if (typeof id !== "string" || vector === undefined || response === undefined) return undefined;
  return { id, vector, response };
}

/**
 * Semantic response store on Redis: one LIST per partition digest, written with LPUSH, LTRIM and
 * EXPIRE in one EVAL. Search reads at most maxEntriesPerPartition entries and scores them by
 * cosine in JavaScript; there is no vector index. The caller owns the client.
 */
export class RedisSemanticCacheStore implements SemanticStoreShape {
  private readonly client: PersistentCacheRedisClient;
  private readonly base: string;
  private readonly settings: Common;
  private readonly maxEntriesPerPartition: number;

  /** Validate every option before any command runs; a non-boolean failOpen is a TypeError. */
  constructor(options: RedisSemanticCacheStoreOptions) {
    const own = optionsObject(options);
    this.client = redisHandle(own);
    this.base = `${labelOption(own, "prefix", "omega")}:semantic-response:`;
    this.settings = commonOptions(own, "RedisSemanticCacheStore");
    this.maxEntriesPerPartition = integerOption(own, "maxEntriesPerPartition", 1_000, 1, 10_000);
  }

  /** Entries of this partition with the same vector length, best cosine first, at most k, at or above minScore. */
  async search(partition: string, vector: readonly number[], options: { readonly k: number; readonly minScore: number }): Promise<SemanticSearchHit[]> {
    const query = checkSearch(partition, vector, options);
    const name = this.listKey(partition);
    return guarded(this.settings.failOpen, "search", [], async () => {
      const rows = await this.client.command(["LRANGE", name, "0", String(this.maxEntriesPerPartition - 1)]);
      if (rows === null || rows === undefined) return [];
      if (!Array.isArray(rows)) throw corrupt("search");
      const seen = new Set<string>();
      const newestFirst: SemanticEntry[] = [];
      for (const row of rows as unknown[]) {
        const entry = decodeEntry(row, this.settings.maxResponseBytes);
        if (entry === undefined) {
          if (!this.settings.failOpen) throw corrupt("search");
          continue;
        }
        if (seen.has(entry.id)) continue; // a newer entry with this id wins
        seen.add(entry.id);
        newestFirst.push(entry);
      }
      return rank(newestFirst.reverse(), query.vector, query.k, query.minScore);
    });
  }

  /** Add an entry; an unstorable or oversize response resolves without writing. */
  async add(partition: string, entry: { id: string; vector: number[]; response: ModelResponse }): Promise<void> {
    const checked = checkAdd(partition, entry, this.settings.maxResponseBytes);
    if (checked.json === undefined) return;
    const name = this.listKey(partition);
    const row = `{"id":${JSON.stringify(checked.id)},"vector":${JSON.stringify(checked.vector)},"response":${checked.json}}`;
    await guarded(this.settings.failOpen, "add", undefined, async () => {
      await this.client.command(["EVAL", REDIS_SEMANTIC_ADD_SCRIPT, "1", name, row,
        String(this.maxEntriesPerPartition), String(this.settings.ttlSeconds)]);
    });
  }

  private listKey(partition: string): string {
    return `${this.base}${digestOf(`${this.settings.namespace}\u0000${partition}`)}`;
  }
}

/**
 * Semantic response store on SQLite: rows by namespace digest, partition digest and entry id.
 * Search reads at most maxEntriesPerPartition rows and scores them by cosine in JavaScript.
 * Writes own their transaction. The caller owns the database lifecycle.
 */
export class SqliteSemanticCacheStore implements SemanticStoreShape {
  private readonly base: SqliteBase;
  private readonly settings: Common;
  private readonly maxEntriesPerPartition: number;

  /** Validate every option before any statement runs; a non-boolean failOpen or createTable is a TypeError. */
  constructor(options: SqliteSemanticCacheStoreOptions) {
    const own = optionsObject(options);
    this.base = sqliteBase(own, "omega_semantic_response_cache", "SqliteSemanticCacheStore");
    this.settings = commonOptions(own, "SqliteSemanticCacheStore");
    this.maxEntriesPerPartition = integerOption(own, "maxEntriesPerPartition", 1_000, 1, 10_000);
  }

  /** Entries of this partition with the same vector length, best cosine first, at most k, at or above minScore. */
  async search(partition: string, vector: readonly number[], options: { readonly k: number; readonly minScore: number }): Promise<SemanticSearchHit[]> {
    const query = checkSearch(partition, vector, options);
    const namespace = digestOf(this.settings.namespace), partitionDigest = digestOf(partition);
    return guarded(this.settings.failOpen, "search", [], () => {
      this.ensureTable();
      const { database, relation, now } = this.base;
      const rows = database.prepare(`SELECT "id", "vector", "response", "expires_at" FROM ${relation} `
        + `WHERE "namespace" = ? AND "partition" = ? ORDER BY rowid ASC LIMIT ?`)
        .all(namespace, partitionDigest, this.maxEntriesPerPartition);
      const entries: SemanticEntry[] = [];
      const current = now();
      for (const row of rows) {
        if (milliseconds(field(row, "expires_at")) <= current) continue;
        const entry = decodeEntry(
          `{"id":${JSON.stringify(field(row, "id"))},"vector":${String(field(row, "vector"))},"response":${String(field(row, "response"))}}`,
          this.settings.maxResponseBytes);
        if (entry === undefined) {
          if (!this.settings.failOpen) throw corrupt("search");
          continue;
        }
        entries.push(entry);
      }
      return rank(entries, query.vector, query.k, query.minScore);
    });
  }

  /** Add an entry, replacing one with the same id, then trim the partition to its newest maxEntriesPerPartition. */
  async add(partition: string, entry: { id: string; vector: number[]; response: ModelResponse }): Promise<void> {
    const checked = checkAdd(partition, entry, this.settings.maxResponseBytes);
    if (checked.json === undefined) return;
    const namespace = digestOf(this.settings.namespace), partitionDigest = digestOf(partition);
    await guarded(this.settings.failOpen, "add", undefined, () => {
      this.ensureTable();
      const { database, relation, now } = this.base;
      const written = now();
      transaction(database, () => {
        database.prepare(`DELETE FROM ${relation} WHERE "namespace" = ? AND "partition" = ? AND "expires_at" <= ?`)
          .run(namespace, partitionDigest, written);
        database.prepare(`DELETE FROM ${relation} WHERE "namespace" = ? AND "partition" = ? AND "id" = ?`)
          .run(namespace, partitionDigest, checked.id);
        database.prepare(`INSERT INTO ${relation} ("namespace", "partition", "id", "vector", "response", "written_at", "expires_at") `
          + `VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(namespace, partitionDigest, checked.id, JSON.stringify(checked.vector), checked.json, written,
            written + this.settings.ttlSeconds * 1000);
        database.prepare(`DELETE FROM ${relation} WHERE "namespace" = ? AND "partition" = ? AND rowid IN `
          + `(SELECT rowid FROM ${relation} WHERE "namespace" = ? AND "partition" = ? ORDER BY rowid DESC LIMIT -1 OFFSET ?)`)
          .run(namespace, partitionDigest, namespace, partitionDigest, this.maxEntriesPerPartition);
      });
    });
  }

  private ensureTable(): void {
    if (!this.base.createTable) return;
    const { database, relation, index } = this.base;
    database.exec(`CREATE TABLE IF NOT EXISTS ${relation} ("namespace" TEXT NOT NULL, "partition" TEXT NOT NULL, "id" TEXT NOT NULL, `
      + `"vector" TEXT NOT NULL, "response" TEXT NOT NULL, "written_at" INTEGER NOT NULL, "expires_at" INTEGER NOT NULL)`);
    database.exec(`CREATE INDEX IF NOT EXISTS ${index} ON ${relation} ("namespace", "partition")`);
  }
}
