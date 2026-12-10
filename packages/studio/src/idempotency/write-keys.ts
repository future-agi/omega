// `Idempotency-Key` for every write that does not keep its own: one concern. The first request with a key
// records a pending row (one INSERT, so of two concurrent requests exactly one proceeds) with a fingerprint of
// its method, path and body. When it succeeds, its status, body and receipt are stored, and a replay gets that
// same answer, with the same receipt, and changes nothing. The same key with another request is refused (422);
// one still in flight is 409. Keys expire after 24 hours, like the run and thread keys.

import { StudioProtocolError, type JsonValue } from "@omega/studio-protocol";
import type { IncomingHttpHeaders } from "node:http";
import { changes, sqliteWrite, type SqliteConnection } from "../store/sqlite.js";
import { decodeSealedDeletion } from "../receipts/sealed-deletion.js";
import type { StudioReceiptDraft, StudioReceiptLog } from "../receipts/receipt-log.js";
import { admitServeKey, idempotencyFingerprint, idempotencyKeyOf, refusePredecessor, STUDIO_IDEMPOTENCY_TTL_MS } from "../threads/idempotency.js";

/** Identity of the pending write inserted by begin; carry it unchanged through completion or failure. */
export type StudioWriteReservation = {
  readonly key: string; readonly fingerprint: string; readonly createdAt: string;
  /** A store with shared keys (Postgres) also names the holder by a number that rises with every reservation: the fence a takeover raises. */
  readonly fence?: number;
};

const pending = "key = ? AND fingerprint = ? AND created_at = ? AND status IS NULL AND body_json IS NULL";

export type StudioWriteKeyBegin =
  | { readonly kind: "new"; readonly reservation: StudioWriteReservation }
  | { readonly kind: "replay"; readonly status: number; readonly body: JsonValue; readonly receiptId: string | null };

/**
 * A key whose answer was removed after it was stored (a purged tracing project's create keeps its key, status and fingerprint, without
 * the answer): the write happened and is not made again, so the same request is refused with no retry advice.
 */
export const answerRemoved = (): StudioProtocolError => new StudioProtocolError("idempotency_conflict",
  "The answer to this Idempotency-Key was removed with what it created; use a new key", 409, { header: "idempotency-key" });

/**
 * The table-wide sweep of answers past their 24 hours (the key's own expired row goes when the key comes back; another key's answer
 * would otherwise stay): at most WRITE_KEY_SWEEP_LIMIT rows a sweep, and a store's keyed writes sweep at most once every
 * WRITE_KEY_SWEEP_EVERY_MS. A pending reservation (no status) is left to its own key.
 */
export const WRITE_KEY_SWEEP_LIMIT = 500;
export const WRITE_KEY_SWEEP_EVERY_MS = 60_000;

/** Whether a store whose last sweep was at `last` (ms, undefined for none) sweeps at the time given; a clock that moved back sweeps too. */
export const writeKeySweepDue = (last: number | undefined, now: number): boolean =>
  last === undefined || now < last || now - last >= WRITE_KEY_SWEEP_EVERY_MS;

/**
 * Which stored answers a removal takes: rows whose answer matches every LIKE pattern (backslash escapes) narrow the read, and
 * `matches` decides on each answer's JSON text.
 */
export type StudioWriteAnswerMatch = { readonly like: readonly string[]; readonly matches: (bodyJson: string) => boolean };

