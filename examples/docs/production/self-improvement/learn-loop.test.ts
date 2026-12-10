// `omega learn loop` on the fixture dataset, with recorded answers: a candidate that answers both
// held-out rows with their corrections is promoted (exit 0), one no better than the base model is
// not (exit 1), and a training file that holds the held-out rows is refused before anything is
// scored (exit 2). Without a candidate the command promotes nothing.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { omega } from "./cli.ts";

// --overlap-scoring: the recorded answers are the corrections or plainly different words, so word overlap
// scores them without a grader model. Without it, or --grader-model, the command exits 2 (the first test).
const LOOP = [
  "learn", "loop", "--dataset", "weak-tasks.json", "--base-model", "acme:support-v1",
  "--candidate-model", "acme:support-v1-ft", "--train-file", "train.jsonl", "--overlap-scoring"
];

/** A new directory holding the dataset, the two answer files and the page's export. */
function workdir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-learn-loop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(new URL("./dataset/weak-tasks.json", import.meta.url), join(dir, "weak-tasks.json"));
  copyFileSync(new URL("./holdout/loop-answers.json", import.meta.url), join(dir, "answers.json"));
  copyFileSync(new URL("./holdout/loop-answers-no-better.json", import.meta.url), join(dir, "no-better.json"));
  const exported = omega(["learn", "export", "--dataset", "weak-tasks.json", "--out", "train.jsonl", "--holdout-out", "holdout.jsonl"], dir);
  assert.equal(exported.status, 0, exported.stdout);
  return dir;
}

test("a candidate that answers both held-out rows right is promoted", (t) => {
  const dir = workdir(t);
  const run = omega([...LOOP, "--outputs", "answers.json"], dir);
  assert.equal(run.status, 0, run.stdout);
  const report = JSON.parse(run.stdout);
  assert.equal(report.outcome, "promoted");
  assert.equal(report.candidateModelId, "acme:support-v1-ft");
  assert.equal(report.rollbackModelId, "acme:support-v1");
  assert.deepEqual(report.lineage.holdoutRowIds, ["wtd-refund-06", "wtd-shipping-05"]);
  assert.deepEqual(report.gate.improved, ["wtd-refund-06", "wtd-shipping-05"]);
  assert.equal(report.evaluation.passThreshold, 0.8);
  assert.deepEqual(report.evaluation.baseline, { model: "acme:support-v1", passed: 0, of: 2 });
  assert.deepEqual(report.evaluation.candidate, { model: "acme:support-v1-ft", passed: 2, of: 2 });
  assert.equal(report.evaluation.rows.length, 2);
  assert.match(report.evaluation.warning, /not by its meaning/);

  // Neither flag, and the base model cannot be built as a grader (no key, unknown provider): nothing is scored.
  const ungraded = omega(LOOP.filter((arg) => arg !== "--overlap-scoring").concat(["--outputs", "answers.json"]), dir);
  assert.equal(ungraded.status, 2);
  assert.match(ungraded.stdout, /has no grader: --base-model acme:support-v1 cannot grade/);
});

test("a candidate no better than the base model is rejected with exit 1", (t) => {
  const dir = workdir(t);
  const run = omega([...LOOP, "--outputs", "no-better.json"], dir);
  assert.equal(run.status, 1);
  const report = JSON.parse(run.stdout);
  assert.equal(report.outcome, "rejected");
  assert.deepEqual(report.gate.improved, []);

  // No gate setting promotes it: --min-net-improvement below 1 is refused before anything is scored.
  const lowered = omega([...LOOP, "--outputs", "no-better.json", "--min-net-improvement", "0"], dir);
  assert.equal(lowered.status, 2);
  assert.match(lowered.stdout, /--min-net-improvement must be a number of at least 1/);
  assert.doesNotMatch(lowered.stdout, /promoted/);
});

test("a training file holding the held-out rows, a missing candidate and a dry run promote nothing", (t) => {
  const dir = workdir(t);
  // An export without --holdout-out writes every curated row, held-out ones included.
  assert.equal(omega(["learn", "export", "--dataset", "weak-tasks.json", "--out", "all.jsonl"], dir).status, 0);
  const leaked = omega([...LOOP.map((arg) => (arg === "train.jsonl" ? "all.jsonl" : arg)), "--outputs", "answers.json"], dir);
  assert.equal(leaked.status, 2);
  assert.match(leaked.stdout, /held-out row\(s\) wtd-refund-06, wtd-shipping-05 are in --train-file all\.jsonl/);

  const missing = omega(["learn", "loop", "--dataset", "weak-tasks.json"], dir);
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /needs a candidate to evaluate/);

  const dry = omega(["learn", "loop", "--dataset", "weak-tasks.json", "--dry-run"], dir);
  assert.equal(dry.status, 1);
  const report = JSON.parse(dry.stdout);
  assert.equal(report.outcome, "dry-run");
  assert.equal(report.promoted, false);
  assert.deepEqual(report.split.holdoutRowIds, ["wtd-refund-06", "wtd-shipping-05"]);
});
