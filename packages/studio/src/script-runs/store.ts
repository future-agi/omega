// Orchestration-script runs: a chat orchestration script's run, recorded by chat as facts only (kind, status, times, a
// one-line title) with its approval and sandbox receipt events. They live in their own two tables, made lazily on the
// store's SQLite connection: apart from studio_runs, so no workflow, owner fencing, interrupted-run recovery, run delete or
// retention reaches them. With a run store URL they stay in this server's local SQLite file, as prompts and evaluators do.
import {
  STUDIO_SCRIPT_RUN_KIND, STUDIO_SCRIPT_RUN_LIMITS,
  type StudioScriptRun, type StudioScriptRunEvent, type StudioScriptRunEventView, type StudioScriptRunRecord, type StudioScriptRunStatus
} from "@omega/studio-protocol";
import type { StudioDevStore } from "../store/dev-store.js";

type Row = Record<string, unknown>;
const text = (row: Row, name: string): string => String(Object.hasOwn(row, name) ? row[name] : "");
const nullable = (row: Row, name: string): string | null => {
  const value = Object.hasOwn(row, name) ? row[name] : null;
  return value === null || value === undefined ? null : String(value);
};
const count = (row: Row | undefined, name: string): number => Number(row !== undefined && Object.hasOwn(row, name) ? row[name] : 0);

const prepared = new WeakSet<object>();
/** The tables and their index are made once per connection, on the first script-run request. */
function prepare(db: StudioDevStore["sqlite"]): void {
  if (prepared.has(db)) return;
  db.prepare("CREATE TABLE IF NOT EXISTS studio_script_runs(run_id TEXT PRIMARY KEY, kind TEXT NOT NULL, thread_id TEXT, session_id TEXT, status TEXT NOT NULL, started_at TEXT NOT NULL, started_ms INTEGER NOT NULL, ended_at TEXT, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)").run();
  db.prepare("CREATE INDEX IF NOT EXISTS studio_script_runs_by_start ON studio_script_runs(started_ms DESC)").run();
  db.prepare("CREATE INDEX IF NOT EXISTS studio_script_runs_by_session ON studio_script_runs(session_id, started_ms DESC)").run();
  db.prepare("CREATE TABLE IF NOT EXISTS studio_script_run_events(run_id TEXT NOT NULL REFERENCES studio_script_runs(run_id) ON DELETE CASCADE, seq INTEGER NOT NULL, kind TEXT NOT NULL, event_json TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY(run_id, seq)) WITHOUT ROWID").run();
  prepared.add(db);
}

const RUN_COLUMNS = "run_id, thread_id, session_id, status, started_at, ended_at, title, created_at, updated_at";
function runOf(row: Row): StudioScriptRun {
  return {
    runId: text(row, "run_id"), kind: STUDIO_SCRIPT_RUN_KIND, threadId: nullable(row, "thread_id"), sessionId: nullable(row, "session_id"),
    status: text(row, "status") as StudioScriptRunStatus, startedAt: text(row, "started_at"), endedAt: nullable(row, "ended_at"),
    title: text(row, "title"), createdAt: text(row, "created_at"), updatedAt: text(row, "updated_at")
  };
}
function eventOf(row: Row): StudioScriptRunEventView {
  const event = JSON.parse(text(row, "event_json")) as StudioScriptRunEvent;
  return { ...event, seq: count(row, "seq"), recordedAt: text(row, "recorded_at") };
}

/** What a record write did: the stored run, or `ended` when the run had ended and the record would put it back to running. */
export type StudioScriptRunWrite = { readonly kind: "stored"; readonly run: StudioScriptRun } | { readonly kind: "ended"; readonly run: StudioScriptRun };
/** What an event append did: the stored event, no run with that id, or a run that already holds as many events as one may. */
export type StudioScriptRunAppend =
  { readonly kind: "stored"; readonly event: StudioScriptRunEventView } | { readonly kind: "missing" } | { readonly kind: "full" };

