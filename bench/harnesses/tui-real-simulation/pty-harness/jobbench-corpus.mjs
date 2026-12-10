// JobBench corpus builder — DOCUMENTED STUB (judge-only as of 2026-07-12).
//
// FEASIBILITY VERDICT (web-verified 2026-07-12):
//   - Dataset: https://huggingface.co/datasets/JobBench/job-bench (MIT, ungated) at revision
//     934d4c93542c24926d0957ed6feecd6bbd922c41 IS fully public: two splits (main=65 tasks,
//     easy=63 tasks) across 35 white-collar occupations. Each row carries a model-visible
//     `prompt`/`task_card`, a `reference_files` manifest, and a `rubric_json` scoring rubric.
//   - Harness: https://github.com/Job-Bench/job-bench-eval (Apache-2.0, commit
//     007b80648929131bd6aa8d01321360217f0f379e) IS public — but its ONLY scorer is
//     `eval/judge.py`, an LLM-as-a-judge (default Grok grok-4-1-fast). It converts every
//     deliverable to text and sends one chat completion per rubric; the per-rubric pass/fail
//     and score are the JUDGE's verdicts (build_scorecard/build_reward only aggregate them).
//   - There is NO deterministic/programmatic checker anywhere in the official evaluator
//     (no exact-match, no unit test, no state assertion). The 4,631 binary criteria are
//     anchored to deterministic numbers, but they are still adjudicated by the LLM judge,
//     not by code. Per the corpus selection filter (deterministic-local grading, no LLM
//     judge), JobBench therefore has NO qualifying deterministic portion.
//
// Consequently every record this builder emits is `runnable: false` with the precise unmet
// requirement. Records are still GROUNDED, not fabricated: each maps 1:1 onto a real
// task_id/occupation/task_num in the pinned dataset and carries sha256 fingerprints over the
// public prompt + task_card and over the operator-side rubric. The rubric text (which embeds
// reference answers) is NEVER placed in turns, sourcePrompt, the oracle block, or any public
// projection — only its sha256 is stored. The placeholder turn text carries no task content.
//
// Mirrors zclawbench-corpus.mjs / swe-bench-verified-corpus.mjs: pinned HF revision,
// sha256-verified parquet, cached datasets-server rows pages, deterministic offline rebuild.
//
// Usage:
//   node jobbench-corpus.mjs [--lock <lock.json>] [--cache-dir <dir>] [--offline]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const JOBBENCH_FAMILY = "jobbench";
export const JOBBENCH_LOCK_KEY = "jobbench";
export const JOBBENCH_MAIN_TASKS = 65;
export const JOBBENCH_EASY_TASKS = 63;
export const JOBBENCH_TASKS = JOBBENCH_MAIN_TASKS + JOBBENCH_EASY_TASKS;
export const JOBBENCH_ORACLE_KIND = "jobbench-official-llm-judge/v1";
// Parity with select-batch timeoutFor(longRunning); irrelevant until (if ever) runnable.
export const JOBBENCH_TIMEOUT_MS = 230_000;
// The single source of truth for why these records cannot run. select-batch's gradeability
// predicate and batch-drive's guard both key off `runnable`, but this string is what a human
// reads in the record and in refusal errors.
export const JOBBENCH_UNRUNNABLE_REASON =
  "judge-only as of 07-12: JobBench dataset (HF JobBench/job-bench, MIT) and harness " +
  "(Job-Bench/job-bench-eval, Apache-2.0) are public, but official grading is LLM-as-a-judge " +
  "only (eval/judge.py sends each rubric to an LLM — default Grok grok-4-1-fast — and the " +
  "reward is the judge's normalized rubric score); there is no deterministic/programmatic " +
  "checker, so no task can be graded without an LLM judge";

