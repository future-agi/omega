// `Idempotency-Key` on the Postgres run store (A7 slice b): the run and thread keys (threads/idempotency.ts) and the write
// keys (idempotency/write-keys.ts), statement for statement. Every `begin` runs in one transaction holding an advisory lock
// keyed on the key, so of two replicas starting one key the second waits, then reads the first's row: one proceeds, the other
// replays it or is told it is in flight (409). The run and thread keys expire after 24 hours by the store's clock (default the system
// clock). The write keys never read a server's clock: their times, a lease's lapse and its renewal, and the grace a staged receipt
// waits, are the database's own, so servers whose clocks disagree still agree on who holds a key.

import { createHash } from "node:crypto";
import { StudioProtocolError, type JsonValue } from "@omega/studio-protocol";
import { STUDIO_IDEMPOTENCY_TTL_MS, type StudioIdempotencyBegin, type StudioIdempotentResource } from "../threads/idempotency.js";
import {
  answerRemoved, WRITE_KEY_SWEEP_LIMIT, writeKeySweepDue, type StudioWriteAnswerMatch, type StudioWriteKeyBegin, type StudioWriteReservation
} from "../idempotency/write-keys.js";
import type { StagedReceipt } from "../receipts/receipt-log.js";
import { ambientTransaction, PostgresStudioRunStoreError, query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import type { StudioIdempotencyKeys, StudioKeptWriteOutcome, StudioWriteKeyStore } from "./run-store-records.js";

/** The database's clock, as the ISO text the key tables store (the same form as `Date.toISOString`). `clock_timestamp()`, not `now()`: a key's lock may be waited for, and the time is read after the wait. */
export const DB_NOW = `to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
/** The database's clock `$n` milliseconds on. */
const dbAfter = (n: number) => `to_char((clock_timestamp() + $${String(n)}::bigint * interval '1 millisecond') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

async function databaseNow(sql: Transact): Promise<string> {
  return String((await sql(`SELECT ${DB_NOW} AS now`)).rows[0]!.now);
}

/** A row's own `status` column (a row is a plain object; never read through the prototype chain). */
function statusOf(row: Record<string, unknown>): number | null {
  return Object.hasOwn(row, "status") && row.status !== null && row.status !== undefined ? Number(row.status) : null;
}

const PRIVATE = "\u001f";

/** The key's lock for the rest of the transaction (a table's keys are separate namespaces, as separate tables are). */
function lockKey(sql: Transact, table: string, key: string): Promise<unknown> {
  return sql("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega-studio-${table}:${key}`]);
}

/**
 * How long a keyed write whose answer is stored in a separate commit (run cancel and evaluate, whose write acts outside the run
 * store, and a thread seed, whose checkpoints the bridge writes natively) may hold its pending key without renewing it. The server handling it renews the key every WRITE_KEY_HEARTBEAT_MS, so a
 * key not renewed for this long belongs to a server that stopped: the next request with the key takes it over (beginIn) instead of
 * being refused in flight until the key expires. The database's clock judges it (never a server's), so servers whose clocks
 * differ agree on whether a lease lapsed; it is short against the 24 hours a key lives.
 */
export const WRITE_KEY_LEASE_MS = 20_000;
export const WRITE_KEY_HEARTBEAT_MS = 5_000;

/** How long a keyed write waits for another request with its key to commit before it is refused in flight (409). */
export const WRITE_KEY_LOCK_WAIT_MS = 5_000;

/**
 * The write key's lock, waited for at most WRITE_KEY_LOCK_WAIT_MS: a keyed write holds it until it commits (its whole write,
 * on a run store URL), so a request with the same key waits for that answer and replays it, or is refused in flight as before.
 */
async function lockWriteKey(sql: Transact, key: string): Promise<void> {
  await sql(`SET LOCAL lock_timeout = ${WRITE_KEY_LOCK_WAIT_MS}`);
  try {
    await lockKey(sql, "write-keys", key);
  } catch (error) {
    if (error instanceof PostgresStudioRunStoreError && error.sqlState === "55P03") {
      throw new StudioProtocolError("idempotency_in_flight", "A request with this Idempotency-Key is still being handled; retry shortly", 409,
        { header: "idempotency-key", retryable: true });
    }
    throw error;
  }
  await sql("SET LOCAL lock_timeout TO DEFAULT");
}

/**
 * threads/idempotency.ts refusePredecessor: an earlier-format key, or any of its batch children (the one- and two-digit
 * suffixes SQLite's GLOBs match), blocks a new serve-scoped reservation until its original expiry, in either key table.
 */
async function refusePredecessor(sql: Transact, key: string, at: string): Promise<void> {
  if (!key.startsWith(PRIVATE)) return;
  const parent = key.slice(1).split(":", 1)[0]!;
  const batch = `^batch-${createHash("sha256").update(parent).digest("hex")}-`;
  for (const table of ["studio_idempotency", "studio_write_keys"]) {
    if ((await sql(`SELECT 1 FROM ${table} WHERE (key = $1 OR key ~ $2 OR key ~ $3) AND expires_at > $4 LIMIT 1`,
      [parent, `${batch}[0-9]$`, `${batch}[1-9][0-9]$`, at])).rows.length > 0) {
      throw new StudioProtocolError("idempotency_conflict", "Please reconcile the earlier request", 422, { header: "idempotency-key" });
    }
  }
}

/**
 * idempotency/write-keys.ts WRITE_KEY_SWEEP_LIMIT: removes at most that many answers past their 24 hours on the database's clock,
 * leaving pending reservations to their keys. A row another transaction holds is skipped (left to the next sweep), so the sweep
 * does not wait on a keyed write; the outer condition is checked again on each row it deletes. Answers how many it removed.
 */
export async function sweepExpiredWriteKeys(sql: Transact, limit: number = WRITE_KEY_SWEEP_LIMIT): Promise<number> {
  const result = await sql(`DELETE FROM studio_write_keys WHERE key IN (SELECT key FROM studio_write_keys
      WHERE expires_at <= ${DB_NOW} AND status IS NOT NULL LIMIT $1 FOR UPDATE SKIP LOCKED)
    AND expires_at <= ${DB_NOW} AND status IS NOT NULL`, [limit]);
  return result.rowCount ?? 0;
}

export class PostgresStudioIdempotencyKeys implements StudioIdempotencyKeys {
  constructor(private readonly pool: PostgresPool, private readonly clock: () => Date) {}

  begin(key: string, fingerprint: string): Promise<StudioIdempotencyBegin> {
    const now = this.clock();
    return transaction(this.pool, "begin an idempotent request", async (sql) => {
      await lockKey(sql, "idempotency", key);
      await refusePredecessor(sql, key, now.toISOString());
      await sql("DELETE FROM studio_idempotency WHERE key = $1 AND expires_at <= $2", [key, now.toISOString()]);
      const row = (await sql("SELECT * FROM studio_idempotency WHERE key = $1", [key])).rows[0];
      if (row === undefined) {
        await sql("INSERT INTO studio_idempotency (key, fingerprint, created_at, expires_at) VALUES ($1, $2, $3, $4)",
          [key, fingerprint, now.toISOString(), new Date(now.getTime() + STUDIO_IDEMPOTENCY_TTL_MS).toISOString()]);
        return { kind: "new" };
      }
      if (row.fingerprint !== fingerprint) {
        throw new StudioProtocolError("idempotency_conflict", "This Idempotency-Key was used for a different request; use a new key", 422, { header: "idempotency-key" });
      }
      if (typeof row.resource_id !== "string") {
        throw new StudioProtocolError("idempotency_in_flight", "A request with this Idempotency-Key is still starting; retry shortly", 409,
          { header: "idempotency-key", retryable: true });
      }
      return { kind: "replay", resource: String(row.resource) as StudioIdempotentResource, resourceId: row.resource_id, status: statusOf(row) };
    });
  }

  async attach(key: string, resource: StudioIdempotentResource, resourceId: string): Promise<void> {
    await query(this.pool, "attach an idempotent request", "UPDATE studio_idempotency SET resource = $1, resource_id = $2 WHERE key = $3", [resource, resourceId, key]);
  }

  async complete(key: string, status: number): Promise<void> {
    await query(this.pool, "complete an idempotent request", "UPDATE studio_idempotency SET status = $1 WHERE key = $2 AND resource_id IS NOT NULL", [status, key]);
  }

  async abandon(key: string): Promise<void> {
    await query(this.pool, "abandon an idempotent request", "DELETE FROM studio_idempotency WHERE key = $1 AND resource_id IS NULL", [key]);
  }

  async forget(resourceIds: readonly string[]): Promise<void> {
    await query(this.pool, "forget idempotent requests", "DELETE FROM studio_idempotency WHERE resource_id = ANY($1::text[])", [[...resourceIds]]);
  }
}

export class PostgresStudioWriteKeyStore implements StudioWriteKeyStore {
  /** When this server's keyed writes last swept expired answers (its own clock decides only how often; the database's, what expired). */
  private sweptAt: number | undefined;

  constructor(private readonly pool: PostgresPool) {}

  /** The keyed write, its key and its stored answer in one transaction: a store call made inside joins it (postgres-connection.ts). */
  transact<T>(body: () => Promise<T>): Promise<T> {
    return ambientTransaction(this.pool, "run a keyed write", body);
  }

  /**
   * Keeps the write's audit receipt in the transaction `transact` opened: it commits with the write and its answer, and is gone
   * with them when the write rolls back, so no receipt names a change that was not kept. Called outside one, it would commit alone.
   */
  async stageReceipt(receipt: StagedReceipt): Promise<void> {
    await query(this.pool, "stage a keyed write's receipt", "INSERT INTO studio_receipt_outbox (receipt_id, draft_json, created_at) VALUES ($1, $2, $3)",
      [receipt.id, JSON.stringify(receipt), receipt.at]);
  }

  /**
   * Appends the staged receipts after their writes committed: those named by `only.ids` and staged more than `only.olderThanMs` ago on the database's clock, or
   * all of them. Each receipt is delivered in a transaction that holds its row: a server that finds it held skips it (another is
   * delivering it), and `deliver` runs before the row is deleted, so a delivery that fails or a server that stops mid-way leaves the
   * receipt staged, never lost. `deliver` must therefore accept a receipt it already appended.
   */
  async deliverReceipts(deliver: (receipt: StagedReceipt) => Promise<void>, only: { readonly ids?: readonly string[]; readonly olderThanMs?: number } = {}): Promise<number> {
    const values: unknown[] = [];
    const where = [
      ...(only.ids === undefined ? [] : [`receipt_id = ANY($${String(values.push([...only.ids]))}::text[])`]),
      ...(only.olderThanMs === undefined ? [] : [`staged_at < clock_timestamp() - $${String(values.push(only.olderThanMs))}::bigint * interval '1 millisecond'`])
    ];
    const staged = (await query(this.pool, "list staged receipts",
      `SELECT receipt_id FROM studio_receipt_outbox${where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`} ORDER BY seq`, values)).rows;
    let delivered = 0;
    for (const { receipt_id: id } of staged) {
      delivered += await transaction(this.pool, "deliver a staged receipt", async (sql) => {
        const row = (await sql("SELECT draft_json FROM studio_receipt_outbox WHERE receipt_id = $1 FOR UPDATE SKIP LOCKED", [id])).rows[0];
        if (row === undefined) return 0;
        await deliver(JSON.parse(String(row.draft_json)) as StagedReceipt);
        await sql("DELETE FROM studio_receipt_outbox WHERE receipt_id = $1", [id]);
        return 1;
      });
    }
    return delivered;
  }

  /**
   * `leaseMs` is for a write whose pending key is committed before the write runs (see WRITE_KEY_LEASE_MS): the pending row lives
   * that long and is kept alive by `renew`. Without it the pending row lives the key's 24 hours, which is right for a key that
   * is only ever visible in the transaction that completes it.
   */
  begin(key: string, fingerprint: string, leaseMs?: number): Promise<StudioWriteKeyBegin> {
    return transaction(this.pool, "begin a keyed write", (sql) => this.beginIn(sql, key, fingerprint, leaseMs));
  }

  /**
   * The fence (idempotency/write-keys.ts StudioWriteReservation): `write` runs in one transaction that first holds the key's pending row
   * of exactly this reservation (a shared row lock, so a takeover waits for the write to commit rather than slip between the check and
   * the write). A key taken over, released or answered since is refused (409) and the write does not run, so a server that was presumed
   * stopped cannot commit its store write after another has the key.
   */
  fenced<T>(reservation: StudioWriteReservation, write: (sql: Transact) => Promise<T>): Promise<T> {
    return transaction(this.pool, "fence a keyed write", async (sql) => {
      const { key, fingerprint, createdAt, fence } = reservation;
      const held = await sql(`SELECT 1 FROM studio_write_keys WHERE key = $1 AND fingerprint = $2 AND created_at = $3
        AND fence IS NOT DISTINCT FROM $4::bigint AND status IS NULL AND body_json IS NULL FOR SHARE`, [key, fingerprint, createdAt, fence ?? null]);
      if (held.rows.length !== 1) throw new StudioProtocolError("idempotency_conflict", "Key reservation expired or changed", 409);
      return write(sql);
    });
  }

  /**
   * Keeps the pending row of this exact reservation alive for another lease. False when it is no longer this server's (a
   * request with the key took it over after the lease lapsed, or it was released), so the caller stops renewing it.
   */
  async renew({ key, fingerprint, createdAt, fence }: StudioWriteReservation, leaseMs: number): Promise<boolean> {
    const result = await query(this.pool, "renew a keyed write", `UPDATE studio_write_keys SET expires_at = ${dbAfter(1)}
      WHERE key = $2 AND fingerprint = $3 AND created_at = $4 AND fence IS NOT DISTINCT FROM $5::bigint AND status IS NULL AND body_json IS NULL`,
    [leaseMs, key, fingerprint, createdAt, fence ?? null]);
    return result.rowCount === 1;
  }

  /**
   * Keeps the outcome of a keyed write whose effect is already written outside the run store (a thread seed's native checkpoints)
   * and whose answer is stored in a later commit: fenced by `reservation`, so a server that no longer holds the key keeps nothing (409).
   * A retry with the key after that answer's commit failed reads it back (keptOutcome) instead of writing the effect again. It lives
   * the key's 24 hours from its reservation.
   */
  keepOutcome(reservation: StudioWriteReservation, status: number, body: JsonValue, receiptId: string | null): Promise<void> {
    const lasts = new Date(Date.parse(reservation.createdAt) + STUDIO_IDEMPOTENCY_TTL_MS).toISOString();
    return this.fenced(reservation, async (sql) => {
      await sql(`INSERT INTO studio_write_outcomes (key, fingerprint, status, body_json, receipt_id, expires_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (key) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, status = EXCLUDED.status, body_json = EXCLUDED.body_json,
          receipt_id = EXCLUDED.receipt_id, expires_at = EXCLUDED.expires_at`,
      [reservation.key, reservation.fingerprint, status, JSON.stringify(body), receiptId, lasts]);
    });
  }

  /**
   * The outcome kept under `key` (keepOutcome) and not past its 24 hours on the database's clock, or undefined. One another request
   * kept under the key is refused (422), as begin refuses the key's other request: it is never answered, nor written over.
   */
  async keptOutcome(key: string, fingerprint: string): Promise<StudioKeptWriteOutcome | undefined> {
    const row = (await query(this.pool, "read a kept write outcome",
      `SELECT fingerprint, status, body_json, receipt_id FROM studio_write_outcomes WHERE key = $1 AND expires_at > ${DB_NOW}`, [key])).rows[0];
    if (row === undefined) return undefined;
    if (row.fingerprint !== fingerprint) {
      throw new StudioProtocolError("idempotency_conflict", "This Idempotency-Key was used for a different request; use a new key", 422, { header: "idempotency-key" });
    }
    return { status: Number(row.status), body: JSON.parse(String(row.body_json)) as JsonValue, receiptId: typeof row.receipt_id === "string" ? row.receipt_id : null };
  }

  /** Forgets the outcome kept under this reservation's key and request once its answer is stored with the key. */
  async forgetOutcome({ key, fingerprint }: StudioWriteReservation): Promise<void> {
    await query(this.pool, "forget a kept write outcome", "DELETE FROM studio_write_outcomes WHERE key = $1 AND fingerprint = $2", [key, fingerprint]);
  }

  /**
   * idempotency/write-keys.ts atomic: begins the key, runs `write` on the same transaction and stores its answer, in one
   * commit; a replay runs nothing, and a write that throws leaves neither the write nor the key behind.
   */
  atomic<T extends JsonValue>(key: string, fingerprint: string, status: number, write: (sql: Transact) => Promise<T>,
    within?: <R>(body: (sql: Transact) => Promise<R>) => Promise<R>):
  Promise<{ readonly status: number; readonly body: T; readonly replayed: boolean }> {
    // `within` is the transaction the caller needs the write made in (a managed owner's revision gate); by default a plain one.
    const inTransaction = within ?? (<R>(body: (sql: Transact) => Promise<R>) => transaction(this.pool, "run a keyed write", body));
    return inTransaction(async (sql) => {
      const begun = await this.beginIn(sql, key, fingerprint);
      if (begun.kind === "replay") return { status: begun.status, body: begun.body as T, replayed: true };
      const body = await write(sql);
      await this.completeIn(sql, begun.reservation, status, body, null);
      return { status, body, replayed: false };
    });
  }

  private async beginIn(sql: Transact, key: string, fingerprint: string, leaseMs?: number): Promise<StudioWriteKeyBegin> {
    await lockWriteKey(sql, key);
    // The database's time, read once the key's lock is held: the whole decision (is a lease live, is a key past its 24 hours) is made on it.
    const now = await databaseNow(sql);
    await refusePredecessor(sql, key, now);
    // Other keys' answers past their 24 hours go too, at most once every WRITE_KEY_SWEEP_EVERY_MS on this server.
    const at = Date.now();
    if (writeKeySweepDue(this.sweptAt, at)) {
      this.sweptAt = at;
      await sweepExpiredWriteKeys(sql);
    }
    // An expired row is dropped: an answer past its 24 hours, or a pending row whose lease lapsed (its server stopped), which the
    // request takes over below. The key's lock and this transaction make that one request's.
    await sql("DELETE FROM studio_write_keys WHERE key = $1 AND expires_at <= $2", [key, now]);
    const row = (await sql("SELECT * FROM studio_write_keys WHERE key = $1", [key])).rows[0];
    if (row === undefined) {
      // A seed whose answer failed to commit left its outcome under the key (keepOutcome): the key still names that request, so
      // another one is refused (422) as it would be on the key's row, and the seed's retry can still recover it. One past its
      // 24 hours is dropped here, under the key's lock.
      await sql("DELETE FROM studio_write_outcomes WHERE key = $1 AND expires_at <= $2", [key, now]);
      const kept = (await sql("SELECT fingerprint FROM studio_write_outcomes WHERE key = $1", [key])).rows[0];
      if (kept !== undefined && kept.fingerprint !== fingerprint) {
        throw new StudioProtocolError("idempotency_conflict", "This Idempotency-Key was used for a different request; use a new key", 422, { header: "idempotency-key" });
      }
      const fence = Number((await sql(`INSERT INTO studio_write_keys (key, fingerprint, created_at, expires_at, fence)
        VALUES ($1, $2, $3, ${dbAfter(4)}, nextval('studio_write_key_fence')) RETURNING fence`,
      [key, fingerprint, now, leaseMs ?? STUDIO_IDEMPOTENCY_TTL_MS])).rows[0]!.fence);
      return { kind: "new", reservation: { key, fingerprint, createdAt: now, fence } };
    }
    if (row.fingerprint !== fingerprint) {
      throw new StudioProtocolError("idempotency_conflict", "This Idempotency-Key was used for a different request; use a new key", 422, { header: "idempotency-key" });
    }
    const status = statusOf(row);
    if (status !== null && (row.body_json === null || row.body_json === undefined)) throw answerRemoved();
    if (status === null || typeof row.body_json !== "string") {
      throw new StudioProtocolError("idempotency_in_flight", "A request with this Idempotency-Key is still being handled; retry shortly", 409,
        { header: "idempotency-key", retryable: true });
    }
    return { kind: "replay", status, body: JSON.parse(row.body_json) as JsonValue, receiptId: typeof row.receipt_id === "string" ? row.receipt_id : null };
  }

  /** Completes only the exact, unexpired reservation `begin` returned, as idempotency/write-keys.ts complete does. */
  complete(reservation: StudioWriteReservation, status: number, body: JsonValue, receiptId: string | null): Promise<void> {
    return this.completeIn((text, values) => query(this.pool, "complete a keyed write", text, values), reservation, status, body, receiptId);
  }

  private async completeIn(sql: Transact, { key, fingerprint, createdAt, fence }: StudioWriteReservation, status: number, body: JsonValue, receiptId: string | null): Promise<void> {
    // The answer lives the key's 24 hours from its reservation, whatever lease the pending row had; one past them (on the database's clock) is not stored.
    const lasts = new Date(Date.parse(createdAt) + STUDIO_IDEMPOTENCY_TTL_MS).toISOString();
    const result = await sql(`UPDATE studio_write_keys SET status = $1, body_json = $2, receipt_id = $3, expires_at = $7
      WHERE key = $4 AND fingerprint = $5 AND created_at = $6 AND fence IS NOT DISTINCT FROM $8::bigint AND status IS NULL AND body_json IS NULL
        AND ${DB_NOW} < $7`,
    [status, JSON.stringify(body), receiptId, key, fingerprint, createdAt, lasts, fence ?? null]);
    if (result.rowCount !== 1) throw new StudioProtocolError("idempotency_conflict", "Key reservation expired or changed", 409);
  }

  /**
   * idempotency/write-keys.ts removeAnswers, on this database: each key stays with its status and fingerprint, without its answer or
   * receipt, so a replay is refused (answerRemoved). Inside a keyed write's ambient transaction it commits or rolls back with that write.
   */
  removeAnswers(match: StudioWriteAnswerMatch): Promise<number> {
    return transaction(this.pool, "remove keyed answers", async (sql) => {
      const narrow = match.like.map((_, index) => `AND body_json LIKE $${String(index + 1)}`).join(" ");
      const found = (await sql(`SELECT key, body_json FROM studio_write_keys WHERE status IS NOT NULL AND body_json IS NOT NULL ${narrow}`, [...match.like])).rows;
      const keys = found.filter((row) => typeof row.body_json === "string" && match.matches(row.body_json)).map((row) => String(row.key));
      if (keys.length > 0) await sql("UPDATE studio_write_keys SET body_json = NULL, receipt_id = NULL WHERE key = ANY($1::text[]) AND status IS NOT NULL", [keys]);
      return keys.length;
    });
  }

  /** Releases only this pending reservation, as idempotency/write-keys.ts abandon does; a newer one under the key stays. */
  // The run-deletion outbox is a local table, and run delete keeps its key local on a run store URL too, so no key here waits on it.
  async abandon({ key, fingerprint, createdAt, fence }: StudioWriteReservation): Promise<void> {
    await query(this.pool, "abandon a keyed write", `DELETE FROM studio_write_keys
      WHERE key = $1 AND fingerprint = $2 AND created_at = $3 AND fence IS NOT DISTINCT FROM $4::bigint AND status IS NULL AND body_json IS NULL`, [key, fingerprint, createdAt, fence ?? null]);
  }
}
