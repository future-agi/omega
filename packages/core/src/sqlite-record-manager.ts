import { ownField, regExpExec } from "./own-fields.js";
import type { SqliteThreadStoreDatabase } from "./sqlite-thread-store.js";
import type { RecordManager } from "./vector-indexing.js";

/** Structural node:sqlite DatabaseSync-like handle. The caller opens and closes the connection. */
export type SqliteRecordManagerDatabase = SqliteThreadStoreDatabase;

type Operation = "initialize" | "update" | "exists" | "listKeys" | "deleteKeys" | "now";

/** Payload-free failure; never retains the database or clock exception, SQL, or bound values. */
export class SqliteRecordManagerError extends Error {
  /** Operation that failed. */
  readonly operation: Operation;
  /** Stable failure category, independent of the driver. */
  readonly code: "database_error" | "clock_error";

  /** Construct a diagnostic from operation and category only. */
  constructor(operation: Operation, code: SqliteRecordManagerError["code"]) {
    super(`Record manager ${operation} failed.`);
    this.name = "SqliteRecordManagerError";
    this.operation = operation;
    this.code = code;
  }
}

type Filter = { before?: number; groupIds?: (string | null)[] };
type Statement = ReturnType<SqliteRecordManagerDatabase["prepare"]>;

function field<T extends object, K extends keyof T>(options: T, key: K): T[K] | undefined {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new TypeError("expected options object");
  return Object.hasOwn(options, key) ? options[key] : undefined;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("expected nonempty string");
  return value;
}

function time(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError("timestamp must be finite");
  return value;
}

// JSON string literals are reversible SQLite TEXT even for embedded NULs and lone surrogates.
// The literal null represents the null group, distinct from every encoded string.
function identifiers(value: unknown, allowNull = false): string[] {
  if (!Array.isArray(value)) throw new TypeError("expected identifier array");
  return Array.from({ length: value.length }, (_, i) => {
    if (!Object.hasOwn(value, i)) throw new TypeError("identifier arrays must not have holes");
    const item: unknown = value[i];
    return JSON.stringify(allowNull && item === null ? null : text(item));
  });
}

