import { ownField, regExpExec } from "./own-fields.js";
import type { PostgresQueryable } from "./postgres-workflow-run-store.js";
import type { RecordManager } from "./vector-indexing.js";

type Operation = "initialize" | "update" | "exists" | "listKeys" | "deleteKeys" | "now";

/** Payload-free failure: it keeps neither the driver's error, its message, the SQL nor any bound value; only a validated SQLSTATE. */
export class PostgresRecordManagerError extends Error {
  /** Operation that failed. */
  readonly operation: Operation;
  /** Stable failure category, independent of the driver. */
  readonly code: "database_error" | "clock_error";
  /** The five-character SQLSTATE of a database failure, when the driver reported one. */
  readonly sqlState?: string;

  /** Construct a diagnostic from the operation and category, and a SQLSTATE read from the failure when it has one. */
  constructor(operation: Operation, code: PostgresRecordManagerError["code"], failure?: unknown) {
    super(`Record manager ${operation} failed.`);
    this.name = "PostgresRecordManagerError";
    this.operation = operation;
    this.code = code;
    let state: unknown;
    try { state = failure !== null && (typeof failure === "object" || typeof failure === "function") ? Object.getOwnPropertyDescriptor(failure, "code")?.value : undefined; } catch { /* Ignore inaccessible diagnostics. */ }
    if (typeof state === "string" && regExpExec(/^[0-9A-Z]{5}$/, state) !== null) this.sqlState = state;
  }
}

type Filter = { before?: number; groupIds?: (string | null)[] };
type Connection = PostgresQueryable & { release(): void };

function field<T extends object, K extends keyof T>(options: T, key: K): T[K] | undefined {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new TypeError("expected options object");
  return Object.hasOwn(options, key) ? ownField(options, key) : undefined;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("expected nonempty string");
  return value;
}

function time(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError("timestamp must be finite");
  return value;
}

function name(value: unknown, label: string): string {
  if (typeof value !== "string" || regExpExec(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, value)?.[0] !== value) {
    throw new TypeError(`${label} must be a valid PostgreSQL identifier`);
  }
  return value;
}

// JSON string literals are reversible PostgreSQL text even for embedded NULs, which text columns refuse, and lone surrogates.
// The literal null represents the null group, distinct from every encoded string.
function identifiers(value: unknown, allowNull = false): string[] {
  if (!Array.isArray(value)) throw new TypeError("expected identifier array");
  return Array.from({ length: value.length }, (_, i) => {
    if (!Object.hasOwn(value, i)) throw new TypeError("identifier arrays must not have holes");
    const item: unknown = value[i];
    return JSON.stringify(allowNull && item === null ? null : text(item));
  });
}

// Placeholders start after the ones the caller already uses; an empty group array selects nothing.
function predicate(options: Filter, used: number): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [], params: unknown[] = [];
  const before = field(options, "before");
  if (before !== undefined) {
    params.push(time(before));
    clauses.push(`updated < $${used + params.length}`);
  }
  const groupIds = field(options, "groupIds");
  if (groupIds !== undefined) {
    params.push(identifiers(groupIds, true));
    clauses.push(`group_id = ANY($${used + params.length}::text[])`);
  }
  return { clauses, params };
}

/**
 * Durable timestamped (key, group) memberships in a caller-owned PostgreSQL database, shared by every worker that uses
 * the same schema, table and namespace. Writes run in one transaction under a per-namespace advisory lock. As with
 * indexDocuments, serialize indexing runs for the same vector collection. By default the timestamp is the database
 * server's clock in milliseconds, so workers on different hosts agree; pass `now` to supply another clock.
 */
