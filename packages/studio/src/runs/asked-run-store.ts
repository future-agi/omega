// Asked-agent evidence is attached to the durable asking run. It has no run-index or thread-link row of its own.
import type { JsonObject } from "@omega/core";
import type { StudioAskedBy } from "@omega/studio-protocol";
import type { SqliteConnection } from "../store/sqlite.js";
import type { StudioLoggedEvent } from "./event-log.js";
import { query, transaction, type PostgresPool } from "./postgres-connection.js";

/** Applies to the asking run across attempts and nested asks. */
const MAX_ASKED_RUNS = 256;

export interface StudioAskedRunStart {
  readonly id: string;
  readonly traceId: string;
  readonly agentId: string;
  readonly askId: string;
  readonly startedAt: string;
  readonly askedBy: StudioAskedBy;
}

export interface StudioAskedRunRecord extends StudioAskedRunStart {
  /** The indexed Studio run whose retention and authorization this record shares. */
  readonly parentId: string;
}

export type StudioAskedRunUpdate = { readonly kind: "start"; readonly run: StudioAskedRunStart; readonly nested?: true }
  | { readonly kind: "event"; readonly id: string; readonly seq: number; readonly event: JsonObject };

/** Recorder scoped to one parent attempt. False means the record or its asking run is not available. */
export type StudioAskedRunRecorder = (update: StudioAskedRunUpdate) => Promise<boolean>;

export interface StudioAskedRunStore {
  record(parentId: string, owner: string, update: StudioAskedRunUpdate): Promise<boolean>;
  parentOf(id: string): Promise<string | undefined>;
  read(id: string): Promise<{ readonly run: StudioAskedRunRecord; readonly events: StudioLoggedEvent[] } | undefined>;
  children(callerId: string): Promise<StudioAskedRunRecord[]>;
  /** Every run asked on behalf of the indexed run `parentId`, at any depth, with its events. */
  under(parentId: string): Promise<StudioAskedRunEvidence[]>;
}

export interface StudioAskedRunEvidence { readonly run: StudioAskedRunRecord; readonly events: StudioLoggedEvent[] }

export const ASKED_RUN_SCHEMA = `
  CREATE TABLE IF NOT EXISTS studio_asked_runs (
    id TEXT PRIMARY KEY NOT NULL,
    parent_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
    owner_attempt TEXT NOT NULL,
    caller_id TEXT NOT NULL,
    run_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS studio_asked_runs_by_parent ON studio_asked_runs(parent_id);
  CREATE INDEX IF NOT EXISTS studio_asked_runs_by_caller ON studio_asked_runs(caller_id);
  CREATE TABLE IF NOT EXISTS studio_asked_run_events (
    run_id TEXT NOT NULL REFERENCES studio_asked_runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    event_json TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
  );`;

type Row = Readonly<Record<string, unknown>>;
const runOf = (row: Row): StudioAskedRunRecord => ({ ...JSON.parse(String(row.run_json)) as StudioAskedRunStart, parentId: String(row.parent_id) });
const snapshot = (rows: readonly Row[]) => rows[0] === undefined ? undefined : {
  run: runOf(rows[0]),
  events: rows.flatMap(row => row.seq == null ? [] : [{ seq: Number(row.seq), event: JSON.parse(String(row.event_json)) as JsonObject }])
};
const READ = `SELECT r.parent_id, r.run_json, e.seq, e.event_json FROM studio_asked_runs r
  LEFT JOIN studio_asked_run_events e ON e.run_id = r.id WHERE r.id = `;
const UNDER = `SELECT r.id, r.parent_id, r.run_json, e.seq, e.event_json FROM studio_asked_runs r
  LEFT JOIN studio_asked_run_events e ON e.run_id = r.id WHERE r.parent_id = `;
/** The rows of several runs, each run's together and in order. */
function snapshots(rows: readonly Row[]): StudioAskedRunEvidence[] {
  const byRun = new Map<string, Row[]>();
  for (const row of rows) { const id = String(row.id), known = byRun.get(id); if (known === undefined) byRun.set(id, [row]); else known.push(row); }
  return [...byRun.values()].flatMap((each) => snapshot(each) ?? []);
}
const CHILDREN = "SELECT parent_id, run_json FROM studio_asked_runs WHERE caller_id = ";
const PARENT = "SELECT parent_id FROM studio_asked_runs WHERE id = ";