/** The script-run tables of one dev store. Every write is one statement, so a write is whole or not there. */
export function studioScriptRuns(store: StudioDevStore) {
  const db = store.sqlite;
  prepare(db);
  const get = (runId: string): StudioScriptRun | undefined => {
    const row = db.prepare(`SELECT ${RUN_COLUMNS} FROM studio_script_runs WHERE run_id = ?`).get(runId);
    return row === undefined ? undefined : runOf(row);
  };
  return {
    get,
    /**
     * Creates the run, or updates it: the first startedAt and createdAt are kept, a field the record leaves out keeps its
     * stored value, and an ended run (done, failed, refused) is not put back to running.
     */
    record(runId: string, record: StudioScriptRunRecord): StudioScriptRunWrite {
      const now = store.clock().toISOString();
      const has = (name: "threadId" | "sessionId" | "endedAt") => (Object.hasOwn(record, name) && record[name] !== undefined ? 1 : 0);
      const changes = db.prepare(`INSERT INTO studio_script_runs(run_id, kind, thread_id, session_id, status, started_at, started_ms, ended_at, title, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          thread_id = CASE WHEN ? = 1 THEN excluded.thread_id ELSE studio_script_runs.thread_id END,
          session_id = CASE WHEN ? = 1 THEN excluded.session_id ELSE studio_script_runs.session_id END,
          ended_at = CASE WHEN ? = 1 THEN excluded.ended_at ELSE studio_script_runs.ended_at END,
          status = excluded.status, title = excluded.title, updated_at = excluded.updated_at
        WHERE studio_script_runs.status = 'running' OR excluded.status <> 'running'`)
        .run(runId, STUDIO_SCRIPT_RUN_KIND, record.threadId ?? null, (Object.hasOwn(record, "sessionId") ? record.sessionId : undefined) ?? null, record.status, record.startedAt, Date.parse(record.startedAt),
          record.endedAt ?? null, record.title, now, now, has("threadId"), has("sessionId"), has("endedAt")).changes;
      const run = get(runId);
      if (run === undefined) throw new Error("The script run was not stored");
      return Number(changes) === 0 ? { kind: "ended", run } : { kind: "stored", run };
    },
    /** Appends the event with the next sequence number, unless the run is missing or already holds the most events one run may. */
    append(runId: string, event: StudioScriptRunEvent): StudioScriptRunAppend {
      if (get(runId) === undefined) return { kind: "missing" };
      const recordedAt = store.clock().toISOString();
      const row = db.prepare(`INSERT INTO studio_script_run_events(run_id, seq, kind, event_json, recorded_at)
        SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM studio_script_run_events WHERE run_id = ? HAVING COUNT(*) < ?
        RETURNING seq, event_json, recorded_at`)
        .get(runId, event.kind, JSON.stringify(event), recordedAt, runId, STUDIO_SCRIPT_RUN_LIMITS.events);
      return row === undefined ? { kind: "full" } : { kind: "stored", event: eventOf(row) };
    },
    /** The run's events in sequence order. */
    events(runId: string): StudioScriptRunEventView[] {
      return db.prepare("SELECT seq, event_json, recorded_at FROM studio_script_run_events WHERE run_id = ? ORDER BY seq").all(runId).map(eventOf);
    },
    /** One page of runs, newest startedAt first (ties: the later stored first), with the total the filter matches. */
    page(query: { readonly limit: number; readonly offset: number; readonly sessionId?: string }): { runs: StudioScriptRun[]; total: number } {
      const sessionId = Object.hasOwn(query, "sessionId") ? query.sessionId : undefined, where = sessionId === undefined ? "" : " WHERE session_id = ?";
      const filter = sessionId === undefined ? [] : [sessionId];
      const runs = db.prepare(`SELECT ${RUN_COLUMNS} FROM studio_script_runs${where} ORDER BY started_ms DESC, rowid DESC LIMIT ? OFFSET ?`)
        .all(...filter, query.limit, query.offset).map(runOf);
      return { runs, total: count(db.prepare(`SELECT COUNT(*) AS n FROM studio_script_runs${where}`).get(...filter), "n") };
    }
  };
}
