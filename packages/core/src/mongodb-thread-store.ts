import { threadCount, threadReadLimit, type ThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

/** Cursor surface the store needs. The `mongodb` driver's `FindCursor` satisfies it. */
export interface MongoThreadCursor {
  /** Order the results by one or more fields. */
  sort(spec: Record<string, 1 | -1>): MongoThreadCursor;
  /** Return at most `n` documents. */
  limit(n: number): MongoThreadCursor;
  /** Read the remaining documents. */
  toArray(): Promise<unknown[]>;
}

/**
 * Structural collection the store needs. `db.collection("omega_threads")` from the `mongodb` driver satisfies it,
 * so this module has no driver dependency. Filters use equality on string and number fields only.
 */
export interface MongoThreadCollection {
  /** Find documents whose fields equal the filter values. */
  find(filter: Record<string, string | number>): MongoThreadCursor;
  /** Insert one document. A unique-index violation must reject with an error whose own `code` is 11000. */
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  /** Delete every document whose fields equal the filter values. */
  deleteMany(filter: Record<string, string | number>): Promise<unknown>;
  /** Replace a batch's messages atomically. Required for a pop that splits a batch. */
  updateOne?(filter: Record<string, string | number>, update: { $set: { messages: string } }): Promise<unknown>;
  /** Create an index; creating an identical index again must succeed. */
  createIndex(spec: Record<string, 1 | -1>, options: { name: string; unique?: boolean }): Promise<unknown>;
}

/** Options of {@link MongoThreadStore}. Each field is read as an own property; inherited values are ignored. */
export interface MongoThreadStoreOptions {
  /** The collection that holds the threads. Required. */
  collection: MongoThreadCollection;
  /** Limit reads to the newest N messages (a non-negative safe integer). Writes keep every message. */
  maxMessages?: number;
  /** Largest serialized batch in bytes, 1024 to 15 MiB. Default 1 MiB. A larger batch is refused whole, not truncated. */
  maxBatchBytes?: number;
  /** Create {@link MONGO_THREAD_INDEXES} once, before first use. Default true. */
  ensureIndexes?: boolean;
  /** Permit destructive edits. Default true; false rejects clear and non-empty pop requests with `disabled`. */
  allowClear?: boolean;
}

/** Failure code of a {@link MongoThreadStoreError}. */
export type MongoThreadStoreErrorCode =
  | "invalid_input"
  | "database_error"
  | "conflict"
  | "corrupt_message"
  | "message_too_large"
  | "disabled";

/**
 * Indexes the store relies on: one unique index over `{ kind, sessionId, seq }`. The unique index is what makes
 * concurrent appends to one session land once each, in one order. Create them yourself when `ensureIndexes` is false.
 */
export const MONGO_THREAD_INDEXES: readonly {
  readonly key: Readonly<Record<string, 1 | -1>>;
  readonly name: string;
  readonly unique: boolean;
}[] = Object.freeze([
  Object.freeze({
    key: Object.freeze({ kind: 1, sessionId: 1, seq: 1 } as const),
    name: "omega_thread_session_seq",
    unique: true
  })
]);

const TURN_KIND = "thread_turn";
const DUPLICATE_KEY = 11000;
const MAX_ATTEMPTS = 5;
const MAX_SESSION_ID_UNITS = 512;
const MIN_BATCH_BYTES = 1024;
const MAX_BATCH_BYTES = 15 * 1024 * 1024;
const DEFAULT_BATCH_BYTES = 1024 * 1024;

type Operation = "initialize" | "append" | "load" | "clear" | "popLast";

// A multi-batch pop shares one ordering with reads and writes through this collection object.
// Clients using other processes or independent handles must coordinate destructive edits externally.
const pending = new WeakMap<MongoThreadCollection, Map<string, Promise<unknown>>>();

/**
 * Payload-free failure of a {@link MongoThreadStore}. The message is fixed text with no driver message or
 * cause, session id or message content.
 */
export class MongoThreadStoreError extends Error {
  /** The own integer `code` of the driver error, when it had one. */
  readonly mongoCode?: number;

  /** Create a fixed public message without retaining the original error or its cause. */
  constructor(readonly operation: Operation, readonly code: MongoThreadStoreErrorCode, error?: unknown) {
    super(`Thread store ${operation} failed.`);
    this.name = "MongoThreadStoreError";
    const mongoCode = driverCode(error);
    if (mongoCode !== undefined) this.mongoCode = mongoCode;
  }
}

/** Own data property of a value; inherited properties and getters are skipped. */
function own(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  try {
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  } catch {
    return undefined;
  }
}

/** The driver error's own `code`, only when it is a safe integer. */
function driverCode(error: unknown): number | undefined {
  const code = own(error, "code");
  return typeof code === "number" && Number.isSafeInteger(code) ? code : undefined;
}

function isMessage(value: unknown): value is Message {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const role = own(value, "role");
  const content = own(value, "content");
  return (role === "system" || role === "developer" || role === "user" || role === "assistant" || role === "tool")
    && (typeof content === "string" || Array.isArray(content));
}

function validSessionId(sessionId: unknown): sessionId is string {
  // BSON strings are UTF-8: an unpaired surrogate would alias a literal replacement character.
  return typeof sessionId === "string" && sessionId.length > 0 && sessionId.length <= MAX_SESSION_ID_UNITS
    && !/[\uD800-\uDFFF]/u.test(sessionId);
}

function booleanOption(options: object, name: "ensureIndexes" | "allowClear"): boolean | undefined {
  const value = own(options, name);
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new TypeError(`MongoThreadStore: ${name} must be true or false.`);
  return value;
}

/**
 * MongoDB thread storage, the counterpart of LangChain's `MongoDBChatMessageHistory`.
 *
 * Storage: one document per append batch, `{ kind: "thread_turn", sessionId, seq, messages }`, where `messages` is the
 * JSON string of the batch and `seq` counts batches of the session from 1. One batch is one `insertOne`, so it is
 * atomic. The unique index on `(kind, sessionId, seq)` makes concurrent appends to one session each land once, in one
 * order: a losing writer re-reads the highest `seq` and retries, up to 5 attempts, then fails with `conflict` and
 * writes nothing. `maxMessages` limits reads only. The caller owns the collection's lifecycle.
 * Session operations through a shared collection handle are serialized in-process. Coordinate destructive edits
 * across independent handles or processes externally. Each batch edit is atomic; a multi-batch pop is not a
 * transaction. After a driver failure, inspect the thread before retrying a pop.
 */
export class MongoThreadStore implements ThreadStore {
  private readonly collection: MongoThreadCollection;
  private readonly maxMessages: number | undefined;
  private readonly maxBatchBytes: number;
  private readonly ensureIndexes: boolean;
  private readonly allowClear: boolean;
  private initialization: Promise<void> | undefined;

  /** Validate every option; a bad option throws a TypeError or RangeError naming it, without its value. */
  constructor(options: MongoThreadStoreOptions) {
    if (options === null || typeof options !== "object") throw new TypeError("options must be an object");
    const collection = own(options, "collection");
    if (collection === null || typeof collection !== "object" && typeof collection !== "function") {
      throw new TypeError("collection must be a MongoDB collection");
    }
    const candidate = collection as Partial<Record<keyof MongoThreadCollection, unknown>>;
    for (const method of ["find", "insertOne", "deleteMany", "createIndex"] as const) {
      if (typeof candidate[method] !== "function") throw new TypeError("collection must be a MongoDB collection");
    }
    this.collection = collection as MongoThreadCollection;
    const maxMessages = own(options, "maxMessages");
    if (maxMessages !== undefined && (typeof maxMessages !== "number" || !Number.isSafeInteger(maxMessages) || maxMessages < 0)) {
      throw new RangeError("maxMessages must be a non-negative safe integer");
    }
    this.maxMessages = maxMessages;
    const maxBatchBytes = own(options, "maxBatchBytes") ?? DEFAULT_BATCH_BYTES;
    if (typeof maxBatchBytes !== "number" || !Number.isInteger(maxBatchBytes)
        || maxBatchBytes < MIN_BATCH_BYTES || maxBatchBytes > MAX_BATCH_BYTES) {
      throw new RangeError("maxBatchBytes must be an integer from 1024 to 15728640");
    }
    this.maxBatchBytes = maxBatchBytes;
    this.ensureIndexes = booleanOption(options, "ensureIndexes") ?? true;
    this.allowClear = booleanOption(options, "allowClear") ?? true;
  }

  /** Load a session's messages oldest first. With `maxMessages`, the newest N, minus any leading assistant messages. */
  async load(sessionId: string, options?: { limit?: number }): Promise<Message[]> {
    if (!validSessionId(sessionId)) throw new MongoThreadStoreError("load", "invalid_input");
    const limit = threadReadLimit(options, this.maxMessages);
    if (limit === 0) return [];
    return this.ordered(sessionId, () => this.read(sessionId, limit));
  }

  private async read(sessionId: string, limit: number | undefined): Promise<Message[]> {
    await this.initialize();
    const limited = limit !== undefined;
    let rows: unknown[];
    try {
      let cursor = this.collection.find({ kind: TURN_KIND, sessionId }).sort({ seq: limited ? -1 : 1 });
      if (limited) cursor = cursor.limit(limit);
      rows = await cursor.toArray();
    } catch (error) {
      throw new MongoThreadStoreError("load", "database_error", error);
    }
    if (!Array.isArray(rows)) throw new MongoThreadStoreError("load", "corrupt_message");
    const turns: Message[][] = [];
    for (const row of rows) {
      const seq = own(row, "seq");
      if (typeof seq !== "number" || !Number.isSafeInteger(seq)) throw new MongoThreadStoreError("load", "corrupt_message");
      turns.push(this.decode(own(row, "messages"), "load"));
    }
    if (limited) turns.reverse();
    let messages = turns.flat();
    if (limited) {
      messages = messages.slice(-limit);
      let start = 0;
      while (start < messages.length && messages[start]?.role === "assistant") start++;
      messages = messages.slice(start);
    }
    return messages;
  }

  /** Validate and snapshot the batch before any await, then store it as one document. */
  async append(sessionId: string, messages: readonly Message[]): Promise<void> {
    if (!validSessionId(sessionId)) throw new MongoThreadStoreError("append", "invalid_input");
    if (!Array.isArray(messages)) throw new MongoThreadStoreError("append", "invalid_input");
    if (messages.length === 0) return;
    let batch: string;
    try {
      const list: unknown[] = [];
      for (let index = 0; index < messages.length; index++) {
        if (!Object.hasOwn(messages, index)) throw new Error();
        const message: unknown = messages[index];
        if (!isMessage(message)) throw new Error();
        list.push(message);
      }
      batch = JSON.stringify(list);
      this.decode(batch, "append"); // what is stored must itself be a valid batch
    } catch {
      throw new MongoThreadStoreError("append", "invalid_input");
    }
    if (Buffer.byteLength(batch, "utf8") > this.maxBatchBytes) throw new MongoThreadStoreError("append", "message_too_large");
    return this.ordered(sessionId, () => this.insert(sessionId, batch));
  }

  private async insert(sessionId: string, batch: string): Promise<void> {
    await this.initialize();
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let top: unknown[];
      try {
        top = await this.collection.find({ kind: TURN_KIND, sessionId }).sort({ seq: -1 }).limit(1).toArray();
      } catch (error) {
        throw new MongoThreadStoreError("append", "database_error", error);
      }
      let seq = 1;
      if (Array.isArray(top) && top.length > 0) {
        const highest = own(top[0], "seq");
        if (typeof highest !== "number" || !Number.isSafeInteger(highest) || highest < 0 || !Number.isSafeInteger(highest + 1)) {
          throw new MongoThreadStoreError("append", "corrupt_message");
        }
        seq = highest + 1;
      }
      try {
        await this.collection.insertOne({ kind: TURN_KIND, sessionId, seq, messages: batch });
        return;
      } catch (error) {
        if (driverCode(error) !== DUPLICATE_KEY) throw new MongoThreadStoreError("append", "database_error", error);
        lastError = error;
      }
    }
    throw new MongoThreadStoreError("append", "conflict", lastError);
  }

  /** Delete every batch of one session, like `MongoDBChatMessageHistory.clear()`. Refused when `allowClear` is false. */
  async clear(sessionId: string): Promise<void> {
    if (!validSessionId(sessionId)) throw new MongoThreadStoreError("clear", "invalid_input");
    if (!this.allowClear) throw new MongoThreadStoreError("clear", "disabled");
    return this.ordered(sessionId, async () => {
      await this.initialize();
      try {
        await this.collection.deleteMany({ kind: TURN_KIND, sessionId });
      } catch (error) {
        throw new MongoThreadStoreError("clear", "database_error", error);
      }
    });
  }

  /** Remove a suffix of raw messages, returning them oldest first, independent of read limits. */
  async popLast(sessionId: string, count: number): Promise<Message[]> {
    if (!validSessionId(sessionId)) throw new MongoThreadStoreError("popLast", "invalid_input");
    if (threadCount(count) === 0) return [];
    if (!this.allowClear) throw new MongoThreadStoreError("popLast", "disabled");
    return this.ordered(sessionId, () => this.popSuffix(sessionId, count));
  }

  private async *newestBatches(scope: { kind: string; sessionId: string }): AsyncGenerator<unknown> {
    try {
      let cursor = this.collection.find(scope).sort({ seq: -1 });
      // Native FindCursor: stream one document per wire batch. Breaking the loop closes the cursor.
      const native = cursor as MongoThreadCursor & Partial<AsyncIterable<unknown>> & {
        batchSize?(size: number): AsyncIterable<unknown>;
      };
      if (typeof native[Symbol.asyncIterator] === "function" && typeof native.batchSize === "function") {
        yield* native.batchSize(1);
        return;
      }
      // Equality-only adapters: batches written by append have consecutive seqs starting at 1.
      // Walk the unique index backwards without materializing a prefix of already-read documents.
      let expected: number | undefined;
      for (;;) {
        const rows = await cursor.limit(1).toArray();
        if (Array.isArray(rows) && !rows.length && expected === undefined) return;
        const row = Array.isArray(rows) ? rows[0] : undefined;
        const seq = own(row, "seq");
        if (typeof seq !== "number" || (expected !== undefined && seq !== expected)) break;
        yield row;
        if (seq <= 1) return;
        expected = seq - 1;
        cursor = this.collection.find({ ...scope, seq: expected });
      }
    } catch (error) {
      throw new MongoThreadStoreError("popLast", "database_error", error);
    }
    throw new MongoThreadStoreError("popLast", "corrupt_message");
  }

  private async popSuffix(sessionId: string, count: number): Promise<Message[]> {
    await this.initialize();
    const scope = { kind: TURN_KIND, sessionId };
    // Decode and check capabilities before changing any row. Only the oldest affected batch can split.
    const edits: { seq: number; keep: string | undefined }[] = [];
    const removed: Message[][] = [];
    for await (const row of this.newestBatches(scope)) {
      const seq = own(row, "seq");
      const raw = own(row, "messages");
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || typeof raw !== "string") {
        throw new MongoThreadStoreError("popLast", "corrupt_message");
      }
      const batch = this.decode(raw, "popLast");
      const split = Math.max(0, batch.length - count);
      if (split && typeof this.collection.updateOne !== "function") throw new MongoThreadStoreError("popLast", "disabled");
      edits.push({ seq, keep: split ? JSON.stringify(batch.slice(0, split)) : undefined });
      removed.push(batch.slice(split));
      count -= batch.length - split;
      if (count === 0) break;
    }
    for (const { seq, keep } of edits) {
      const filter = { ...scope, seq };
      let result: unknown;
      try {
        result = keep === undefined ? await this.collection.deleteMany(filter)
          : await this.collection.updateOne!(filter, { $set: { messages: keep } });
      } catch (error) {
        throw new MongoThreadStoreError("popLast", "database_error", error);
      }
      if (own(result, keep === undefined ? "deletedCount" : "matchedCount") === 0) {
        throw new MongoThreadStoreError("popLast", "conflict");
      }
    }
    return removed.reverse().flat();
  }

  private async ordered<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    let sessions = pending.get(this.collection);
    if (!sessions) pending.set(this.collection, sessions = new Map());
    const previous = sessions.get(sessionId) ?? Promise.resolve();
    const next = previous.then(work, work);
    sessions.set(sessionId, next);
    try {
      return await next;
    } finally {
      if (sessions.get(sessionId) === next) sessions.delete(sessionId);
    }
  }

  private decode(raw: unknown, operation: "append" | "load" | "popLast"): Message[] {
    let parsed: unknown;
    try {
      if (typeof raw !== "string") throw new Error();
      parsed = JSON.parse(raw);
    } catch {
      throw new MongoThreadStoreError(operation, "corrupt_message");
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isMessage)) {
      throw new MongoThreadStoreError(operation, "corrupt_message");
    }
    return parsed;
  }

  private initialize(): Promise<void> {
    if (!this.ensureIndexes) return Promise.resolve();
    this.initialization ??= (async () => {
      for (const index of MONGO_THREAD_INDEXES) {
        try {
          await this.collection.createIndex({ ...index.key }, { name: index.name, unique: index.unique });
        } catch (error) {
          throw new MongoThreadStoreError("initialize", "database_error", error);
        }
      }
    })().catch((error: unknown) => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }
}