export function sqliteAskedRuns(db: SqliteConnection): StudioAskedRunStore {
  return {
    async record(parentId, owner, update) {
      if (update.kind === "start") {
        const { run } = update;
        const callerId = run.askedBy.runId;
        const direct = callerId === parentId;
        const scope = direct ? "owner_attempt = ? AND status = 'running'"
          : "EXISTS (SELECT 1 FROM studio_asked_runs WHERE parent_id = studio_runs.id AND owner_attempt = ? AND id = ?)";
        return db.prepare(`INSERT INTO studio_asked_runs (id, parent_id, owner_attempt, caller_id, run_json)
          SELECT ?, id, ?, ?, ? FROM studio_runs WHERE id = ? AND ${scope}
          AND (SELECT count(*) FROM studio_asked_runs WHERE parent_id = ?) < ?
          ON CONFLICT (id) DO NOTHING RETURNING id`)
          .get(run.id, owner, callerId, JSON.stringify(run), parentId, owner, ...(direct ? [] : [callerId]), parentId, MAX_ASKED_RUNS) !== undefined;
      }
      return db.prepare(`INSERT INTO studio_asked_run_events (run_id, seq, event_json)
        SELECT id, ?, ? FROM studio_asked_runs WHERE id = ? AND parent_id = ? AND owner_attempt = ?
        ON CONFLICT (run_id, seq) DO NOTHING RETURNING run_id`)
        .get(update.seq, JSON.stringify(update.event), update.id, parentId, owner) !== undefined;
    },
    async parentOf(id) { return db.prepare(PARENT + "?").get(id)?.parent_id as string | undefined; },
    async read(id) { return snapshot(db.prepare(READ + "? ORDER BY e.seq").all(id)); },
    async children(id) { return db.prepare(CHILDREN + "? ORDER BY id").all(id).map(runOf); },
    async under(id) { return snapshots(db.prepare(UNDER + "? ORDER BY r.id, e.seq").all(id)); }
  };
}

export function postgresAskedRuns(pool: PostgresPool): StudioAskedRunStore {
  return {
    async record(parentId, owner, update) {
      if (update.kind === "start") {
        const { run } = update;
        const callerId = run.askedBy.runId;
        return transaction(pool, "admit an asked run", async (sql) => {
          // Serialize admission and deletion on the parent. Read the cap after taking its lock.
          const locked = callerId === parentId
            ? await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND owner_attempt = $2 AND status = 'running' FOR UPDATE", [parentId, owner])
            : await sql("SELECT 1 FROM studio_runs WHERE id = $1 FOR UPDATE", [parentId]);
          if (locked.rows.length === 0) return false;
          const out = await sql(`INSERT INTO studio_asked_runs (id, parent_id, owner_attempt, caller_id, run_json)
            SELECT $1, $2, $3, $4, $5 WHERE ($4 = $2 OR EXISTS (
              SELECT 1 FROM studio_asked_runs WHERE id = $4 AND parent_id = $2 AND owner_attempt = $3
            )) AND (SELECT count(*) FROM studio_asked_runs WHERE parent_id = $2) < $6
            ON CONFLICT (id) DO NOTHING RETURNING id`, [run.id, parentId, owner, callerId, JSON.stringify(run), MAX_ASKED_RUNS]);
          return out.rows.length > 0;
        });
      }
      return transaction(pool, "append an asked run event", async (sql) => {
        const locked = await sql("SELECT 1 FROM studio_asked_runs WHERE id = $1 AND parent_id = $2 AND owner_attempt = $3 FOR KEY SHARE", [update.id, parentId, owner]);
        if (locked.rows.length === 0) return false;
        const out = await sql(`INSERT INTO studio_asked_run_events (run_id, seq, event_json) VALUES ($1, $2, $3)
          ON CONFLICT (run_id, seq) DO NOTHING RETURNING run_id`, [update.id, update.seq, JSON.stringify(update.event)]);
        return out.rows.length > 0;
      });
    },
    async parentOf(id) { return (await query(pool, "read an asked run owner", PARENT + "$1", [id])).rows[0]?.parent_id as string | undefined; },
    async read(id) { return snapshot((await query(pool, "read asked run evidence", READ + "$1 ORDER BY e.seq", [id])).rows); },
    async children(id) { return (await query(pool, "list asked runs", CHILDREN + "$1 ORDER BY id", [id])).rows.map(runOf); },
    async under(id) { return snapshots((await query(pool, "read asked runs under a run", UNDER + "$1 ORDER BY r.id, e.seq", [id])).rows); }
  };
}
