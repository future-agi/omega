import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  evaluateMleBenchSubmission,
  isMleBenchTask,
  MLE_BENCH_MEDAL_KIND,
  mleBenchLowerIsBetter,
  mleBenchThresholds,
  parseMleBenchLeaderboardScores,
  parseOfficialMleBenchReport,
  rankMleBenchScore,
  resolveMleBenchLeaderboardCsv,
} from "./mle-bench-evaluator.mjs";
import { sha256Hex } from "./corpus-task-fingerprint.mjs";
import { assertPublicArtifactSafe, sanitizePublicEvaluator, sanitizePublicResult } from "./public-result.mjs";

// A monotonic descending leaderboard: score[i] = 1000 - i, higher-is-better.
function descending(n) {
  return Array.from({ length: n }, (_, i) => 1000 - i);
}
// A monotonic ascending leaderboard: score[i] = i, lower-is-better.
function ascending(n) {
  return Array.from({ length: n }, (_, i) => i);
}

function syntheticTask(competitionId = "synthetic-comp") {
  return {
    id: `mle-bench-${competitionId}`,
    family: "mle-bench",
    mleBench: { competitionId },
    evaluator: { kind: MLE_BENCH_MEDAL_KIND, competitionId, requiredMedal: "bronze" },
  };
}

test("isMleBenchTask matches only mle-bench records with metadata", () => {
  assert.equal(isMleBenchTask(syntheticTask()), true);
  assert.equal(isMleBenchTask({ family: "mle-bench" }), false);
  assert.equal(isMleBenchTask({ family: "webarena", mleBench: {} }), false);
});

test("mleBenchLowerIsBetter reads top-vs-bottom of the ordered leaderboard", () => {
  assert.equal(mleBenchLowerIsBetter(descending(10)), false);
  assert.equal(mleBenchLowerIsBetter(ascending(10)), true);
  assert.throws(() => mleBenchLowerIsBetter([]), /greater than 0/u);
});

test("thresholds match the kaggle-progression brackets by team count", () => {
  // <100 teams: gold=pos(max(1,int(n*.1))), silver=pos(int(n*.2)), bronze=pos(int(n*.4)).
  // n=10 descending -> positions 1,2,4 -> scores 1000,999,997.
  const small = mleBenchThresholds(descending(10));
  assert.equal(small.gold, 1000);
  assert.equal(small.silver, 999);
  assert.equal(small.bronze, 997);
  assert.equal(small.median, (995 + 996) / 2); // average of the two middle rows

  // [100,250): gold=pos(10); silver=pos(int(n*.2)); bronze=pos(int(n*.4)).
  const mid = mleBenchThresholds(descending(120)); // positions 10,24,48
  assert.equal(mid.gold, 1000 - 9);
  assert.equal(mid.silver, 1000 - 23);
  assert.equal(mid.bronze, 1000 - 47);

  // [250,1000): gold=pos(10+int(n*.002)); silver=pos(50); bronze=pos(100).
  const large = mleBenchThresholds(descending(300)); // 10+int(0.6)=10, 50, 100
  assert.equal(large.gold, 1000 - 9);
  assert.equal(large.silver, 1000 - 49);
  assert.equal(large.bronze, 1000 - 99);

  // >=1000: gold=pos(10+int(n*.002)); silver=pos(int(n*.05)); bronze=pos(int(n*.1)).
  const huge = mleBenchThresholds(descending(1000)); // 12, 50, 100
  assert.equal(huge.gold, 1000 - 11);
  assert.equal(huge.silver, 1000 - 49);
  assert.equal(huge.bronze, 1000 - 99);
});

