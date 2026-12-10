/**
 * PostgreSQL persistence backend for the durable work queue.
 *
 * The queue owns scheduling, idempotency, lease validation, and replay. This
 * store only persists already-formed `omega-work-queue-event/v0` events in
 * append order and reloads them for deterministic replay.
 */

import { createHash } from "node:crypto";

import { WorkQueueError } from "./errors.js";
import { isWorkQueueEvent, type WorkQueueEvent } from "./events.js";
import type { WorkQueueEventStore } from "./types.js";
import { runPsqlStatement } from "../runtime/psql-bridge.js";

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
}

export interface WorkQueuePostgresQueryClient {
  query(sql: string, params?: readonly unknown[]): readonly Record<string, unknown>[];
  close?(): void;
}

/** Open a synchronous Postgres store for `omega-work-queue-event/v0` records. */
export function createWorkQueuePostgresEventStore(
  options: WorkQueuePostgresEventStoreOptions
): WorkQueueEventStore {
  return WorkQueuePostgresEventStore.open(options);
}

class WorkQueuePostgresEventStore implements WorkQueueEventStore {
  private readonly client: WorkQueuePostgresQueryClient;
  private readonly tableRef: string;

  private constructor(input: {
    readonly client: WorkQueuePostgresQueryClient;
    readonly tableRef: string;
  }) {
    this.client = input.client;
    this.tableRef = input.tableRef;
  }

  static open(options: WorkQueuePostgresEventStoreOptions): WorkQueuePostgresEventStore {
    const schema = postgresIdent(options.schema ?? "public", "schema");
    const table = postgresIdent(options.table ?? "omega_work_queue_events", "table");
    const client = options.client ?? new PsqlWorkQueueClient({
      connectionString: requireNonEmptyText(options.connectionString ?? "", "connectionString"),
      command: options.psqlCommand ?? "psql"
    });
    const store = new WorkQueuePostgresEventStore({
      client,
      tableRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(table)}`
    });
    store.setup();
    return store;
  }

  load(): readonly WorkQueueEvent[] {
    return this.parse(this.client.query(
      `SELECT payload_json::text AS payload_json FROM ${this.tableRef} ORDER BY event_seq ASC`
    ));
  }

  loadAfter(seq: number): readonly WorkQueueEvent[] {
    return this.parse(this.client.query(
      `SELECT payload_json::text AS payload_json FROM ${this.tableRef} WHERE event_seq > $1 ORDER BY event_seq ASC`,
      [seq]
    ));
  }

  private parse(rows: readonly Record<string, unknown>[]): readonly WorkQueueEvent[] {
    const events: WorkQueueEvent[] = [];
    for (const [index, row] of rows.entries()) {
      const raw = String(row["payload_json"] ?? "");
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

  append(event: WorkQueueEvent): void {
    try {
      this.insert(event);
    } catch (error) {
      if (/duplicate key value violates unique constraint/i.test(error instanceof Error ? error.message : String(error))) {
        throw new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was already stored by another writer.`, { seq: event.seq });
      }
      throw error;
    }
  }

  private insert(event: WorkQueueEvent): void {
    this.client.query(
      `INSERT INTO ${this.tableRef} (
        event_seq,
        event_type,
        event_at,
        item_id,
        item_state,
        idempotency_key,
        kind,
        tenant_id,
        process_id,
        priority,
        worker_id,
        lease_id,
        reason,
        error,
        payload_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)`,
      [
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
      ]
    );
  }

  close(): void {
    this.client.close?.();
  }

  private setup(): void {
    const [schema] = this.tableRef.split(".");
    // One transaction under an advisory lock: CREATE ... IF NOT EXISTS is not safe against a second
    // session creating the same schema or table at the same instant (it fails on the catalog's unique
    // index), and workers in several processes all open the store at start.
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

  constructor(input: { readonly connectionString: string; readonly command: string }) {
    this.connectionString = input.connectionString;
    this.command = input.command;
  }

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    const rendered = renderPostgresSql(sql, params);
    try {
      const output = runPsqlStatement({ command: this.command, connectionString: this.connectionString, statement: rendered });
      if (/^\s*SELECT\s+/i.test(sql)) {
        return output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .map((line) => ({ payload_json: line }));
      }
      return [];
    } catch (error) {
      throw new WorkQueueError(
        "invalid_argument",
        `Postgres work-queue event store query failed. Cause: ${errorSummary(error)}`
      );
    }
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
  return `'${String(value).replace(/'/g, "''")}'`;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
import { ownField } from "../../own-fields.js";
