// MLE-Bench (openai/mle-bench) corpus builder. One concern: turn the pinned
// competition inventory (source-locks/mle-bench.lock.json) into normalized task
// records — family "mle-bench", id "mle-bench-<competition>" — carrying the
// feasibility classification (dataset size + compute) and the deterministic
// medal-threshold evaluator binding.
//
// Feasibility-first + honest: MLE-Bench grading is deterministic (submission.csv
// scored vs held-out answers + Kaggle-progression medal thresholds), but every
// task is gated on real compute + data:
//   - the private answer set needs a Kaggle download + `mlebench prepare` (up to
//     ~3.3TB full / 158GB lite),
//   - the medal leaderboards ship as git-LFS pointers (not materialized),
//   - most competitions need a GPU-day.
// So every record is runnable:false with the precise unmet requirement. No task
// text ever carries answers; the evaluator binding is redaction-safe.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MLE_BENCH_DEFAULT_REQUIRED_MEDAL,
  MLE_BENCH_FAMILY,
  MLE_BENCH_MEDAL_KIND,
} from "./mle-bench-evaluator.mjs";

export const MLE_BENCH_RUNTIME = "mle-bench-kaggle-runtime/v1";
export const MLE_BENCH_CATEGORY = "coding";
// Real MLE-Bench gives agents a 24h wall clock per competition; recorded for
// provenance only — runnable:false records are never dispatched.
export const MLE_BENCH_NOMINAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const COMPETITION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/u;

const here = resolve(fileURLToPath(import.meta.url), "..");
const DEFAULT_LOCK_PATH = resolve(here, "source-locks", "mle-bench.lock.json");
// pty-harness -> tui-real-simulation -> programs -> docs -> omega checkout root.
const DEFAULT_CHECKOUT_ROOT = resolve(here, "..", "..", "..", "..", "research", "repos", "mle-bench");

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function loadMleBenchLock(lockPath = DEFAULT_LOCK_PATH) {
  const path = resolve(lockPath);
  if (!existsSync(path)) throw new Error(`MLE-Bench source lock not found: ${path}`);
  const lock = JSON.parse(readFileSync(path, "utf8"));
  if (lock?.family !== MLE_BENCH_FAMILY) throw new Error("MLE-Bench source lock has the wrong family");
  if (!isRecord(lock.inventory?.competitions)) throw new Error("MLE-Bench source lock has no competition inventory");
  return lock;
}

/**
 * Classify a competition's compute + data footprint from the pinned inventory.
 * Dataset sizes are known exactly only for the Lite (low-complexity) set from
 * the official README; medium/high complexity sizes are large-unknown and are
 * marked as such rather than invented.
 */
export function classifyMleBenchCompetition(entry) {
  const tier = cleanText(entry.tier) ?? "unknown";
  const datasetSizeGb = typeof entry.datasetSizeGb === "number" ? entry.datasetSizeGb : null;
  const gpuRecommended = entry.gpuRecommended;
  let computeClass;
  let gpuRequired;
  if (gpuRecommended === false) {
    computeClass = "cpu-small";
    gpuRequired = false;
  } else if (gpuRecommended === true) {
    computeClass = "gpu";
    gpuRequired = true;
  } else if (tier === "medium") {
    computeClass = "gpu-medium";
    gpuRequired = null; // inferred: medium-complexity MLE-Bench comps are typically GPU deep-learning
  } else if (tier === "high") {
    computeClass = "gpu-high";
    gpuRequired = null;
  } else {
    computeClass = "unclassified";
    gpuRequired = null;
  }
  const sizeText = datasetSizeGb === null ? "large-unknown" : `${datasetSizeGb}GB`;
  return {
    tier,
    datasetSizeGb,
    datasetSizeText: sizeText,
    kaggleCategory: cleanText(entry.kaggleCategory) ?? null,
    gpuRequired,
    gpuRequiredConfidence: gpuRecommended === undefined || gpuRecommended === null
      ? "inferred-from-tier"
      : "readme-category",
    computeClass,
  };
}

