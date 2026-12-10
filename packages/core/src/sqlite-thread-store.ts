import { createHash } from "node:crypto";
import { threadCount, threadReadLimit, type ThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

/** Structural node:sqlite DatabaseSync-like handle; the caller owns its lifecycle. */
export interface SqliteThreadStoreDatabase {
  /** Execute SQL, including transaction and schema statements. */
  exec(sql: string): void;
  /** Prepare a statement with positional parameter bindings. */
  prepare(sql: string): SqliteStatement;
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** Payload-free failure from a database operation or message snapshot/decoding. */
export class SqliteThreadStoreError extends Error {
  /** Create a fixed public message without retaining the original error or its cause. */
  constructor(
    readonly operation: "initialize" | "append" | "load" | "popLast" | "clear",
    readonly code: "database_error" | "corrupt_message"
  ) {
    super(`Thread store ${operation} failed.`);
    this.name = "SqliteThreadStoreError";
  }
}

/**
 * SQLite thread storage with SHA-256 session keys and atomic append batches.
 * Callers serialize each session, namespace ids across tenants, and own the database lifecycle.
 * Operations are synchronous database work behind the asynchronous ThreadStore contract;
 * append and popLast own their transactions and must not run inside a caller's active transaction.
 */
export class SqliteThreadStore implements ThreadStore {
  private readonly database: SqliteThreadStoreDatabase;
  private readonly relation: string;
  private readonly index: string;
  private readonly createTable: boolean;
  private readonly maxMessages: number | undefined;

  /**
   * Table creation defaults on; maxMessages is a non-negative safe integer limiting reads only. `maxMessages` is read
   * as an ordinary property, as the file and Postgres stores read it, so an inherited or getter value counts;
   * `database`, `table` and `createTable` are read only from the options object's own properties.
   */
  constructor(options: {
    database: SqliteThreadStoreDatabase;
    table?: string;
    createTable?: boolean;
    maxMessages?: number;
  }) {
    const table = (Object.hasOwn(options, "table") ? options.table : undefined) ?? "omega_thread_messages";
    const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
    if (typeof table !== "string" || identifier.exec(table)?.[0] !== table) {
      throw new TypeError("table must be a valid SQLite identifier");
    }
    const maxMessages = options.maxMessages;
    this.maxMessages = maxMessages === undefined ? undefined : threadCount(maxMessages);
    const database = Object.hasOwn(options, "database") ? options.database : undefined;
    if (database === undefined || database === null || typeof database !== "object") {
      throw new TypeError("database must be a SQLite database handle");
    }
    this.database = database;
    this.relation = `"${table}"`;
    this.index = `"omega_thread_${createHash("sha256").update(table).digest("hex").slice(0, 40)}_idx"`;
    this.createTable = (Object.hasOwn(options, "createTable") ? options.createTable : undefined) ?? true;
  }

  /** Load fresh messages oldest first, dropping leading assistants only when a limit is configured. */
  async load(sessionId: string, options?: { limit?: number }): Promise<Message[]> {
    const limit = threadReadLimit(options, this.maxMessages);
    const limited = limit !== undefined;
    this.ensureTable();
    let rows: unknown[];
    try {
      const statement = this.database.prepare(
        `SELECT "message" FROM ${this.relation} WHERE "session_id" = ? ORDER BY "id"${limited ? " DESC LIMIT ?" : ""}`
      );
      const key = sessionKey(sessionId);
      rows = limited ? statement.all(key, limit) : statement.all(key);
    } catch {
      throw new SqliteThreadStoreError("load", "database_error");
    }
    let messages: Message[];
    try {
      messages = decodeMessages(rows);
    } catch {
      throw new SqliteThreadStoreError("load", "corrupt_message");
    }
    if (limited) {
      messages.reverse();
      let start = 0;
      while (start < messages.length && messages[start]?.role === "assistant") start++;
      return messages.slice(start);
    }
    return messages;
  }

  /** Snapshot the entire batch before touching the database, then commit all inserts or roll them back. */
  async append(sessionId: string, messages: readonly Message[]): Promise<void> {
    let batch: string[];
    try {
      if (messages.length === 0) return;
      batch = [];
      for (let index = 0; index < messages.length; index++) {
        if (!Object.hasOwn(messages, index)) throw new Error();
        const message: unknown = structuredClone(messages[index]);
        if (!isMessage(message)) throw new Error();
        removeSnapshotPrototypes(message);
        batch.push(JSON.stringify(message));
      }
    } catch {
      throw new SqliteThreadStoreError("append", "corrupt_message");
    }
    this.ensureTable();
    this.transaction("append", () => {
      const key = sessionKey(sessionId);
      const statement = this.database.prepare(
        `INSERT INTO ${this.relation} ("session_id", "message") VALUES (?, ?)`
      );
      for (const message of batch) statement.run(key, message);
    });
  }

  /** Remove the raw suffix in one write transaction; decode before making the edit durable. */
  async popLast(sessionId: string, count: number): Promise<Message[]> {
    if (threadCount(count) === 0) return [];
    this.ensureTable();
    return this.transaction("popLast", () => {
      const key = sessionKey(sessionId);
      const suffix = `FROM ${this.relation} WHERE "session_id" = ? ORDER BY "id" DESC LIMIT ?`;
      const rows = this.database.prepare(`SELECT "message" ${suffix}`).all(key, count);
      const removed = decodeMessages(rows).reverse();
      this.database.prepare(`DELETE FROM ${this.relation} WHERE "id" IN (SELECT "id" ${suffix})`).run(key, count);
      return removed;
    });
  }

  /** Delete a single session without decoding its messages. */
  async clear(sessionId: string): Promise<void> {
    this.ensureTable();
    try {
      this.database.prepare(`DELETE FROM ${this.relation} WHERE "session_id" = ?`).run(sessionKey(sessionId));
    } catch {
      throw new SqliteThreadStoreError("clear", "database_error");
    }
  }

  private transaction<T>(operation: "append" | "popLast", body: () => T): T {
    let began = false;
    try {
      this.database.exec("BEGIN IMMEDIATE");
      began = true;
      const result = body();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      // A failed BEGIN may mean the caller owns a transaction: never roll that transaction back.
      if (began) {
        try { this.database.exec("ROLLBACK"); } catch { /* Never expose rollback errors or payloads. */ }
      }
      throw new SqliteThreadStoreError(operation, error === invalidStoredMessage ? "corrupt_message" : "database_error");
    }
  }

  private ensureTable(): void {
    if (!this.createTable) return;
    // DDL can be rolled back by a caller transaction; recheck rather than cache its completion.
    try {
      this.database.exec(
        `CREATE TABLE IF NOT EXISTS ${this.relation} ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "session_id" TEXT NOT NULL, "message" TEXT NOT NULL)`
      );
      this.database.exec(`CREATE INDEX IF NOT EXISTS ${this.index} ON ${this.relation} ("session_id", "id")`);
    } catch {
      throw new SqliteThreadStoreError("initialize", "database_error");
    }
  }
}

const invalidStoredMessage = Symbol("invalid stored message");

function decodeMessages(rows: unknown[]): Message[] {
  try {
    return rows.map(row => {
      if (row === null || typeof row !== "object") throw invalidStoredMessage;
      const descriptor = Object.getOwnPropertyDescriptor(row, "message");
      const raw: unknown = descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
      if (typeof raw !== "string") throw invalidStoredMessage;
      const message: unknown = JSON.parse(raw);
      if (!isMessage(message)) throw invalidStoredMessage;
      return message;
    });
  } catch {
    throw invalidStoredMessage;
  }
}

function sessionKey(sessionId: string): string {
  // UTF-16 preserves every JavaScript string, including distinct unpaired surrogates.
  return createHash("sha256").update(sessionId, "utf16le").digest("hex");
}

// Only mutate the detached structuredClone, never the caller's messages. Remove every
// prototype so JSON.stringify cannot invoke inherited hooks beneath own toJSON data.
function removeSnapshotPrototypes(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  Object.setPrototypeOf(value, null);
  for (const child of Object.values(value)) removeSnapshotPrototypes(child, seen);
}

// Reject invalid envelopes without imposing a new schema on provider-specific message metadata.
function isMessage(value: unknown): value is Message {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (!Object.hasOwn(value, "role") || !Object.hasOwn(value, "content")) return false;
  const record = value as Record<string, unknown>;
  const role = record.role;
  return (role === "system" || role === "developer" || role === "user" || role === "assistant" || role === "tool")
    && (typeof record.content === "string" || Array.isArray(record.content));
}
