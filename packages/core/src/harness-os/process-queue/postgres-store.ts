/**
 * PostgreSQL persistence backend for the durable work queue.
 *
 * The queue owns scheduling, idempotency, lease validation, and replay. This
 * store persists `omega-work-queue-event/v0` events in append order, supports
 * single-round-trip catch-up + insert on Postgres, warms the pooled worker
 * bridge at open, and offers non-blocking async operations alongside the
 * synchronous interface.
 */

import { createHash } from "node:crypto";

import { WorkQueueError, WorkQueueStatementTimeoutError } from "./errors.js";
import { isWorkQueueEvent, type WorkQueueEvent } from "./events.js";
import type { WorkQueueAppendIfCurrentResult, WorkQueueEventStore } from "./types.js";
import {
  DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS,
  PostgresStatementTimeoutError,
  runPostgresStatementAsync,
  runPsqlStatement,
  startPostgresBridgeWarmup
} from "../runtime/psql-bridge.js";
import { ownField } from "../../own-fields.js";

/** Default statement timeout (ms) for Postgres work-queue queries. */
export const DEFAULT_WORK_QUEUE_POSTGRES_STATEMENT_TIMEOUT_MS = DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS;

export interface WorkQueuePostgresEventStoreOptions {
  /** PostgreSQL connection string used by the default `psql` bridge. */
  readonly connectionString?: string;
  /** Optional sync query client for tests or embedders that provide their own bridge. */
  readonly client?: WorkQueuePostgresQueryClient;
  /** Schema for the event table. Defaults to `public`. */
  readonly schema?: string;
  /** Table name for the event table. Defaults to `omega_work_queue_events`. */
  readonly table?: string;
  /** `psql` binary path/name. Defaults to `psql`. */
  readonly psqlCommand?: string;
  /**
   * Statement timeout (ms) for Postgres queries. Default 10_000.
   *
   * @default 10000
   */
  readonly statementTimeoutMs?: number;
}

export interface WorkQueuePostgresQueryClient {
  query(sql: string, params?: readonly unknown[]): readonly Record<string, unknown>[];
  queryAsync?(sql: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
  querySingleJsonAsync?(sql: string, params?: readonly unknown[]): Promise<string>;
  querySingleJson?(sql: string, params?: readonly unknown[]): string;
  close?(): void;
}

/** Open a synchronous Postgres store (with additive async methods) for `omega-work-queue-event/v0` records. */
export function createWorkQueuePostgresEventStore(
  options: WorkQueuePostgresEventStoreOptions
): WorkQueueEventStore {
  return WorkQueuePostgresEventStore.open(options);
}

function validateStatementTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_WORK_QUEUE_POSTGRES_STATEMENT_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new WorkQueueError(
      "invalid_argument",
      `statementTimeoutMs must be a positive finite number, got ${String(value)}.`
    );
  }
  return Math.max(1, Math.ceil(value));
}

function mapPgError(error: unknown, fallbackMessage: string): WorkQueueError {
  if (error instanceof WorkQueueError) return error;
  if (error instanceof PostgresStatementTimeoutError) {
    return new WorkQueueStatementTimeoutError(error.timeoutMs, error.message);
  }
  if (error instanceof Error && ownField(error, "code") === "statement_timeout") {
    const tm = typeof ownField(error, "timeoutMs") === "number" ? (ownField(error, "timeoutMs") as number) : DEFAULT_WORK_QUEUE_POSTGRES_STATEMENT_TIMEOUT_MS;
    return new WorkQueueStatementTimeoutError(tm, error.message);
  }
  return new WorkQueueError("invalid_argument", `${fallbackMessage} Cause: ${errorSummary(error)}`);
}

class WorkQueuePostgresEventStore implements WorkQueueEventStore {
  private readonly client: WorkQueuePostgresQueryClient;
  private readonly tableRef: string;
  private readonly supportsCombinedRoundTrip: boolean;
  readonly appendIfCurrent?: (afterSeq: number, event: WorkQueueEvent) => WorkQueueAppendIfCurrentResult;
  readonly appendIfCurrentAsync?: (afterSeq: number, event: WorkQueueEvent) => Promise<WorkQueueAppendIfCurrentResult>;

