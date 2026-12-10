/**
 * run-2 lane read-only report over the shared `tui_corpus_task` ledger.
 *
 * Reads ONLY; it opens the SQLite file and prints this worker's shard rows with
 * their banked verdicts. A pass here is a row you can point at, which is the
 * whole reason the numbers in the lane report are quotable.
 */
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

const db = new DatabaseSync(resolve(process.argv[2] ?? ".omega/bench/tui-release-200/ledger.sqlite"), { readOnly: true });
const workerIndex = Number(process.argv[3] ?? 2);
const workerCount = Number(process.argv[4] ?? 4);
const rows = db
  .prepare("SELECT task_id, logical_shard, state, reason, evidence_metadata_json FROM tui_corpus_task ORDER BY corpus_index")
  .all()
  .filter((row) => Number(row.logical_shard) % workerCount === workerIndex);

const tally = { total: rows.length, executed: 0, pending: 0, deferred: 0, blocked_setup: 0, leased: 0, executing: 0 };
const verdicts = { pass: 0, fail: 0, ungraded: 0, other: 0 };
const detail = [];
for (const row of rows) {
  tally[row.state] = (tally[row.state] ?? 0) + 1;
  let metadata = {};
  try {
    metadata = row.evidence_metadata_json === null ? {} : JSON.parse(row.evidence_metadata_json);
  } catch {
    metadata = {};
  }
  const verdict = typeof metadata.verdict === "string" ? metadata.verdict : row.state === "executed" ? "other" : "";
  if (verdict in verdicts) verdicts[verdict] += 1;
  else if (verdict !== "") verdicts.other += 1;
  detail.push({ id: row.task_id, shard: row.logical_shard, state: row.state, verdict, reason: row.reason, lane: metadata.lane ?? null });
}
console.log(JSON.stringify({ tally, verdicts, detail }, null, 1));
