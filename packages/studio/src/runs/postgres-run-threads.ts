// Threads and run links on the Postgres run store (A7 slice b): threads/thread-store.ts statement for statement, so a thread
// created on one replica is read, listed and bound on all of them. Link order is the `seq` identity (SQLite's rowid); the
// change signature (the thread cursor) is the same string SQLite builds, so two replicas on one database compare equal
// exactly when nothing changed between their reads. Run linking tells listeners only on the replica that wrote it, as SQLite does
// in-process: other replicas learn of a link by polling the cursor.

import type { JsonObject } from "@omega/core";
import type { StudioRunLink, StudioThreadRow } from "../threads/thread-store.js";
import { linkFromRow, threadFromRow } from "../threads/thread-store.js";
import { query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import type { StudioStoredRunPolicy } from "./durability.js";
import { writeRunPolicy } from "./postgres-run-policies.js";
import type { StudioThreadsStore } from "./run-store-records.js";

const RECORD_DELETED = "INSERT INTO studio_deleted_thread_ids (thread_id, deleted_at) VALUES ($1, $2) ON CONFLICT (thread_id) DO NOTHING";

/** `delete` inside a transaction the caller holds: the thread row, and with `deletedAt` its id recorded as deleted. */
export async function deleteThreadRow(sql: Transact, id: string, deletedAt?: string): Promise<boolean> {
  const gone = (await sql("DELETE FROM studio_threads WHERE id = $1", [id])).rowCount === 1;
  if (gone && deletedAt !== undefined) await sql(RECORD_DELETED, [id, deletedAt]);
  return gone;
}

export class PostgresStudioThreadsStore implements StudioThreadsStore {
  constructor(private readonly pool: PostgresPool) {}

  private sql(operation: string, text: string, values: readonly unknown[] = []) { return query(this.pool, operation, text, values); }

  async create(row: StudioThreadRow): Promise<StudioThreadRow> {
    await this.sql("create a thread", `INSERT INTO studio_threads (id, entry_id, name, metadata_json, model, created_at, updated_at, ttl_json)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [row.id, row.entryId, row.name, JSON.stringify(row.metadata), row.model ?? null, row.createdAt, row.updatedAt,
      Object.hasOwn(row, "ttl") ? JSON.stringify(row.ttl) ?? null : null]);
    return { ...row, model: row.model ?? null };
  }

  async get(id: string): Promise<StudioThreadRow | undefined> {
    const row = (await this.sql("read a thread", "SELECT * FROM studio_threads WHERE id = $1", [id])).rows[0];
    return row === undefined ? undefined : threadFromRow(row);
  }

  async list(): Promise<StudioThreadRow[]> {
    return (await this.sql("list threads", "SELECT * FROM studio_threads ORDER BY created_at ASC, id ASC")).rows.map(threadFromRow);
  }

  /** As SQLite's: a `mergeMetadata` write lands only while the row still holds the metadata it was computed from, else it reads again. */
  async update(id: string, update: Parameters<StudioThreadsStore["update"]>[1], at: string): Promise<boolean> {
    const hasTtl = Object.hasOwn(update, "ttl");
    for (;;) {
      let expected: string | null = null, metadata = update.metadata === undefined ? null : JSON.stringify(update.metadata);
      if (update.mergeMetadata !== undefined) {
        const row = (await this.sql("read a thread's metadata", "SELECT metadata_json FROM studio_threads WHERE id = $1", [id])).rows[0];
        if (row === undefined) return false;
        expected = String(row.metadata_json);
        metadata = JSON.stringify(update.mergeMetadata(JSON.parse(expected) as JsonObject));
      }
      const result = await this.sql("update a thread", `UPDATE studio_threads SET name = COALESCE($1, name), metadata_json = COALESCE($2, metadata_json),
        model = CASE WHEN $3::boolean THEN $4 ELSE model END, ttl_json = CASE WHEN $5::boolean THEN $6 ELSE ttl_json END, updated_at = $7
        WHERE id = $8 AND ($9::text IS NULL OR metadata_json = $9::text)`,
      [update.name ?? null, metadata, update.model !== undefined, update.model ?? null,
        hasTtl, hasTtl && update.ttl != null ? JSON.stringify(update.ttl) : null, at, id, expected]);
      if (result.rowCount === 1) return true;
      if (expected === null || (await this.get(id)) === undefined) return false;
    }
  }

  /** The SQLite pair: bind only an unbound thread, then read what it is bound to (so the same entry from two replicas is true on both). */
  async bindEntry(id: string, entryId: string): Promise<boolean> {
    await this.sql("bind a thread", "UPDATE studio_threads SET entry_id = $1 WHERE id = $2 AND entry_id IS NULL", [entryId, id]);
    return (await this.get(id))?.entryId === entryId;
  }

  delete(id: string, deletedAt?: string): Promise<boolean> {
    return transaction(this.pool, "delete a thread", (sql) => deleteThreadRow(sql, id, deletedAt));
  }

  async link(link: StudioRunLink): Promise<void> {
    await this.sql("link a run", "INSERT INTO studio_run_links (run_id, thread_id, entry_id, created_at) VALUES ($1, $2, $3, $4)",
      [link.runId, link.threadId, link.entryId, link.createdAt]);
  }

  recordRun(link: StudioRunLink, thread?: Parameters<StudioThreadsStore["recordRun"]>[1], policy?: StudioStoredRunPolicy): Promise<void> {
    return transaction(this.pool, "link a run", async (sql) => {
      const create = thread?.create;
      const created = create === undefined ? false : ((await sql(`INSERT INTO studio_threads (id, entry_id, name, metadata_json, model, created_at, updated_at, ttl_json)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
      [create.id, create.entryId, create.name, JSON.stringify(create.metadata), create.model ?? null, create.createdAt, create.updatedAt,
        Object.hasOwn(create, "ttl") ? JSON.stringify(create.ttl) ?? null : null])).rowCount ?? 0) > 0;
      if (!created && create === undefined && thread?.bindEntry !== undefined) {
        await sql("UPDATE studio_threads SET entry_id = $1 WHERE id = $2 AND entry_id IS NULL", [thread.bindEntry.entryId, thread.bindEntry.threadId]);
      }
      await sql("INSERT INTO studio_run_links (run_id, thread_id, entry_id, created_at) VALUES ($1, $2, $3, $4)",
        [link.runId, link.threadId, link.entryId, link.createdAt]);
      // The run's tracing project (postgres-run-projects.ts tag), in the same transaction as its link.
      if (thread?.projectId !== undefined) {
        await sql("INSERT INTO studio_run_projects (run_id, project_id) VALUES ($1, $2) ON CONFLICT (run_id) DO NOTHING", [link.runId, thread.projectId]);
      }
      // The run's policy is written with its link: both, or neither.
      if (policy !== undefined) await writeRunPolicy(sql, policy);
    });
  }

  createWithLinks(row: StudioThreadRow, links: readonly StudioRunLink[]): Promise<void> {
    return transaction(this.pool, "create a thread with its runs", async (sql) => {
      await sql(`INSERT INTO studio_threads (id, entry_id, name, metadata_json, model, created_at, updated_at, ttl_json)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.id, row.entryId, row.name, JSON.stringify(row.metadata), row.model ?? null, row.createdAt, row.updatedAt,
        Object.hasOwn(row, "ttl") ? JSON.stringify(row.ttl) ?? null : null]);
      for (const link of links) {
        await sql("INSERT INTO studio_run_links (run_id, thread_id, entry_id, created_at) VALUES ($1, $2, $3, $4)",
          [link.runId, link.threadId, link.entryId, link.createdAt]);
      }
    });
  }

  async linkOf(runId: string): Promise<StudioRunLink | undefined> {
    const row = (await this.sql("read a run link", "SELECT * FROM studio_run_links WHERE run_id = $1", [runId])).rows[0];
    return row === undefined ? undefined : linkFromRow(row);
  }

  /** The string SQLite's StudioThreadStore.changeSignature builds, from one statement (one snapshot). */
  async changeSignature(): Promise<string> {
    const row = (await this.sql("read the thread cursor", `SELECT
      (SELECT string_agg(id || '/' || COALESCE(entry_id, '') || '/' || updated_at, ',' ORDER BY seq) FROM studio_threads) AS threads,
      (SELECT COUNT(*) FROM studio_run_links) AS n,
      (SELECT COALESCE(MAX(seq), 0) FROM studio_run_links) AS last,
      (SELECT COUNT(*) FROM studio_run_links WHERE thread_id IS NULL) AS free`)).rows[0];
    return `${String(row?.threads ?? "")}|${String(row?.n)}:${String(row?.last)}:${String(row?.free)}`;
  }

  async links(): Promise<StudioRunLink[]> {
    return (await this.sql("list run links", "SELECT * FROM studio_run_links ORDER BY seq ASC")).rows.map(linkFromRow);
  }

  async runsOf(threadId: string): Promise<string[]> {
    return (await this.sql("list a thread's runs", "SELECT run_id FROM studio_run_links WHERE thread_id = $1 ORDER BY seq ASC", [threadId])).rows.map((row) => String(row.run_id));
  }

  async unlinkThread(threadId: string): Promise<void> {
    await this.sql("unlink a thread", "UPDATE studio_run_links SET thread_id = NULL WHERE thread_id = $1", [threadId]);
  }

  async recordDeletedId(threadId: string, at: string): Promise<void> {
    await this.sql("record a deleted thread id", RECORD_DELETED, [threadId, at]);
  }

  async deletedId(threadId: string): Promise<boolean> {
    return (await this.sql("read a deleted thread id", "SELECT 1 FROM studio_deleted_thread_ids WHERE thread_id = $1 LIMIT 1", [threadId])).rows.length > 0;
  }
}