function predicate(options: Filter): { sql: string; params: (string | number)[] } {
  const clauses = [], params: (string | number)[] = [];
  const before = field(options, "before");
  if (before !== undefined) {
    clauses.push("updated < ?");
    params.push(time(before));
  }
  const groupIds = field(options, "groupIds");
  if (groupIds !== undefined) {
    // One bound value even for very large source sets; an empty array selects nothing.
    clauses.push("group_id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(identifiers(groupIds, true)));
  }
  return { sql: clauses.join(" AND ") || "1", params };
}

// Native SQLite methods live on class prototypes and require their original receiver.
function capture<K extends string, T extends Record<K, (...args: never[]) => unknown>>(receiver: T, key: K) {
  const method = ownField(receiver, key);
  if (typeof method !== "function") throw new TypeError("invalid SQLite handle");
  return (...args: Parameters<T[K]>): ReturnType<T[K]> => Reflect.apply(method, receiver, args) as ReturnType<T[K]>;
}

/**
 * Durable timestamped (key, group) memberships in a caller-owned SQLite database.
 * Managers with the same table and namespace share state. Writes own their transaction;
 * do not nest them in caller transactions. As with indexDocuments, serialize indexing runs
 * for the same vector collection. Supply a consistent clock across processes and restarts.
 */
export class SqliteRecordManager implements RecordManager {
  /** Logical collection; every lookup and mutation is scoped to this namespace. */
  readonly namespace: string;
  private readonly scope: string;
  private readonly table: string;
  private readonly createTable: boolean;
  private readonly clock: () => number;
  private readonly exec: SqliteRecordManagerDatabase["exec"];
  private readonly prepare: (sql: string) => Statement;

  /** Create a manager; schema creation is lazy and enabled by default, and the clock defaults to Date.now. */
  constructor(options: {
    database: SqliteRecordManagerDatabase; namespace: string; table?: string; createTable?: boolean; now?: () => number;
  }) {
    this.namespace = text(field(options, "namespace"));
    this.scope = JSON.stringify(this.namespace);
    const tableValue = field(options, "table");
    const table = tableValue === undefined ? "omega_index_records" : tableValue;
    if (typeof table !== "string" || regExpExec(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, table)?.[0] !== table) {
      throw new TypeError("table must be a valid SQLite identifier");
    }
    this.table = `"${table}"`;
    const create = field(options, "createTable");
    if (create !== undefined && typeof create !== "boolean") throw new TypeError("createTable must be a boolean");
    this.createTable = create ?? true;
    const clock = field(options, "now");
    if (clock !== undefined && typeof clock !== "function") throw new TypeError("now must be a function");
    this.clock = clock ?? Date.now;
    const db = field(options, "database");
    if (!db || typeof db !== "object") throw new TypeError("database must be a SQLite handle");
    try {
      this.exec = capture(db, "exec");
      this.prepare = capture(db, "prepare");
    } catch { throw new SqliteRecordManagerError("initialize", "database_error"); }
  }

  /** Read the finite clock in application-defined units (milliseconds by default). */
  async now(): Promise<number> {
    let value: number;
    try { value = Reflect.apply(this.clock, undefined, []); }
    catch { throw new SqliteRecordManagerError("now", "clock_error"); }
    return time(value);
  }

  /** Atomically refresh each supplied membership without changing other groups or key order. */
  async update(input: string[], options: { groupIds: (string | null)[]; timeAtLeast?: number }): Promise<void> {
    const keys = identifiers(input), groups = identifiers(field(options, "groupIds"), true);
    if (keys.length !== groups.length) throw new TypeError("groupIds must match keys length");
    const minimum = field(options, "timeAtLeast");
    const floor = minimum === undefined ? undefined : time(minimum);
    const stamp = await this.now();
    if (floor !== undefined && stamp < floor) throw new Error("clock is below timeAtLeast");
    this.access("update", () => {
      // The first membership's INTEGER PRIMARY KEY is the key's insertion position. Subsequent
      // memberships copy that position so removing the first one cannot reorder the key.
      const insert = capture(this.prepare(`INSERT INTO ${this.table} (scope, key, group_id, updated, position)
        VALUES (?, ?, ?, ?, (SELECT coalesce(position, id) FROM ${this.table} WHERE scope = ? AND key = ? LIMIT 1))
        ON CONFLICT(scope, key, group_id) DO UPDATE SET updated = excluded.updated`), "run");
      keys.forEach((key, i) => insert(this.scope, key, groups[i], stamp, this.scope, key));
    });
  }

  /** Return existence flags in input order, including duplicate keys. */
  async exists(input: string[]): Promise<boolean[]> {
    const keys = identifiers(input);
    return this.access("exists", () => {
      const find = capture(this.prepare(`SELECT 1 FROM ${this.table} WHERE scope = ? AND key = ? LIMIT 1`), "all");
      return keys.map(key => find(this.scope, key).length > 0);
    });
  }

  /** Select unique keys in insertion order, testing either any or every membership against both filters. */
  async listKeys(options: Filter & { allMemberships?: boolean } = {}): Promise<string[]> {
    const { sql, params } = predicate(options);
    const all = field(options, "allMemberships");
    if (all !== undefined && typeof all !== "boolean") throw new TypeError("allMemberships must be a boolean");
    return this.access("listKeys", () => {
      const read = capture(this.prepare(`SELECT key FROM ${this.table} WHERE scope = ? GROUP BY key
        HAVING ${all ? "min" : "max"}(${sql}) ORDER BY min(coalesce(position, id))`), "all");
      return read(this.scope, ...params).map(row => {
        if (!row || typeof row !== "object" || !Object.hasOwn(row, "key")) throw new Error();
        const raw = (row as Record<string, unknown>).key;
        return text(JSON.parse(text(raw)));
      });
    });
  }

  /** Atomically remove matching memberships of the supplied keys, retaining unmatched memberships. */
  async deleteKeys(input: string[], options: Filter = {}): Promise<void> {
    const keys = identifiers(input), { sql, params } = predicate(options);
    this.access("deleteKeys", () => {
      const remove = capture(this.prepare(`DELETE FROM ${this.table} WHERE scope = ? AND key = ? AND ${sql}`), "run");
      for (const key of keys) remove(this.scope, key, ...params);
    });
  }

  private access<T>(operation: "update" | "exists" | "listKeys" | "deleteKeys", work: () => T): T {
    if (this.createTable) {
      try {
        this.exec(`CREATE TABLE IF NOT EXISTS ${this.table} (id INTEGER PRIMARY KEY, scope TEXT NOT NULL,
          key TEXT NOT NULL, group_id TEXT NOT NULL, updated REAL NOT NULL, position INTEGER, UNIQUE(scope, key, group_id))`);
      } catch { throw new SqliteRecordManagerError("initialize", "database_error"); }
    }
    let began = false;
    try {
      if (operation === "update" || operation === "deleteKeys") {
        this.exec("BEGIN IMMEDIATE");
        began = true;
      }
      const result = work();
      if (began) this.exec("COMMIT");
      return result;
    } catch {
      if (began) { // A failed BEGIN may mean the transaction belongs to someone else.
        try { this.exec("ROLLBACK"); } catch { /* Do not retain the rollback exception. */ }
      }
      throw new SqliteRecordManagerError(operation, "database_error");
    }
  }
}