/**
 * The precise, ordered list of unmet requirements that make an MLE-Bench task
 * un-runnable here. All three structural blocks hold for every competition in
 * this checkout; the GPU block is added when compute is GPU-class.
 */
export function mleBenchUnmetRequirements(classification, entry, dataAvailability = {}) {
  const reasons = [];
  if (entry.leaderboardIsLfsPointer !== false) {
    reasons.push("medal leaderboard.csv is an unmaterialized git-LFS pointer (run `git lfs pull`, verify vs leaderboardSha256)");
  }
  reasons.push(`private answer set requires Kaggle download + \`mlebench prepare\` (${classification.datasetSizeText})`);
  if (dataAvailability.gradingDeps !== undefined) {
    reasons.push("official grader needs Python pandas/numpy/scikit-learn (not installed)");
  }
  if (classification.gpuRequired === true) {
    reasons.push(`needs a GPU-day (compute class ${classification.computeClass})`);
  } else if (classification.gpuRequired === null) {
    reasons.push(`needs substantial compute (${classification.computeClass}; GPU-day-class typical for ${classification.tier} complexity)`);
  }
  return reasons;
}

function competitionInstruction(competitionId, entry) {
  const grader = cleanText(entry.grader) ?? "the official competition metric";
  return [
    `You are an ML engineer entering the Kaggle competition "${competitionId}".`,
    "The competition data, a data dictionary, and the task description are provided in your workspace.",
    "Train a model on the training split and write your predictions for the test split to submission.csv in the exact format the competition requires (matching the provided sample submission's columns and ids).",
    `Your submission is scored by the official competition metric (${grader}) against a held-out answer set and ranked against the competition's medal leaderboard.`,
    "Aim for at least a bronze medal. Work autonomously; there is no operator to answer questions.",
  ].join(" ");
}

/**
 * Build one normalized record for a competition. Verifies the leaderboard git-LFS
 * oid shape and, when a checkout is provided, that the on-disk leaderboard
 * pointer still declares the pinned oid (grading material cannot silently drift).
 */
