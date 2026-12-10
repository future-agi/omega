import { parseStudioRunEvaluation, StudioProtocolError, type StudioRunEvaluation } from "@omega/studio-protocol";
import type { StudioDevStore } from "../store/dev-store.js";
import type { StudioRunEvaluationStore } from "./run-store-records.js";

/** A key that names a stored evaluation of another request (or of another run) is refused, as every keyed write refuses a reused key. */
export const keyReused = () => new StudioProtocolError("idempotency_conflict", "This Idempotency-Key was used for a different request; use a new key", 422, { header: "idempotency-key" });

/** Foreign-key deletion follows the run index in the existing whole-run transaction. */
export function studioRunEvaluations(store: StudioDevStore) {
  const db = store.sqlite;
  db.prepare("CREATE TABLE IF NOT EXISTS studio_run_evaluations(id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE, evaluation_json TEXT NOT NULL, created_at TEXT NOT NULL)").run();
  db.prepare("CREATE INDEX IF NOT EXISTS studio_run_evaluations_by_run ON studio_run_evaluations(run_id, created_at)").run();
  return {
    save(evaluation: StudioRunEvaluation): void {
      db.prepare("INSERT INTO studio_run_evaluations(id, run_id, evaluation_json, created_at) VALUES (?, ?, ?, ?)")
        .run(evaluation.id, evaluation.runId, JSON.stringify(evaluation), evaluation.createdAt);
    },
    /** The evaluation stored under `id` for the run, if any. */
    get(runId: string, id: string): StudioRunEvaluation | undefined {
      const row = db.prepare("SELECT evaluation_json FROM studio_run_evaluations WHERE id = ? AND run_id = ?").get(id, runId);
      return row === undefined ? undefined : parseStudioRunEvaluation(JSON.parse(String(Object.hasOwn(row, "evaluation_json") ? row.evaluation_json : "null")));
    },
    /** Stores the evaluation unless one is already stored under its id (a keyed evaluation run again); returns the one stored. */
    saveOnce(evaluation: StudioRunEvaluation): StudioRunEvaluation {
      db.prepare("INSERT OR IGNORE INTO studio_run_evaluations(id, run_id, evaluation_json, created_at) VALUES (?, ?, ?, ?)")
        .run(evaluation.id, evaluation.runId, JSON.stringify(evaluation), evaluation.createdAt);
      // An id already stored for another run is not this evaluation: it is refused, never answered as if it were stored.
      const stored = this.get(evaluation.runId, evaluation.id);
      if (stored === undefined) throw keyReused();
      return stored;
    },
    list(runId: string): StudioRunEvaluation[] {
      return db.prepare("SELECT evaluation_json FROM studio_run_evaluations WHERE run_id = ? ORDER BY created_at DESC, rowid DESC").all(runId)
        .map((row) => parseStudioRunEvaluation(JSON.parse(String(Object.hasOwn(row, "evaluation_json") ? row.evaluation_json : "null"))));
    }
  };
}

/**
 * Where this store keeps evaluations: with a run store URL, rows of the run store's database (every server of the URL stores and reads
 * the same ones); otherwise this store's SQLite file (studioRunEvaluations above).
 */
export function runEvaluationStore(store: StudioDevStore): StudioRunEvaluationStore {
  const shared = store.records.evaluations;
  if (shared !== undefined) return shared;
  const local = studioRunEvaluations(store);
  return {
    get: (runId, id) => Promise.resolve(local.get(runId, id)),
    saveOnce: (evaluation) => Promise.resolve(local.saveOnce(evaluation)), // keys are local to this server: nothing takes one over
    list: (runId) => Promise.resolve(local.list(runId))
  };
}