export class PostgresRecordManager implements RecordManager {
  /** Logical collection; every lookup and mutation is scoped to this namespace. */
  readonly namespace: string;
  private readonly scope: string;
  private readonly table: string;
  private readonly createTable: boolean;
  private readonly clock: (() => number) | undefined;
  private readonly client: PostgresQueryable;
  private readonly connect: (() => Promise<Connection>) | undefined;
  private ready: Promise<void> | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  /** Create a manager; the table is created lazily unless `createTable` is false, or up front with {@link createSchema}. */
  constructor(options: {
    /** A node-postgres or PGlite client. With no `connect`, it is used for every call, one at a time. */
    client: PostgresQueryable;
    /** Opens a dedicated connection for each write, as a pool does; the manager releases it. */
    connect?: () => Promise<Connection>;
    namespace: string;
    schema?: string;
    table?: string;
    createTable?: boolean;
    /** The clock for `update`, `now` and cleanup times; defaults to the database server's clock in milliseconds. */
    now?: () => number;
  }) {
    this.namespace = text(field(options, "namespace"));
    this.scope = JSON.stringify(this.namespace);
    const schema = field(options, "schema"), table = field(options, "table");
    this.table = `"${schema === undefined ? "public" : name(schema, "schema")}"."${table === undefined ? "omega_index_records" : name(table, "table")}"`;
    const create = field(options, "createTable");
    if (create !== undefined && typeof create !== "boolean") throw new TypeError("createTable must be a boolean");
    this.createTable = create ?? true;
    const clock = field(options, "now");
    if (clock !== undefined && typeof clock !== "function") throw new TypeError("now must be a function");
    this.clock = clock;
    const client = field(options, "client");
    if (!client || typeof client !== "object" || typeof ownField(client, "query") !== "function") throw new TypeError("client must be a PostgreSQL client");
    this.client = client;
    const connect = field(options, "connect");
    if (connect !== undefined && typeof connect !== "function") throw new TypeError("connect must be a function");
    this.connect = connect;
  }

  /** Create the table if it is missing; safe to repeat and to run from several workers at once. */
  async createSchema(): Promise<void> {
    await this.serial(() => this.initialize(true));
  }

  /** Read the finite clock in milliseconds: the supplied clock, else the database server's. */
  async now(): Promise<number> {
    if (this.clock !== undefined) {
      let value: number;
      try { value = Reflect.apply(this.clock, undefined, []); }
      catch { throw new PostgresRecordManagerError("now", "clock_error"); }
      return time(value);
    }
    const rows = await this.read("now", "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now", []);
    const raw = rows[0] !== undefined && Object.hasOwn(rows[0], "now") ? rows[0].now : undefined;
    return time(typeof raw === "string" ? Number(raw) : raw);
  }

  /** Atomically refresh each supplied membership without changing other groups or key order. */
  async update(input: string[], options: { groupIds: (string | null)[]; timeAtLeast?: number }): Promise<void> {
    const keys = identifiers(input), groups = identifiers(field(options, "groupIds"), true);
    if (keys.length !== groups.length) throw new TypeError("groupIds must match keys length");
    const minimum = field(options, "timeAtLeast");
    const floor = minimum === undefined ? undefined : time(minimum);
    const stamp = await this.now();
    if (floor !== undefined && stamp < floor) throw new Error("clock is below timeAtLeast");
    if (keys.length === 0) return;
    await this.write("update", async (client) => {
      // The first membership's id is the key's insertion position. Later memberships copy that position,
      // so removing the first one cannot reorder the key.
      const insert = `INSERT INTO ${this.table} (scope, key, group_id, updated, position)
        VALUES ($1, $2, $3, $4, (SELECT coalesce(position, id) FROM ${this.table} WHERE scope = $1 AND key = $2 LIMIT 1))
        ON CONFLICT (scope, key, group_id) DO UPDATE SET updated = EXCLUDED.updated`;
      for (let i = 0; i < keys.length; i += 1) await client.query(insert, [this.scope, keys[i], groups[i], stamp]);
    });
  }

  /** Return existence flags in input order, including duplicate keys. */
  async exists(input: string[]): Promise<boolean[]> {
    const keys = identifiers(input);
    if (keys.length === 0) return [];
    const rows = await this.read("exists", `SELECT DISTINCT key FROM ${this.table} WHERE scope = $1 AND key = ANY($2::text[])`, [this.scope, keys]);
    const found = new Set(rows.map((row) => String(Object.hasOwn(row, "key") ? row.key : "")));
    return keys.map((key) => found.has(key));
  }