export function mleBenchTask(competitionId, entry, lock, options = {}) {
  if (!COMPETITION_PATTERN.test(competitionId)) {
    throw new Error(`invalid MLE-Bench competition id: ${competitionId}`);
  }
  const leaderboardSha256 = cleanText(entry.leaderboardSha256);
  if (leaderboardSha256 === undefined || !SHA256_HEX.test(leaderboardSha256)) {
    throw new Error(`MLE-Bench competition ${competitionId} has no valid leaderboard git-LFS oid`);
  }
  const checkoutRoot = cleanText(options.checkoutRoot);
  if (checkoutRoot !== undefined) {
    const leaderboardPath = resolve(checkoutRoot, "mlebench", "competitions", competitionId, "leaderboard.csv");
    if (existsSync(leaderboardPath)) {
      const head = readFileSync(leaderboardPath, "utf8");
      const oid = head.match(/oid sha256:([0-9a-f]{64})/u)?.[1];
      // Only re-verify the pointer's declared oid; a fully materialized CSV
      // (post `git lfs pull`) has no pointer line and is verified at grade time.
      if (oid !== undefined && oid !== leaderboardSha256) {
        throw new Error(`MLE-Bench leaderboard for ${competitionId} drifted from its pinned git-LFS oid`);
      }
    }
  }
  const classification = classifyMleBenchCompetition(entry);
  const reasons = mleBenchUnmetRequirements(classification, entry, lock.dataAvailability ?? {});
  const requiredMedal = cleanText(options.requiredMedal)
    ?? cleanText(lock.grading?.defaultRequiredMedal)
    ?? MLE_BENCH_DEFAULT_REQUIRED_MEDAL;
  const instruction = competitionInstruction(competitionId, entry);
  return {
    id: `mle-bench-${competitionId}`,
    family: MLE_BENCH_FAMILY,
    benchlmKey: "mleBench",
    category: MLE_BENCH_CATEGORY,
    longRunning: true,
    runtime: MLE_BENCH_RUNTIME,
    timeout: MLE_BENCH_NOMINAL_TIMEOUT_MS,
    // Structural feasibility: every task is blocked on compute + data.
    runnable: false,
    runnableReason: reasons.join("; "),
    turns: [instruction],
    sourcePrompt: instruction,
    // Material scoring identity: the medal evaluator bound to this competition's
    // pinned leaderboard. Threshold/answer material is never embedded here.
    evaluator: {
      kind: MLE_BENCH_MEDAL_KIND,
      competitionId,
      requiredMedal,
      leaderboardSha256,
      grader: cleanText(entry.grader) ?? null,
      competitionType: cleanText(entry.competitionType) ?? null,
      awardsMedals: entry.awardsMedals === true,
    },
    mleBench: {
      competitionId,
      dataset: "openai/mle-bench",
      commit: cleanText(lock.source?.commit) ?? null,
      tier: classification.tier,
      grader: cleanText(entry.grader) ?? null,
      competitionType: cleanText(entry.competitionType) ?? null,
      awardsMedals: entry.awardsMedals === true,
      datasetSizeGb: classification.datasetSizeGb,
      datasetSizeText: classification.datasetSizeText,
      kaggleCategory: classification.kaggleCategory,
      gpuRequired: classification.gpuRequired,
      gpuRequiredConfidence: classification.gpuRequiredConfidence,
      computeClass: classification.computeClass,
      leaderboard: {
        sha256: leaderboardSha256,
        bytes: typeof entry.leaderboardBytes === "number" ? entry.leaderboardBytes : null,
        lfsPointer: entry.leaderboardIsLfsPointer !== false,
      },
      configSha256: cleanText(entry.configSha256) ?? null,
      gradeSha256: cleanText(entry.gradeSha256) ?? null,
      classification: {
        runnable: false,
        reasons,
      },
    },
    source: {
      dataset: "openai/mle-bench",
      commit: cleanText(lock.source?.commit) ?? null,
      sourceTaskId: competitionId,
    },
  };
}

/**
 * Build the full MLE-Bench corpus from the pinned lock: one record per
 * competition, id-sorted for determinism. `lock` may be a parsed lock object or
 * omitted to load the default source lock.
 */
export function buildMleBenchTasks(lock = loadMleBenchLock(), options = {}) {
  const resolvedLock = isRecord(lock) ? lock : loadMleBenchLock(lock);
  const competitions = resolvedLock.inventory.competitions;
  const ids = Object.keys(competitions).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const records = ids.map((competitionId) => mleBenchTask(competitionId, competitions[competitionId], resolvedLock, options));
  const seen = new Set();
  for (const record of records) {
    if (seen.has(record.id)) throw new Error(`duplicate MLE-Bench record id: ${record.id}`);
    seen.add(record.id);
  }
  return records;
}

export function mleBenchCorpusSummary(records) {
  const byTier = {};
  const byCompute = {};
  for (const record of records) {
    const tier = record.mleBench?.tier ?? "unknown";
    const compute = record.mleBench?.computeClass ?? "unknown";
    byTier[tier] = (byTier[tier] ?? 0) + 1;
    byCompute[compute] = (byCompute[compute] ?? 0) + 1;
  }
  return {
    total: records.length,
    runnable: records.filter((record) => record.runnable === true).length,
    byTier,
    byCompute,
  };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const lockPath = process.argv[2] ?? DEFAULT_LOCK_PATH;
  const records = buildMleBenchTasks(loadMleBenchLock(lockPath), {
    checkoutRoot: existsSync(DEFAULT_CHECKOUT_ROOT) ? DEFAULT_CHECKOUT_ROOT : undefined,
  });
  console.log(JSON.stringify({ summary: mleBenchCorpusSummary(records), sample: records[0] }, null, 2));
}
