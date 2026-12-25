// The feedback left on runs, on the Postgres run store: runs/feedback-store.ts for servers that share a database, so what one
// server stores every server shows, and it goes with its run.

import { parseStudioRunFeedback, type StudioRunFeedback } from "@omega/studio-protocol";
import { query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import type {
  StudioRunFeedbackPage,
  StudioRunFeedbackPosition,
  StudioRunFeedbackScores,
  StudioRunFeedbackStore,
} from "./run-store-records.js";

/**
 * Made when a store opens, beside the numbered migrations and not as one of them: an older release refuses a schema with a higher
 * number, and it can go on with this table there, which its deletes of runs empty too.
 */
export const RUN_FEEDBACK_TABLE = `
  CREATE TABLE IF NOT EXISTS studio_run_feedback (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    id text COLLATE "C" PRIMARY KEY,
    run_id text COLLATE "C" NOT NULL REFERENCES studio_runs (id) ON DELETE CASCADE,
    key text NOT NULL,
    value_text text,
    feedback_json text NOT NULL,
    created_at text COLLATE "C" NOT NULL
  );
  CREATE INDEX IF NOT EXISTS studio_run_feedback_by_run ON studio_run_feedback (run_id, created_at, seq);
  CREATE INDEX IF NOT EXISTS studio_run_feedback_by_key ON studio_run_feedback (key);
`;

const parse = (json: unknown): StudioRunFeedback =>
  parseStudioRunFeedback(JSON.parse(String(json)));

/** Stores one item on the caller's transaction (StudioRunFeedbackStore.save). */
export async function insertFeedback(
  sql: Transact,
  item: StudioRunFeedback,
  limit: number,
): Promise<"saved" | "full" | "gone"> {
  // One writer per run at a time, so two servers cannot pass the limit together.
  await sql("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `omega-studio-run-feedback:${item.runId}`,
  ]);
  if (
    Number(
      (await sql("SELECT COUNT(*) AS n FROM studio_run_feedback WHERE run_id = $1", [item.runId]))
        .rows[0]?.n,
    ) >= limit
  )
    return "full";
  const saved = await sql(
    `INSERT INTO studio_run_feedback (id, run_id, key, value_text, feedback_json, created_at)
    SELECT $1, id, $3, $4, $5, $6 FROM studio_runs WHERE id = $2 FOR KEY SHARE RETURNING id`,
    [
      item.id,
      item.runId,
      item.key,
      item.value === null ? null : String(item.value),
      JSON.stringify(item),
      item.createdAt,
    ],
  );
  return saved.rows.length === 0 ? "gone" : "saved";
}

export class PostgresStudioRunFeedback implements StudioRunFeedbackStore {
  constructor(private readonly pool: PostgresPool) {}

  private sql(operation: string, text: string, values: readonly unknown[] = []) {
    return query(this.pool, operation, text, values);
  }

  save(item: StudioRunFeedback, limit: number): Promise<"saved" | "full" | "gone"> {
    return transaction(this.pool, "store feedback on a run", (sql) =>
      insertFeedback(sql, item, limit),
    );
  }

  async page(
    runId: string,
    options: {
      readonly key?: string;
      readonly limit: number;
      readonly after?: StudioRunFeedbackPosition;
    },
  ): Promise<StudioRunFeedbackPage> {
    const values: unknown[] = [runId];
    const bind = (value: unknown) => `$${String(values.push(value))}`;
    const where = [
      ...(options.key === undefined ? [] : [`AND key = ${bind(options.key)}`]),
      ...(options.after === undefined
        ? []
        : [
            `AND (created_at, seq) < (${bind(options.after.createdAt)}::text, ${bind(options.after.position)}::bigint)`,
          ]),
    ].join(" ");
    const { rows } = await this.sql(
      "list a run's feedback",
      `SELECT seq, created_at, feedback_json FROM studio_run_feedback WHERE run_id = $1 ${where}
      ORDER BY created_at DESC, seq DESC LIMIT ${bind(options.limit + 1)}`,
      values,
    );
    const shown = rows.slice(0, options.limit),
      end = shown.at(-1);
    return {
      items: shown.map((row) => parse(row.feedback_json)),
      more: rows.length > options.limit,
      last:
        end === undefined
          ? undefined
          : { createdAt: String(end.created_at), position: Number(end.seq) },
    };
  }

  async scoresFor(runIds: readonly string[]): Promise<StudioRunFeedbackScores> {
    const scores = new Map<string, Pick<StudioRunFeedback, "key" | "score">[]>();
    for (const row of (
      await this.sql(
        "read the scores of runs",
        "SELECT run_id, feedback_json FROM studio_run_feedback WHERE run_id = ANY($1::text[]) ORDER BY seq",
        [[...runIds]],
      )
    ).rows) {
      const { runId, key, score } = parse(row.feedback_json);
      if (score === null) continue;
      const items = scores.get(runId);
      if (items === undefined) scores.set(runId, [{ key, score }]);
      else items.push({ key, score });
    }
    return scores;
  }

  async get(runId: string, id: string): Promise<StudioRunFeedback | undefined> {
    const row = (
      await this.sql(
        "read feedback",
        "SELECT feedback_json FROM studio_run_feedback WHERE run_id = $1 AND id = $2",
        [runId, id],
      )
    ).rows[0];
    return row === undefined ? undefined : parse(row.feedback_json);
  }

  async remove(runId: string, id: string): Promise<void> {
    await this.sql(
      "delete feedback",
      "DELETE FROM studio_run_feedback WHERE run_id = $1 AND id = $2",
      [runId, id],
    );
  }

  async runsWith(key: string, value?: string): Promise<ReadonlySet<string>> {
    const { rows } = await this.sql(
      "find runs by feedback",
      `SELECT DISTINCT run_id FROM studio_run_feedback WHERE key = $1${value === undefined ? "" : " AND value_text = $2"}`,
      value === undefined ? [key] : [key, value],
    );
    return new Set(rows.map((row) => String(row.run_id)));
  }
}