  /** Select unique keys in insertion order, testing either any or every membership against both filters. */
  async listKeys(options: Filter & { allMemberships?: boolean } = {}): Promise<string[]> {
    const { clauses, params } = predicate(options, 1);
    const all = field(options, "allMemberships");
    if (all !== undefined && typeof all !== "boolean") throw new TypeError("allMemberships must be a boolean");
    const rows = await this.read("listKeys", `SELECT key FROM ${this.table} WHERE scope = $1 GROUP BY key
      HAVING ${all ? "bool_and" : "bool_or"}(${clauses.join(" AND ") || "true"}) ORDER BY min(coalesce(position, id))`, [this.scope, ...params]);
    return rows.map((row) => {
      if (!row || typeof row !== "object" || !Object.hasOwn(row, "key")) throw new PostgresRecordManagerError("listKeys", "database_error");
      return text(JSON.parse(text(row.key)));
    });
  }

  /** Atomically remove matching memberships of the supplied keys, retaining unmatched memberships. */
  async deleteKeys(input: string[], options: Filter = {}): Promise<void> {
    const keys = identifiers(input), { clauses, params } = predicate(options, 2);
    if (keys.length === 0) return;
    await this.write("deleteKeys", async (client) => {
      await client.query(`DELETE FROM ${this.table} WHERE scope = $1 AND key = ANY($2::text[])${clauses.map((clause) => ` AND ${clause}`).join("")}`, [this.scope, keys, ...params]);
    });
  }

  private async read(operation: "now" | "exists" | "listKeys", sql: string, values: unknown[]): Promise<Record<string, unknown>[]> {
    return this.serial(async () => {
      if (operation !== "now") await this.initialize(false);
      try { return (await this.client.query(sql, values)).rows; } catch (error) { throw new PostgresRecordManagerError(operation, "database_error", error); }
    });
  }

  private async write(operation: "update" | "deleteKeys", work: (client: PostgresQueryable) => Promise<void>): Promise<void> {
    await this.serial(async () => {
      await this.initialize(false);
      await this.transaction(operation, `omega:record-manager:${this.scope}`, work);
    });
  }

  // Callers hold serial(): the schema transaction must not overlap another on a shared client.
  private initialize(force: boolean): Promise<void> {
    if (!force && !this.createTable) return Promise.resolve();
    this.ready ??= this.transaction("initialize", `omega:record-manager-schema:${this.table}`, async (client) => {
      await client.query(`CREATE TABLE IF NOT EXISTS ${this.table} (id bigint GENERATED ALWAYS AS IDENTITY, scope text NOT NULL,
        key text NOT NULL, group_id text NOT NULL, updated double precision NOT NULL, position bigint, PRIMARY KEY (scope, key, group_id))`);
    }).catch((error: unknown) => { this.ready = undefined; throw error; });
    return this.ready;
  }

  // One connection cannot host overlapping transactions, so calls on a shared client run one at a time.
  private serial<T>(run: () => Promise<T>): Promise<T> {
    if (this.connect) return run();
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async transaction(operation: Operation, lock: string, work: (client: PostgresQueryable) => Promise<void>): Promise<void> {
    let connection: Connection | undefined;
    let failed = false;
    try {
      connection = await this.connect?.();
      const client = connection ?? this.client;
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lock]);
        await work(client);
        await client.query("COMMIT");
      } catch (error) {
        failed = true;
        try { await client.query("ROLLBACK"); } catch { /* Preserve the primary failure. */ }
        throw error;
      }
    } catch (error) {
      failed = true;
      throw new PostgresRecordManagerError(operation, "database_error", error);
    } finally {
      try { connection?.release(); } catch (error) { if (!failed) throw new PostgresRecordManagerError(operation, "database_error", error); }
    }
  }
}
