// SWE-Bench Verified corpus builder — 500 human-validated SWE-bench instances
// (princeton-nlp/SWE-bench_Verified, test split) as gradeable PTY-harness tasks.
//
// Every record carries the full official test material (FAIL_TO_PASS,
// PASS_TO_PASS, test_patch) in the operator-side `swebench` block — the exact
// shape `normalizeSWEbenchMetadata` / `provisionSWEbenchEnvironment` /
// `evaluateSWEbenchEnvironment` in swebench-environment.mjs already accept —
// so the existing SWE-bench runtime provisions and grades this family with no
// evaluator changes. The model-visible turn carries only the problem statement
// and setup guidance; test identities and the hidden test patch never appear
// in turn text.
//
// Usage:
//   node swe-bench-verified-corpus.mjs [--lock <lock.json>] [--cache-dir <dir>] [--offline]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SWE_BENCH_VERIFIED_FAMILY = "swe-bench-verified";
export const SWE_BENCH_VERIFIED_LOCK_KEY = "swe-bench-verified";
export const SWE_BENCH_VERIFIED_RECORDS = 500;
export const SWE_BENCH_VERIFIED_RUNTIME = "swe-bench-task-runtime/v1";
export const SWE_BENCH_VERIFIED_ORACLE_KIND = "swe-bench-verified-hidden-tests/v1";
// HARNESS DEFAULT, NOT A BENCHMARK CONTRACT. SWE-bench publishes no per-task agent time limit; this
// number was a copy of `select-batch timeoutFor(longRunning)` — the flat ladder — frozen into the
// corpus, where it then OUT-RANKED the ladder it was copied from and budgeted a clone-build-edit-test
// repository fix exactly like a web search. Measured cost on corpus-10k: `swebench-django-16657`
// produced a patch the OFFICIAL hidden tests PASSED (29 tests, status 0) and was recorded `timeout`.
//
// Selection now floors a family-wide default by the task's work shape (see `select-batch.mjs`
// `familyDefaultBudgets`), so this value can no longer cap a repository fix. It stays only as the
// corpus-level default and must NEVER be re-tuned to "match" the ladder again.
export const SWE_BENCH_VERIFIED_TIMEOUT_MS = 230_000;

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

function parseJsonList(value, label) {
  if (Array.isArray(value)) return value.map(String);
  if (value === null || value === undefined || value === "") return [];
  if (typeof value !== "string") throw new Error(`${label} must be a JSON array or encoded JSON array`);
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error(`${label} must decode to an array`);
  return parsed.map(String);
}

function verifySha256(bytes, expected, label) {
  const actual = sha256(bytes);
  if (actual !== expected) {
    throw new Error(`${label} sha256 mismatch: expected ${expected}, got ${actual}`);
  }
}

export function defaultSweBenchVerifiedLockPath() {
  return resolve(here, "source-locks", "swe-bench-verified.lock.json");
}

