/**
 * run-2: the lane's citable digest.
 *
 * Counts come from the LEDGER, and each row's evidence is read from the
 * coordinator's RETAINED, content-addressed copy (`<db>.evidence/<sha256>`) —
 * never by scanning a run directory. That matters here for a concrete reason:
 * lane run-3 adopted this worker (pid 26635, `--owner run-3-main`) while
 * pointing at its OWN database, and without `RUN2_RUN_ROOT` set its evidence
 * lands in this lane's run directory. A directory scan would silently absorb
 * another lane's rows into this lane's numbers. A ledger row plus its retained
 * digest cannot.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";

const dbPath = resolve(process.argv[2] ?? ".omega/bench/tui-release-200/ledger.sqlite");
const workerIndex = Number(process.argv[3] ?? 2);
const workerCount = Number(process.argv[4] ?? 4);
/**
 * Where the retained, content-addressed evidence is read from.
 *
 * Defaults to `<db>.evidence`, which is byte-identical to the previous behaviour and is the right
 * answer for a LIVE run: the ledger lives under `.omega/` because it is runtime state, and its
 * retained copies belong beside it.
 *
 * The override exists because an ARCHIVED snapshot of that evidence is a different thing from
 * runtime state. Forty-two retained records were committed at their live path, which put tracked
 * files under `.omega/` and made `check:repository-hygiene` red from 2026-08-18 onward — the
 * repository's own rule is that `.omega/` is ignored scratch. The records themselves are cited proof
 * (`RELEASE-READINESS-200.md` counts them) and are fingerprints, hashes and booleans with no prompts
 * and no operator text, so deleting them was never the right answer. They now live under
 * `pty-harness/evidence/`, and this variable is how the digest reads them there.
 */
const evidenceRoot = process.env.RUN2_EVIDENCE_ROOT
  ? resolve(process.env.RUN2_EVIDENCE_ROOT)
  : `${dbPath}.evidence`;

/**
 * The TUI build changed FIVE times in eleven minutes while this campaign ran
 * (sibling hardening lanes rebuilding `packages/cli`). `dist/index.js` is
 * byte-stable across those edits, so a row cannot be attributed by that digest
 * alone. `run2-build-watch.mjs` samples a digest of the whole compiled
 * `dist/chat/tui` tree; a row's `updated_at_ms` is attributed to the last
 * sample at or before it. A pass rate that silently spans several products is
 * exactly the unciteable number this program has been burned by before.
 */
const samplesPath = `${dbPath.replace(/ledger\.sqlite$/u, '')}run-2-build-samples.jsonl`;
const samples = existsSync(samplesPath)
  ? readFileSync(samplesPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : [];
function buildWindowFor(updatedAtMs) {
  let chosen = 'before-first-sample';
  for (const sample of samples) {
    if (sample.at <= updatedAtMs) chosen = String(sample.tuiTreeSha256 ?? sample.error).slice(0, 12);
  }
  return chosen;
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db
  .prepare("SELECT task_id, corpus_index, logical_shard, state, reason, evidence_sha256, evidence_metadata_json, updated_at_ms FROM tui_corpus_task ORDER BY corpus_index")
  .all()
  .filter((row) => Number(row.logical_shard) % workerCount === workerIndex);

const summary = { shard: `${workerIndex}/${workerCount}`, db: dbPath, partition: rows.length, states: {}, verdicts: {}, builds: {} };
const failures = [];
const blocked = [];
for (const row of rows) {
  summary.states[row.state] = (summary.states[row.state] ?? 0) + 1;
  let metadata = {};
  try {
    metadata = row.evidence_metadata_json === null ? {} : JSON.parse(row.evidence_metadata_json);
  } catch {
    metadata = {};
  }
  if (row.state !== "executed") {
    if (row.state !== "pending") blocked.push({ id: row.task_id, state: row.state, reason: row.reason });
    continue;
  }
  const verdict = typeof metadata.verdict === "string" ? metadata.verdict : "delegated";
  summary.verdicts[verdict] = (summary.verdicts[verdict] ?? 0) + 1;

  const retained = row.evidence_sha256 === null ? null : join(evidenceRoot, row.evidence_sha256);
  const readable = retained !== null && existsSync(retained);
  let evidence = null;
  if (readable) {
    try {
      evidence = JSON.parse(readFileSync(retained, "utf8"));
    } catch {
      evidence = null;
    }
  }
  const build = buildWindowFor(Number(row.updated_at_ms));
  summary.builds[build] = (summary.builds[build] ?? 0) + 1;
  if (!readable) summary.missingRetainedEvidence = (summary.missingRetainedEvidence ?? 0) + 1;
  if (verdict !== "pass" && evidence !== null) {
    failures.push({
      id: row.task_id,
      verdict,
      reason: row.reason,
      axis: evidence.axis,
      launchArgs: evidence.launch?.args,
      checks: evidence.checks,
      timeline: evidence.timeline,
      exit: evidence.exit,
      screenTail: String(evidence.normalizedScreenTail ?? "").slice(-1200),
    });
  }
}
console.log(JSON.stringify({ summary, failures, blocked }, null, 1));
