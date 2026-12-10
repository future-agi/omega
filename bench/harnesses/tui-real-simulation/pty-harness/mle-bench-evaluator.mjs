// MLE-Bench (openai/mle-bench) deterministic medal grading. One concern: turn a
// submission score + the competition's private-leaderboard snapshot into the
// official Kaggle-progression medal verdict, exactly mirroring the reference
// implementation in mlebench/grade_helpers.py (Grader.is_lower_better,
// get_thresholds, rank_score) at the locked revision. The submission -> score
// half (per-competition metric over the held-out answer set) stays with the
// OFFICIAL Python grader, invoked operator-side via runOfficialMleBenchGrader;
// this module never re-implements competition metrics and never reads answers.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const MLE_BENCH_FAMILY = "mle-bench";
export const MLE_BENCH_MEDAL_KIND = "mle-bench-medal/v1";
export const MLE_BENCH_MEDALS = ["gold", "silver", "bronze"];
export const MLE_BENCH_DEFAULT_REQUIRED_MEDAL = "bronze";
export const MLE_BENCH_LEADERBOARD_CACHE_ENV = "TUI_SIM_MLE_BENCH_LEADERBOARDS";

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isMleBenchTask(task) {
  return String(task?.family ?? "") === MLE_BENCH_FAMILY && isRecord(task?.mleBench);
}

/** Minimal RFC-4180-ish CSV row split (leaderboards have no embedded newlines). */
function splitCsvRow(line) {
  const cells = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === "\"" && line[i + 1] === "\"") { cell += "\""; i += 1; }
      else if (ch === "\"") quoted = false;
      else cell += ch;
    } else if (ch === "\"") quoted = true;
    else if (ch === ",") { cells.push(cell); cell = ""; }
    else cell += ch;
  }
  cells.push(cell);
  return cells;
}

/**
 * Extract the `score` column from a leaderboard CSV in file order (the file is
 * the private leaderboard sorted by rank; position 1 is row 1). Non-numeric or
 * empty scores become NaN, matching pandas' read_csv float coercion.
 */
export function parseMleBenchLeaderboardScores(csvText) {
  const lines = String(csvText).split(/\r?\n/u).filter((line) => line.length > 0);
  if (lines.length < 2) throw new Error("MLE-bench leaderboard CSV must have a header and at least one row");
  const header = splitCsvRow(lines[0]).map((cell) => cell.trim());
  const scoreIndex = header.indexOf("score");
  if (scoreIndex === -1) throw new Error("Leaderboard must have a `score` column.");
  return lines.slice(1).map((line) => {
    const raw = splitCsvRow(line)[scoreIndex];
    const text = cleanText(raw);
    return text === undefined ? Number.NaN : Number(text);
  });
}

/** Port of Grader.is_lower_better: top-of-leaderboard vs bottom comparison. */
export function mleBenchLowerIsBetter(scores) {
  if (!Array.isArray(scores) || scores.length === 0) {
    throw new Error("Number of teams in leaderboard must be greater than 0.");
  }
  return scores[0] < scores[scores.length - 1];
}

function scoreAtPosition(scores, position) {
  if (position < 1 || position - 1 >= scores.length) {
    throw new Error("Position out of bounds in the leaderboard.");
  }
  return scores[position - 1];
}

