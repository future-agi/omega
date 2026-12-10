// ZClawBench corpus builder — DOCUMENTED STUB (harness unreleased as of 2026-07-12).
//
// FEASIBILITY VERDICT (web-verified 2026-07-12):
//   - Dataset: https://huggingface.co/datasets/zai-org/ZClawBench (MIT, ungated) publishes
//     696 rows of {task_id, trajectory, model_name, task_category} — per-model EVALUATION
//     TRAJECTORIES for 116 tasks x 6 models. It does NOT publish canonical task
//     instructions, environment scaffolding (skills/mock services the prompts reference),
//     per-task checklists, or verification scripts. Instruction text inside the
//     trajectories drifts across models (dates, skill guidance, format clauses), so no
//     canonical model-visible prompt is recoverable from the public data.
//   - Harness/evaluator: UNRELEASED. Dataset card: "We are currently preparing the code
//     for open-source release, including decoupling it from our internal framework, and
//     expect to release it soon." GitHub repository search for "ZClawBench" returns 0
//     results (api.github.com/search/repositories, 2026-07-12).
//   - Official scoring is a three-tier framework: script-based verification (scripts
//     unreleased) + agentic point-wise LLM-judge + agentic pair-wise LLM-judge. Even
//     after code release, only the tier-1 script subset can be deterministic.
//
// Consequently every record this builder emits is `runnable: false` with the precise
// unmet requirement. Records are still GROUNDED, not fabricated: each maps 1:1 onto a
// real task_id/category pair in the pinned dataset, and carries a sha256 over the sorted
// set of observed instruction variants as operator-side evidence of derivation. The
// placeholder turn text deliberately contains no instruction content (nothing to leak,
// nothing fabricated).
//
// Mirrors swe-bench-verified-corpus.mjs: pinned HF revision, sha256-verified parquet,
// cached datasets-server rows pages, deterministic offline rebuild.
//
// Usage:
//   node zclawbench-corpus.mjs [--lock <lock.json>] [--cache-dir <dir>] [--offline]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ZCLAWBENCH_FAMILY = "zclawbench";
export const ZCLAWBENCH_LOCK_KEY = "zclawbench";
export const ZCLAWBENCH_TASKS = 116;
export const ZCLAWBENCH_TRAJECTORY_ROWS = 696;
export const ZCLAWBENCH_ORACLE_KIND = "zclawbench-official-checklist/v1";
// Parity with select-batch timeoutFor(longRunning); irrelevant until runnable.
export const ZCLAWBENCH_TIMEOUT_MS = 230_000;
// The single source of truth for why these records cannot run. select-batch's
// gradeability predicate and batch-drive's guard both key off `runnable`, but this
// string is what a human reads in the record and in refusal errors.
export const ZCLAWBENCH_UNRUNNABLE_REASON =
  "harness/dataset unreleased as of 07-12: zai-org/ZClawBench publishes per-model evaluation " +
  "trajectories only (no canonical task instructions, no environment scaffolding, no checklists, " +
  "no verification scripts); official evaluator code is unpublished and its scoring is " +
  "script+LLM-judge (judge tiers are non-deterministic by design)";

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

export function defaultZclawbenchLockPath() {
  return resolve(here, "source-locks", "zclawbench.lock.json");
}

