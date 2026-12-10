// Run evaluations on the Postgres run store (migration 14): runs/evaluations-store.ts statement for statement, so an evaluation one
// server stores is read, listed and answered again by every server on the database.

import { parseStudioRunEvaluation, type StudioRunEvaluation } from "@omega/studio-protocol";
import { keyReused } from "./evaluations-store.js";
import { query, type PostgresPool, type Transact } from "./postgres-connection.js";
import type { StudioWriteReservation } from "../idempotency/write-keys.js";
import type { PostgresStudioWriteKeyStore } from "./postgres-run-keys.js";
import type { StudioRunEvaluationStore } from "./run-store-records.js";

export class PostgresStudioRunEvaluations implements StudioRunEvaluationStore {
  constructor(private readonly pool: PostgresPool, private readonly writeKeys: PostgresStudioWriteKeyStore) {}

  private sql(operation: string, text: string, values: readonly unknown[] = []) { return query(this.pool, operation, text, values); }

  async get(runId: string, id: string): Promise<StudioRunEvaluation | undefined> {
    const row = (await this.sql("read a run evaluation", "SELECT evaluation_json FROM studio_run_evaluations WHERE id = $1 AND run_id = $2", [id, runId])).rows[0];
    return row === undefined ? undefined : parseStudioRunEvaluation(JSON.parse(String(row.evaluation_json)));
  }

  /** Stores the evaluation unless one is stored under its id (a keyed evaluation run again, on any server); returns the one stored. */
  async saveOnce(evaluation: StudioRunEvaluation, held?: StudioWriteReservation): Promise<StudioRunEvaluation> {
    const insert = (sql: Transact) => sql(`INSERT INTO studio_run_evaluations (id, run_id, evaluation_json, created_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO NOTHING`, [evaluation.id, evaluation.runId, JSON.stringify(evaluation), evaluation.createdAt]);
    // A keyed evaluation is stored in the transaction that checks its key is still this server's: once another server took the key
    // over (the lease lapsed), this late write is refused and nothing is stored.
    if (held === undefined) await insert((text, values) => this.sql("store a run evaluation", text, values));
    else await this.writeKeys.fenced(held, insert);
    // An id already stored for another run is not this evaluation: it is refused, never answered as if it were stored.
    const stored = await this.get(evaluation.runId, evaluation.id);
    if (stored === undefined) throw keyReused();
    return stored;
  }

  async list(runId: string): Promise<StudioRunEvaluation[]> {
    return (await this.sql("list a run's evaluations", "SELECT evaluation_json FROM studio_run_evaluations WHERE run_id = $1 ORDER BY created_at DESC, seq DESC", [runId]))
      .rows.map((row) => parseStudioRunEvaluation(JSON.parse(String(row.evaluation_json))));
  }
}