test("rankMleBenchScore assigns exactly one medal tier (higher-is-better)", () => {
  const board = [0.99, 0.95, 0.90, 0.85, 0.80, 0.75, 0.70, 0.65, 0.60, 0.55];
  // gold=0.99 (pos1), silver=0.95 (pos2), bronze=0.85 (pos4), median=(0.80+0.75)/2=0.775.
  assert.deepEqual(
    [rankMleBenchScore(0.99, board).goldMedal, rankMleBenchScore(0.99, board).silverMedal],
    [true, false],
  );
  const silver = rankMleBenchScore(0.96, board);
  assert.deepEqual([silver.goldMedal, silver.silverMedal, silver.bronzeMedal], [false, true, false]);
  const bronze = rankMleBenchScore(0.86, board);
  assert.deepEqual([bronze.goldMedal, bronze.silverMedal, bronze.bronzeMedal], [false, false, true]);
  const none = rankMleBenchScore(0.84, board);
  assert.deepEqual([none.goldMedal, none.silverMedal, none.bronzeMedal, none.aboveMedian], [false, false, false, true]);
  const belowMedian = rankMleBenchScore(0.50, board);
  assert.deepEqual([belowMedian.bronzeMedal, belowMedian.aboveMedian], [false, false]);
});

test("rankMleBenchScore respects lower-is-better direction", () => {
  const board = [0.10, 0.15, 0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50, 0.55];
  assert.equal(rankMleBenchScore(0.09, board).goldMedal, true);
  assert.equal(rankMleBenchScore(0.12, board).silverMedal, true);
  assert.equal(rankMleBenchScore(0.22, board).bronzeMedal, true);
  const none = rankMleBenchScore(0.30, board);
  assert.deepEqual([none.bronzeMedal, none.aboveMedian], [false, true]); // 0.30 < median 0.325
});

test("null score yields no medal but still reports thresholds", () => {
  const rank = rankMleBenchScore(null, descending(10));
  assert.deepEqual(
    [rank.goldMedal, rank.silverMedal, rank.bronzeMedal, rank.aboveMedian],
    [false, false, false, false],
  );
  assert.equal(rank.goldThreshold, 1000);
});

test("evaluateMleBenchSubmission grades a synthetic submission vs synthetic thresholds", () => {
  const task = syntheticTask();
  const board = [0.99, 0.95, 0.90, 0.85, 0.80, 0.75, 0.70, 0.65, 0.60, 0.55];

  const pass = evaluateMleBenchSubmission(task, { score: 0.96, leaderboardScores: board });
  assert.equal(pass.kind, MLE_BENCH_MEDAL_KIND);
  assert.equal(pass.required, true);
  assert.equal(pass.pass, true); // bronze bar, silver achieved
  assert.equal(pass.evidence.medal, "silver");
  assert.equal(pass.evidence.referenceValuesRedacted, true);

  const fail = evaluateMleBenchSubmission(task, { score: 0.50, leaderboardScores: board });
  assert.equal(fail.pass, false);
  assert.equal(fail.evidence.medal, "none");

  const invalid = evaluateMleBenchSubmission(task, { score: null, leaderboardScores: board });
  assert.equal(invalid.pass, false);
  assert.equal(invalid.evidence.validSubmission, false);
});

test("requiredMedal gates the pass verdict independently of the achieved medal", () => {
  const task = syntheticTask();
  const board = [0.99, 0.95, 0.90, 0.85, 0.80, 0.75, 0.70, 0.65, 0.60, 0.55];
  // score 0.86 -> bronze medal.
  assert.equal(evaluateMleBenchSubmission(task, { score: 0.86, leaderboardScores: board, requiredMedal: "bronze" }).pass, true);
  assert.equal(evaluateMleBenchSubmission(task, { score: 0.86, leaderboardScores: board, requiredMedal: "silver" }).pass, false);
  assert.equal(evaluateMleBenchSubmission(task, { score: 0.86, leaderboardScores: board, requiredMedal: "gold" }).pass, false);
  // score 0.84 -> no medal but above median -> only "median" bar passes.
  assert.equal(evaluateMleBenchSubmission(task, { score: 0.84, leaderboardScores: board, requiredMedal: "median" }).pass, true);
  assert.equal(evaluateMleBenchSubmission(task, { score: 0.84, leaderboardScores: board, requiredMedal: "bronze" }).pass, false);
});