export function defaultSweBenchVerifiedCacheDir(env = process.env) {
  return resolve(
    env.TUI_SIM_CORPUS_CACHE ??
    resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
}

// Mirrors sweBenchCacheFileName / sweBenchParquetCacheFileName in
// build-corpus-10k.mjs with a family-distinct stem so the two datasets can
// never shadow each other in the shared cache directory.
export function sweBenchVerifiedCacheFileName(source, split, offset) {
  return `swebench-verified-${source.revision}-${split}-${offset}.json`;
}

export function sweBenchVerifiedParquetCacheFileName(source, split) {
  return `swebench-verified-${source.revision}-${split}.parquet`;
}

export function validateSweBenchVerifiedLock(lock) {
  requiredRecord(lock, "SWE-bench Verified source lock");
  if (lock.schemaVersion !== 1) {
    throw new Error(`unsupported SWE-bench Verified lock schemaVersion ${String(lock.schemaVersion)}`);
  }
  const source = requiredRecord(lock.source, "SWE-bench Verified lock source");
  if (source.family !== SWE_BENCH_VERIFIED_FAMILY) {
    throw new Error(`SWE-bench Verified lock family must be ${SWE_BENCH_VERIFIED_FAMILY}`);
  }
  requiredString(source.dataset, "SWE-bench Verified dataset");
  requiredString(source.revision, "SWE-bench Verified revision");
  requiredString(source.config, "SWE-bench Verified config");
  requiredString(source.rowsApi, "SWE-bench Verified rows API");
  if (!Number.isInteger(source.pageSize) || source.pageSize < 1) {
    throw new Error("SWE-bench Verified pageSize must be positive");
  }
  const split = requiredRecord(source.splits?.test, "SWE-bench Verified test split lock");
  if (split.records !== SWE_BENCH_VERIFIED_RECORDS) {
    throw new Error(`SWE-bench Verified test split must lock exactly ${SWE_BENCH_VERIFIED_RECORDS} records`);
  }
  requiredString(split.parquetPath, "SWE-bench Verified test parquetPath");
  requiredString(split.parquetSha256, "SWE-bench Verified test parquetSha256");
  if (!/^[a-f0-9]{64}$/u.test(split.parquetSha256)) {
    throw new Error("SWE-bench Verified test parquetSha256 must be a sha256 hex digest");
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
  const path = requiredString(source.splits?.[split]?.parquetPath, `SWE-bench Verified ${split} parquetPath`)
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return `https://huggingface.co/datasets/${source.dataset}/resolve/${source.revision}/${path}?download=true`;
}

async function verifyParquetPin(cacheDir, source, split, offline) {
  const splitLock = source.splits[split];
  const path = resolve(cacheDir, sweBenchVerifiedParquetCacheFileName(source, split));
  const bytes = await loadCachedBytes({
    path,
    url: parquetUrl(source, split),
    offline,
    label: `SWE-bench Verified ${split} parquet`,
  });
  verifySha256(bytes, splitLock.parquetSha256, `SWE-bench Verified ${split} parquet`);
  return { path: splitLock.parquetPath, sha256: splitLock.parquetSha256, bytes: bytes.length };
}

async function loadRowsPage(cacheDir, source, split, offset, offline) {
  const path = resolve(cacheDir, sweBenchVerifiedCacheFileName(source, split, offset));
  const bytes = await loadCachedBytes({
    path,
    url: rowsPageUrl(source, split, offset),
    offline,
    label: `SWE-bench Verified ${split} rows at offset ${offset}`,
  });
  const page = JSON.parse(bytes.toString("utf8"));
  const expectedRows = source.splits[split].records;
  if (page.num_rows_total !== expectedRows || !Array.isArray(page.rows)) {
    throw new Error(`SWE-bench Verified ${split} page ${offset} does not match locked row count ${expectedRows}`);
  }
  page.rows.forEach((entry, index) => {
    if (entry?.row_idx !== offset + index || entry?.row === undefined) {
      throw new Error(`SWE-bench Verified ${split} page ${offset} has a non-contiguous row index`);
    }
  });
  return page.rows.map((entry) => entry.row);
}

/**
 * Normalize one SWE-bench Verified row into a corpus record shaped like the
 * existing swe-bench family records in corpus-10k.json.
 *
 * The `swebench` block is the operator-side oracle material: it is never
 * placed in turn text and is exactly what `normalizeSWEbenchMetadata` in
 * swebench-environment.mjs consumes. Unlike the legacy swe-bench family, the
 * model-visible turn deliberately omits the FAIL_TO_PASS test identities.
 */
export function sweBenchVerifiedTask(row, source) {
  requiredRecord(row, "SWE-bench Verified row");
  const instanceId = requiredString(row.instance_id, "SWE-bench Verified instance_id");
  const repo = requiredString(row.repo, `SWE-bench Verified ${instanceId} repo`);
  const problemStatement = requiredString(row.problem_statement, `SWE-bench Verified ${instanceId} problem_statement`);
  const baseCommit = requiredString(row.base_commit, `SWE-bench Verified ${instanceId} base_commit`);
  const failToPass = parseJsonList(row.FAIL_TO_PASS, `${instanceId} FAIL_TO_PASS`);
  const passToPass = parseJsonList(row.PASS_TO_PASS, `${instanceId} PASS_TO_PASS`);
  const testPatch = requiredString(row.test_patch, `SWE-bench Verified ${instanceId} test_patch`);
  if (failToPass.length === 0) {
    // Verified exists because every instance ships human-validated gradeable
    // test material; a row without FAIL_TO_PASS would be ungradeable filler.
    throw new Error(`SWE-bench Verified ${instanceId} has no FAIL_TO_PASS tests`);
  }
  const setup = [
    `Important SWE-bench setup: after cloning ${repo}, check out base commit ${baseCommit}; this is a historical issue and latest upstream may already be fixed.`,
    "Implement the fix and run the most relevant tests on that checkout before reporting completion.",
    "When running Python tests, use the harness-provided isolated environment with PYTHONPATH unset and PYTHONNOUSERSITE=1.",
  ].join(" ");
  return {
    id: `swe-bench-verified-${instanceId}`,
    family: SWE_BENCH_VERIFIED_FAMILY,
    benchlmKey: "openHandsIndex",
    category: "coding",
    longRunning: true,
    timeout: SWE_BENCH_VERIFIED_TIMEOUT_MS,
    turns: [`Fix this real issue in the open-source repo ${repo} (clone it if needed):\n\n${setup}\n\n${problemStatement}`],
    sourcePrompt: problemStatement,
    swebench: {
      instanceId,
      repo,
      baseCommit,
      ...(row.environment_setup_commit ? { environmentSetupCommit: String(row.environment_setup_commit) } : {}),
      ...(row.version ? { version: String(row.version) } : {}),
      failToPass,
      passToPass,
      testPatch,
    },
    // Marker only: the reference material itself lives in `swebench` above and
    // is operator-side by construction (never rendered into turns, redacted
    // from public receipts the same way existing swe-bench results are).
    oracle: {
      kind: SWE_BENCH_VERIFIED_ORACLE_KIND,
      operatorSide: true,
      redacted: true,
      grader: "evaluateSWEbenchEnvironment",
      referenceFields: ["swebench.failToPass", "swebench.passToPass", "swebench.testPatch"],
    },
    source: {
      dataset: source.dataset,
      revision: source.revision,
      split: "test",
      sourceTaskId: instanceId,
      ...(row.difficulty ? { difficulty: String(row.difficulty) } : {}),
    },
  };
}

/**
 * Build all 500 SWE-Bench Verified corpus records from the pinned dataset.
 * Verifies the locked parquet sha256 and consumes the cached rows-API pages,
 * mirroring how build-corpus-10k.mjs loads the swe-bench source.
 */
export async function buildSweBenchVerifiedTasks(options = {}) {
  const lockPath = resolve(options.lockPath ?? defaultSweBenchVerifiedLockPath());
  const cacheDir = resolve(options.cacheDir ?? defaultSweBenchVerifiedCacheDir());
  const offline = options.offline === true;
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const source = validateSweBenchVerifiedLock(lock);
  await verifyParquetPin(cacheDir, source, "test", offline);

  const records = [];
  const ids = new Set();
  const expected = source.splits.test.records;
  for (let offset = 0; offset < expected; offset += source.pageSize) {
    const rows = await loadRowsPage(cacheDir, source, "test", offset, offline);
    if (rows.length === 0) {
      throw new Error(`SWE-bench Verified test rows ended before locked row count ${expected}`);
    }
    for (const row of rows) {
      const task = sweBenchVerifiedTask(row, source);
      if (ids.has(task.id)) throw new Error(`duplicate SWE-bench Verified id: ${task.id}`);
      ids.add(task.id);
      records.push(task);
    }
  }
  if (records.length !== expected) {
    throw new Error(`SWE-bench Verified produced ${records.length}/${expected} records`);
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
      console.error("usage: node swe-bench-verified-corpus.mjs [--lock file] [--cache-dir dir] [--offline]");
      process.exit(2);
    }
  }
  try {
    const records = await buildSweBenchVerifiedTasks(options);
    const gradeable = records.filter((task) =>
      task.swebench.failToPass.length > 0 && typeof task.swebench.testPatch === "string" && task.swebench.testPatch.length > 0,
    ).length;
    console.log(`[swe-bench-verified] ${records.length} records, ${gradeable} gradeable`);
    console.log(`[swe-bench-verified] corpus sha256 ${sha256(JSON.stringify(records))}`);
  } catch (error) {
    console.error(`[swe-bench-verified] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
