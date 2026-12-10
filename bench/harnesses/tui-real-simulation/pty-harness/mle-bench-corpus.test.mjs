import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMleBenchTasks,
  classifyMleBenchCompetition,
  loadMleBenchLock,
  mleBenchCorpusSummary,
  mleBenchTask,
  MLE_BENCH_CATEGORY,
  MLE_BENCH_RUNTIME,
} from "./mle-bench-corpus.mjs";
import { MLE_BENCH_FAMILY, MLE_BENCH_MEDAL_KIND } from "./mle-bench-evaluator.mjs";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import { assertPublicArtifactSafe, sanitizePublicResult } from "./public-result.mjs";

const SHA256_HEX = /^[0-9a-f]{64}$/u;

test("buildMleBenchTasks produces one runnable:false record per pinned competition", () => {
  const lock = loadMleBenchLock();
  const records = buildMleBenchTasks(lock);
  assert.equal(records.length, lock.inventory.competitionCount);
  assert.ok(records.length >= 75, "MLE-Bench ships at least the 75-competition benchmark");

  const ids = new Set();
  for (const record of records) {
    assert.equal(record.family, MLE_BENCH_FAMILY);
    assert.equal(record.category, MLE_BENCH_CATEGORY);
    assert.equal(record.runtime, MLE_BENCH_RUNTIME);
    assert.match(record.id, /^mle-bench-[A-Za-z0-9]/u);
    assert.equal(record.runnable, false, `${record.id} must be runnable:false (compute+data gated)`);
    assert.ok(record.runnableReason.length > 0);
    assert.equal(record.evaluator.kind, MLE_BENCH_MEDAL_KIND);
    assert.match(record.evaluator.leaderboardSha256, SHA256_HEX);
    assert.equal(record.mleBench.classification.runnable, false);
    assert.ok(Array.isArray(record.turns) && record.turns.length === 1);
    assert.ok(!ids.has(record.id), "record ids are unique");
    ids.add(record.id);
  }
});

test("every runnable:false record cites the git-LFS + Kaggle-data block", () => {
  const records = buildMleBenchTasks();
  for (const record of records) {
    assert.match(record.runnableReason, /git-LFS/u);
    assert.match(record.runnableReason, /Kaggle download|mlebench prepare/u);
    // Compute is cited only when the competition is GPU-class; genuinely
    // CPU-friendly lite comps are blocked on data+leaderboard, not compute.
    if (record.mleBench.gpuRequired !== false) {
      assert.match(record.runnableReason, /compute|GPU-day/u);
    } else {
      assert.doesNotMatch(record.runnableReason, /GPU-day/u);
    }
  }
});

test("feasibility classification separates CPU-small lite comps from GPU tiers", () => {
  const records = buildMleBenchTasks();
  const byId = new Map(records.map((record) => [record.id, record]));

  // Lite tabular/text competitions are tiny + CPU-friendly (data still gated).
  const pizza = byId.get("mle-bench-random-acts-of-pizza");
  assert.equal(pizza.mleBench.computeClass, "cpu-small");
  assert.equal(pizza.mleBench.gpuRequired, false);
  assert.equal(pizza.mleBench.datasetSizeGb, 0.003);
  assert.equal(pizza.mleBench.datasetSizeText, "0.003GB");

  // Lite image competition -> GPU recommended from the README category.
  const melanoma = byId.get("mle-bench-siim-isic-melanoma-classification");
  assert.equal(melanoma.mleBench.computeClass, "gpu");
  assert.equal(melanoma.mleBench.gpuRequired, true);
  assert.equal(melanoma.mleBench.datasetSizeGb, 116.16);

  // High-complexity competition -> gpu-high, size large-unknown (not invented).
  const contrails = byId.get("mle-bench-google-research-identify-contrails-reduce-global-warming");
  assert.equal(contrails.mleBench.computeClass, "gpu-high");
  assert.equal(contrails.mleBench.datasetSizeGb, null);
  assert.equal(contrails.mleBench.gpuRequiredConfidence, "inferred-from-tier");
});

test("classifyMleBenchCompetition never fabricates unknown dataset sizes", () => {
  const known = classifyMleBenchCompetition({ tier: "low", datasetSizeGb: 0.5, gpuRecommended: false });
  assert.equal(known.datasetSizeText, "0.5GB");
  assert.equal(known.gpuRequired, false);
  const unknown = classifyMleBenchCompetition({ tier: "high", datasetSizeGb: null, gpuRecommended: null });
  assert.equal(unknown.datasetSizeText, "large-unknown");
  assert.equal(unknown.datasetSizeGb, null);
  assert.equal(unknown.gpuRequired, null);
});

test("records carry no answer material and survive the public projection", () => {
  const records = buildMleBenchTasks();
  const record = records.find((entry) => entry.id === "mle-bench-random-acts-of-pizza");
  const serialized = JSON.stringify(record);
  assert.ok(!/answers|prepared\/private|test\.csv/u.test(serialized), "no answer-file references in the record");

  // The evaluator binding projects to a public-safe oracle stub (no leak).
  const publicResult = sanitizePublicResult({ id: record.id, family: record.family, evaluator: record.evaluator });
  assertPublicArtifactSafe(publicResult, { kind: "result" });
});

test("material fingerprints are unique and independent of the classification metadata", () => {
  const records = buildMleBenchTasks();
  const fingerprints = new Set(records.map((record) => materialTaskFingerprint(record)));
  assert.equal(fingerprints.size, records.length, "every competition has a distinct material fingerprint");

  // The material identity depends only on runtime + prompt + evaluator, not on the
  // mleBench classification block — mirrors what select-batch's toSpec preserves,
  // so a stripped spec keeps the same fingerprint.
  const record = records[0];
  const specLike = {
    id: record.id,
    family: record.family,
    category: record.category,
    runtime: record.runtime,
    turns: record.turns,
    sourcePrompt: record.sourcePrompt,
    evaluator: record.evaluator,
  };
  assert.equal(materialTaskFingerprint(specLike), materialTaskFingerprint(record));
});

test("mleBenchTask fails closed on an invalid leaderboard oid", () => {
  const lock = loadMleBenchLock();
  assert.throws(
    () => mleBenchTask("bad-comp", { leaderboardSha256: "not-a-hash", grader: "auc-roc" }, lock),
    /leaderboard git-LFS oid/u,
  );
});

test("corpus summary tallies tiers and compute classes", () => {
  const records = buildMleBenchTasks();
  const summary = mleBenchCorpusSummary(records);
  assert.equal(summary.total, records.length);
  assert.equal(summary.runnable, 0);
  assert.ok(summary.byCompute["cpu-small"] >= 1);
  assert.ok(Object.values(summary.byTier).reduce((a, b) => a + b, 0) === records.length);
});