function medianIgnoringNaN(scores) {
  const values = scores.filter((score) => !Number.isNaN(score)).sort((a, b) => a - b);
  if (values.length === 0) return Number.NaN;
  const mid = Math.trunc(values.length / 2);
  return values.length % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

/**
 * Port of get_thresholds in mlebench/grade_helpers.py (kaggle.com/progression
 * brackets). Positions are 1-indexed into the rank-ordered leaderboard and
 * Python's int() truncation maps to Math.trunc; both languages do the bracket
 * arithmetic in IEEE-754 doubles, so the computed positions agree exactly.
 */
export function mleBenchThresholds(scores) {
  if (!Array.isArray(scores)) throw new Error("Leaderboard scores must be an array");
  const numTeams = scores.length;
  let gold;
  let silver;
  let bronze;
  if (numTeams >= 1 && numTeams < 100) {
    gold = scoreAtPosition(scores, Math.max(1, Math.trunc(numTeams * 0.1)));
    silver = scoreAtPosition(scores, Math.max(1, Math.trunc(numTeams * 0.2)));
    bronze = scoreAtPosition(scores, Math.max(1, Math.trunc(numTeams * 0.4)));
  } else if (numTeams >= 100 && numTeams < 250) {
    gold = scoreAtPosition(scores, 10);
    silver = scoreAtPosition(scores, Math.max(1, Math.trunc(numTeams * 0.2)));
    bronze = scoreAtPosition(scores, Math.max(1, Math.trunc(numTeams * 0.4)));
  } else if (numTeams >= 250 && numTeams < 1000) {
    gold = scoreAtPosition(scores, 10 + Math.trunc(numTeams * 0.002));
    silver = scoreAtPosition(scores, 50);
    bronze = scoreAtPosition(scores, 100);
  } else if (numTeams >= 1000) {
    gold = scoreAtPosition(scores, 10 + Math.trunc(numTeams * 0.002));
    silver = scoreAtPosition(scores, Math.max(1, Math.trunc(numTeams * 0.05)));
    bronze = scoreAtPosition(scores, Math.max(1, Math.trunc(numTeams * 0.1)));
  } else {
    throw new Error("Number of teams in leaderboard must be greater than 0.");
  }
  return { gold, silver, bronze, median: medianIgnoringNaN(scores) };
}

/**
 * Port of Grader.rank_score. `score` may be null (invalid submission), which
 * yields no medals, exactly like the reference. NaN thresholds compare false
 * in both languages, so degenerate leaderboards behave identically.
 */
export function rankMleBenchScore(score, scores) {
  const lowerIsBetter = mleBenchLowerIsBetter(scores);
  const thresholds = mleBenchThresholds(scores);
  const base = {
    goldMedal: false,
    silverMedal: false,
    bronzeMedal: false,
    aboveMedian: false,
    goldThreshold: thresholds.gold,
    silverThreshold: thresholds.silver,
    bronzeThreshold: thresholds.bronze,
    medianThreshold: thresholds.median,
    lowerIsBetter,
  };
  if (score === null || score === undefined) return base;
  if (typeof score !== "number" || Number.isNaN(score)) {
    throw new Error(`Expected score to be a number, got ${String(score)}`);
  }
  const goldMedal = lowerIsBetter ? score <= thresholds.gold : score >= thresholds.gold;
  const silverMedal = !goldMedal
    && (lowerIsBetter ? score <= thresholds.silver : score >= thresholds.silver);
  const bronzeMedal = !goldMedal && !silverMedal
    && (lowerIsBetter ? score <= thresholds.bronze : score >= thresholds.bronze);
  const aboveMedian = lowerIsBetter ? score < thresholds.median : score > thresholds.median;
  return { ...base, goldMedal, silverMedal, bronzeMedal, aboveMedian };
}

export function mleBenchMedalFromRank(rank) {
  if (rank.goldMedal === true) return "gold";
  if (rank.silverMedal === true) return "silver";
  if (rank.bronzeMedal === true) return "bronze";
  return "none";
}

export function mleBenchRequiredMedalMet(rank, requiredMedal = MLE_BENCH_DEFAULT_REQUIRED_MEDAL) {
  const anyMedal = rank.goldMedal === true || rank.silverMedal === true || rank.bronzeMedal === true;
  switch (requiredMedal) {
    case "gold": return rank.goldMedal === true;
    case "silver": return rank.goldMedal === true || rank.silverMedal === true;
    case "bronze": return anyMedal;
    case "median": return anyMedal || rank.aboveMedian === true;
    default: throw new Error(`unknown MLE-bench required medal: ${String(requiredMedal)}`);
  }
}

/** Validate the JSON dict shape of the official CompetitionReport.to_dict(). */
export function parseOfficialMleBenchReport(report, expectedCompetitionId) {
  if (!isRecord(report)) throw new Error("official MLE-bench report must be a JSON object");
  const competitionId = cleanText(report.competition_id);
  if (competitionId === undefined) throw new Error("official MLE-bench report is missing competition_id");
  if (expectedCompetitionId !== undefined && competitionId !== expectedCompetitionId) {
    throw new Error(`official MLE-bench report is for ${competitionId}, expected ${expectedCompetitionId}`);
  }
  for (const key of ["gold_threshold", "silver_threshold", "bronze_threshold", "median_threshold"]) {
    if (typeof report[key] !== "number") throw new Error(`official MLE-bench report is missing numeric ${key}`);
  }
  for (const key of ["gold_medal", "silver_medal", "bronze_medal", "above_median", "valid_submission", "is_lower_better"]) {
    if (typeof report[key] !== "boolean") throw new Error(`official MLE-bench report is missing boolean ${key}`);
  }
  if (report.score !== null && typeof report.score !== "number") {
    throw new Error("official MLE-bench report score must be a number or null");
  }
  return {
    competitionId,
    score: report.score,
    validSubmission: report.valid_submission,
    goldMedal: report.gold_medal,
    silverMedal: report.silver_medal,
    bronzeMedal: report.bronze_medal,
    aboveMedian: report.above_median,
    goldThreshold: report.gold_threshold,
    silverThreshold: report.silver_threshold,
    bronzeThreshold: report.bronze_threshold,
    medianThreshold: report.median_threshold,
    lowerIsBetter: report.is_lower_better,
  };
}

export function defaultMleBenchLeaderboardCacheDir(env = process.env) {
  return resolve(
    cleanText(env[MLE_BENCH_LEADERBOARD_CACHE_ENV])
      ?? resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation", "mle-bench-leaderboards"),
  );
}

const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";

/**
 * Resolve the competition's private-leaderboard CSV. The repo checkout stores
 * it as a git-lfs pointer whose oid is the sha256 of the real CSV, so a
 * materialized copy (in-repo after `git lfs pull`, or in the local cache) is
 * accepted only when its content hash equals the pinned oid — grading material
 * can never silently drift.
 */
export function resolveMleBenchLeaderboardCsv(task, options = {}) {
  const meta = task?.mleBench ?? {};
  const competitionId = cleanText(meta.competitionId);
  if (competitionId === undefined) throw new Error("MLE-bench task record is missing mleBench.competitionId");
  const expectedSha = cleanText(meta.leaderboard?.sha256 ?? task?.evaluator?.leaderboardSha256);
  const candidates = [];
  if (cleanText(options.leaderboardPath) !== undefined) candidates.push(resolve(options.leaderboardPath));
  if (cleanText(options.repoRoot) !== undefined) {
    candidates.push(resolve(options.repoRoot, "mlebench", "competitions", competitionId, "leaderboard.csv"));
  }
  candidates.push(resolve(defaultMleBenchLeaderboardCacheDir(options.env ?? process.env), `${competitionId}.csv`));
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    if (bytes.toString("utf8", 0, LFS_POINTER_PREFIX.length) === LFS_POINTER_PREFIX) continue; // un-materialized pointer
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (expectedSha !== undefined && sha256 !== expectedSha) {
      throw new Error(`MLE-bench leaderboard for ${competitionId} at ${path} does not match its pinned sha256 (git-lfs oid)`);
    }
    return { path, sha256, csvText: bytes.toString("utf8") };
  }
  throw new Error(
    `MLE-bench leaderboard for ${competitionId} is not materialized locally; fetch the pinned CSV `
    + `(sha256 ${expectedSha ?? "<see source lock>"}) into ${candidates.at(-1)} — see INTEGRATION-mle-bench.md`,
  );
}

