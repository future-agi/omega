// The earlier checkpoints of a long run on the SQLite store (runs/checkpoint-rows.ts says what is stored, and why): their
// table, the read that puts them to a run's row, and their writes, each inside its caller's write.

import type { AgentWorkflowCheckpoint } from "@omega/core";
import type { SqliteConnection } from "../store/sqlite.js";
import {
  checkpointEndsJson,
  checkpointRows,
  checkpointsInRow,
  nextCheckpointRow,
  RUN_CHECKPOINTS_TABLE,
  StoredCheckpointsReader,
  type StoredCheckpointEnds,
} from "./checkpoint-rows.js";

/** Deleting a run deletes its checkpoint rows, whichever release deletes it: foreign keys are on (store/sqlite.ts). */
export const RUN_CHECKPOINTS_SCHEMA = `CREATE TABLE IF NOT EXISTS ${RUN_CHECKPOINTS_TABLE} (
        run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        checkpoint_id TEXT NOT NULL,
        next_id TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      ) WITHOUT ROWID;`;

/** Whether the file has the table: one opened read-only that an older release wrote has not. */
export function hasRunCheckpoints(db: SqliteConnection): boolean {
  return (
    db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(RUN_CHECKPOINTS_TABLE) !== undefined
  );
}

/** `SELECT ... FROM studio_runs`, with `has_checkpoint_rows` beside `columns` where the run has earlier checkpoints stored (`rowCheckpoints` reads them). */
export function selectRuns(db: SqliteConnection, columns = "studio_runs.*"): string {
  return `SELECT ${columns}${hasRunCheckpoints(db) ? `, EXISTS (SELECT 1 FROM ${RUN_CHECKPOINTS_TABLE} AS c WHERE c.run_id = studio_runs.id) AS has_checkpoint_rows` : ""} FROM studio_runs`;
}

/** Every checkpoint of a run whose row `selectRuns` selected; undefined when the stored ones do not fit that row (it may have changed since). */
export function rowCheckpoints(
  db: SqliteConnection,
  runId: string,
  row: Readonly<Record<string, unknown>>,
): AgentWorkflowCheckpoint[] | undefined {
  const inRow = JSON.parse(String(row.checkpoints_json)) as AgentWorkflowCheckpoint[];
  if (row.has_checkpoint_rows !== 1) return inRow;
  const one = db.prepare(
    `SELECT checkpoint_id, next_id, checkpoint_json FROM ${RUN_CHECKPOINTS_TABLE} WHERE run_id = ? AND seq = ?`,
  );
  const reader = new StoredCheckpointsReader(inRow);
  for (let seq = reader.wants; seq !== undefined; seq = reader.wants) {
    const stored = one.get(runId, seq);
    if (stored === undefined) return undefined;
    reader.take({
      seq,
      id: String(stored.checkpoint_id),
      nextId: String(stored.next_id),
      json: String(stored.checkpoint_json),
    });
  }
  return reader.result();
}

function storedEnds(db: SqliteConnection, runId: string): StoredCheckpointEnds | undefined {
  const last = db
    .prepare(
      `SELECT seq, checkpoint_id, next_id FROM ${RUN_CHECKPOINTS_TABLE} WHERE run_id = ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(runId);
  if (last === undefined) return undefined;
  const first = db
    .prepare(
      `SELECT checkpoint_id FROM ${RUN_CHECKPOINTS_TABLE} WHERE run_id = ? ORDER BY seq ASC LIMIT 1`,
    )
    .get(runId);
  return {
    firstId: String(first?.checkpoint_id),
    last: { seq: Number(last.seq), id: String(last.checkpoint_id), nextId: String(last.next_id) },
  };
}

/** Removes a run's earlier checkpoints: its row says all there is. Nothing on a file without the table. */
export function deleteRunCheckpoints(db: SqliteConnection, runId: string): void {
  if (hasRunCheckpoints(db))
    db.prepare(`DELETE FROM ${RUN_CHECKPOINTS_TABLE} WHERE run_id = ?`).run(runId);
}

/**
 * Stores a run's checkpoints: `update` writes the row with what `checkpoints_json` is to hold and says whether it changed
 * one (when it did not, or throws, the rows stay as they are); the earlier checkpoints go with it, in the one write
 * `inOneWrite` makes. `grows`: the list is the stored one with checkpoints added, so only what is new is written; without it
 * every checkpoint is written as given.
 */
export function writeRunCheckpoints(
  db: SqliteConnection,
  runId: string,
  checkpoints: readonly AgentWorkflowCheckpoint[],
  grows: boolean,
  update: (checkpointsJson: string) => boolean,
  inOneWrite: (write: () => boolean) => boolean,
): boolean {
  if (!hasRunCheckpoints(db)) return update(JSON.stringify(checkpoints));
  const inRow = checkpointsInRow(checkpoints);
  const stored = storedEnds(db, runId);
  if (inRow !== undefined && stored === undefined) return update(inRow);
  return inOneWrite(() => {
    if (!update(inRow ?? checkpointEndsJson(checkpoints))) return false;
    const next = inRow === undefined && grows ? nextCheckpointRow(checkpoints, stored) : undefined;
    if (next === undefined)
      db.prepare(`DELETE FROM ${RUN_CHECKPOINTS_TABLE} WHERE run_id = ?`).run(runId);
    if (inRow !== undefined) return true;
    const insert = db.prepare(
      `INSERT INTO ${RUN_CHECKPOINTS_TABLE} (run_id, seq, checkpoint_id, next_id, checkpoint_json) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const row of checkpointRows(checkpoints, next ?? 0))
      insert.run(runId, row.seq, row.id, row.nextId, row.json);
    return true;
  });
}