test("leaderboard CSV parsing keeps file order and requires a score column", () => {
  const csv = "team,score\na,0.9\nb,0.8\nc,0.7\n";
  assert.deepEqual(parseMleBenchLeaderboardScores(csv), [0.9, 0.8, 0.7]);
  assert.throws(() => parseMleBenchLeaderboardScores("team,value\na,1\n"), /score/u);
});

test("official CompetitionReport parsing validates shape and competition id", () => {
  const report = {
    competition_id: "synthetic-comp", score: 0.9,
    gold_threshold: 0.99, silver_threshold: 0.95, bronze_threshold: 0.85, median_threshold: 0.775,
    gold_medal: false, silver_medal: false, bronze_medal: true, above_median: true,
    valid_submission: true, is_lower_better: false,
  };
  const parsed = parseOfficialMleBenchReport(report, "synthetic-comp");
  assert.equal(parsed.bronzeMedal, true);
  assert.throws(() => parseOfficialMleBenchReport(report, "other-comp"), /expected other-comp/u);

  const task = syntheticTask();
  const viaReport = evaluateMleBenchSubmission(task, { report });
  assert.equal(viaReport.evidence.mode, "official-report");
  assert.equal(viaReport.pass, true); // bronze medal clears bronze bar
});

test("leaderboard resolution fails closed on an un-materialized git-LFS pointer", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mleb-lfs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const realCsv = "team,score\na,0.9\nb,0.8\n";
  const realSha = sha256Hex(Buffer.from(realCsv));
  const task = {
    family: "mle-bench",
    mleBench: { competitionId: "synthetic-comp", leaderboard: { sha256: realSha } },
  };

  const pointer = join(root, "pointer.csv");
  writeFileSync(pointer, "version https://git-lfs.github.com/spec/v1\noid sha256:" + realSha + "\nsize 34\n");
  assert.throws(() => resolveMleBenchLeaderboardCsv(task, { leaderboardPath: pointer }), /not materialized|pointer/u);

  const materialized = join(root, "real.csv");
  writeFileSync(materialized, realCsv);
  const resolved = resolveMleBenchLeaderboardCsv(task, { leaderboardPath: materialized });
  assert.equal(resolved.sha256, realSha);

  const drifted = { family: "mle-bench", mleBench: { competitionId: "synthetic-comp", leaderboard: { sha256: "f".repeat(64) } } };
  assert.throws(() => resolveMleBenchLeaderboardCsv(drifted, { leaderboardPath: materialized }), /pinned sha256/u);
});

test("evaluation survives the public projection with thresholds redacted", () => {
  const task = syntheticTask();
  const board = [0.99, 0.95, 0.90, 0.85, 0.80, 0.75, 0.70, 0.65, 0.60, 0.55];
  const oracle = evaluateMleBenchSubmission(task, { score: 0.96, leaderboardScores: board });

  const publicOracle = sanitizePublicEvaluator(oracle);
  assertPublicArtifactSafe(publicOracle, { kind: "oracle" });
  assert.equal(publicOracle.kind, MLE_BENCH_MEDAL_KIND);
  assert.equal(publicOracle.pass, true);

  const publicResult = sanitizePublicResult({ id: task.id, family: task.family, oracle });
  assertPublicArtifactSafe(publicResult, { kind: "result" });
  const serialized = JSON.stringify(publicResult);
  // The concrete leaderboard threshold numbers must never reach a public artifact
  // (the public projection's evidence allowlist drops the thresholds object).
  assert.ok(!serialized.includes("0.85"));
  assert.ok(!serialized.includes("0.775"));
  assert.equal(JSON.stringify(publicResult).includes("\"thresholds\""), false);
});
