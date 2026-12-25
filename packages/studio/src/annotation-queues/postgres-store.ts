// Annotation queues on the Postgres run store: annotation-queues/store.ts for servers that share a database. An item points to a
// run, so queues and items stand where the runs are, and an item goes with its run or its queue.

import type { StudioAnnotationQueueCounts, StudioRunFeedback } from "@omega/studio-protocol";
import { query, transaction, type PostgresPool } from "../runs/postgres-connection.js";
import { insertFeedback } from "../runs/postgres-run-feedback.js";
import { ownField } from "../own-fields.js";
import { stampCovers } from "../presets/store.js";
import {
  itemOf,
  pickClaim,
  positionOf,
  queueOf,
  scopedTo,
  type AnnotationQueueAdded,
  type AnnotationQueueClaimOptions,
  type AnnotationQueueItemPageOptions,
  type AnnotationQueuePage,
  type AnnotationQueuePageOptions,
  type AnnotationQueueReview,
  type AnnotationQueueScope,
  type AnnotationQueueVisible,
  type StoredAnnotationQueue,
  type StoredAnnotationQueueItem,
  type StudioAnnotationQueueStore,
} from "./store.js";

/** Made when a store opens, beside the numbered migrations, as runs/postgres-run-feedback.ts RUN_FEEDBACK_TABLE is and for its reason. */
export const ANNOTATION_QUEUE_TABLES = `
  CREATE TABLE IF NOT EXISTS studio_annotation_queues (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    id text COLLATE "C" PRIMARY KEY,
    name text NOT NULL UNIQUE,
    queue_json text NOT NULL,
    created_at text COLLATE "C" NOT NULL,
    stamp_json text
  );
  CREATE TABLE IF NOT EXISTS studio_annotation_queue_items (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    id text COLLATE "C" PRIMARY KEY,
    queue_id text COLLATE "C" NOT NULL REFERENCES studio_annotation_queues (id) ON DELETE CASCADE,
    run_id text COLLATE "C" NOT NULL REFERENCES studio_runs (id) ON DELETE CASCADE,
    status text NOT NULL,
    added_at text COLLATE "C" NOT NULL,
    reviewed_at text,
    reviewer text,
    note text,
    claimed_by text,
    claimed_until text,
    UNIQUE (queue_id, run_id)
  );
  CREATE INDEX IF NOT EXISTS studio_annotation_queue_items_by_status ON studio_annotation_queue_items (queue_id, status, added_at, seq);
  CREATE INDEX IF NOT EXISTS studio_annotation_queue_items_by_run ON studio_annotation_queue_items (run_id);
`;

const BATCH = 200;

export class PostgresStudioAnnotationQueues implements StudioAnnotationQueueStore {
  constructor(private readonly pool: PostgresPool) {}

  private async rows(operation: string, text: string, values: readonly unknown[] = []) {
    return (await query(this.pool, operation, text, values)).rows;
  }

  async counts(queueId: string): Promise<StudioAnnotationQueueCounts> {
    const rows = await this.rows(
      "count a queue's items",
      "SELECT status, COUNT(*) AS n FROM studio_annotation_queue_items WHERE queue_id = $1 GROUP BY status",
      [queueId],
    );
    const of = (status: string) =>
      Number(rows.find((row) => ownField(row, "status") === status)?.n ?? 0);
    return { pending: of("pending"), done: of("done") };
  }

  async create(
    queue: StoredAnnotationQueue,
    stamp?: Readonly<Record<string, string>>,
  ): Promise<boolean> {
    const { protocol: _protocol, ...stored } = queue;
    return (
      (
        await this.rows(
          "create a queue",
          `INSERT INTO studio_annotation_queues (id, name, queue_json, created_at, stamp_json) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (name) DO NOTHING RETURNING id`,
          [
            queue.id,
            queue.name,
            JSON.stringify(stored),
            queue.createdAt,
            stamp === undefined ? null : JSON.stringify(stamp),
          ],
        )
      ).length > 0
    );
  }

