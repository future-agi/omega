import { createHash } from "node:crypto";
import { assertSerializableWorkflowReducers } from "./workflow-validation.js";
import { checkedWorkflowThreadId, workflowThreadQuery } from "./workflow-thread-index.js";
import type { AgentWorkflowRunStatus } from "./workflow.js";
import {
  isWorkflowRunRecord, listWorkflowRunsOrdered, normalizeWorkflowRunRecord, prunedWorkflowRunRecord, workflowRunRecord,
  workflowThreadPruneKeep,
  type WorkflowRunCandidate, type WorkflowRunCreate, type WorkflowRunListQuery,
  type WorkflowRunRecord, type WorkflowRunStore, type WorkflowThreadDeletion, type WorkflowThreadPruneQuery
} from "./workflow-runs.js";

/** Minimal asynchronous query interface supported by node-postgres and PGlite. */
export interface PostgresQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
type Operation = "initialize" | "save" | "get" | "list" | "saveIf" | "saveIfOwned" | "listByThread" | "deleteByThread" | "pruneThread";

/**
 * Matches the runs of one thread (parameter $1). Only a string `metadata.threadId` of at most 256 characters names a thread,
 * as in the other run stores; the first two terms are the thread index's predicate, which keeps an oversized or non-string
 * value out of the index so saving such a run still works.
 */
const THREAD_ID_TEXT = "record->'metadata'->>'threadId'";
const THREAD_INDEXED = `jsonb_typeof(record->'metadata'->'threadId') = 'string' AND length(${THREAD_ID_TEXT}) <= 256`;
const THREAD_MATCH = `${THREAD_INDEXED} AND ${THREAD_ID_TEXT} = $1::text`;

/** A database failure with no driver diagnostics or cause; only a validated SQLSTATE is retained. */
export class PostgresWorkflowRunStoreError extends Error {
  readonly code = "database_error";
  readonly sqlState?: string;
  constructor(operation: Operation, error: unknown) {
    super(`Workflow run store ${operation} failed.`);
    this.name = "PostgresWorkflowRunStoreError";
    let code: unknown;
    try { code = error !== null && (typeof error === "object" || typeof error === "function") ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined; } catch { /* Ignore inaccessible diagnostics. */ }
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) this.sqlState = code;
  }
}
async function database<T>(operation: Operation, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); } catch (error) { throw new PostgresWorkflowRunStoreError(operation, error); }
}

