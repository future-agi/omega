// The earlier checkpoints of a long run on the Postgres store (runs/checkpoint-rows.ts says what is stored, and why): the
// read of a run's row with them, and their writes. The table is runs/postgres-schema.ts's.

import type { AgentWorkflowCheckpoint } from "@omega/core";
import type { PostgresRows, Transact } from "./postgres-connection.js";
import {
  checkpointEndsJson,
  checkpointRows,
  checkpointsInRow,
  nextCheckpointRow,
  RUN_CHECKPOINTS_TABLE,
  StoredCheckpointsReader,
  type StoredCheckpointEnds,
  type StoredCheckpointRow,
} from "./checkpoint-rows.js";

/** `SELECT ... FROM studio_runs`, with `has_checkpoint_rows` where the run has earlier checkpoints stored (`readRunWithCheckpoints` reads them). */
const SELECT_RUNS = `SELECT studio_runs.*, EXISTS (SELECT 1 FROM ${RUN_CHECKPOINTS_TABLE} AS c WHERE c.run_id = studio_runs.id) AS has_checkpoint_rows FROM studio_runs`;

/** The most text one read of stored checkpoints asks for: the rows come in pieces, never as one answer of the whole run. */
const PIECE_BYTES = 16 * 1024 * 1024;

/** One run's row with every checkpoint of the run, on the caller's statements; undefined for no such run. */
export async function readRunWithCheckpoints(
  sql: Transact,
  runId: string,
): Promise<
  | {
      readonly row: Record<string, unknown>;
      readonly checkpoints: readonly AgentWorkflowCheckpoint[];
    }
  | undefined
> {
  const read = async () => (await sql(`${SELECT_RUNS} WHERE id = $1`, [runId])).rows[0];
  for (let row = await read(); ; ) {
    if (row === undefined) return undefined;
    const inRow = JSON.parse(String(row.checkpoints_json)) as AgentWorkflowCheckpoint[];
    const checkpoints =
      row.has_checkpoint_rows === true ? await storedCheckpoints(sql, runId, inRow) : inRow;
    if (checkpoints !== undefined) return { row, checkpoints };
    // Another server wrote between the reads, or the stored rows are of a run that an earlier release cut or stored again.
    const now = await read();
    if (now?.checkpoints_json === row.checkpoints_json) return { row, checkpoints: inRow };
    row = now;
  }
}

async function storedCheckpoints(
  sql: Transact,
  runId: string,
  inRow: readonly AgentWorkflowCheckpoint[],
): Promise<AgentWorkflowCheckpoint[] | undefined> {
  const reader = new StoredCheckpointsReader(inRow);
  const sizes = (
    await sql(
      `SELECT seq, octet_length(checkpoint_json) AS bytes FROM ${RUN_CHECKPOINTS_TABLE} WHERE run_id = $1 ORDER BY seq`,
      [runId],
    )
  ).rows;
  for (let from = reader.wants; from !== undefined; from = reader.wants) {
    let to = from,
      bytes = Number(sizes[from]?.bytes ?? 0);
    while (to + 1 < sizes.length && bytes + Number(sizes[to + 1]!.bytes) <= PIECE_BYTES)
      bytes += Number(sizes[(to += 1)]!.bytes);
    const piece = (
      await sql(
        `SELECT seq, checkpoint_id, next_id, checkpoint_json FROM ${RUN_CHECKPOINTS_TABLE} WHERE run_id = $1 AND seq BETWEEN $2 AND $3 ORDER BY seq`,
        [runId, from, to],
      )
    ).rows;
    if (piece.length === 0) return undefined;
    for (const stored of piece)
      reader.take({
        seq: Number(stored.seq),
        id: String(stored.checkpoint_id),
        nextId: String(stored.next_id),
        json: String(stored.checkpoint_json),
      });
  }
  return reader.result();
}

/** What the row's own write also answers: whether the run has earlier checkpoints stored. */
const HAS_ROWS = `RETURNING EXISTS (SELECT 1 FROM ${RUN_CHECKPOINTS_TABLE} AS c WHERE c.run_id = studio_runs.id) AS has_checkpoint_rows`;

/** Rows in one INSERT, and the most JSON in it: each statement stays small, whatever the run's length. */
const ROWS_AT_ONCE = 200;
const CHARS_AT_ONCE = 8 * 1024 * 1024;

async function storedEnds(sql: Transact, runId: string): Promise<StoredCheckpointEnds | undefined> {
  const row = (
    await sql(
      `SELECT l.seq, l.checkpoint_id, l.next_id, (SELECT f.checkpoint_id FROM ${RUN_CHECKPOINTS_TABLE} AS f WHERE f.run_id = $1 ORDER BY f.seq ASC LIMIT 1) AS first_id
    FROM ${RUN_CHECKPOINTS_TABLE} AS l WHERE l.run_id = $1 ORDER BY l.seq DESC LIMIT 1`,
      [runId],
    )
  ).rows[0];
  if (row === undefined) return undefined;
  return {
    firstId: String(row.first_id),
    last: { seq: Number(row.seq), id: String(row.checkpoint_id), nextId: String(row.next_id) },
  };
}

async function insertRows(
  sql: Transact,
  runId: string,
  rows: readonly StoredCheckpointRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await sql(
    `INSERT INTO ${RUN_CHECKPOINTS_TABLE} (run_id, seq, checkpoint_id, next_id, checkpoint_json)
    SELECT $1, * FROM unnest($2::integer[], $3::text[], $4::text[], $5::text[])`,
    [
      runId,
      rows.map((row) => row.seq),
      rows.map((row) => row.id),
      rows.map((row) => row.nextId),
      rows.map((row) => row.json),
    ],
  );
}

/**
 * Stores a run's checkpoints on the caller's statements, a transaction when they are too long for the row (`checkpointsInRow`):
 * `update` writes the row with what `checkpoints_json` is to hold (it throws when it may not), and the earlier checkpoints go
 * after it. `grows`: the list is the stored one with checkpoints added, so only what is new is written; without it every
 * checkpoint is written as given.
 */
export async function writePostgresRunCheckpoints(
  sql: Transact,
  runId: string,
  checkpoints: readonly AgentWorkflowCheckpoint[],
  grows: boolean,
  update: (checkpointsJson: string, returning: string) => Promise<PostgresRows>,
): Promise<void> {
  const inRow = checkpointsInRow(checkpoints);
  const answer = await update(inRow ?? checkpointEndsJson(checkpoints), HAS_ROWS);
  const has = answer.rows[0]?.has_checkpoint_rows === true;
  const next =
    inRow === undefined && grows && has
      ? nextCheckpointRow(checkpoints, await storedEnds(sql, runId))
      : undefined;
  // Rows that do not fit the run's row are never read; they go here, with the first write that finds them.
  if (has && next === undefined)
    await sql(`DELETE FROM ${RUN_CHECKPOINTS_TABLE} WHERE run_id = $1`, [runId]);
  if (inRow !== undefined) return;
  let batch: StoredCheckpointRow[] = [],
    chars = 0;
  for (const row of checkpointRows(checkpoints, next ?? 0)) {
    if (
      batch.length > 0 &&
      (batch.length === ROWS_AT_ONCE || chars + row.json.length > CHARS_AT_ONCE)
    ) {
      await insertRows(sql, runId, batch);
      batch = [];
      chars = 0;
    }
    batch.push(row);
    chars += row.json.length;
  }
  await insertRows(sql, runId, batch);
}