  async getCovered(
    id: string,
    scope: AnnotationQueueScope,
  ): Promise<StoredAnnotationQueue | undefined> {
    const row = (
      await this.rows(
        "read a queue",
        "SELECT queue_json, stamp_json FROM studio_annotation_queues WHERE id = $1",
        [id],
      )
    )[0];
    return row === undefined || (scopedTo(scope) && !stampCovers(row.stamp_json, scope))
      ? undefined
      : queueOf(row);
  }

  async page(
    options: AnnotationQueuePageOptions,
  ): Promise<AnnotationQueuePage<StoredAnnotationQueue>> {
    const { limit, after } = options,
      scope = ownField(options, "scope");
    const scoped = scopedTo(scope);
    const found = await this.rows(
      "list queues",
      `SELECT seq AS position, created_at, queue_json, stamp_json FROM studio_annotation_queues
      ${after === undefined ? "" : "WHERE (created_at, seq) < ($1::text, $2::bigint)"} ORDER BY created_at DESC, seq DESC ${scoped ? "" : `LIMIT ${String(limit + 1)}`}`,
      after === undefined ? [] : [after.createdAt, after.position],
    );
    const rows = scoped ? found.filter((row) => stampCovers(row.stamp_json, scope)) : found;
    const shown = rows.slice(0, limit);
    return {
      items: shown.map(queueOf),
      more: rows.length > limit,
      last: positionOf(shown.at(-1), "created_at"),
    };
  }

  async itemRunIds(queueId: string): Promise<string[]> {
    return (
      await this.rows(
        "list a queue's runs",
        "SELECT run_id FROM studio_annotation_queue_items WHERE queue_id = $1",
        [queueId],
      )
    ).map((row) => String(row.run_id));
  }

  async remove(id: string): Promise<void> {
    await this.rows("delete a queue", "DELETE FROM studio_annotation_queues WHERE id = $1", [id]);
  }

  async addItems(
    queueId: string,
    runIds: readonly string[],
    visible: AnnotationQueueVisible,
    newId: () => string,
    now: string,
  ): Promise<AnnotationQueueAdded> {
    const allowed = new Set<string>();
    for (const runId of new Set(runIds)) if (await visible(runId)) allowed.add(runId);
    return transaction(this.pool, "add runs to a queue", async (sql) => {
      let added = 0;
      const skipped: AnnotationQueueAdded["skipped"] = [];
      // The queue first, as a claim does: two that add the same runs in another order would each wait for the other.
      const held = await sql("SELECT 1 FROM studio_annotation_queues WHERE id = $1 FOR UPDATE", [
        queueId,
      ]);
      if (held.rows.length === 0)
        return { added, skipped: runIds.map((runId) => ({ runId, reason: "not_found" as const })) };
      for (const runId of runIds) {
        const saved =
          allowed.has(runId) &&
          (
            await sql(
              `INSERT INTO studio_annotation_queue_items (id, queue_id, run_id, status, added_at)
          SELECT $1, $2, id, 'pending', $4 FROM studio_runs WHERE id = $3 FOR KEY SHARE ON CONFLICT (queue_id, run_id) DO NOTHING RETURNING id`,
              [newId(), queueId, runId, now],
            )
          ).rows.length > 0;
        if (saved) {
          added += 1;
          continue;
        }
        const queued =
          allowed.has(runId) &&
          (
            await sql(
              "SELECT 1 FROM studio_annotation_queue_items WHERE queue_id = $1 AND run_id = $2",
              [queueId, runId],
            )
          ).rows.length > 0;
        skipped.push({ runId, reason: queued ? "already_queued" : "not_found" });
      }
      return { added, skipped };
    });
  }

  async item(queueId: string, itemId: string): Promise<StoredAnnotationQueueItem | undefined> {
    const row = (
      await this.rows(
        "read a queue item",
        "SELECT * FROM studio_annotation_queue_items WHERE queue_id = $1 AND id = $2",
        [queueId, itemId],
      )
    )[0];
    return row === undefined ? undefined : itemOf(row);
  }

