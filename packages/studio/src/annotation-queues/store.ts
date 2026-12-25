import type { StudioAnnotationQueue, StudioAnnotationQueueCounts, StudioAnnotationQueueItem, StudioAnnotationQueueSkipReason, StudioRunFeedback } from "@omega/studio-protocol";
import { STUDIO_ANNOTATION_QUEUE_PROTOCOL, StudioProtocolError } from "@omega/studio-protocol";
import { studioRunFeedback } from "../runs/feedback-store.js";
import { sqliteWrite, type SqliteConnection } from "../store/sqlite.js";
import type { StudioDevStore } from "../store/dev-store.js";
import { stampCovers } from "../presets/store.js";

/** The authorization scope a caller's queue reads carry (omega serve): undefined, or the front's empty scope, is unrestricted. */
export type AnnotationQueueScope = Readonly<Record<string, string>> | undefined;
export const scopedTo = (scope: AnnotationQueueScope): boolean => scope !== undefined && Object.keys(scope).length > 0;

/**
 * Additive part of the store schema (setupStudioSchema calls this): the nullable stamp_json of an annotation queue, the authorization
 * decision's stamp (omega serve). A queue written before it is unstamped, so only an unscoped caller reaches it.
 */
export function setupAnnotationQueueStampColumn(db: SqliteConnection): void {
  const columns = new Set(db.prepare("PRAGMA table_info(studio_annotation_queues)").all().map((column) => String(column.name)));
  if (!columns.has("stamp_json")) db.exec("ALTER TABLE studio_annotation_queues ADD COLUMN stamp_json TEXT");
}

/** A queue as stored: everything but the counts, which are read from the items. */
export type StoredAnnotationQueue = Omit<StudioAnnotationQueue, "counts">;
/** Where a page ended: the row's time and its position, so ties keep their insertion order. */
export interface AnnotationQueuePosition { readonly createdAt: string; readonly position: number }
/** A page of rows, newest first, with where it ended and whether more follow. */
export interface AnnotationQueuePage<T> { readonly items: T[]; readonly last: AnnotationQueuePosition | undefined; readonly more: boolean }
/** A queue item with the claim columns the protocol does not show. */
export interface StoredAnnotationQueueItem extends StudioAnnotationQueueItem { readonly claimedBy: string | null; readonly claimedUntil: string | null }

/** Whether a run is inside the caller's scope; with a run store URL the answer is read from the database. */
export type AnnotationQueueVisible = (runId: string) => boolean | Promise<boolean>;
export interface AnnotationQueuePageOptions { readonly limit: number; readonly after?: AnnotationQueuePosition; readonly scope?: AnnotationQueueScope }
export interface AnnotationQueueItemPageOptions { readonly status?: "pending" | "done"; readonly limit: number; readonly after?: AnnotationQueuePosition }
export interface AnnotationQueueClaimOptions { readonly skip?: readonly string[]; readonly item?: string }
export interface AnnotationQueueAdded { readonly added: number; readonly skipped: Array<{ runId: string; reason: StudioAnnotationQueueSkipReason }> }
/** A review of one item: its feedback, the item's own state and the note are one write, or none of it is. */
export interface AnnotationQueueReview {
  readonly visible: AnnotationQueueVisible;
  /** The feedback to store for the item as the write reads it; throws the refusal of an item that cannot be reviewed (undefined: none, or out of scope). */
  readonly feedback: (item: StoredAnnotationQueueItem | undefined) => readonly StudioRunFeedback[];
  /** The most feedback items one run holds, and the refusal when it is full. */
  readonly limit: number;
  readonly full: () => Error;
  readonly reviewer: string;
  readonly now: string;
  readonly note: string | null;
}