export function setupWriteKeySchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_write_keys (
      key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      status INTEGER,
      body_json TEXT,
      receipt_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS studio_run_delete_outbox (run_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL,
      envelope_json TEXT NOT NULL, answer_json TEXT NOT NULL, key TEXT, fingerprint TEXT, created_at TEXT, quarantine TEXT);
    CREATE INDEX IF NOT EXISTS studio_delete_reservation ON studio_run_delete_outbox(key, fingerprint, created_at);
  `);
}

export class StudioWriteKeys {
  private sweptAt: number | undefined;

  /**
   * `receipts` (the Studio controls' instance only) wires the run-deletion outbox: every receipt append first delivers
   * pending sealed deletions. The dev store's own instance (native cron writes) has no receipt log and no outbox duty.
   */
  constructor(private readonly db: SqliteConnection, private readonly clock: () => Date, private readonly receipts?: StudioReceiptLog) {
    // A sealed deletion owns the chain slot it was sealed at: a pending one that cannot be delivered now refuses the
    // next seal or append rather than letting it take that slot (which would leave the deletion unplaceable).
    if (receipts !== undefined) {
      receipts.withWriter = (write) => sqliteWrite(db, () => {
        this.drainPending();
        return write();
      });
    }
  }

  private receiptLog(): StudioReceiptLog {
    if (this.receipts === undefined) throw new Error("Run deletion delivery needs the Studio controls' write keys (with the receipt log)");
    return this.receipts;
  }

  /** Freeze the audit row and answer inside the transaction that deletes the run. */
  enqueueDeletion(draft: StudioReceiptDraft & { id: string; runId: string }, answer: JsonValue, reservation?: StudioWriteReservation): void {
    this.db.prepare(`INSERT INTO studio_run_delete_outbox (run_id, receipt_id, envelope_json, answer_json, key, fingerprint, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(draft.runId, draft.id, this.receiptLog().sealDeletion(draft), JSON.stringify(answer),
      reservation?.key ?? null, reservation?.fingerprint ?? null, reservation?.createdAt ?? null);
  }

  /**
   * Delivers every pending row in order. A row-specific conflict is quarantined and the drain continues; a storage
   * failure (busy, I/O, constraint) leaves the row pending and is rethrown, except on Studio start, which defers it
   * and the rows after it (each was sealed after it, so none can be placed before it).
   */
  drainPending(when: "startup" | "strict" = "strict"): void {
    const rows = this.db.prepare("SELECT rowid, run_id FROM studio_run_delete_outbox WHERE quarantine IS NULL ORDER BY rowid").all();
    for (const row of rows) try {
      sqliteWrite(this.db, () => this.deliverRow(Number(row.rowid)));
    } catch (error) {
      if (when === "strict") throw error;
      console.warn(`Studio run ${JSON.stringify(typeof row.run_id === "string" ? row.run_id : null)}: deletion receipt delivery deferred`);
      return;
    }
  }

  /** Finish only this deletion. A changed request must reach begin's fingerprint conflict, not this row's repair answer. */
  deliverDeletion(runId?: string, key?: string, fingerprint?: string): void {
    if (runId === undefined) return this.drainPending();
    const conflict = sqliteWrite(this.db, () => {
      const row = this.db.prepare(`SELECT rowid FROM studio_run_delete_outbox WHERE run_id = ? AND
        (? IS NULL OR (key = ? AND fingerprint = ?))`).get(runId, key ?? null, key ?? null, fingerprint ?? null);
      return row !== undefined && !this.deliverRow(Number(row.rowid));
    });
    // Report *after* commit: raising inside the transaction would undo the quarantine.
    if (conflict) throw new StudioProtocolError("idempotency_conflict", "Run deletion receipt repair required", 409);
  }

  private deliverRow(rowid: number): boolean {
    const receipts = this.receiptLog();
    const row = this.db.prepare("SELECT * FROM studio_run_delete_outbox WHERE rowid = ?").get(rowid);
    if (!row) return true;
    if (row.quarantine !== null) return false;
    const reservation = typeof row.key === "string" && typeof row.fingerprint === "string" && typeof row.created_at === "string"
      ? { key: row.key, fingerprint: row.fingerprint, createdAt: row.created_at } : undefined;
    const unkeyed = row.key === null && row.fingerprint === null && row.created_at === null;
    const sealed = decodeSealedDeletion(row.envelope_json, row.answer_json, row.run_id, row.receipt_id);
    const reason = !sealed || (!reservation && !unkeyed) ? "invalid deletion row"
      : !receipts.deliverSealed(sealed) ? "audit row differs" : undefined;
    if (reason !== undefined) {
      this.db.prepare("UPDATE studio_run_delete_outbox SET quarantine = ? WHERE rowid = ?").run(reason, rowid);
      console.warn(`Studio run ${JSON.stringify(typeof row.run_id === "string" ? row.run_id : null)}: deletion receipt quarantined (${reason})`);
      return false;
    }
    if (reservation) this.complete(reservation, 200, String(row.answer_json), String(row.receipt_id), false);
    this.db.prepare("DELETE FROM studio_run_delete_outbox WHERE rowid = ?").run(rowid);
    return true;
  }

  /** The mutation must be synchronous and use this connection: it and the original response commit together. */
  atomic<T extends JsonValue>(headers: IncomingHttpHeaders, serveScoped: boolean, method: string, path: string, request: JsonValue, status: number, write: () => T) {
    // Admit the key exactly as Studio's HTTP server does: reserved forms only when serve scoped this user's key.
    const keyHeaders: IncomingHttpHeaders = { "idempotency-key": headers["idempotency-key"], ...(serveScoped ? { "x-omega-serve-scoped-key": "1" } : {}) };
    admitServeKey(keyHeaders, true);
    const key = idempotencyKeyOf(keyHeaders);
    if (key === undefined) return { status, body: write(), replayed: false };
    const fingerprint = idempotencyFingerprint(method, path, request);
    return sqliteWrite(this.db, () => {
      const begun = this.begin(key, fingerprint);
      if (begun.kind === "replay") return { status: begun.status, body: begun.body as T, replayed: true };
      const body = write();
      this.complete(begun.reservation, status, JSON.stringify(body), null);
      return { status, body, replayed: false };
    });
  }

  /** Starts a keyed write: `new` (the caller proceeds, then completes or abandons it), or the first answer again. */
  begin(key: string, fingerprint: string): StudioWriteKeyBegin {
    const now = this.clock();
    return sqliteWrite(this.db, () => {
      refusePredecessor(this.db, key, now.toISOString());
      if (writeKeySweepDue(this.sweptAt, now.getTime())) {
        this.sweptAt = now.getTime();
        this.db.prepare(`DELETE FROM studio_write_keys WHERE rowid IN (SELECT rowid FROM studio_write_keys
          WHERE expires_at <= ? AND status IS NOT NULL LIMIT ?)`).run(now.toISOString(), WRITE_KEY_SWEEP_LIMIT);
      }
      this.db.prepare("DELETE FROM studio_write_keys WHERE key = ? AND expires_at <= ?").run(key, now.toISOString());
      const row = this.db.prepare("SELECT * FROM studio_write_keys WHERE key = ?").get(key);
      if (row === undefined) {
        const expires = new Date(now.getTime() + STUDIO_IDEMPOTENCY_TTL_MS).toISOString();
        const createdAt = now.toISOString();
        this.db.prepare("INSERT INTO studio_write_keys (key, fingerprint, created_at, expires_at) VALUES (?, ?, ?, ?)")
          .run(key, fingerprint, createdAt, expires);
        return { kind: "new", reservation: { key, fingerprint, createdAt } };
      }
      if (row.fingerprint !== fingerprint) {
        throw new StudioProtocolError("idempotency_conflict", "This Idempotency-Key was used for a different request; use a new key", 422,
          { header: "idempotency-key" });
      }
      const status = Object.hasOwn(row, "status") ? row.status : undefined;
      if (typeof status === "number" && row.body_json === null) throw answerRemoved();
      if (typeof status !== "number" || typeof row.body_json !== "string") {
        throw new StudioProtocolError("idempotency_in_flight", "A request with this Idempotency-Key is still being handled; retry shortly", 409,
          { header: "idempotency-key", retryable: true });
      }
      return {
        kind: "replay", status, body: JSON.parse(row.body_json) as JsonValue,
        receiptId: typeof row.receipt_id === "string" ? row.receipt_id : null
      };
    });
  }

  /**
   * Removes the stored answers `match` names, keeping each key with its status and fingerprint (and no receipt), as a purged tracing
   * project's create keeps its key: a replay is refused (answerRemoved) and writes nothing again. Answers how many it removed.
   */
  removeAnswers(match: StudioWriteAnswerMatch): number {
    return sqliteWrite(this.db, () => {
      const rows = this.db.prepare(`SELECT key, body_json FROM studio_write_keys WHERE status IS NOT NULL AND body_json IS NOT NULL
        ${match.like.map(() => "AND body_json LIKE ? ESCAPE '\\'").join(" ")}`).all(...match.like)
        .filter((row) => typeof row.body_json === "string" && match.matches(row.body_json));
      for (const row of rows) this.db.prepare("UPDATE studio_write_keys SET body_json = NULL, receipt_id = NULL WHERE key = ?").run(String(row.key));
      return rows.length;
    });
  }

  /** Complete the exact begin-time reservation; recovery may discard an answer that has since expired. */
  complete({ key, fingerprint, createdAt }: StudioWriteReservation, status: number, bodyJson: string, receiptId: string | null, required = true): void {
    const n = changes(this.db.prepare(`UPDATE studio_write_keys SET status = ?, body_json = ?, receipt_id = ? WHERE ${pending} AND expires_at > ?`)
      .run(status, bodyJson, receiptId, key, fingerprint, createdAt, this.clock().toISOString()));
    if (required && !n) throw new StudioProtocolError("idempotency_conflict", "Key reservation expired or changed", 409);
  }

  /** Releases only this pending reservation, unless a committed deletion still needs it for delivery. */
  abandon({ key, fingerprint, createdAt }: StudioWriteReservation): void {
    this.db.prepare(`DELETE FROM studio_write_keys WHERE ${pending} AND NOT EXISTS (
      SELECT 1 FROM studio_run_delete_outbox WHERE key = studio_write_keys.key AND fingerprint = studio_write_keys.fingerprint
        AND created_at = studio_write_keys.created_at)`).run(key, fingerprint, createdAt);
  }
}
