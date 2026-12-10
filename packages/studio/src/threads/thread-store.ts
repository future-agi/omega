// Threads and run links in the dev store: one concern. A thread row holds only what a thread owns (entry,
// name, metadata, times); its status and state are derived from its runs elsewhere. A run link records,
// for every run started through `/studio/v1`, the thread it belongs to (none for a stateless run) and the
// entry it ran; links keep the order runs were started in. Studio's run table is untouched.

import { EventEmitter } from "node:events";
import type { JsonObject } from "@omega/core";
import type { StudioThreadTtl } from "@omega/studio-protocol";
import { changes, type SqliteConnection } from "../store/sqlite.js";

export interface StudioThreadRow {
  readonly id: string;
  readonly entryId: string | null;
  readonly name: string;
  readonly metadata: JsonObject;
  readonly ttl?: StudioThreadTtl;
  readonly model?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StudioRunLink {
  readonly runId: string;
  readonly threadId: string | null;
  readonly entryId: string | null;
  readonly createdAt: string;
}

export function setupThreadSchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_threads (
      id TEXT PRIMARY KEY,
      entry_id TEXT,
      name TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      model TEXT DEFAULT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS studio_run_links (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      entry_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS studio_run_links_by_thread ON studio_run_links (thread_id);
    CREATE INDEX IF NOT EXISTS studio_run_links_by_entry ON studio_run_links (entry_id, run_id);
  `);
  if (!db.prepare("PRAGMA table_info(studio_threads)").all().some(row => Object.hasOwn(row, "name") && row.name === "ttl_json"))
    db.exec("ALTER TABLE studio_threads ADD COLUMN ttl_json TEXT");
  if (!db.prepare("PRAGMA table_info(studio_threads)").all().some((column) => column.name === "model")) {
    db.exec("ALTER TABLE studio_threads ADD COLUMN model TEXT DEFAULT NULL");
  }
}

export class StudioThreadStore {
  private readonly linked = new EventEmitter();

  constructor(private readonly db: SqliteConnection) {
    this.linked.setMaxListeners(0);
  }

  create(row: StudioThreadRow): StudioThreadRow {
    this.db.prepare(`INSERT INTO studio_threads (id, entry_id, name, metadata_json, model, created_at, updated_at, ttl_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.entryId, row.name, JSON.stringify(row.metadata), row.model ?? null, row.createdAt, row.updatedAt,
        Object.hasOwn(row, "ttl") ? JSON.stringify(row.ttl) ?? null : null);
    return { ...row, model: row.model ?? null };
  }

  get(id: string): StudioThreadRow | undefined {
    const row = this.db.prepare("SELECT * FROM studio_threads WHERE id = ?").get(id);
    return row === undefined ? undefined : threadFromRow(row);
  }

  /** Every thread, oldest first (callers sort and filter on derived fields). */
  list(): StudioThreadRow[] {
    return this.db.prepare("SELECT * FROM studio_threads ORDER BY created_at ASC, id ASC").all().map(threadFromRow);
  }

  /**
   * Updates a thread. `metadata` replaces the stored metadata. `mergeMetadata` computes the new metadata from the stored
   * metadata inside the write: the row is read and written back only while it still holds what was read (a write that landed
   * in between, from this or another connection, makes it read again), so no concurrent update is lost.
   */
  update(id: string, update: {
    readonly name?: string; readonly metadata?: JsonObject; readonly mergeMetadata?: (stored: JsonObject) => JsonObject;
    readonly model?: string | null; readonly ttl?: StudioThreadTtl | null
  }, at: string): boolean {
    const write = this.db.prepare(`UPDATE studio_threads SET name = COALESCE(?, name), metadata_json = COALESCE(?, metadata_json),
      model = CASE WHEN ? THEN ? ELSE model END, ttl_json = CASE WHEN ? THEN ? ELSE ttl_json END, updated_at = ?
      WHERE id = ? AND (? IS NULL OR metadata_json = ?)`);
    for (;;) {
      let expected: string | null = null, metadata = update.metadata === undefined ? null : JSON.stringify(update.metadata);
      if (update.mergeMetadata !== undefined) {
        const row = this.db.prepare("SELECT metadata_json FROM studio_threads WHERE id = ?").get(id);
        if (row === undefined) return false;
        expected = String(row.metadata_json);
        metadata = JSON.stringify(update.mergeMetadata(JSON.parse(expected) as JsonObject));
      }
      const written = changes(write.run(update.name ?? null, metadata, update.model === undefined ? 0 : 1, update.model ?? null,
        Object.hasOwn(update, "ttl") ? 1 : 0, Object.hasOwn(update, "ttl") && update.ttl != null ? JSON.stringify(update.ttl) : null, at, id, expected, expected));
      if (written === 1) return true;
      if (expected === null || this.get(id) === undefined) return false;
    }
  }

  /** Binds an unbound thread to the entry its first run ran; false when it is bound to another one. */
  bindEntry(id: string, entryId: string): boolean {
    this.db.prepare("UPDATE studio_threads SET entry_id = ? WHERE id = ? AND entry_id IS NULL").run(entryId, id);
    return this.get(id)?.entryId === entryId;
  }

  delete(id: string): boolean {
    return changes(this.db.prepare("DELETE FROM studio_threads WHERE id = ?").run(id)) === 1;
  }

  /** Records where a run belongs, and tells thread listeners about it (synchronously). */
  link(link: StudioRunLink): void {
    this.db.prepare("INSERT INTO studio_run_links (run_id, thread_id, entry_id, created_at) VALUES (?, ?, ?, ?)")
      .run(link.runId, link.threadId, link.entryId, link.createdAt);
    if (link.threadId !== null) this.linked.emit(link.threadId, link.runId);
  }

  /** Moves a run that ran without a thread onto the thread that now holds its kept pause; false when it already had one. */
  relink(runId: string, threadId: string): boolean {
    const moved = changes(this.db.prepare("UPDATE studio_run_links SET thread_id = ? WHERE run_id = ? AND thread_id IS NULL").run(threadId, runId)) === 1;
    if (moved) this.linked.emit(threadId, runId);
    return moved;
  }

  linkOf(runId: string): StudioRunLink | undefined {
    const row = this.db.prepare("SELECT * FROM studio_run_links WHERE run_id = ?").get(runId);
    return row === undefined ? undefined : linkFromRow(row);
  }

  /**
   * What a change of any thread or run link changes: threads (with their entry and last change) and links (how many,
   * the newest, how many belong to no thread). Equal strings mean no thread was created, renamed, bound or deleted and
   * no run was linked or unlinked in between.
   */
  changeSignature(): string {
    const threads = this.db.prepare(`SELECT group_concat(id || '/' || IFNULL(entry_id, '') || '/' || updated_at, ',') AS rows FROM studio_threads`).get();
    const links = this.db.prepare(`SELECT COUNT(*) AS n, IFNULL(MAX(rowid), 0) AS last, IFNULL(SUM(thread_id IS NULL), 0) AS free
      FROM studio_run_links`).get();
    return `${String(threads?.rows ?? "")}|${String(links?.n)}:${String(links?.last)}:${String(links?.free)}`;
  }

  /** Every run link, in start order. */
  links(): StudioRunLink[] {
    return this.db.prepare("SELECT * FROM studio_run_links ORDER BY rowid ASC").all().map(linkFromRow);
  }

  /** The thread's run ids, in the order they started. */
  runsOf(threadId: string): string[] {
    return this.db.prepare("SELECT run_id FROM studio_run_links WHERE thread_id = ? ORDER BY rowid ASC").all(threadId).map((row) => String(row.run_id));
  }

  /** Detaches the thread's runs (they stay, belonging to no thread). */
  unlinkThread(threadId: string): void {
    this.db.prepare("UPDATE studio_run_links SET thread_id = NULL WHERE thread_id = ?").run(threadId);
  }

  /** Listens for runs linked to a thread from now on; returns the unsubscribe. */
  onRunLinked(threadId: string, listener: (runId: string) => void): () => void {
    this.linked.on(threadId, listener);
    return () => { this.linked.off(threadId, listener); };
  }
}

export function threadFromRow(row: Record<string, unknown>): StudioThreadRow {
  return {
    ...(Object.hasOwn(row, "ttl_json") && typeof row.ttl_json === "string" ? { ttl: JSON.parse(row.ttl_json) as StudioThreadTtl } : {}),
    id: String(row.id),
    entryId: typeof row.entry_id === "string" ? row.entry_id : null,
    name: String(row.name),
    metadata: JSON.parse(String(row.metadata_json)) as JsonObject,
    model: typeof row.model === "string" ? row.model : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function linkFromRow(row: Record<string, unknown>): StudioRunLink {
  return {
    runId: String(row.run_id),
    threadId: typeof row.thread_id === "string" ? row.thread_id : null,
    entryId: typeof row.entry_id === "string" ? row.entry_id : null,
    createdAt: String(row.created_at)
  };
}