/** What the queue routes ask of a store: the SQLite file's queues, or those on the database of a run store URL (postgres-store.ts). */
export interface StudioAnnotationQueueStore {
  counts(queueId: string): Promise<StudioAnnotationQueueCounts>;
  create(queue: StoredAnnotationQueue, stamp?: Readonly<Record<string, string>>): Promise<boolean>;
  getCovered(id: string, scope: AnnotationQueueScope): Promise<StoredAnnotationQueue | undefined>;
  page(options: AnnotationQueuePageOptions): Promise<AnnotationQueuePage<StoredAnnotationQueue>>;
  itemRunIds(queueId: string): Promise<string[]>;
  remove(id: string): Promise<void>;
  addItems(queueId: string, runIds: readonly string[], visible: AnnotationQueueVisible, newId: () => string, now: string): Promise<AnnotationQueueAdded>;
  item(queueId: string, itemId: string): Promise<StoredAnnotationQueueItem | undefined>;
  itemPage(queueId: string, options: AnnotationQueueItemPageOptions, visible: AnnotationQueueVisible): Promise<AnnotationQueuePage<StoredAnnotationQueueItem>>;
  claim(queueId: string, actor: string, now: string, until: string, visible: (runId: string) => boolean, options?: AnnotationQueueClaimOptions): Promise<StoredAnnotationQueueItem | undefined>;
  review(queueId: string, itemId: string, review: AnnotationQueueReview): Promise<readonly StudioRunFeedback[]>;
  removeItem(itemId: string): Promise<void>;
}

/** The annotation queues this server shows: on the database that holds the runs (a run store URL), else in its own file. */
export function annotationQueueStore(store: StudioDevStore): StudioAnnotationQueueStore {
  if (store.records.annotationQueues !== undefined) return store.records.annotationQueues;
  if (store.runStoreExternal) throw new StudioProtocolError("storage_unavailable", "This run store does not keep annotation queues.", 501);
  const own = studioAnnotationQueues(store);
  // In the file a run's scope is read in the same turn; an answer that is not there yet lets nobody in.
  const inTurn = (visible: AnnotationQueueVisible) => (runId: string): boolean => visible(runId) === true;
  return {
    counts: async (queueId) => own.counts(queueId),
    create: async (queue, stamp) => own.create(queue, stamp),
    getCovered: async (id, scope) => own.getCovered(id, scope),
    page: async (options) => own.page(options),
    itemRunIds: async (queueId) => own.itemRunIds(queueId),
    remove: async (id) => own.remove(id),
    addItems: async (queueId, runIds, visible, newId, now) => own.addItems(queueId, runIds, inTurn(visible), newId, now),
    item: async (queueId, itemId) => own.item(queueId, itemId),
    itemPage: async (queueId, options, visible) => own.itemPage(queueId, options, inTurn(visible)),
    claim: async (queueId, actor, now, until, visible, options) => own.claim(queueId, actor, now, until, visible, options),
    review: async (queueId, itemId, review) => {
      const feedback = studioRunFeedback(store); // It makes its table: before the transaction, which a refused review rolls back.
      return own.atomically(() => {
        const found = own.item(queueId, itemId);
        const saved = review.feedback(found !== undefined && inTurn(review.visible)(found.runId) ? found : undefined);
        for (const entry of saved) {
          if (feedback.count(entry.runId) >= review.limit) throw review.full();
          feedback.save(entry);
        }
        own.markDone(itemId, review.reviewer, review.now, review.note);
        return saved;
      });
    },
    removeItem: async (itemId) => own.removeItem(itemId)
  };
}

