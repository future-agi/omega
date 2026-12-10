// The run share table (studio_run_shares, made by setupStudioSchema): one concern. A token is never stored, only its
// SHA-256; a row is active until it is revoked or its expiry passes. Revoking also drops the frozen copy of the run.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { StudioDevStore } from "../store/dev-store.js";
import type { SqliteConnection } from "../store/sqlite.js";
import { sqliteTransaction } from "../store/sqlite.js";

export interface StudioShareRow {
  readonly id: string;
  readonly runId: string;
  readonly threadId: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly actor: string;
  readonly accessCount: number;
  readonly rowid: number;
}

const text = (row: Record<string, unknown>, name: string): string => String(Object.hasOwn(row, name) ? row[name] : "");
const nullable = (row: Record<string, unknown>, name: string): string | null => Object.hasOwn(row, name) && row[name] !== null ? String(row[name]) : null;
const parse = (row: Record<string, unknown>): StudioShareRow => ({
  id: text(row, "id"), runId: text(row, "run_id"), threadId: nullable(row, "thread_id"), createdAt: text(row, "created_at"), expiresAt: text(row, "expires_at"),
  revokedAt: nullable(row, "revoked_at"), actor: text(row, "actor"), accessCount: Number(Object.hasOwn(row, "access_count") ? row.access_count : 0),
  rowid: Number(Object.hasOwn(row, "position") ? row.position : 0)
});
const COLUMNS = "rowid AS position, id, run_id, thread_id, created_at, expires_at, revoked_at, actor, access_count";

/** A fresh token: 256 random bits as base64url (43 characters). */
export function newShareToken(): string { return randomBytes(32).toString("base64url"); }
/** The only form of a token the store keeps. */
export function shareTokenHash(token: string): string { return createHash("sha256").update(token).digest("hex"); }

/** Revokes every active share of a thread (a thread delete), dropping the frozen copies. Tables of an older store are absent. */
export function revokeThreadShares(db: SqliteConnection, threadId: string): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'studio_run_shares'").get() === undefined) return;
  db.prepare("UPDATE studio_run_shares SET revoked_at = COALESCE(revoked_at, ?), snapshot = 'null' WHERE thread_id = ?").run(new Date().toISOString(), threadId);
}

export function studioRunShares(store: StudioDevStore) {
  const db = store.sqlite;
  const active = "revoked_at IS NULL AND expires_at > ?";
  return {
    /** The run's active shares, newest first; `after` is the position the previous page ended at. */
    page(runId: string, now: string, options: { limit: number; after?: { createdAt: string; position: number } }): { items: StudioShareRow[]; more: boolean } {
      const rows = db.prepare(`SELECT ${COLUMNS} FROM studio_run_shares WHERE run_id = ? AND ${active}${options.after === undefined ? "" : " AND (created_at < ? OR (created_at = ? AND rowid < ?))"} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(runId, now, ...(options.after === undefined ? [] : [options.after.createdAt, options.after.createdAt, options.after.position]), options.limit + 1);
      return { items: rows.slice(0, options.limit).map(parse), more: rows.length > options.limit };
    },
    live(runId: string, now: string): StudioShareRow | undefined { return this.page(runId, now, { limit: 1 }).items[0]; },
    /**
     * Adds a share. With a live share and no `rotate` nothing is written and "exists" is answered; with `rotate` the live
     * ones are revoked in the same transaction.
     */
    create(row: { id: string; runId: string; threadId: string | null; tokenSha256: string; createdAt: string; expiresAt: string; actor: string; snapshot: string }, rotate: boolean): "created" | "exists" {
      return sqliteTransaction(db, () => {
        const live = db.prepare(`SELECT 1 FROM studio_run_shares WHERE run_id = ? AND ${active}`).get(row.runId, row.createdAt);
        if (live !== undefined && !rotate) return "exists" as const;
        db.prepare("UPDATE studio_run_shares SET revoked_at = ?, snapshot = 'null' WHERE run_id = ? AND revoked_at IS NULL").run(row.createdAt, row.runId);
        db.prepare("INSERT INTO studio_run_shares (id, run_id, thread_id, token_sha256, created_at, expires_at, revoked_at, actor, access_count, snapshot) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 0, ?)")
          .run(row.id, row.runId, row.threadId, row.tokenSha256, row.createdAt, row.expiresAt, row.actor, row.snapshot);
        return "created" as const;
      });
    },
    /** Revokes the run's active shares and drops their snapshots; the number revoked. */
    revokeRun(runId: string, now: string): number {
      return Number(db.prepare("UPDATE studio_run_shares SET revoked_at = ?, snapshot = 'null' WHERE run_id = ? AND revoked_at IS NULL").run(now, runId).changes);
    },
    /** Revokes one share by id, if it is still active (a share whose answer never reached its caller); the number revoked. */
    revoke(id: string, now: string): number {
      return Number(db.prepare("UPDATE studio_run_shares SET revoked_at = ?, snapshot = 'null' WHERE id = ? AND revoked_at IS NULL").run(now, id).changes);
    },
    /** The active share a token names, found by its hash and confirmed with a constant-time compare; counts the read. */
    open(token: string, now: string): { row: StudioShareRow; snapshot: string } | undefined {
      const hash = shareTokenHash(token);
      const found = db.prepare(`SELECT ${COLUMNS}, token_sha256, snapshot FROM studio_run_shares WHERE token_sha256 = ? AND ${active}`).get(hash, now);
      if (found === undefined) return undefined;
      const stored = Buffer.from(text(found, "token_sha256"), "utf8"), given = Buffer.from(hash, "utf8");
      if (stored.length !== given.length || !timingSafeEqual(stored, given)) return undefined;
      const row = parse(found);
      db.prepare("UPDATE studio_run_shares SET access_count = access_count + 1 WHERE id = ?").run(row.id);
      return { row, snapshot: text(found, "snapshot") };
    }
  };
}
