// Every deleted thread id, so a caller-chosen id is never handed out again: a new thread under an old id could
// inherit links, receipts or grants that named the old one. Generated ids are unique already and never checked here.
import type { SqliteConnection } from "../store/sqlite.js";

export function setupDeletedThreadIdSchema(db: SqliteConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_deleted_thread_ids (
    thread_id TEXT NOT NULL PRIMARY KEY, deleted_at TEXT NOT NULL
  ) WITHOUT ROWID`);
}

/** Call inside the same write as the thread's deletion. */
export function recordDeletedThreadId(db: SqliteConnection, threadId: string, at: string): void {
  db.prepare("INSERT OR IGNORE INTO studio_deleted_thread_ids (thread_id, deleted_at) VALUES (?, ?)").run(threadId, at);
}

export function threadIdDeleted(db: SqliteConnection, threadId: string): boolean {
  return db.prepare("SELECT 1 AS present FROM studio_deleted_thread_ids WHERE thread_id = ? LIMIT 1").get(threadId) !== undefined;
}

/** A deleted thread's or deleted Omega Agents session's id: never handed out to a new thread again. */
export function threadIdUnavailable(db: SqliteConnection, threadId: string): boolean {
  return threadIdDeleted(db, threadId)
    || db.prepare("SELECT 1 FROM studio_deleted_agent_sessions WHERE session_id = ? LIMIT 1").get(threadId) !== undefined;
}