type Row = Record<string, unknown>;
const col = (row: Row, name: string): unknown => Object.hasOwn(row, name) ? row[name] : undefined;
const textCol = (row: Row, name: string): string => String(col(row, name) ?? "");
const nullableCol = (row: Row, name: string): string | null => {
  const value = col(row, name);
  return value === null || value === undefined ? null : String(value);
};
export const queueOf = (row: Row): StoredAnnotationQueue => {
  const stored = JSON.parse(textCol(row, "queue_json")) as Omit<StoredAnnotationQueue, "protocol">;
  return { ...stored, protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL };
};
export const itemOf = (row: Row): StoredAnnotationQueueItem => ({
  id: textCol(row, "id"), runId: textCol(row, "run_id"), status: textCol(row, "status") === "done" ? "done" : "pending",
  addedAt: textCol(row, "added_at"), reviewedAt: nullableCol(row, "reviewed_at"), reviewer: nullableCol(row, "reviewer"),
  claimedBy: nullableCol(row, "claimed_by"), claimedUntil: nullableCol(row, "claimed_until")
});
export const positionOf = (row: Row | undefined, column: string): AnnotationQueuePosition | undefined =>
  row === undefined ? undefined : { createdAt: textCol(row, column), position: Number(col(row, "position") ?? 0) };
/** The item as the protocol shows it: without who holds it. */
export function publicItem(item: StoredAnnotationQueueItem): StudioAnnotationQueueItem {
  return { id: item.id, runId: item.runId, status: item.status, addedAt: item.addedAt, reviewedAt: item.reviewedAt, reviewer: item.reviewer };
}
/** Whether the item is held right now by someone other than `actor`. */
export function heldByAnother(item: StoredAnnotationQueueItem, actor: string, now: string): boolean {
  return item.claimedBy !== null && item.claimedBy !== actor && item.claimedUntil !== null && item.claimedUntil > now;
}

/** Of a queue's pending items, oldest first: which the caller lets go (skipped ones they hold), and the one they get: the one they hold already, else the first that nobody holds. */
export function pickClaim(rows: readonly StoredAnnotationQueueItem[], actor: string, now: string, options: AnnotationQueueClaimOptions): { readonly release: string[]; readonly pick: StoredAnnotationQueueItem | undefined } {
  const skip = new Set(Object.hasOwn(options, "skip") ? options.skip ?? [] : []);
  const only = Object.hasOwn(options, "item") ? options.item : undefined;
  const open = rows.filter((item) => only === undefined ? !skip.has(item.id) : item.id === only);
  const own = open.find((item) => item.claimedBy === actor && item.claimedUntil !== null && item.claimedUntil > now);
  return { release: rows.filter((item) => skip.has(item.id) && item.claimedBy === actor).map((item) => item.id), pick: own ?? open.find((item) => !heldByAnother(item, actor, now)) };
}