/** Durable workflow runs in PostgreSQL. Supply connect for pools; otherwise use a dedicated client. */
export class PostgresWorkflowRunStore implements WorkflowRunStore {
  private readonly table: string;
  private readonly schemaName: string;
  private readonly tableName: string;
  private readonly index: string;
  private readonly threadIndex: string;
  private ready: Promise<void> | undefined;
  private threadReady: Promise<void> | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  /**
   * Lazily creates the table and index unless createTable is false; the schema must already exist. The thread methods
   * (listByThread, deleteByThread, pruneThread) also add a `seq bigserial` column, which orders runs created in the same
   * millisecond, and an index on the thread id and creation time. Both steps are additive and idempotent. With
   * createTable false, add that column and index yourself before calling the thread methods.
   */
  constructor(private readonly options: {
    client: PostgresQueryable;
    connect?: () => Promise<PostgresQueryable & { release(): void }>;
    schema?: string;
    table?: string;
    createTable?: boolean;
    /**
     * Ownership check for saveIfOwned, run on the save's own connection inside its transaction before the run's record is
     * read or locked. It must throw to refuse and resolve to undefined to allow; it is the asynchronous twin of the SQLite
     * store's workflowRunOwnershipGuard.
     */
    workflowRunOwnershipGuard?: (client: PostgresQueryable, id: string, expectedOwner: unknown) => Promise<void>;
  }) {
    const schema = options.schema ?? "public", table = options.table ?? "omega_workflow_runs";
    this.schemaName = schema;
    this.tableName = table;
    if (![schema, table].every((name) => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name))) {
      throw new RangeError("Invalid PostgreSQL schema or table name");
    }
    this.table = `"${schema}"."${table}"`;
    // Keep index identifiers bounded without truncating away a long table name's distinguishing suffix.
    const suffix = `${table.slice(0, 20)}_${createHash("sha256").update(table).digest("hex").slice(0, 16)}`;
    this.index = `"${suffix}_status_created_idx"`;
    this.threadIndex = `"${suffix}_thread_created_idx"`;
  }
  private queries(operation: Operation, client = this.options.client): PostgresQueryable {
    return { query: (text, values) => database(operation, () => client.query(text, values)) };
  }
  private initialize(): Promise<void> {
    if (this.options.createTable === false) return Promise.resolve();
    if (!this.ready) {
      this.ready = (async () => {
        const client = this.queries("initialize");
        await client.query(`CREATE TABLE IF NOT EXISTS ${this.table} (id text PRIMARY KEY, status text NOT NULL, created_at text NOT NULL, record jsonb NOT NULL)`);
        await client.query(`CREATE INDEX IF NOT EXISTS ${this.index} ON ${this.table} (status, created_at)`);
      })().catch((error: unknown) => { this.ready = undefined; throw error; });
    }
    return this.ready;
  }
  /** Adds what the thread methods read on top of initialize(): the `seq` column and the thread index. */
  private initializeThread(): Promise<void> {
    if (this.options.createTable === false) return Promise.resolve();
    if (!this.threadReady) {
      this.threadReady = (async () => {
        await this.initialize();
        const client = this.queries("initialize");
        // Existing rows get a sequence number in physical order; an upsert keeps its row's number, like a SQLite rowid.
        const { rows } = await client.query(
          "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'seq'",
          [this.schemaName, this.tableName]
        );
        if (rows.length === 0) await client.query(`ALTER TABLE ${this.table} ADD COLUMN IF NOT EXISTS seq bigserial`);
        await client.query(
          `CREATE INDEX IF NOT EXISTS ${this.threadIndex} ON ${this.table} ((${THREAD_ID_TEXT}), created_at COLLATE "C" DESC, seq DESC) WHERE ${THREAD_INDEXED}`
        );
      })().catch((error: unknown) => { this.threadReady = undefined; throw error; });
    }
    return this.threadReady;
  }
  private execute<T>(name: Operation, operation: (client: PostgresQueryable) => Promise<T>, thread = false): Promise<T> {
    const run = async () => {
      await this.initialize();
      if (thread) await this.initializeThread();
      return operation(this.queries(name));
    };
    if (this.options.connect) return run();
    // A single connection cannot host overlapping transactions, even for different run ids.
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }
  private transaction<T>(
    name: "save" | "saveIf" | "saveIfOwned", id: string, operation: (client: PostgresQueryable) => Promise<T>,
    beforeLock?: (client: PostgresQueryable) => Promise<void>
  ): Promise<T> {
    return this.inTransaction(name, false, async (client) => {
      // An ownership check takes its own locks first, ahead of this run's per-id lock.
      await beforeLock?.(client);
      await this.lockRun(client, id);
      return operation(client);
    });
  }
  private lockRun(client: PostgresQueryable, id: string): Promise<unknown> {
    return client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega:workflow-run:${id}`]);
  }
  /** Runs body between BEGIN and COMMIT on one connection (the pool's, when connect is set). */
  private inTransaction<T>(name: Operation, thread: boolean, body: (client: PostgresQueryable) => Promise<T>): Promise<T> {
    return this.execute(name, async (baseClient) => {
      const connection = await database(name, () => this.options.connect?.());
      const client = connection ? this.queries(name, connection) : baseClient;
      let failed = false;
      try {
        await client.query("BEGIN");
        const result = await body(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        failed = true;
        try { await client.query("ROLLBACK"); } catch { /* Preserve the primary failure, including build exceptions. */ }
        throw error;
      } finally {
        try { await database(name, () => connection?.release()); } catch (error) { if (!failed) throw error; }
      }
    }, thread);
  }
  /** Takes the per-run lock of every run in the thread, in id order, so saves of those runs wait for the caller. */
  private async lockThread(client: PostgresQueryable, threadId: string): Promise<void> {
    const { rows } = await client.query(`SELECT id FROM ${this.table} WHERE ${THREAD_MATCH} ORDER BY id`, [threadId]);
    for (const { id } of rows) if (typeof id === "string") await this.lockRun(client, id);
  }
  private async read(client: PostgresQueryable, id: string): Promise<WorkflowRunRecord | undefined> {
    const { rows } = await client.query(`SELECT record FROM ${this.table} WHERE id = $1`, [id]);
    const record = rows[0]?.record;
    return isWorkflowRunRecord(record) ? normalizeWorkflowRunRecord(record) : undefined;
  }
  private async write(client: PostgresQueryable, input: WorkflowRunCreate): Promise<WorkflowRunRecord> {
    const record = workflowRunRecord(input);
    assertSerializableWorkflowReducers(record.workflow);
    await client.query(
      `INSERT INTO ${this.table} (id, status, created_at, record) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, created_at = EXCLUDED.created_at, record = EXCLUDED.record`,
      [record.id, record.status, record.createdAt, JSON.stringify(record)]
    );
    return record;
  }

  async save(input: WorkflowRunCreate): Promise<WorkflowRunRecord> {
    assertSerializableWorkflowReducers(input.workflow);
    return this.transaction("save", input.run.id, (client) => this.write(client, input));
  }
  async get(id: string): Promise<WorkflowRunRecord | undefined> {
    return this.execute("get", (client) => this.read(client, id));
  }
  async list(status?: AgentWorkflowRunStatus): Promise<WorkflowRunRecord[]> {
    return this.execute("list", async (client) => {
      const { rows } = await client.query(
        `SELECT record FROM ${this.table}${status === undefined ? "" : " WHERE status = $1"} ORDER BY created_at, id`,
        status === undefined ? [] : [status]
      );
      return rows.map((row) => row.record).filter(isWorkflowRunRecord).map(normalizeWorkflowRunRecord);
    });
  }
  /**
   * The runs whose `metadata.threadId` is threadId, newest first by `createdAt` (code-unit order); among runs created in the
   * same millisecond, the one saved first later comes first. At most limit (1 to 100, default 100).
   */
  async listByThread(threadId: string, options?: { readonly limit?: number }): Promise<WorkflowRunRecord[]> {
    const query = workflowThreadQuery(threadId, options);
    return this.execute("listByThread", async (client) => {
      const { rows } = await client.query(
        `SELECT record FROM ${this.table} WHERE ${THREAD_MATCH} ORDER BY created_at COLLATE "C" DESC, seq DESC LIMIT $2`,
        [query.threadId, query.limit]
      );
      return rows.map((row) => row.record).filter(isWorkflowRunRecord).map(normalizeWorkflowRunRecord);
    }, true);
  }
  /** Removes every run of the thread in one transaction (no 100-run cap) and counts the runs and checkpoints removed. */
  async deleteByThread(threadId: string): Promise<WorkflowThreadDeletion> {
    const checked = checkedWorkflowThreadId(threadId);
    return this.inTransaction("deleteByThread", true, async (client) => {
      await this.lockThread(client, checked);
      const { rows } = await client.query(`DELETE FROM ${this.table} WHERE ${THREAD_MATCH} RETURNING record`, [checked]);
      const records = rows.map((row) => row.record).filter(isWorkflowRunRecord).map(normalizeWorkflowRunRecord);
      return { runs: rows.length, checkpoints: records.reduce((sum, record) => sum + record.run.checkpoints.length, 0) };
    });
  }
  /** Trims each run of the thread to its newest keep checkpoints, as the other run stores do; returns how many went. */
  async pruneThread(threadId: string, options: WorkflowThreadPruneQuery): Promise<number> {
    const checked = checkedWorkflowThreadId(threadId);
    const keep = workflowThreadPruneKeep(options);
    return this.inTransaction("pruneThread", true, async (client) => {
      await this.lockThread(client, checked);
      const { rows } = await client.query(`SELECT record FROM ${this.table} WHERE ${THREAD_MATCH} ORDER BY id`, [checked]);
      let removed = 0;
      for (const row of rows) {
        if (!isWorkflowRunRecord(row.record)) continue;
        const record = normalizeWorkflowRunRecord(row.record);
        const pruned = prunedWorkflowRunRecord(record, keep);
        if (pruned === undefined) continue;
        await client.query(`UPDATE ${this.table} SET record = $2::jsonb WHERE id = $1`, [record.id, JSON.stringify(pruned)]);
        removed += record.run.checkpoints.length - pruned.run.checkpoints.length;
      }
      return removed;
    });
  }
  async listOrdered(query: WorkflowRunListQuery): Promise<WorkflowRunCandidate[]> {
    return listWorkflowRunsOrdered(this, query);
  }
  /** Holds the per-id lock until build resolves, including asynchronous builders. */
  async saveIf(id: string, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined | Promise<WorkflowRunCreate | undefined>): Promise<WorkflowRunRecord | undefined> {
    return this.transaction("saveIf", id, async (client) => {
      const input = await build(await this.read(client, id));
      if (input !== undefined && input.run.id !== id) {
        throw new Error(`saveIf for run ${id} was given a record for run ${input.run.id}.`);
      }
      return input === undefined ? undefined : this.write(client, input);
    });
  }

  /**
   * saveIf that first checks, in the same transaction and before the run's record is read, that expectedOwner still owns
   * the run: the configured workflowRunOwnershipGuard throws to refuse, and then nothing is read, built or written.
   */
  async saveIfOwned(
    id: string,
    expectedOwner: unknown,
    build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined | Promise<WorkflowRunCreate | undefined>
  ): Promise<WorkflowRunRecord | undefined> {
    const guard = this.options.workflowRunOwnershipGuard;
    return this.transaction("saveIfOwned", id, async (client) => {
      const input = await build(await this.read(client, id));
      if (input !== undefined && input.run.id !== id) {
        throw new Error(`saveIf for run ${id} was given a record for run ${input.run.id}.`);
      }
      return input === undefined ? undefined : this.write(client, input);
    }, async (client) => {
      if (guard === undefined) throw new Error("Workflow run ownership guard is not configured");
      await guard(client, id, expectedOwner);
    });
  }
}