  async itemPage(
    queueId: string,
    options: AnnotationQueueItemPageOptions,
    visible: AnnotationQueueVisible,
  ): Promise<AnnotationQueuePage<StoredAnnotationQueueItem>> {
    const { limit, after } = options,
      status = ownField(options, "status");
    const kept: Record<string, unknown>[] = [];
    let from = after;
    for (let full = true; full && kept.length <= limit; ) {
      const values: unknown[] = [queueId];
      const bind = (value: unknown) => `$${String(values.push(value))}`;
      const where = `${status === undefined ? "" : `AND status = ${bind(status)}`} ${from === undefined ? "" : `AND (added_at, seq) < (${bind(from.createdAt)}::text, ${bind(from.position)}::bigint)`}`;
      const batch = await this.rows(
        "list a queue's items",
        `SELECT seq AS position, * FROM studio_annotation_queue_items WHERE queue_id = $1 ${where} ORDER BY added_at DESC, seq DESC LIMIT ${String(BATCH)}`,
        values,
      );
      for (const row of batch)
        if (kept.length <= limit && (await visible(String(row.run_id)))) kept.push(row);
      from = positionOf(batch.at(-1), "added_at");
      full = batch.length === BATCH;
    }
    const shown = kept.slice(0, limit);
    return {
      items: shown.map(itemOf),
      more: kept.length > limit,
      last: positionOf(shown.at(-1), "added_at"),
    };
  }

  claim(
    queueId: string,
    actor: string,
    now: string,
    until: string,
    visible: (runId: string) => boolean,
    options: AnnotationQueueClaimOptions = {},
  ): Promise<StoredAnnotationQueueItem | undefined> {
    return transaction(this.pool, "claim a queue item", async (sql) => {
      // One claim of a queue at a time, on every server, so two reviewers never get the same item.
      await sql("SELECT 1 FROM studio_annotation_queues WHERE id = $1 FOR UPDATE", [queueId]);
      const rows = (
        await sql(
          "SELECT * FROM studio_annotation_queue_items WHERE queue_id = $1 AND status = 'pending' ORDER BY added_at ASC, seq ASC",
          [queueId],
        )
      ).rows
        .map(itemOf)
        .filter((item) => visible(item.runId));
      const { release, pick } = pickClaim(rows, actor, now, options);
      if (release.length > 0)
        await sql(
          "UPDATE studio_annotation_queue_items SET claimed_by = NULL, claimed_until = NULL WHERE id = ANY($1::text[])",
          [release],
        );
      if (pick === undefined) return undefined;
      // A review that ended since the read has the item: it is not claimed again.
      const held = await sql(
        "UPDATE studio_annotation_queue_items SET claimed_by = $1, claimed_until = $2 WHERE id = $3 AND status = 'pending' RETURNING id",
        [actor, until, pick.id],
      );
      return held.rows.length === 0
        ? undefined
        : { ...pick, claimedBy: actor, claimedUntil: until };
    });
  }

  async review(
    queueId: string,
    itemId: string,
    review: AnnotationQueueReview,
  ): Promise<readonly StudioRunFeedback[]> {
    const seen = await this.item(queueId, itemId);
    const allowed = seen !== undefined && (await review.visible(seen.runId));
    return transaction(this.pool, "review a queue item", async (sql) => {
      const row = allowed
        ? (
            await sql(
              "SELECT * FROM studio_annotation_queue_items WHERE queue_id = $1 AND id = $2 FOR UPDATE",
              [queueId, itemId],
            )
          ).rows[0]
        : undefined;
      const saved = review.feedback(row === undefined ? undefined : itemOf(row));
      for (const entry of saved) {
        const outcome = await insertFeedback(sql, entry, review.limit);
        if (outcome === "full") throw review.full();
        if (outcome === "gone") review.feedback(undefined); // Refuses, as for an item that is not there.
      }
      await sql(
        `UPDATE studio_annotation_queue_items SET status = 'done', reviewed_at = $1, reviewer = $2, note = $3, claimed_by = NULL, claimed_until = NULL
        WHERE id = $4`,
        [review.now, review.reviewer, review.note, itemId],
      );
      return saved;
    });
  }

  async removeItem(itemId: string): Promise<void> {
    await this.rows(
      "delete a queue item",
      "DELETE FROM studio_annotation_queue_items WHERE id = $1",
      [itemId],
    );
  }
}