/** Annotation queues in the SQLite file and their items live beside the runs; the foreign keys remove an item with its run or queue. */
export function studioAnnotationQueues(store: StudioDevStore) {
  const db = store.sqlite;
  const one = (sql: string, ...params: Array<string | number | null>) => db.prepare(sql).get(...params);
  const all = (sql: string, ...params: Array<string | number | null>) => db.prepare(sql).all(...params);
  const run = (sql: string, ...params: Array<string | number | null>) => db.prepare(sql).run(...params);
  const countsOf = (queueId: string): StudioAnnotationQueueCounts => {
    const rows = all("SELECT status, COUNT(*) AS n FROM studio_annotation_queue_items WHERE queue_id = ? GROUP BY status", queueId);
    const of = (status: string) => Number(rows.find((row) => col(row, "status") === status)?.n ?? 0);
    return { pending: of("pending"), done: of("done") };
  };
  /** Rows in `sql` order, kept while `visible` holds, until `limit + 1` are found (the extra one says more follow). */
  function visiblePage(sql: string, params: Array<string | number | null>, limit: number, visible: (row: Row) => boolean): { rows: Row[]; more: boolean } {
    const kept: Row[] = [];
    let offset = 0;
    for (;;) {
      const batch = all(`${sql} LIMIT ? OFFSET ?`, ...params, 200, offset);
      for (const row of batch) {
        if (visible(row)) kept.push(row);
        if (kept.length > limit) return { rows: kept.slice(0, limit), more: true };
      }
      if (batch.length < 200) return { rows: kept, more: false };
      offset += batch.length;
    }
  }
  return {
    counts: countsOf,
    /** Saves a queue with the decision's stamp (never a request body's); false when its name is taken. */
    create(queue: StoredAnnotationQueue, stamp?: Readonly<Record<string, string>>): boolean {
      return sqliteWrite(db, () => {
        if (one("SELECT 1 AS found FROM studio_annotation_queues WHERE name = ?", queue.name) !== undefined) return false;
        const { protocol: _protocol, ...stored } = queue;
        run("INSERT INTO studio_annotation_queues(id, name, queue_json, created_at, stamp_json) VALUES (?, ?, ?, ?, ?)", queue.id, queue.name, JSON.stringify(stored), queue.createdAt, stamp === undefined ? null : JSON.stringify(stamp));
        return true;
      });
    },
    get(id: string): StoredAnnotationQueue | undefined {
      const row = one("SELECT queue_json FROM studio_annotation_queues WHERE id = ?", id);
      return row === undefined ? undefined : queueOf(row);
    },
    /** Whether the queue is in the scope (always without one); a missing or unstamped queue is in none. */
    covered(id: string, scope: AnnotationQueueScope): boolean {
      if (!scopedTo(scope)) return true;
      const row = one("SELECT stamp_json FROM studio_annotation_queues WHERE id = ?", id);
      return row !== undefined && stampCovers(row.stamp_json, scope);
    },
    /** The queue in the scope, or undefined: another scope's, an unstamped one and a missing one are the same answer. */
    getCovered(id: string, scope: AnnotationQueueScope): StoredAnnotationQueue | undefined {
      return this.covered(id, scope) ? this.get(id) : undefined;
    },
    /** One page of queues, newest first (ties by insertion order); under a scope, only queues stamped into it, so the cursor and `more` count those alone. */
    page(options: { limit: number; after?: AnnotationQueuePosition; scope?: AnnotationQueueScope }): AnnotationQueuePage<StoredAnnotationQueue> {
      const scope = Object.hasOwn(options, "scope") ? options.scope : undefined;
      const scoped = scopedTo(scope);
      const found = all(`SELECT rowid AS position, created_at, queue_json, stamp_json FROM studio_annotation_queues${options.after === undefined ? "" : " WHERE (created_at < ? OR (created_at = ? AND rowid < ?))"} ORDER BY created_at DESC, rowid DESC${scoped ? "" : " LIMIT ?"}`,
        ...(options.after === undefined ? [] : [options.after.createdAt, options.after.createdAt, options.after.position]), ...(scoped ? [] : [options.limit + 1]));
      const rows = scoped ? found.filter((row) => stampCovers(row.stamp_json, scope)).slice(0, options.limit + 1) : found;
      const shown = rows.slice(0, options.limit);
      return { items: shown.map(queueOf), more: rows.length > options.limit, last: positionOf(shown.at(-1), "created_at") };
    },
    pending(queueId: string): number { return countsOf(queueId).pending; },
    /** The run of every item in the queue, pending or done: what a scoped delete checks before it removes anything. */
    itemRunIds(queueId: string): string[] {
      return all("SELECT run_id FROM studio_annotation_queue_items WHERE queue_id = ?", queueId).map((row) => textCol(row, "run_id"));
    },
    remove(id: string): void { run("DELETE FROM studio_annotation_queues WHERE id = ?", id); },
    /** Queues the runs as pending items: `visible` says whether a run may be added (in scope); a run with no stored row is not found. */
    addItems(queueId: string, runIds: readonly string[], visible: (runId: string) => boolean, newId: () => string, now: string): { added: number; skipped: Array<{ runId: string; reason: StudioAnnotationQueueSkipReason }> } {
      return sqliteWrite(db, () => {
        let added = 0;
        const skipped: Array<{ runId: string; reason: StudioAnnotationQueueSkipReason }> = [];
        for (const runId of runIds) {
          if (one("SELECT 1 AS found FROM studio_runs WHERE id = ?", runId) === undefined || !visible(runId)) skipped.push({ runId, reason: "not_found" });
          else if (one("SELECT 1 AS found FROM studio_annotation_queue_items WHERE queue_id = ? AND run_id = ?", queueId, runId) !== undefined) skipped.push({ runId, reason: "already_queued" });
          else {
            run("INSERT INTO studio_annotation_queue_items(id, queue_id, run_id, status, added_at) VALUES (?, ?, ?, 'pending', ?)", newId(), queueId, runId, now);
            added += 1;
          }
        }
        return { added, skipped };
      });
    },
    item(queueId: string, itemId: string): StoredAnnotationQueueItem | undefined {
      const row = one("SELECT * FROM studio_annotation_queue_items WHERE queue_id = ? AND id = ?", queueId, itemId);
      return row === undefined ? undefined : itemOf(row);
    },
    /** One page of a queue's items, newest first, skipping those `visible` refuses. */
    itemPage(queueId: string, options: { status?: "pending" | "done"; limit: number; after?: AnnotationQueuePosition }, visible: (runId: string) => boolean): AnnotationQueuePage<StoredAnnotationQueueItem> {
      const status = Object.hasOwn(options, "status") ? options.status : undefined;
      const sql = `SELECT rowid AS position, * FROM studio_annotation_queue_items WHERE queue_id = ?${status === undefined ? "" : " AND status = ?"}${options.after === undefined ? "" : " AND (added_at < ? OR (added_at = ? AND rowid < ?))"} ORDER BY added_at DESC, rowid DESC`;
      const params = [queueId, ...(status === undefined ? [] : [status]), ...(options.after === undefined ? [] : [options.after.createdAt, options.after.createdAt, options.after.position])];
      const { rows, more } = visiblePage(sql, params, options.limit, (row) => visible(textCol(row, "run_id")));
      return { items: rows.map(itemOf), more, last: positionOf(rows.at(-1), "added_at") };
    },
    /**
     * Holds an item for `actor` until `until`: the one they already hold (renewed), else the oldest pending item nobody holds
     * whose run `visible` allows. The read and the claim are one write, so two callers never get the same item.
     */
    claim(
      queueId: string, actor: string, now: string, until: string, visible: (runId: string) => boolean, options: { readonly skip?: readonly string[]; readonly item?: string } = {}
    ): StoredAnnotationQueueItem | undefined {
      return sqliteWrite(db, () => {
        const rows = all("SELECT * FROM studio_annotation_queue_items WHERE queue_id = ? AND status = 'pending' ORDER BY added_at ASC, rowid ASC", queueId)
          .map(itemOf).filter((item) => visible(item.runId));
        const { release, pick } = pickClaim(rows, actor, now, options);
        // A skipped item the caller holds is let go, so another reviewer can take it.
        for (const id of release) run("UPDATE studio_annotation_queue_items SET claimed_by = NULL, claimed_until = NULL WHERE id = ?", id);
        if (pick === undefined) return undefined;
        run("UPDATE studio_annotation_queue_items SET claimed_by = ?, claimed_until = ? WHERE id = ?", actor, until, pick.id);
        return { ...pick, claimedBy: actor, claimedUntil: until };
      });
    },
    /** Marks a pending item done by `reviewer` with its note, in the caller's write. */
    markDone(itemId: string, reviewer: string, now: string, note: string | null): void {
      run("UPDATE studio_annotation_queue_items SET status = 'done', reviewed_at = ?, reviewer = ?, note = ?, claimed_by = NULL, claimed_until = NULL WHERE id = ?", now, reviewer, note, itemId);
    },
    removeItem(itemId: string): void { run("DELETE FROM studio_annotation_queue_items WHERE id = ?", itemId); },
    /** Runs `body` as one write: all of it, or none. */
    atomically<T>(body: () => T): T { return sqliteWrite(db, body); }
  };
}