/**
 * Invoke the OFFICIAL Python grader (mlebench.grade.grade_csv) for the
 * submission -> score half. Operator-side only: needs a python env with the
 * mle-bench package installed and the competition prepared via
 * `mlebench prepare -c <id>` (Kaggle credentials + accepted rules).
 */
export function runOfficialMleBenchGrader({ competitionId, submissionPath, dataDir, pythonBin, timeoutMs, spawn } = {}) {
  const id = cleanText(competitionId);
  const submission = cleanText(submissionPath);
  const data = cleanText(dataDir);
  if (id === undefined || submission === undefined || data === undefined) {
    throw new Error("runOfficialMleBenchGrader requires competitionId, submissionPath and dataDir");
  }
  const code = [
    "import json, sys",
    "from pathlib import Path",
    "from mlebench.registry import registry",
    "from mlebench.grade import grade_csv",
    "r = registry.set_data_dir(Path(sys.argv[2]))",
    "report = grade_csv(Path(sys.argv[1]), r.get_competition(sys.argv[3]))",
    "print(json.dumps(report.to_dict()))",
  ].join("\n");
  const run = (spawn ?? spawnSync)(pythonBin ?? "python3", ["-c", code, submission, data, id], {
    encoding: "utf8",
    timeout: timeoutMs ?? 10 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error !== undefined || run.status !== 0) {
    const detail = run.error?.message ?? cleanText(run.stderr) ?? `exit ${run.status}`;
    throw new Error(`official MLE-bench grader failed: ${String(detail).slice(-2000)}`);
  }
  const lastLine = String(run.stdout).trim().split(/\r?\n/u).at(-1);
  return JSON.parse(lastLine);
}

function failedEvaluation(error, extra = {}) {
  return {
    kind: MLE_BENCH_MEDAL_KIND,
    required: true,
    pass: false,
    error,
    evidence: { referenceValuesRedacted: true, ...extra },
  };
}

/**
 * Deterministic medal evaluation for one MLE-bench task. Grading inputs, in
 * order of preference:
 *   1. options.report / options.reportPath — a CompetitionReport JSON produced
 *      by the OFFICIAL Python grader (mode "official-report").
 *   2. options.submissionPath + options.dataDir — invoke the official grader
 *      now (mode "official-cli"), then rank via the official report.
 *   3. options.score + a pinned leaderboard — rank a pre-computed metric score
 *      with the ported threshold logic (mode "ported-threshold"; used by tests
 *      and cross-checks, since the score half always comes from the official
 *      metric code).
 * Answers are never read here; evidence carries thresholds and the medal
 * verdict only, flagged referenceValuesRedacted for public projection.
 */
export function evaluateMleBenchSubmission(task, options = {}) {
  if (!isMleBenchTask(task)) return undefined;
  const competitionId = cleanText(task.mleBench.competitionId);
  const requiredMedal = cleanText(options.requiredMedal)
    ?? cleanText(task.evaluator?.requiredMedal)
    ?? MLE_BENCH_DEFAULT_REQUIRED_MEDAL;
  try {
    let mode;
    let rank;
    let score;
    let validSubmission;
    let numTeams = null;
    if (options.report !== undefined || cleanText(options.reportPath) !== undefined) {
      mode = "official-report";
      const raw = options.report ?? JSON.parse(readFileSync(resolve(options.reportPath), "utf8"));
      rank = parseOfficialMleBenchReport(raw, competitionId);
      score = rank.score;
      validSubmission = rank.validSubmission;
    } else if (cleanText(options.submissionPath) !== undefined && cleanText(options.dataDir) !== undefined) {
      mode = "official-cli";
      const raw = runOfficialMleBenchGrader({ competitionId, ...options });
      rank = parseOfficialMleBenchReport(raw, competitionId);
      score = rank.score;
      validSubmission = rank.validSubmission;
    } else if (typeof options.score === "number" || options.score === null) {
      mode = "ported-threshold";
      const scores = options.leaderboardScores
        ?? parseMleBenchLeaderboardScores(
          options.leaderboardCsv ?? resolveMleBenchLeaderboardCsv(task, options).csvText,
        );
      numTeams = scores.length;
      score = options.score;
      validSubmission = score !== null;
      rank = rankMleBenchScore(score, scores);
    } else {
      return failedEvaluation(
        "MLE-bench grading inputs missing: provide an official report, a submissionPath + prepared dataDir, or a metric score + pinned leaderboard",
        { competitionId, requiredMedal },
      );
    }
    const medal = mleBenchMedalFromRank(rank);
    const anyMedal = medal !== "none";
    return {
      kind: MLE_BENCH_MEDAL_KIND,
      required: true,
      pass: mleBenchRequiredMedalMet(rank, requiredMedal),
      evidence: {
        referenceValuesRedacted: true,
        competitionId,
        mode,
        requiredMedal,
        score: score ?? null,
        validSubmission,
        medal,
        anyMedal,
        aboveMedian: rank.aboveMedian,
        lowerIsBetter: rank.lowerIsBetter,
        thresholds: {
          gold: rank.goldThreshold,
          silver: rank.silverThreshold,
          bronze: rank.bronzeThreshold,
          median: rank.medianThreshold,
        },
        ...(numTeams !== null ? { numTeams } : {}),
      },
      source: `openai/mle-bench official medal-threshold grading for ${competitionId}`,
    };
  } catch (error) {
    return failedEvaluation(error instanceof Error ? error.message : String(error), { competitionId, requiredMedal });
  }
}

/** Public projection of an evaluation: drop nothing secret (already redacted), keep verdict. */
export function publicMleBenchGradingReceipt(evaluation) {
  if (evaluation === null || evaluation === undefined) return undefined;
  return {
    kind: "omega-tui-sim-mle-bench-grading-attestation/v1",
    oracleKind: evaluation.kind,
    pass: evaluation.pass === true,
    medal: evaluation.evidence?.medal ?? null,
    requiredMedal: evaluation.evidence?.requiredMedal ?? null,
    mode: evaluation.evidence?.mode ?? null,
    competitionId: evaluation.evidence?.competitionId ?? null,
    referenceValuesRedacted: true,
  };
}