  private constructor(input: {
    readonly client: WorkQueuePostgresQueryClient;
    readonly tableRef: string;
    readonly supportsCombinedRoundTrip: boolean;
  }) {
    this.client = input.client;
    this.tableRef = input.tableRef;
    this.supportsCombinedRoundTrip = input.supportsCombinedRoundTrip;
    if (this.supportsCombinedRoundTrip) {
      this.appendIfCurrent = (afterSeq, event) => this.runAppendIfCurrentSync(afterSeq, event);
      this.appendIfCurrentAsync = (afterSeq, event) => this.runAppendIfCurrentAsync(afterSeq, event);
    }
  }

  static open(options: WorkQueuePostgresEventStoreOptions): WorkQueuePostgresEventStore {
    const schema = postgresIdent(options.schema ?? "public", "schema");
    const table = postgresIdent(options.table ?? "omega_work_queue_events", "table");
    const statementTimeoutMs = validateStatementTimeoutMs(options.statementTimeoutMs);
    const hasCustomClient = options.client !== undefined;
    const connectionString = hasCustomClient ? "" : requireNonEmptyText(options.connectionString ?? "", "connectionString");
    const command = options.psqlCommand ?? "psql";
    if (!hasCustomClient) {
      // Warm pooled worker & persistent Postgres connection eagerly at store creation.
      startPostgresBridgeWarmup({ connectionString, command, timeoutMs: statementTimeoutMs });
    }
    const client = options.client ?? new PsqlWorkQueueClient({
      connectionString,
      command,
      timeoutMs: statementTimeoutMs
    });
    const store = new WorkQueuePostgresEventStore({
      client,
      tableRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(table)}`,
      supportsCombinedRoundTrip: !hasCustomClient
    });
    store.setup();
    return store;
  }

  load(): readonly WorkQueueEvent[] {
    try {
      return this.parse(this.client.query(
        `SELECT payload_json::text AS payload_json FROM ${this.tableRef} ORDER BY event_seq ASC`
      ));
    } catch (error) {
      throw mapPgError(error, "Postgres work-queue event store load failed.");
    }
  }

  async loadAsync(): Promise<readonly WorkQueueEvent[]> {
    try {
      const rows = this.client.queryAsync !== undefined
        ? await this.client.queryAsync(`SELECT payload_json::text AS payload_json FROM ${this.tableRef} ORDER BY event_seq ASC`)
        : this.client.query(`SELECT payload_json::text AS payload_json FROM ${this.tableRef} ORDER BY event_seq ASC`);
      return this.parse(rows);
    } catch (error) {
      throw mapPgError(error, "Postgres work-queue event store load failed.");
    }
  }

  loadAfter(seq: number): readonly WorkQueueEvent[] {
    try {
      return this.parse(this.client.query(
        `SELECT payload_json::text AS payload_json FROM ${this.tableRef} WHERE event_seq > $1 ORDER BY event_seq ASC`,
        [seq]
      ));
    } catch (error) {
      throw mapPgError(error, "Postgres work-queue event store loadAfter failed.");
    }
  }

  async loadAfterAsync(seq: number): Promise<readonly WorkQueueEvent[]> {
    try {
      const sql = `SELECT payload_json::text AS payload_json FROM ${this.tableRef} WHERE event_seq > $1 ORDER BY event_seq ASC`;
      const rows = this.client.queryAsync !== undefined
        ? await this.client.queryAsync(sql, [seq])
        : this.client.query(sql, [seq]);
      return this.parse(rows);
    } catch (error) {
      throw mapPgError(error, "Postgres work-queue event store loadAfter failed.");
    }
  }

  private parse(rows: readonly Record<string, unknown>[]): readonly WorkQueueEvent[] {
    const events: WorkQueueEvent[] = [];
    for (const [index, row] of rows.entries()) {
      const raw = String(ownField(row, "payload_json") ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw this.corrupt(index, "payload is not valid JSON");
      }
      if (!isWorkQueueEvent(parsed)) {
        throw this.corrupt(index, "payload is not a well-formed WorkQueueEvent");
      }
      events.push(parsed);
    }
    return events;
  }

  private parseEventArray(rawEvents: readonly unknown[]): readonly WorkQueueEvent[] {
    const events: WorkQueueEvent[] = [];
    for (const [index, item] of rawEvents.entries()) {
      if (!isWorkQueueEvent(item)) {
        throw this.corrupt(index, "payload is not a well-formed WorkQueueEvent");
      }
      events.push(item);
    }
    return events;
  }

  append(event: WorkQueueEvent): void {
    try {
      this.insert(event);
    } catch (error) {
      if (/duplicate key value violates unique constraint/i.test(error instanceof Error ? error.message : String(error))) {
        throw new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was already stored by another writer.`, { seq: event.seq });
      }
      throw mapPgError(error, "Postgres work-queue event store append failed.");
    }
  }

  async appendAsync(event: WorkQueueEvent): Promise<void> {
    try {
      await this.insertAsync(event);
    } catch (error) {
      if (/duplicate key value violates unique constraint/i.test(error instanceof Error ? error.message : String(error))) {
        throw new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was already stored by another writer.`, { seq: event.seq });
      }
      throw mapPgError(error, "Postgres work-queue event store append failed.");
    }
  }

  private appendIfCurrentSqlAndParams(afterSeq: number, event: WorkQueueEvent): { sql: string; params: readonly unknown[] } {
    const sql = `WITH missed AS (
      SELECT event_seq, payload_json
      FROM ${this.tableRef}
      WHERE event_seq > $16
      ORDER BY event_seq ASC
    ),
    ins AS (
      INSERT INTO ${this.tableRef} (
        event_seq, event_type, event_at, item_id, item_state, idempotency_key,
        kind, tenant_id, process_id, priority, worker_id, lease_id, reason, error, payload_json
      )
      SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM missed)
      ON CONFLICT (event_seq) DO NOTHING
      RETURNING event_seq
    )
    SELECT json_build_object(
      'inserted', (SELECT COUNT(*)::int FROM ins),
      'missed', COALESCE((SELECT json_agg(m.payload_json ORDER BY m.event_seq ASC) FROM missed m), '[]'::json)
    )::text AS result_json`;
    const params = [...this.insertParams(event), afterSeq];
    return { sql, params };
  }

  private decodeAppendIfCurrentJson(rawJson: string): { inserted: number; missed: readonly WorkQueueEvent[] } {
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawJson.trim());
    } catch {
      throw this.corrupt(0, "appendIfCurrent returned invalid JSON");
    }
    const inserted = typeof ownField(decoded, "inserted") === "number" ? (ownField(decoded, "inserted") as number) : 0;
    const rawMissed = ownField(decoded, "missed");
    if (!Array.isArray(rawMissed)) {
      throw this.corrupt(0, "appendIfCurrent missed list is not an array");
    }
    return { inserted, missed: this.parseEventArray(rawMissed) };
  }

  private runAppendIfCurrentSync(afterSeq: number, event: WorkQueueEvent): WorkQueueAppendIfCurrentResult {
    const { sql, params } = this.appendIfCurrentSqlAndParams(afterSeq, event);
    const rawJson = this.client.querySingleJson!(sql, params);
    const { inserted, missed } = this.decodeAppendIfCurrentJson(rawJson);
    if (inserted === 1 && missed.length === 0) {
      return { appended: true, missed: [] };
    }
    if (missed.length > 0) {
      return { appended: false, missed };
    }
    // MVCC Read Committed rare race: another writer committed event_seq right after `missed` snapshot.
    const caughtUp = this.loadAfter(afterSeq);
    if (caughtUp.length > 0) {
      return { appended: false, missed: caughtUp };
    }
    throw new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was already stored by another writer.`, { seq: event.seq });
  }

  private async runAppendIfCurrentAsync(afterSeq: number, event: WorkQueueEvent): Promise<WorkQueueAppendIfCurrentResult> {
    const { sql, params } = this.appendIfCurrentSqlAndParams(afterSeq, event);
    const rawJson = await this.client.querySingleJsonAsync!(sql, params);
    const { inserted, missed } = this.decodeAppendIfCurrentJson(rawJson);
    if (inserted === 1 && missed.length === 0) {
      return { appended: true, missed: [] };
    }
    if (missed.length > 0) {
      return { appended: false, missed };
    }
    const caughtUp = await this.loadAfterAsync(afterSeq);
    if (caughtUp.length > 0) {
      return { appended: false, missed: caughtUp };
    }
    throw new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was already stored by another writer.`, { seq: event.seq });
  }

  private insertSql(): string {
    return `INSERT INTO ${this.tableRef} (
      event_seq, event_type, event_at, item_id, item_state, idempotency_key,
      kind, tenant_id, process_id, priority, worker_id, lease_id, reason, error, payload_json
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)`;
  }

  private insertParams(event: WorkQueueEvent): readonly unknown[] {
    return [
      event.seq,
      event.type,
      event.at,
      event.itemId,
      event.item.state,
      event.item.idempotencyKey,
      event.item.kind,
      ownField(event.item, "tenantId") ?? null,
      ownField(event.item, "processId") ?? null,
      event.item.priority,
      event.workerId ?? null,
      event.leaseId ?? null,
      event.reason ?? null,
      event.error ?? null,
      JSON.stringify(event)
    ];
  }

  private insert(event: WorkQueueEvent): void {
    this.client.query(this.insertSql(), this.insertParams(event));
  }

  private async insertAsync(event: WorkQueueEvent): Promise<void> {
    if (this.client.queryAsync !== undefined) {
      await this.client.queryAsync(this.insertSql(), this.insertParams(event));
      return;
    }
    this.client.query(this.insertSql(), this.insertParams(event));
  }

  close(): void {
    this.client.close?.();
  }

  private setup(): void {
    const [schema] = this.tableRef.split(".");
    // One transaction under an advisory lock: CREATE ... IF NOT EXISTS is not safe against a second
    // session creating the same schema or table at the same instant.
    try {
      this.client.query(`
        BEGIN;
        SELECT pg_advisory_xact_lock(hashtext('${this.tableRef.replace(/'/g, "''")}'));
        CREATE SCHEMA IF NOT EXISTS ${schema};
        CREATE TABLE IF NOT EXISTS ${this.tableRef} (
          event_seq BIGINT PRIMARY KEY,
          event_type TEXT NOT NULL,
          event_at DOUBLE PRECISION NOT NULL,
          item_id TEXT NOT NULL,
          item_state TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          kind TEXT NOT NULL,
          tenant_id TEXT,
          process_id TEXT,
          priority TEXT NOT NULL,
          worker_id TEXT,
          lease_id TEXT,
          reason TEXT,
          error TEXT,
          payload_json JSONB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ${this.indexName("type")} ON ${this.tableRef}(event_type);
        CREATE INDEX IF NOT EXISTS ${this.indexName("at")} ON ${this.tableRef}(event_at);
        CREATE INDEX IF NOT EXISTS ${this.indexName("item")} ON ${this.tableRef}(item_id);
        CREATE INDEX IF NOT EXISTS ${this.indexName("state")} ON ${this.tableRef}(item_state);
        CREATE INDEX IF NOT EXISTS ${this.indexName("idempotency")} ON ${this.tableRef}(idempotency_key);
        CREATE INDEX IF NOT EXISTS ${this.indexName("kind")} ON ${this.tableRef}(kind);
        CREATE INDEX IF NOT EXISTS ${this.indexName("tenant")} ON ${this.tableRef}(tenant_id);
        CREATE INDEX IF NOT EXISTS ${this.indexName("process")} ON ${this.tableRef}(process_id);
        CREATE INDEX IF NOT EXISTS ${this.indexName("lease")} ON ${this.tableRef}(lease_id);
        COMMIT;
      `);
    } catch (error) {
      throw mapPgError(error, "Postgres work-queue event store setup failed.");
    }
  }

  /** Index names are unique per schema, so each is derived from the table (hashed when it would pass 63 bytes). */
  private indexName(suffix: string): string {
    const table = this.tableRef.slice(this.tableRef.indexOf(".") + 1).slice(1, -1).replace(/""/g, '"');
    const full = `${table}_${suffix}_idx`;
    if (Buffer.byteLength(full) <= 63) return quotePostgresIdent(full);
    const hash = createHash("sha256").update(table).digest("hex").slice(0, 8);
    return quotePostgresIdent(`${table.slice(0, 63 - suffix.length - 14)}_${hash}_${suffix}_idx`);
  }

  private corrupt(index: number, reason: string): WorkQueueError {
    return new WorkQueueError(
      "corrupt_event_log",
      `Work-queue Postgres event store ${this.tableRef} has a corrupt row at index ${index}: ${reason}.`,
      { table: this.tableRef, rowIndex: index }
    );
  }
}

class PsqlWorkQueueClient implements WorkQueuePostgresQueryClient {
  private readonly connectionString: string;
  private readonly command: string;
  private readonly timeoutMs: number;

  constructor(input: { readonly connectionString: string; readonly command: string; readonly timeoutMs: number }) {
    this.connectionString = input.connectionString;
    this.command = input.command;
    this.timeoutMs = input.timeoutMs;
  }

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    const rendered = renderPostgresSql(sql, params);
    const output = runPsqlStatement({
      command: this.command,
      connectionString: this.connectionString,
      statement: rendered,
      timeoutMs: this.timeoutMs
    });
    return this.formatSelectRows(sql, output);
  }

  async queryAsync(sql: string, params: readonly unknown[] = []): Promise<readonly Record<string, unknown>[]> {
    const rendered = renderPostgresSql(sql, params);
    const output = await runPostgresStatementAsync({
      command: this.command,
      connectionString: this.connectionString,
      statement: rendered,
      timeoutMs: this.timeoutMs
    });
    return this.formatSelectRows(sql, output);
  }

  querySingleJson(sql: string, params: readonly unknown[] = []): string {
    const rendered = renderPostgresSql(sql, params);
    return runPsqlStatement({
      command: this.command,
      connectionString: this.connectionString,
      statement: rendered,
      timeoutMs: this.timeoutMs
    });
  }

  async querySingleJsonAsync(sql: string, params: readonly unknown[] = []): Promise<string> {
    const rendered = renderPostgresSql(sql, params);
    return await runPostgresStatementAsync({
      command: this.command,
      connectionString: this.connectionString,
      statement: rendered,
      timeoutMs: this.timeoutMs
    });
  }

  private formatSelectRows(sql: string, output: string): readonly Record<string, unknown>[] {
    if (/^\s*SELECT\s+/i.test(sql)) {
      return output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => ({ payload_json: line }));
    }
    return [];
  }
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new WorkQueueError("invalid_argument", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function postgresIdent(value: string, field: string): string {
  const trimmed = requireNonEmptyText(value, field);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    throw new WorkQueueError("invalid_argument", `${field} must be a safe PostgreSQL identifier.`);
  }
  return trimmed;
}

function quotePostgresIdent(value: string): string {
  return `"${value.replace(/"/g, "\"\"")}"`;
}

function renderPostgresSql(sql: string, params: readonly unknown[]): string {
  return sql.replace(/\$(\d+)/g, (_match, indexText: string) => {
    const index = Number(indexText);
    if (!Number.isInteger(index) || index < 1 || index > params.length) {
      throw new WorkQueueError("invalid_argument", `Missing PostgreSQL parameter $${indexText}.`);
    }
    return postgresLiteral(params[index - 1]);
  });
}

function postgresLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new WorkQueueError("invalid_argument", "PostgreSQL numeric parameter must be finite.");
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  const s = String(value);
  if (s.includes("\\")) {
    return `E'${s.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
