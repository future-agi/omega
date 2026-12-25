import { parseStudioRunFeedback, StudioProtocolError, type StudioRunFeedback } from "@omega/studio-protocol";
import type { StudioDevStore } from "../store/dev-store.js";
import type { StudioRunFeedbackStore } from "./run-store-records.js";

const parse = (row: Record<string, unknown>) => parseStudioRunFeedback(JSON.parse(String(Object.hasOwn(row, "feedback_json") ? row.feedback_json : "null")));

const prepared = new WeakSet<object>();
/** The table and its indexes are made once per connection, not on every call. */
function prepare(db: StudioDevStore["sqlite"]): void {
  if (prepared.has(db)) return;
  db.prepare("CREATE TABLE IF NOT EXISTS studio_run_feedback(id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE, key TEXT NOT NULL, value_text TEXT, feedback_json TEXT NOT NULL, created_at TEXT NOT NULL)").run();
  db.prepare("CREATE INDEX IF NOT EXISTS studio_run_feedback_by_run ON studio_run_feedback(run_id, created_at)").run();
  db.prepare("CREATE INDEX IF NOT EXISTS studio_run_feedback_by_key ON studio_run_feedback(key, value_text)").run();
  prepared.add(db);
}
/** The feedback of the runs this server shows: on the database that holds them (a run store URL), else in its own file. */
export function runFeedbackStore(store: StudioDevStore): StudioRunFeedbackStore {
  if (store.records.feedback !== undefined) return store.records.feedback;
  if (store.runStoreExternal) throw new StudioProtocolError("storage_unavailable", "This run store does not keep feedback on runs.", 501);
  const own = studioRunFeedback(store);
  return {
    save: async (item, limit) => { if (own.count(item.runId) >= limit) return "full"; own.save(item); return "saved"; },
    page: async (runId, options) => own.page(runId, options),
    scoresFor: async (runIds) => own.scoresFor(runIds),
    get: async (runId, id) => own.get(runId, id),
    remove: async (runId, id) => own.remove(runId, id),
    runsWith: async (key, value) => own.runsWith(key, value)
  };
}

/** Feedback in the SQLite file lives beside the run; the foreign key removes it with the run in the existing whole-run transaction. */
export function studioRunFeedback(store: StudioDevStore) {
  const db = store.sqlite;
  prepare(db);
  return {
    save(item: StudioRunFeedback): void {
      db.prepare("INSERT INTO studio_run_feedback(id, run_id, key, value_text, feedback_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(item.id, item.runId, item.key, item.value === null ? null : String(item.value), JSON.stringify(item), item.createdAt);
    },
    /** One page, newest first (ties by insertion order): `after` is the position the previous page ended at. */
    page(runId: string, options: { key?: string; limit: number; after?: { createdAt: string; position: number } }): { items: StudioRunFeedback[]; last: { createdAt: string; position: number } | undefined; more: boolean } {
      const rows = db.prepare(`SELECT rowid AS position, created_at, feedback_json FROM studio_run_feedback WHERE run_id = ?${options.key === undefined ? "" : " AND key = ?"}${options.after === undefined ? "" : " AND (created_at < ? OR (created_at = ? AND rowid < ?))"} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(runId, ...(options.key === undefined ? [] : [options.key]), ...(options.after === undefined ? [] : [options.after.createdAt, options.after.createdAt, options.after.position]), options.limit + 1);
      const shown = rows.slice(0, options.limit);
      const end = shown.at(-1);
      return {
        items: shown.map(parse), more: rows.length > options.limit,
        last: end === undefined ? undefined : { createdAt: String(Object.hasOwn(end, "created_at") ? end.created_at : ""), position: Number(Object.hasOwn(end, "position") ? end.position : 0) }
      };
    },
    /** Score inputs for just the selected runs; each query fits SQLite's 999-variable limit. */
    scoresFor(runIds: readonly string[]): Map<string, Pick<StudioRunFeedback, "key" | "score">[]> {
      const scores = new Map<string, Pick<StudioRunFeedback, "key" | "score">[]>();
      const chunkSize = 500;
      for (let start = 0; start < runIds.length; start += chunkSize) {
        const ids = runIds.slice(start, start + chunkSize);
        // -> returns JSON text: true/false stay distinct from 1/0, and large integers
        // need not pass through node:sqlite's safe-integer conversion.
        const rows = db.prepare(`SELECT run_id, key, feedback_json -> '$.score' AS score_json FROM studio_run_feedback WHERE run_id IN (${ids.map(() => "?").join(",")})`).all(...ids);
        for (const row of rows) {
          const runId = String(Object.hasOwn(row, "run_id") ? row.run_id : "");
          const key = String(Object.hasOwn(row, "key") ? row.key : "");
          const raw = Object.hasOwn(row, "score_json") ? row.score_json : null;
          if (raw === null || raw === "null") continue;
          const score: unknown = JSON.parse(String(raw));
          if (typeof score !== "boolean" && !(typeof score === "number" && Number.isFinite(score))) throw new Error("Invalid stored feedback score");
          const items = scores.get(runId);
          if (items === undefined) scores.set(runId, [{ key, score }]);
          else items.push({ key, score });
        }
      }
      return scores;
    },
    count(runId: string): number {
      const row = db.prepare("SELECT COUNT(*) AS n FROM studio_run_feedback WHERE run_id = ?").get(runId);
      return Number(row !== undefined && Object.hasOwn(row, "n") ? row.n : 0);
    },
    get(runId: string, id: string): StudioRunFeedback | undefined {
      const row = db.prepare("SELECT feedback_json FROM studio_run_feedback WHERE run_id = ? AND id = ?").get(runId, id);
      return row === undefined ? undefined : parse(row);
    },
    remove(runId: string, id: string): void { db.prepare("DELETE FROM studio_run_feedback WHERE run_id = ? AND id = ?").run(runId, id); },
    /** Runs with an item for the key, and with that value (compared as text) when one is given. */
    runsWith(key: string, value?: string): Set<string> {
      const rows = value === undefined
        ? db.prepare("SELECT DISTINCT run_id FROM studio_run_feedback WHERE key = ?").all(key)
        : db.prepare("SELECT DISTINCT run_id FROM studio_run_feedback WHERE key = ? AND value_text = ?").all(key, value);
      return new Set(rows.map((row) => String(Object.hasOwn(row, "run_id") ? row.run_id : "")));
    }
  };
}