const here = dirname(fileURLToPath(import.meta.url));

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function requiredRecord(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function verifySha256(bytes, expected, label) {
  const actual = sha256(bytes);
  if (actual !== expected) {
    throw new Error(`${label} sha256 mismatch: expected ${expected}, got ${actual}`);
  }
}

export function defaultJobbenchLockPath() {
  return resolve(here, "source-locks", "jobbench.lock.json");
}

export function defaultJobbenchCacheDir(env = process.env) {
  return resolve(
    env.TUI_SIM_CORPUS_CACHE ??
    resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
}

// Family-distinct cache stems so this family can never shadow another dataset in the shared
// cache directory (mirrors zclawbenchCacheFileName).
export function jobbenchCacheFileName(source, split, offset) {
  return `jobbench-${source.revision}-${split}-${offset}.json`;
}

export function jobbenchParquetCacheFileName(source, split) {
  return `jobbench-${source.revision}-${split}.parquet`;
}

/** Official occupation label -> corpus category slug (kebab-case). */
export function jobbenchCategorySlug(occupation) {
  const label = requiredString(occupation, "JobBench occupation");
  return label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
}

export function validateJobbenchLock(lock) {
  requiredRecord(lock, "JobBench source lock");
  if (lock.schemaVersion !== 1) {
    throw new Error(`unsupported JobBench lock schemaVersion ${String(lock.schemaVersion)}`);
  }
  const source = requiredRecord(lock.source, "JobBench lock source");
  if (source.family !== JOBBENCH_FAMILY) {
    throw new Error(`JobBench lock family must be ${JOBBENCH_FAMILY}`);
  }
  requiredString(source.dataset, "JobBench dataset");
  requiredString(source.revision, "JobBench revision");
  requiredString(source.config, "JobBench config");
  requiredString(source.rowsApi, "JobBench rows API");
  if (!Number.isInteger(source.pageSize) || source.pageSize < 1) {
    throw new Error("JobBench pageSize must be positive");
  }
  const expected = { main: JOBBENCH_MAIN_TASKS, easy: JOBBENCH_EASY_TASKS };
  for (const split of ["main", "easy"]) {
    const splitLock = requiredRecord(source.splits?.[split], `JobBench ${split} split lock`);
    if (splitLock.rows !== expected[split]) {
      throw new Error(`JobBench ${split} split must lock exactly ${expected[split]} rows`);
    }
    if (splitLock.tasks !== expected[split]) {
      throw new Error(`JobBench ${split} split must lock exactly ${expected[split]} tasks`);
    }
    requiredString(splitLock.parquetPath, `JobBench ${split} parquetPath`);
    requiredString(splitLock.parquetSha256, `JobBench ${split} parquetSha256`);
    if (!/^[a-f0-9]{64}$/u.test(splitLock.parquetSha256)) {
      throw new Error(`JobBench ${split} parquetSha256 must be a sha256 hex digest`);
    }
  }
  const availability = requiredRecord(source.availability, "JobBench availability");
  requiredString(availability.status, "JobBench availability status");
  requiredString(availability.checkedAt, "JobBench availability checkedAt");
  if (availability.status === "released-deterministic") {
    throw new Error(
      "JobBench lock claims a released deterministic checker — this stub builder must be " +
      "replaced with a real adapter + official deterministic evaluator before that claim is allowed",
    );
  }
  return source;
}

let nextFetchAt = 0;

async function fetchBytes(url, label) {
  let lastError;
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const pacingDelay = Math.max(0, nextFetchAt - Date.now());
      if (pacingDelay > 0) await new Promise((done) => setTimeout(done, pacingDelay));
      nextFetchAt = Date.now() + 1_200;
      const response = await fetch(url, {
        headers: { "user-agent": "omega-tui-corpus-builder/2.0" },
      });
      if (response.status === 429) {
        const retryAfterSeconds = Number(response.headers.get("retry-after"));
        const retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? retryAfterSeconds * 1_000
          : Math.min(30_000, attempt * 5_000);
        await new Promise((done) => setTimeout(done, retryAfterMs));
        throw new Error("HTTP 429");
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 8 && !/HTTP 429/.test(String(error))) {
        await new Promise((done) => setTimeout(done, Math.min(5_000, attempt * 500)));
      }
    }
  }
  throw new Error(`failed to fetch ${label}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function loadCachedBytes({ path, url, offline, label }) {
  if (existsSync(path)) return readFileSync(path);
  if (offline) throw new Error(`${label} is not cached at ${path} and --offline was requested`);
  const bytes = await fetchBytes(url, label);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return bytes;
}

function rowsPageUrl(source, split, offset) {
  const url = new URL(source.rowsApi);
  url.searchParams.set("dataset", source.dataset);
  url.searchParams.set("config", source.config);
  url.searchParams.set("split", split);
  url.searchParams.set("offset", String(offset));
  url.searchParams.set("length", String(source.pageSize));
  url.searchParams.set("revision", source.revision);
  return url.toString();
}

function parquetUrl(source, split) {
  const path = requiredString(source.splits?.[split]?.parquetPath, `JobBench ${split} parquetPath`)
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return `https://huggingface.co/datasets/${source.dataset}/resolve/${source.revision}/${path}?download=true`;
}

async function verifyParquetPin(cacheDir, source, split, offline) {
  const splitLock = source.splits[split];
  const path = resolve(cacheDir, jobbenchParquetCacheFileName(source, split));
  const bytes = await loadCachedBytes({
    path,
    url: parquetUrl(source, split),
    offline,
    label: `JobBench ${split} parquet`,
  });
  verifySha256(bytes, splitLock.parquetSha256, `JobBench ${split} parquet`);
  return { path: splitLock.parquetPath, sha256: splitLock.parquetSha256, bytes: bytes.length };
}

async function loadRowsPage(cacheDir, source, split, offset, offline) {
  const path = resolve(cacheDir, jobbenchCacheFileName(source, split, offset));
  const bytes = await loadCachedBytes({
    path,
    url: rowsPageUrl(source, split, offset),
    offline,
    label: `JobBench ${split} rows at offset ${offset}`,
  });
  const page = JSON.parse(bytes.toString("utf8"));
  const expectedRows = source.splits[split].rows;
  if (page.num_rows_total !== expectedRows || !Array.isArray(page.rows)) {
    throw new Error(`JobBench ${split} page ${offset} does not match locked row count ${expectedRows}`);
  }
  page.rows.forEach((entry, index) => {
    if (entry?.row_idx !== offset + index || entry?.row === undefined) {
      throw new Error(`JobBench ${split} page ${offset} has a non-contiguous row index`);
    }
  });
  return page.rows.map((entry) => entry.row);
}

/**
 * Count the binary criteria in a rubric_json string WITHOUT retaining any of its
 * text. Returns { rubricGroups, binaryCriteria } for grounding metadata only. The
 * rubric text embeds reference answers, so nothing from it is ever returned as a
 * string — the caller keeps only these counts and a sha256 of the raw JSON.
 */
export function jobbenchRubricShape(rubricJson) {
  let parsed;
  try {
    parsed = JSON.parse(String(rubricJson));
  } catch {
    return { rubricGroups: 0, binaryCriteria: 0 };
  }
  const rubrics = Array.isArray(parsed?.rubrics) ? parsed.rubrics : [];
  let binaryCriteria = 0;
  for (const rubric of rubrics) {
    const criterion = rubric?.criterion;
    if (Array.isArray(criterion)) binaryCriteria += criterion.length;
    else if (typeof criterion === "string" && criterion.length > 0) binaryCriteria += 1;
  }
  return { rubricGroups: rubrics.length, binaryCriteria };
}

/**
 * Normalize one JobBench dataset row into a runnable:false corpus record. Grounds
 * the record in the real task identity (occupation, task_num, split) and in sha256
 * fingerprints over the public prompt + task_card and over the operator-side rubric.
 * Never emits the prompt, task_card, or rubric text.
 */
export function jobbenchStubTask(row, split, source) {
  requiredRecord(row, "JobBench dataset row");
  const taskId = requiredString(row.task_id, "JobBench task_id");
  const occupation = requiredString(row.occupation, `JobBench ${taskId} occupation`);
  const taskNum = Number.isInteger(row.task_num) ? row.task_num : null;
  const referenceFiles = Array.isArray(row.reference_files) ? row.reference_files.map(String) : [];
  const promptSha256 = typeof row.prompt === "string" && row.prompt.length > 0 ? sha256(row.prompt) : null;
  const taskCardSha256 = typeof row.task_card === "string" && row.task_card.length > 0 ? sha256(row.task_card) : null;
  const rubricSha256 = typeof row.rubric_json === "string" && row.rubric_json.length > 0 ? sha256(row.rubric_json) : null;
  const rubricShape = jobbenchRubricShape(row.rubric_json);
  const placeholder =
    `[NOT RUNNABLE — do not dispatch] JobBench ${split} task ${taskId} (${occupation}). ` +
    `Reason: ${JOBBENCH_UNRUNNABLE_REASON}. This record exists as pinned inventory so the family ` +
    "can be activated without re-mining if a deterministic checker is ever published.";
  return {
    id: `jobbench-${split}-${taskId}`,
    family: JOBBENCH_FAMILY,
    benchlmKey: "jobBench",
    category: jobbenchCategorySlug(occupation),
    longRunning: true,
    timeout: JOBBENCH_TIMEOUT_MS,
    runnable: false,
    runnableReason: JOBBENCH_UNRUNNABLE_REASON,
    turns: [placeholder],
    sourcePrompt: placeholder,
    jobbench: {
      taskId,
      split,
      occupation,
      taskNum,
      referenceFileCount: referenceFiles.length,
      rubricGroupCount: rubricShape.rubricGroups,
      binaryCriteriaCount: rubricShape.binaryCriteria,
      // Grounding fingerprints only — prove derivation from the pinned dataset row
      // without ever emitting the model-visible prompt or the answer-bearing rubric.
      promptSha256,
      taskCardSha256,
      rubricSha256,
    },
    oracle: {
      kind: JOBBENCH_ORACLE_KIND,
      operatorSide: true,
      redacted: true,
      available: false,
      grader: "official-llm-judge (eval/judge.py, default grok-4-1-fast)",
      deterministic: false,
      reason: JOBBENCH_UNRUNNABLE_REASON,
      // Fingerprint of the operator-side rubric (which embeds reference answers).
      // referenceValuesRedacted mirrors the terminal-bench evidence contract: the
      // rubric text and its answers never appear here, only this hash.
      referenceValuesRedacted: true,
      rubricSha256,
      binaryCriteriaCount: rubricShape.binaryCriteria,
    },
    source: {
      dataset: source.dataset,
      revision: source.revision,
      split,
      sourceTaskId: taskId,
    },
  };
}

/**
 * Build all 128 JobBench stub records from the pinned dataset (65 main + 63 easy).
 * Verifies the locked parquet sha256 per split and consumes cached rows-API pages;
 * deterministic and fully offline once cached. Every record is runnable:false by
 * construction — see the header verdict.
 */
export async function buildJobbenchTasks(options = {}) {
  const lockPath = resolve(options.lockPath ?? defaultJobbenchLockPath());
  const cacheDir = resolve(options.cacheDir ?? defaultJobbenchCacheDir());
  const offline = options.offline === true;
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const source = validateJobbenchLock(lock);

  const records = [];
  const seenIds = new Set();
  for (const split of ["main", "easy"]) {
    await verifyParquetPin(cacheDir, source, split, offline);
    const expectedRows = source.splits[split].rows;
    let seenRows = 0;
    for (let offset = 0; offset < expectedRows; offset += source.pageSize) {
      const rows = await loadRowsPage(cacheDir, source, split, offset, offline);
      if (rows.length === 0) {
        throw new Error(`JobBench ${split} rows ended before locked row count ${expectedRows}`);
      }
      for (const row of rows) {
        seenRows += 1;
        const record = jobbenchStubTask(row, split, source);
        if (seenIds.has(record.id)) {
          throw new Error(`JobBench produced a duplicate record id: ${record.id}`);
        }
        seenIds.add(record.id);
        records.push(record);
      }
    }
    if (seenRows !== expectedRows) {
      throw new Error(`JobBench ${split} produced ${seenRows}/${expectedRows} rows`);
    }
  }
  if (records.length !== JOBBENCH_TASKS) {
    throw new Error(`JobBench produced ${records.length}/${JOBBENCH_TASKS} records`);
  }
  for (const record of records) {
    if (record.runnable !== false) {
      throw new Error(`JobBench stub emitted a runnable record (${record.id}) — forbidden while grading is judge-only`);
    }
  }
  records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return records;
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--lock") options.lockPath = args[++index];
    else if (arg === "--cache-dir") options.cacheDir = args[++index];
    else if (arg === "--offline") options.offline = true;
    else {
      console.error("usage: node jobbench-corpus.mjs [--lock file] [--cache-dir dir] [--offline]");
      process.exit(2);
    }
  }
  try {
    const records = await buildJobbenchTasks(options);
    const runnable = records.filter((task) => task.runnable === true).length;
    console.log(`[jobbench] ${records.length} records, ${runnable} runnable (judge-only — stub family)`);
    console.log(`[jobbench] corpus sha256 ${sha256(JSON.stringify(records))}`);
  } catch (error) {
    console.error(`[jobbench] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
