// The interrupt rows on the Postgres run store: interrupts/interrupt-store.ts statement for statement, shared by every
// replica. A row is `pending` until a decision claims it (`resolving`, under the receipt id the decision reserved: one
// conditional UPDATE, so of two replicas exactly one wins) and then `resolved`; a pause the run left without a decision is
// `withdrawn`. Every change appends its interrupt event in the transaction that makes it, so the stream replays exactly
// what happened, in order, whichever replica asks.
//
// Event order: a transaction that appends an event first takes one transaction advisory lock, held to its commit, so event
// `seq` values commit in the order they are allocated and a reader that has seen `seq` n never misses a later commit of a
// smaller one. Writes on one run's rows are serialized by a second lock keyed on the run, always taken first.

import type { StudioInterruptEvent, StudioInterruptEventKind, StudioInterruptResolution } from "@omega/studio-protocol";
import {
  interruptEventRow, projectionInterruptBaseId, rowFrom, sameInterruptProjection, storedResolution,
  type StudioInterruptChange, type StudioInterruptProjection, type StudioInterruptRow
} from "../interrupts/interrupt-store.js";
import { query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";

const EVENTS_LOCK = "SELECT pg_advisory_xact_lock(hashtext('omega-studio-interrupt-events'))";
const RUN_LOCK = "SELECT pg_advisory_xact_lock(hashtext($1))";
const runLock = (runId: string) => `omega-studio-interrupts:${runId}`;

/** The most event rows a poll of the stream reads at once. */
export const INTERRUPT_EVENTS_PAGE = 500;

/** A stored event as the stream reads it: the row as it was when the event happened. */
export interface StoredInterruptEvent {
  readonly seq: number;
  readonly kind: StudioInterruptEventKind;
  readonly at: string;
  readonly row: StudioInterruptRow;
}

/** What a decision handed to a tool call, for the replica that holds the call to read from the row. */
export interface InterruptDelivery {
  readonly receiptId: string;
  readonly answer: unknown;
}

const OPEN = "('pending', 'resolving')";

async function event(sql: Transact, kind: StudioInterruptEventKind, row: StudioInterruptRow, at: string): Promise<StudioInterruptChange> {
  await sql(EVENTS_LOCK);
  const inserted = (await sql("INSERT INTO studio_interrupt_events (kind, interrupt_id, at, row_json) VALUES ($1, $2, $3, $4) RETURNING seq",
    [kind, row.id, at, wellFormedJson(row)])).rows[0];
  return { seq: Number(inserted?.seq), kind, row };
}

async function read(sql: Transact, id: string): Promise<StudioInterruptRow | undefined> {
  const row = (await sql("SELECT * FROM studio_interrupts WHERE id = $1", [id])).rows[0];
  return row === undefined ? undefined : rowFrom(row);
}

/** `withdraw` inside a transaction that holds the run's lock: its pending rows that are not kept become `withdrawn`, each with its event. */
export async function withdrawRows(sql: Transact, runId: string, keepIds: ReadonlySet<string>, at: string, only?: ReadonlySet<string>): Promise<StudioInterruptChange[]> {
  const changes: StudioInterruptChange[] = [];
  const pending = (await sql("SELECT * FROM studio_interrupts WHERE run_id = $1 AND status = 'pending' ORDER BY created_at ASC, id ASC", [runId])).rows.map(rowFrom);
  for (const row of pending) {
    if (keepIds.has(row.id) || (only !== undefined && !only.has(row.id))) continue;
    const done = (await sql("UPDATE studio_interrupts SET status = 'withdrawn', updated_at = $1 WHERE id = $2 AND status = 'pending'", [at, row.id])).rowCount;
    if (done === 1) changes.push(await event(sql, "interrupt.withdrawn", (await read(sql, row.id))!, at));
  }
  return changes;
}

/** Takes the run's interrupt lock inside the caller's transaction (what every write on the run's rows takes first). */
export async function lockInterruptRun(sql: Transact, runId: string): Promise<void> {
  await sql(RUN_LOCK, [runLock(runId)]);
}

/**
 * The same lock, taken only when no other transaction holds it: true when this one holds it now (until it ends). Retention takes
 * it so a pass never waits on a run another server is writing or deleting.
 */
export async function tryLockInterruptRun(sql: Transact, runId: string): Promise<boolean> {
  return (await sql("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS held", [runLock(runId)])).rows[0]?.held === true;
}

/** What a run's delete clears: its interrupt rows and their events, inside the caller's transaction. */
export async function deleteInterruptRows(sql: Transact, runIds: readonly string[], keepWithdrawn = false): Promise<void> {
  const ids = [...runIds];
  if (ids.length === 0) return;
  // A run delete keeps the withdrawal events its rows already have (a stream that missed them still replays them).
  await sql(`DELETE FROM studio_interrupt_events WHERE interrupt_id IN (SELECT id FROM studio_interrupts WHERE run_id = ANY($1::text[]))
    ${keepWithdrawn ? "AND kind <> 'interrupt.withdrawn'" : ""}`, [ids]);
  await sql("DELETE FROM studio_interrupts WHERE run_id = ANY($1::text[])", [ids]);
}

export class PostgresStudioInterruptStore {
  constructor(private readonly pool: PostgresPool) {}

  private sql(operation: string, text: string, values: readonly unknown[] = []) { return query(this.pool, operation, text, values); }

  async get(id: string): Promise<StudioInterruptRow | undefined> {
    const row = (await this.sql("read an interrupt", "SELECT * FROM studio_interrupts WHERE id = $1", [id])).rows[0];
    return row === undefined ? undefined : rowFrom(row);
  }

  async forRun(runId: string): Promise<StudioInterruptRow[]> {
    return (await this.sql("list a run's interrupts", "SELECT * FROM studio_interrupts WHERE run_id = $1 ORDER BY created_at ASC, id ASC", [runId])).rows.map(rowFrom);
  }

  /** Rows with these statuses (all when none are given), oldest first. */
  async list(statuses: readonly StudioInterruptRow["status"][] = []): Promise<StudioInterruptRow[]> {
    const rows = statuses.length === 0
      ? await this.sql("list interrupts", "SELECT * FROM studio_interrupts ORDER BY created_at ASC, id ASC")
      : await this.sql("list interrupts", "SELECT * FROM studio_interrupts WHERE status = ANY($1::text[]) ORDER BY created_at ASC, id ASC", [[...statuses]]);
    return rows.rows.map(rowFrom);
  }

  /** The rows that still wait and their last change, in row order: equal strings mean none began, changed or ended. */
  async changeSignature(): Promise<string> {
    const row = (await this.sql("read the interrupt cursor", `SELECT string_agg(id || '/' || status || '/' || updated_at, ',' ORDER BY created_at, id) AS open
      FROM studio_interrupts WHERE status IN ${OPEN}`)).rows[0];
    return String(row?.open ?? "");
  }

  /** Run ids with a row that still waits (pending or held by a decision). */
  async runsWithOpenRows(): Promise<string[]> {
    return (await this.sql("list runs with open interrupts", `SELECT DISTINCT run_id FROM studio_interrupts WHERE status IN ${OPEN}`)).rows.map((row) => String(row.run_id));
  }

  /** Runs that wait or are paused, with the checkpoint they are at: what the interrupt rows are projected from. */
  async waitingRuns(): Promise<Array<{ readonly id: string; readonly status: string; readonly lastCheckpointId: string | null }>> {
    return (await this.sql("list waiting runs", "SELECT id, status, last_checkpoint_id FROM studio_runs WHERE status IN ('waiting', 'paused')")).rows.map((row) => ({
      id: String(row.id), status: String(Object.hasOwn(row, "status") ? row.status : ""), lastCheckpointId: typeof row.last_checkpoint_id === "string" ? row.last_checkpoint_id : null
    }));
  }

  async lastEventSeq(): Promise<number> {
    return Number((await this.sql("read the interrupt event cursor", "SELECT COALESCE(MAX(seq), 0) AS seq FROM studio_interrupt_events")).rows[0]?.seq ?? 0);
  }

  /** Events after `afterSeq`, in order, at most one page; the caller asks again from the last seq it got. */
  async eventsAfter(afterSeq: number, limit = INTERRUPT_EVENTS_PAGE): Promise<StoredInterruptEvent[]> {
    const rows = await this.sql("read interrupt events", "SELECT seq, kind, at, row_json FROM studio_interrupt_events WHERE seq > $1 ORDER BY seq ASC LIMIT $2", [afterSeq, limit]);
    return rows.rows.map((row) => ({
      seq: Number(row.seq), kind: String(row.kind) as StudioInterruptEventKind, at: String(row.at), row: JSON.parse(String(row.row_json)) as StudioInterruptRow
    }));
  }

  /**
   * Records that the run waits here now: a new row (`interrupt.created`), or the open row of this pause brought up to the
   * run's current checkpoint. A pause decided or withdrawn before that waits again is a new occurrence.
   */
  upsert(projection: StudioInterruptProjection, at: string): Promise<{ readonly id: string; readonly change?: StudioInterruptChange }> {
    return transaction(this.pool, "record an interrupt", async (sql) => {
      await sql(RUN_LOCK, [runLock(projection.runId)]);
      const base = projectionInterruptBaseId(projection);
      const closed = (await sql(`SELECT COUNT(*) AS n FROM studio_interrupts WHERE (id = $1 OR substr(id, 1, $2) = $3) AND status IN ('resolved', 'withdrawn')`,
        [base, base.length + 1, `${base}#`])).rows[0];
      const occurrence = Number(closed?.n ?? 0) + 1;
      let id = occurrence === 1 ? base : `${base}#${String(occurrence)}`;
      let existing = await read(sql, id);
      const { toolReviewId } = projection;
      if (projection.kind === "tool" && toolReviewId !== undefined && existing !== undefined) {
        // An occupied row may belong to a waiter on another replica.
        id = toolReviewId;
        for (let n = 2; (await read(sql, id)) !== undefined; n += 1) id = `${toolReviewId}#${n}`;
        existing = undefined;
      }
      if (existing === undefined) {
        await sql(`INSERT INTO studio_interrupts (id, run_id, kind, key, status, checkpoint_id, body_json, created_at, updated_at)
          VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8)`,
        [id, projection.runId, projection.kind, projection.key, projection.checkpointId, JSON.stringify(projection), projection.since, at]);
        return { id, change: await event(sql, "interrupt.created", (await read(sql, id))!, at) };
      }
      if (existing.status !== "pending" || sameInterruptProjection(existing, projection)) return { id };
      await sql("UPDATE studio_interrupts SET checkpoint_id = $1, body_json = $2, updated_at = $3 WHERE id = $4 AND status = 'pending'",
        [projection.checkpointId, JSON.stringify(projection), at, id]);
      return { id };
    });
  }

  /** Pending rows of the run that no longer wait (the run went on, ended or was deleted): `withdrawn`. */
  withdraw(runId: string, keepIds: ReadonlySet<string>, at: string): Promise<StudioInterruptChange[]> {
    return transaction(this.pool, "withdraw interrupts", async (sql) => {
      await sql(RUN_LOCK, [runLock(runId)]);
      return withdrawRows(sql, runId, keepIds, at);
    });
  }

  /** Withdraws exactly these rows of the run, when they still wait: the calls of an attempt that ended. */
  withdrawOnly(runId: string, ids: readonly string[], at: string): Promise<StudioInterruptChange[]> {
    return transaction(this.pool, "withdraw interrupts", async (sql) => {
      await sql(RUN_LOCK, [runLock(runId)]);
      return withdrawRows(sql, runId, new Set(), at, new Set(ids));
    });
  }

  /**
   * A decision takes the row under the receipt id it reserved; false when another decision (on any replica) got there first.
   * `delivery` is the answer a tool call waiting in another replica's attempt reads from the row.
   */
  async claim(id: string, receiptId: string, at: string, delivery?: InterruptDelivery): Promise<boolean> {
    const done = await this.sql("claim an interrupt", `UPDATE studio_interrupts SET status = 'resolving', claim_id = $1, updated_at = $2, delivery_json = $3
      WHERE id = $4 AND status = 'pending'`, [receiptId, at, delivery === undefined ? null : JSON.stringify(delivery), id]);
    return done.rowCount === 1;
  }

  /** All-or-nothing reservation, including the checkpoint checked before the run claim. */
  claimMany(claims: readonly { id: string; receiptId: string; checkpointId: string }[], at: string): Promise<boolean> {
    return transaction(this.pool, "claim interrupts", async (sql) => {
      const runs = new Set<string>();
      for (const claim of claims) {
        const row = (await sql("SELECT run_id FROM studio_interrupts WHERE id = $1", [claim.id])).rows[0];
        if (row !== undefined) runs.add(String(row.run_id));
      }
      for (const run of [...runs].sort()) await sql(RUN_LOCK, [runLock(run)]);
      for (const claim of claims) {
        const row = await read(sql, claim.id);
        if (row === undefined || row.status !== "pending" || row.checkpointId !== claim.checkpointId) return false;
      }
      for (const claim of claims) {
        await sql("UPDATE studio_interrupts SET status = 'resolving', claim_id = $1, updated_at = $2 WHERE id = $3 AND status = 'pending'", [claim.receiptId, at, claim.id]);
      }
      return true;
    });
  }

  /** The decision could not be taken by the run: the row waits again. */
  async release(id: string, receiptId: string, at: string): Promise<void> {
    await this.sql("release an interrupt", `UPDATE studio_interrupts SET status = 'pending', claim_id = NULL, delivery_json = NULL, updated_at = $1
      WHERE id = $2 AND status = 'resolving' AND claim_id = $3`, [at, id, receiptId]);
  }

  /** The decision was taken and its receipt written (or the row was pending and another route decided it). */
  resolve(id: string, resolution: StudioInterruptResolution, withholdNotes = false): Promise<StudioInterruptChange | undefined> {
    return transaction(this.pool, "resolve an interrupt", async (sql) => {
      const found = (await sql("SELECT run_id, kind FROM studio_interrupts WHERE id = $1", [id])).rows[0];
      if (found === undefined) return undefined;
      await sql(RUN_LOCK, [runLock(String(found.run_id))]);
      const done = (await sql(`UPDATE studio_interrupts SET status = 'resolved', claim_id = $1, resolution_json = $2, updated_at = $3
        WHERE id = $4 AND (status = 'pending' OR (status = 'resolving' AND claim_id = $1))`,
      [resolution.receiptId, JSON.stringify(storedResolution(found.kind, resolution, withholdNotes)), resolution.resolvedAt, id])).rowCount;
      return done === 1 ? event(sql, "interrupt.resolved", interruptEventRow((await read(sql, id))!, withholdNotes), resolution.resolvedAt) : undefined;
    });
  }

  /** The deliveries decisions left for tool calls waiting in this replica's attempts (by row id): rows a decision has claimed. */
  async deliveries(ids: readonly string[]): Promise<Array<{ readonly id: string; readonly status: string; readonly delivery: InterruptDelivery | undefined }>> {
    if (ids.length === 0) return [];
    const rows = await this.sql("read interrupt deliveries", "SELECT id, status, delivery_json FROM studio_interrupts WHERE id = ANY($1::text[])", [[...ids]]);
    return rows.rows.map((row) => ({
      id: String(row.id), status: String(Object.hasOwn(row, "status") ? row.status : ""),
      delivery: typeof row.delivery_json === "string" ? JSON.parse(row.delivery_json) as InterruptDelivery : undefined
    }));
  }
}

/** The event as the stream sends it, with the thread and entry the run is linked to. */
export function publicEventOf(stored: StoredInterruptEvent, publicOf: (row: StudioInterruptRow) => StudioInterruptEvent["interrupt"]): StudioInterruptEvent {
  return { kind: stored.kind, at: stored.at, interrupt: publicOf(stored.row) };
}
import { wellFormedJson } from "../whole-text.js";