export function defaultZclawbenchCacheDir(env = process.env) {
  return resolve(
    env.TUI_SIM_CORPUS_CACHE ??
    resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
}

// Family-distinct cache stems so this family can never shadow another dataset
// in the shared cache directory (mirrors sweBenchVerifiedCacheFileName).
export function zclawbenchCacheFileName(source, split, offset) {
  return `zclawbench-${source.revision}-${split}-${offset}.json`;
}

export function zclawbenchParquetCacheFileName(source, split) {
  return `zclawbench-${source.revision}-${split}.parquet`;
}

/** Official category label -> corpus category slug. */
export function zclawbenchCategorySlug(officialCategory) {
  const map = {
    "Office & Daily Tasks": "office-daily",
    "Automation": "automation",
    "Development & Operations": "devops",
    "Information Search & Gathering": "research",
    "Data Analysis": "data-analysis",
    "Security": "security",
  };
  const label = requiredString(officialCategory, "ZClawBench task_category");
  return map[label] ?? label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
}

export function validateZclawbenchLock(lock) {
  requiredRecord(lock, "ZClawBench source lock");
  if (lock.schemaVersion !== 1) {
    throw new Error(`unsupported ZClawBench lock schemaVersion ${String(lock.schemaVersion)}`);
  }
  const source = requiredRecord(lock.source, "ZClawBench lock source");
  if (source.family !== ZCLAWBENCH_FAMILY) {
    throw new Error(`ZClawBench lock family must be ${ZCLAWBENCH_FAMILY}`);
  }
  requiredString(source.dataset, "ZClawBench dataset");
  requiredString(source.revision, "ZClawBench revision");
  requiredString(source.config, "ZClawBench config");
  requiredString(source.rowsApi, "ZClawBench rows API");
  if (!Number.isInteger(source.pageSize) || source.pageSize < 1) {
    throw new Error("ZClawBench pageSize must be positive");
  }
  const split = requiredRecord(source.splits?.train, "ZClawBench train split lock");
  if (split.rows !== ZCLAWBENCH_TRAJECTORY_ROWS) {
    throw new Error(`ZClawBench train split must lock exactly ${ZCLAWBENCH_TRAJECTORY_ROWS} trajectory rows`);
  }
  if (split.tasks !== ZCLAWBENCH_TASKS) {
    throw new Error(`ZClawBench train split must lock exactly ${ZCLAWBENCH_TASKS} unique tasks`);
  }
  requiredString(split.parquetPath, "ZClawBench train parquetPath");
  requiredString(split.parquetSha256, "ZClawBench train parquetSha256");
  if (!/^[a-f0-9]{64}$/u.test(split.parquetSha256)) {
    throw new Error("ZClawBench train parquetSha256 must be a sha256 hex digest");
  }
  const availability = requiredRecord(source.availability, "ZClawBench availability");
  requiredString(availability.status, "ZClawBench availability status");
  requiredString(availability.checkedAt, "ZClawBench availability checkedAt");
  if (availability.status === "released-deterministic") {
    throw new Error(
      "ZClawBench lock claims a released deterministic harness — this stub builder must be " +
      "replaced with a real adapter + official evaluator before that claim is allowed",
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
  const path = requiredString(source.splits?.[split]?.parquetPath, `ZClawBench ${split} parquetPath`)
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return `https://huggingface.co/datasets/${source.dataset}/resolve/${source.revision}/${path}?download=true`;
}

async function verifyParquetPin(cacheDir, source, split, offline) {
  const splitLock = source.splits[split];
  const path = resolve(cacheDir, zclawbenchParquetCacheFileName(source, split));
  const bytes = await loadCachedBytes({
    path,
    url: parquetUrl(source, split),
    offline,
    label: `ZClawBench ${split} parquet`,
  });
  verifySha256(bytes, splitLock.parquetSha256, `ZClawBench ${split} parquet`);
  return { path: splitLock.parquetPath, sha256: splitLock.parquetSha256, bytes: bytes.length };
}

async function loadRowsPage(cacheDir, source, split, offset, offline) {
  const path = resolve(cacheDir, zclawbenchCacheFileName(source, split, offset));
  const bytes = await loadCachedBytes({
    path,
    url: rowsPageUrl(source, split, offset),
    offline,
    label: `ZClawBench ${split} rows at offset ${offset}`,
  });
  const page = JSON.parse(bytes.toString("utf8"));
  const expectedRows = source.splits[split].rows;
  if (page.num_rows_total !== expectedRows || !Array.isArray(page.rows)) {
    throw new Error(`ZClawBench ${split} page ${offset} does not match locked row count ${expectedRows}`);
  }
  page.rows.forEach((entry, index) => {
    if (entry?.row_idx !== offset + index || entry?.row === undefined) {
      throw new Error(`ZClawBench ${split} page ${offset} has a non-contiguous row index`);
    }
  });
  return page.rows.map((entry) => entry.row);
}

/**
 * Best-effort extraction of the first user instruction from one trajectory
 * string. Used ONLY to derive an operator-side variant hash proving the record
 * is grounded in the pinned dataset — the text itself is never placed in
 * turns, sourcePrompt, or any public artifact (instruction text drifts across
 * models, so treating any single variant as canonical would fabricate a task).
 */
export function extractFirstUserInstruction(trajectory) {
  try {
    const messages = JSON.parse(String(trajectory));
    if (!Array.isArray(messages)) return null;
    for (const message of messages) {
      if (message?.role !== "user") continue;
      const content = message.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part !== null && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
            return part.text;
          }
        }
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Normalize one grouped ZClawBench task into a runnable:false corpus record.
 * `group` is { taskId, taskCategory, models: string[], instructionVariants: string[] }.
 */
export function zclawbenchStubTask(group, source) {
  requiredRecord(group, "ZClawBench task group");
  const taskId = requiredString(group.taskId, "ZClawBench task_id");
  const taskCategory = requiredString(group.taskCategory, `ZClawBench ${taskId} task_category`);
  const models = [...new Set((group.models ?? []).map(String))].sort();
  const variants = [...new Set((group.instructionVariants ?? []).map(String))].sort();
  const instructionVariantsSha256 = sha256(JSON.stringify(variants));
  const placeholder =
    `[NOT RUNNABLE — do not dispatch] ZClawBench task ${taskId} (${taskCategory}). ` +
    `Reason: ${ZCLAWBENCH_UNRUNNABLE_REASON}. This record exists as pinned inventory so the ` +
    "family can be activated without re-mining once the official harness is published.";
  return {
    id: `zclawbench-${taskId}`,
    family: ZCLAWBENCH_FAMILY,
    benchlmKey: "zClawBench",
    category: zclawbenchCategorySlug(taskCategory),
    longRunning: true,
    timeout: ZCLAWBENCH_TIMEOUT_MS,
    runnable: false,
    runnableReason: ZCLAWBENCH_UNRUNNABLE_REASON,
    turns: [placeholder],
    sourcePrompt: placeholder,
    zclawbench: {
      taskId,
      taskCategory,
      trajectoryModels: models,
      instructionVariantCount: variants.length,
      // Grounding hash only — proves derivation from the pinned trajectories
      // without electing any per-model prompt variant as "the task".
      instructionVariantsSha256,
    },
    oracle: {
      kind: ZCLAWBENCH_ORACLE_KIND,
      operatorSide: true,
      redacted: true,
      available: false,
      grader: "unreleased-official-evaluator",
      reason: ZCLAWBENCH_UNRUNNABLE_REASON,
      instructionVariantsSha256,
    },
    source: {
      dataset: source.dataset,
      revision: source.revision,
      split: "train",
      sourceTaskId: taskId,
    },
  };
}

/**
 * Build all 116 ZClawBench stub records from the pinned dataset. Verifies the
 * locked parquet sha256 and consumes cached rows-API pages; deterministic and
 * fully offline once cached. Every record is runnable:false by construction —
 * see the header verdict.
 */
export async function buildZclawbenchTasks(options = {}) {
  const lockPath = resolve(options.lockPath ?? defaultZclawbenchLockPath());
  const cacheDir = resolve(options.cacheDir ?? defaultZclawbenchCacheDir());
  const offline = options.offline === true;
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const source = validateZclawbenchLock(lock);
  await verifyParquetPin(cacheDir, source, "train", offline);

  const groups = new Map();
  const expectedRows = source.splits.train.rows;
  let seenRows = 0;
  for (let offset = 0; offset < expectedRows; offset += source.pageSize) {
    const rows = await loadRowsPage(cacheDir, source, "train", offset, offline);
    if (rows.length === 0) {
      throw new Error(`ZClawBench train rows ended before locked row count ${expectedRows}`);
    }
    for (const row of rows) {
      seenRows += 1;
      const taskId = requiredString(row?.task_id, "ZClawBench row task_id");
      const taskCategory = requiredString(row?.task_category, `ZClawBench ${taskId} task_category`);
      const existing = groups.get(taskId);
      if (existing !== undefined && existing.taskCategory !== taskCategory) {
        throw new Error(`ZClawBench ${taskId} has conflicting categories across trajectory rows`);
      }
      const group = existing ?? { taskId, taskCategory, models: [], instructionVariants: [] };
      if (row.model_name !== undefined) group.models.push(String(row.model_name));
      const instruction = extractFirstUserInstruction(row.trajectory);
      if (instruction !== null) group.instructionVariants.push(instruction);
      groups.set(taskId, group);
    }
  }
  if (seenRows !== expectedRows) {
    throw new Error(`ZClawBench produced ${seenRows}/${expectedRows} trajectory rows`);
  }
  if (groups.size !== source.splits.train.tasks) {
    throw new Error(`ZClawBench grouped ${groups.size}/${source.splits.train.tasks} unique tasks`);
  }
  const records = [...groups.keys()].sort().map((taskId) => zclawbenchStubTask(groups.get(taskId), source));
  for (const record of records) {
    if (record.runnable !== false) {
      throw new Error(`ZClawBench stub emitted a runnable record (${record.id}) — forbidden until the official harness ships`);
    }
  }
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
      console.error("usage: node zclawbench-corpus.mjs [--lock file] [--cache-dir dir] [--offline]");
      process.exit(2);
    }
  }
  try {
    const records = await buildZclawbenchTasks(options);
    const runnable = records.filter((task) => task.runnable === true).length;
    console.log(`[zclawbench] ${records.length} records, ${runnable} runnable (harness unreleased — stub family)`);
    console.log(`[zclawbench] corpus sha256 ${sha256(JSON.stringify(records))}`);
  } catch (error) {
    console.error(`[zclawbench] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
