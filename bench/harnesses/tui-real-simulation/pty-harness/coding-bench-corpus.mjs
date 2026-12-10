// Coding bundle corpus builder: LiveCodeBench + BigCodeBench + EvalPlus
// (HumanEval+ / MBPP+). One concern: turn each pinned dataset row into a
// normalized, deterministically-gradeable corpus record.
//
// - family: "livecodebench" | "bigcodebench" | "evalplus"; id "<family>-<problemId>".
// - turns carry ONLY the problem statement + entry contract (function
//   signature/name). Reference tests + canonical solutions are operator-side:
//   evalplus/bigcodebench embed them in the redacted `codingBench` section
//   (dropped by the public-result allowlist); livecodebench keeps them
//   by-reference (byte slice into the pinned jsonl) so the huge private test
//   material never enters the record.
// - evaluator.testsSha256 is computed identically to the grader in
//   coding-bench-environment.mjs so material drift fails loud at grade time.
//
// Rows are fetched from the HF datasets-server /rows JSON API (mirrors the
// SWE-bench adapter in build-corpus-10k.mjs); the pinned parquet sha256 is the
// integrity anchor. fetchRows is injectable so unit tests run offline.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BIGCODEBENCH_TESTS_KIND,
  CODING_BENCH_RUNTIME,
  EVALPLUS_TESTS_KIND,
  LIVECODEBENCH_TESTS_KIND,
  bigcodebenchPipPackages,
} from "./coding-bench-environment.mjs";

export const CODING_BENCH_FAMILY = "coding-bench";
export const CODING_BENCH_BENCHLM_KEY = "codingBench";
const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOCK_PATH = resolve(here, "source-locks", "coding-bench.lock.json");

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function defaultCodingBenchCacheDir(env = process.env) {
  return resolve(
    env.TUI_SIM_CORPUS_CACHE ??
    resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
}

export function loadCodingBenchLock(lockPath = DEFAULT_LOCK_PATH) {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  if (lock.schemaVersion !== 1) throw new Error(`unsupported coding-bench lock schemaVersion ${String(lock.schemaVersion)}`);
  if (!isRecord(lock.grading) || cleanText(lock.grading.image) === undefined) {
    throw new Error("coding-bench lock must pin grading.image");
  }
  if (!isRecord(lock.subbenches)) throw new Error("coding-bench lock must define subbenches");
  return lock;
}

// evaluator.testsSha256 must equal the grader's computed facts.testsSha256.
// The grader reads cleanText(entryPoint) and cleanText(test) (both trimmed)
// before hashing `${entryPoint||""} ${test}`, so hash the trimmed values here.
function embeddedTestsSha256(entryPoint, test) {
  return sha256Hex(`${cleanText(entryPoint) ?? ""} ${cleanText(test) ?? ""}`);
}

function contractInstruction() {
  return "Respond with the entire function (signature and body) as a single self-contained Python code block. Do not include tests, example calls, or explanations.";
}

// ---- EvalPlus HumanEval+ -----------------------------------------------------

export function evalplusHumanEvalRecord(row, subLock, grading) {
  const problemId = cleanText(row.task_id);
  const prompt = cleanText(row.prompt);
  const entryPoint = cleanText(row.entry_point);
  const test = typeof row.test === "string" ? row.test : undefined;
  const canonical = typeof row.canonical_solution === "string" ? row.canonical_solution : undefined;
  if (problemId === undefined || prompt === undefined || entryPoint === undefined || test === undefined || canonical === undefined) {
    throw new Error(`EvalPlus HumanEval+ row is missing required fields: ${String(row.task_id)}`);
  }
  const turn = `${prompt}\n\n${contractInstruction()}`;
  const testsSha256 = embeddedTestsSha256(entryPoint, test);
  const id = `evalplus-${problemSlug(problemId)}`;
  return {
    id,
    family: "evalplus",
    benchlmKey: CODING_BENCH_BENCHLM_KEY,
    category: "coding",
    runtime: CODING_BENCH_RUNTIME,
    timeout: 180_000,
    turns: [turn],
    sourcePrompt: turn,
    evaluator: {
      kind: EVALPLUS_TESTS_KIND,
      gradingImage: grading.image,
      testsSha256,
    },
    codingBench: {
      subbench: "evalplus",
      variant: "humanevalplus",
      problemId,
      entryPoint,
      test,
      // The complete function = raw prompt (signature+docstring, trailing
      // newline intact) + canonical body. Use raw row fields so the body is
      // not glued onto the docstring's closing line.
      canonicalSolution: `${String(row.prompt)}${String(row.canonical_solution)}`,
    },
    source: {
      dataset: subLock.dataset,
      revision: subLock.revision,
      split: subLock.split,
      sourceTaskId: problemId,
    },
  };
}

// ---- EvalPlus MBPP+ ----------------------------------------------------------

function parseCallName(test) {
  // MBPP+ test ends with `assertion(<name>(*inp), exp, 0)`; the graded entry.
  const matches = [...String(test).matchAll(/([A-Za-z_]\w*)\s*\(\s*\*\s*inp\b/gu)];
  return matches.length > 0 ? matches.at(-1)[1] : undefined;
}

function parseDefSignature(code, name) {
  const match = String(code).match(new RegExp(`def\\s+${name}\\s*\\(([^)]*)\\)`, "u"));
  return match === null ? undefined : `${name}(${match[1].trim()})`;
}

export function evalplusMbppRecord(row, subLock, grading) {
  const problemId = cleanText(String(row.task_id));
  const prompt = cleanText(row.prompt);
  const code = typeof row.code === "string" ? row.code : undefined;
  const test = typeof row.test === "string" ? row.test : undefined;
  if (problemId === undefined || prompt === undefined || code === undefined || test === undefined) {
    throw new Error(`EvalPlus MBPP+ row is missing required fields: ${String(row.task_id)}`);
  }
  const name = parseCallName(test) ?? parseCallName(code);
  if (name === undefined) throw new Error(`EvalPlus MBPP+ row ${problemId} has no resolvable entry function`);
  const signature = parseDefSignature(code, name) ?? `${name}(...)`;
  // MBPP+ tests self-execute (module-level asserts); grading entryPoint stays
  // null so the driver does NOT append check(). The turn still states the
  // required function name/signature so the contract is unambiguous.
  const turn = [
    prompt,
    `Implement this as a Python function with signature \`${signature}\`.`,
    contractInstruction(),
  ].join("\n\n");
  const testsSha256 = embeddedTestsSha256(null, test);
  return {
    id: `evalplus-${problemSlug(`mbpp-${problemId}`)}`,
    family: "evalplus",
    benchlmKey: CODING_BENCH_BENCHLM_KEY,
    category: "coding",
    runtime: CODING_BENCH_RUNTIME,
    timeout: 180_000,
    turns: [turn],
    sourcePrompt: turn,
    evaluator: {
      kind: EVALPLUS_TESTS_KIND,
      gradingImage: grading.image,
      testsSha256,
    },
    codingBench: {
      subbench: "evalplus",
      variant: "mbppplus",
      problemId,
      entryPoint: null,
      functionName: name,
      test,
      canonicalSolution: code,
    },
    source: {
      dataset: subLock.dataset,
      revision: subLock.revision,
      split: subLock.split,
      sourceTaskId: problemId,
    },
  };
}

// ---- BigCodeBench ------------------------------------------------------------

/**
 * BigCodeBench rows encode the declared third-party libraries as a Python list
 * *literal string*, e.g. `"['pandas', 'numpy', 'sklearn']"` — NOT a JSON array.
 * A naive `Array.isArray(row.libs)` check therefore yields `[]`, which silently
 * suppresses the pip provisioning and makes the official tests false-fail with
 * ModuleNotFoundError. Parse the literal robustly (JSON after quote-normalizing,
 * then a quoted-token fallback) so every declared import name is provisioned.
 */
export function parseBigcodebenchLibs(raw) {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter((s) => s.length > 0);
  const text = cleanText(raw);
  if (text === undefined) return [];
  try {
    const parsed = JSON.parse(text.replace(/'/gu, '"'));
    if (Array.isArray(parsed)) return parsed.map(String).map((s) => s.trim()).filter((s) => s.length > 0);
  } catch {
    // fall through to token scan
  }
  return [...text.matchAll(/['"]([^'"]+)['"]/gu)].map((m) => m[1].trim()).filter((s) => s.length > 0);
}

export function bigcodebenchRecord(row, subLock, grading) {
  const problemId = cleanText(row.task_id);
  const completePrompt = cleanText(row.complete_prompt);
  const entryPoint = cleanText(row.entry_point);
  const test = typeof row.test === "string" ? row.test : undefined;
  const canonical = typeof row.canonical_solution === "string" ? row.canonical_solution : undefined;
  if (problemId === undefined || completePrompt === undefined || entryPoint === undefined || test === undefined || canonical === undefined) {
    throw new Error(`BigCodeBench row is missing required fields: ${String(row.task_id)}`);
  }
  const libs = parseBigcodebenchLibs(row.libs);
  const turn = `${completePrompt}\n\n${contractInstruction()}`;
  const testsSha256 = embeddedTestsSha256(entryPoint, test);
  return {
    id: `bigcodebench-${problemSlug(problemId)}`,
    family: "bigcodebench",
    benchlmKey: CODING_BENCH_BENCHLM_KEY,
    category: "coding",
    longRunning: true,
    runtime: CODING_BENCH_RUNTIME,
    timeout: 240_000,
    turns: [turn],
    sourcePrompt: turn,
    evaluator: {
      kind: BIGCODEBENCH_TESTS_KIND,
      gradingImage: grading.image,
      testsSha256,
    },
    codingBench: {
      subbench: "bigcodebench",
      variant: subLock.split,
      problemId,
      entryPoint,
      libs,
      pipPackages: bigcodebenchPipPackages(libs),
      test,
      // Raw complete_prompt (imports + entry signature + docstring, trailing
      // newline intact). Official BigCodeBench "complete" grades
      // complete_prompt + completion, so the grader prepends this exact block to
      // the model's code. Carried operator-side; dropped by the public-result
      // allowlist alongside test/canonicalSolution.
      completePrompt: String(row.complete_prompt),
      // Raw complete_prompt (trailing newline intact) + canonical body.
      canonicalSolution: `${String(row.complete_prompt)}${String(row.canonical_solution)}`,
    },
    source: {
      dataset: subLock.dataset,
      revision: subLock.revision,
      split: subLock.split,
      sourceTaskId: problemId,
    },
  };
}

// ---- LiveCodeBench (by-reference byte slice) --------------------------------

function problemSlug(id) {
  return String(id).trim().replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80) || "x";
}

/**
 * Scan a cached LiveCodeBench jsonl (one row per line) and emit records whose
 * test material stays by-reference: {cacheFile, byteOffset, byteLength,
 * rowSha256, testsSha256}. This is what coding-bench-environment.mjs
 * loadLiveCodeBenchRowMaterial reads back and re-verifies before grading.
 */
export function livecodebenchRecordsFromCache(subLock, grading, options = {}) {
  const cacheDir = resolve(options.cacheDir ?? defaultCodingBenchCacheDir(options.env ?? process.env));
  const cacheFileName = cleanText(options.cacheFileName) ?? livecodebenchCacheFileName(subLock);
  const file = resolve(cacheDir, cacheFileName);
  if (!existsSync(file)) {
    const error = new Error(
      `LiveCodeBench jsonl is not cached at ${file}: ${subLock.materialization?.unmetRequirement ?? "materialize the pinned jsonl first"}`,
    );
    error.code = "LIVECODEBENCH_NOT_MATERIALIZED";
    throw error;
  }
  const bytes = readFileSync(file);
  const records = [];
  const seen = new Set();
  let offset = 0;
  while (offset < bytes.length) {
    let end = bytes.indexOf(0x0a, offset);
    if (end === -1) end = bytes.length;
    const lineLen = end - offset;
    if (lineLen >= 2) {
      const slice = bytes.subarray(offset, end);
      const row = JSON.parse(slice.toString("utf8"));
      const problemId = cleanText(row.question_id) ?? cleanText(row.question_title) ?? `row-${records.length}`;
      if (seen.has(problemId)) throw new Error(`LiveCodeBench duplicate question_id in cache: ${problemId}`);
      seen.add(problemId);
      records.push(livecodebenchRecord(row, slice, {
        cacheFile: cacheFileName,
        byteOffset: offset,
        byteLength: lineLen,
        problemId,
      }, subLock, grading));
    }
    offset = end + 1;
  }
  if (records.length === 0) throw new Error(`LiveCodeBench cache ${file} produced no rows`);
  return records;
}

export function livecodebenchRecord(row, rowSlice, ref, subLock, grading) {
  const publicRaw = String(row.public_test_cases ?? "");
  const privateRaw = String(row.private_test_cases ?? "");
  let metadata = {};
  try {
    metadata = JSON.parse(String(row.metadata ?? "{}"));
  } catch {
    metadata = {};
  }
  const question = cleanText(row.question_content) ?? cleanText(row.question_title) ?? "";
  const fnName = cleanText(metadata.func_name);
  const contract = fnName === undefined
    ? "Read the program's input from standard input and write the answer to standard output."
    : `Implement the function \`${fnName}\`.`;
  const turn = [
    question,
    contract,
    "Respond with a single self-contained Python code block. Do not include tests or explanations.",
  ].join("\n\n");
  const testsSha256 = sha256Hex(`${publicRaw}\n${privateRaw}`);
  const rowSha256 = sha256Hex(rowSlice);
  let testCount = 0;
  try {
    testCount = JSON.parse(publicRaw || "[]").length + decodeCount(privateRaw);
  } catch {
    testCount = 0;
  }
  return {
    id: `livecodebench-${problemSlug(ref.problemId)}`,
    family: "livecodebench",
    benchlmKey: CODING_BENCH_BENCHLM_KEY,
    category: "coding",
    longRunning: true,
    runtime: CODING_BENCH_RUNTIME,
    timeout: 300_000,
    turns: [turn],
    sourcePrompt: turn,
    evaluator: {
      kind: LIVECODEBENCH_TESTS_KIND,
      gradingImage: grading.image,
      testsSha256,
      testCount,
      perTestTimeoutSec: 6,
    },
    codingBench: {
      subbench: "livecodebench",
      variant: subLock.variant,
      problemId: ref.problemId,
      fnName: fnName ?? null,
      testsRef: {
        cacheFile: ref.cacheFile,
        byteOffset: ref.byteOffset,
        byteLength: ref.byteLength,
        rowSha256,
        testsSha256,
      },
    },
    source: {
      dataset: subLock.dataset,
      revision: subLock.revision,
      split: subLock.file,
      sourceTaskId: ref.problemId,
    },
  };
}

function decodeCount(raw) {
  if (raw === "") return 0;
  try {
    return JSON.parse(raw).length;
  } catch {
    // zlib+base64-compressed private cases are counted by the grader at run
    // time; the record's advisory testCount stays a lower bound.
    return 0;
  }
}

export function livecodebenchCacheFileName(subLock) {
  return `codebench-livecodebench-${subLock.revision.slice(0, 12)}-${subLock.file}`;
}

// ---- HF datasets-server /rows fetch -----------------------------------------

let nextFetchAt = 0;

async function fetchBytes(url, label) {
  let lastError;
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      const pacing = Math.max(0, nextFetchAt - Date.now());
      if (pacing > 0) await new Promise((done) => setTimeout(done, pacing));
      nextFetchAt = Date.now() + 1_200;
      const response = await fetch(url, { headers: { "user-agent": "omega-tui-corpus-builder/2.0" } });
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await new Promise((done) => setTimeout(done, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(30_000, attempt * 5_000)));
        throw new Error("HTTP 429");
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 8 && !/HTTP 429/u.test(String(error))) {
        await new Promise((done) => setTimeout(done, Math.min(5_000, attempt * 500)));
      }
    }
  }
  throw new Error(`failed to fetch ${label}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function loadCachedBytes({ path, url, offline, label }) {
  if (existsSync(path)) return readFileSync(path);
  if (offline) throw new Error(`${label} is not cached at ${path} and offline was requested`);
  const bytes = await fetchBytes(url, label);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return bytes;
}

function parquetCacheName(subLock) {
  return `codebench-${subLock.dataset.replace(/[^A-Za-z0-9]+/gu, "-")}-${subLock.revision.slice(0, 12)}-${subLock.split}.parquet`;
}

function parquetUrl(subLock) {
  return `https://huggingface.co/datasets/${subLock.dataset}/resolve/${subLock.revision}/${subLock.parquetPath}`;
}

function rowsPageUrl(subLock, offset) {
  const ds = encodeURIComponent(subLock.dataset);
  const config = encodeURIComponent(subLock.config);
  const split = encodeURIComponent(subLock.split);
  return `${subLock.rowsApi}?dataset=${ds}&config=${config}&split=${split}&offset=${offset}&length=${subLock.pageSize}`;
}

async function fetchDatasetRows(subLock, options) {
  const cacheDir = resolve(options.cacheDir ?? defaultCodingBenchCacheDir(options.env ?? process.env));
  const offline = options.offline === true;
  // Integrity anchor: the pinned parquet (matches the SWE-bench adapter).
  const parquetPath = resolve(cacheDir, parquetCacheName(subLock));
  const parquetBytes = await loadCachedBytes({ path: parquetPath, url: parquetUrl(subLock), offline, label: `${subLock.dataset} parquet` });
  const parquetSha = sha256Hex(parquetBytes);
  if (parquetSha !== subLock.parquetSha256) {
    throw new Error(`${subLock.dataset} parquet failed its locked sha256: ${parquetSha}`);
  }
  const rows = [];
  for (let offset = 0; offset < subLock.records; offset += subLock.pageSize) {
    const pagePath = resolve(cacheDir, `codebench-${subLock.dataset.replace(/[^A-Za-z0-9]+/gu, "-")}-${subLock.revision.slice(0, 12)}-${subLock.split}-${offset}.json`);
    const bytes = await loadCachedBytes({ path: pagePath, url: rowsPageUrl(subLock, offset), offline, label: `${subLock.dataset} rows @${offset}` });
    const page = JSON.parse(bytes.toString("utf8"));
    if (page.num_rows_total !== subLock.records || !Array.isArray(page.rows)) {
      throw new Error(`${subLock.dataset} page ${offset} does not match locked record count ${subLock.records}`);
    }
    for (const entry of page.rows) {
      if (entry?.row === undefined) throw new Error(`${subLock.dataset} page ${offset} has a malformed row`);
      rows.push(entry.row);
    }
  }
  if (rows.length !== subLock.records) {
    throw new Error(`${subLock.dataset} resolved ${rows.length}/${subLock.records} rows`);
  }
  return rows;
}

// ---- Top-level builder -------------------------------------------------------

const SUBBENCH_BUILDERS = Object.freeze({
  "evalplus-humanevalplus": evalplusHumanEvalRecord,
  "evalplus-mbppplus": evalplusMbppRecord,
  bigcodebench: bigcodebenchRecord,
});

/**
 * Build normalized coding-bundle records. Returns an array; per-sub-bench
 * blocks (e.g. LiveCodeBench not materialized) are attached as a non-throwing
 * `blocks` property on the returned array unless options.strict is set.
 *
 * options.fetchRows(subLock, options) -> rows[] is injectable for offline
 * tests. options.rows lets a caller pass pre-fetched rows per sub-bench key.
 */
export async function buildCodingBenchTasks(options = {}) {
  const lock = options.lock ?? loadCodingBenchLock(options.lockPath);
  const grading = lock.grading;
  const requested = Array.isArray(options.subbenches) && options.subbenches.length > 0
    ? options.subbenches
    : Object.keys(lock.subbenches);
  const fetchRows = options.fetchRows ?? fetchDatasetRows;
  const records = [];
  const blocks = [];

  for (const key of requested) {
    const subLock = lock.subbenches[key];
    if (!isRecord(subLock)) throw new Error(`coding-bench lock has no sub-bench ${key}`);
    if (key === "livecodebench") {
      try {
        records.push(...livecodebenchRecordsFromCache(subLock, grading, options));
      } catch (error) {
        if (error.code === "LIVECODEBENCH_NOT_MATERIALIZED" && options.strict !== true) {
          blocks.push({ subbench: key, runnable: false, reason: error.message });
          continue;
        }
        throw error;
      }
      continue;
    }
    const builder = SUBBENCH_BUILDERS[key];
    if (builder === undefined) throw new Error(`coding-bench builder missing for ${key}`);
    const rows = options.rows?.[key] ?? await fetchRows(subLock, options);
    for (const row of rows) records.push(builder(row, subLock, grading));
  }

  const ids = new Set();
  for (const record of records) {
    if (ids.has(record.id)) throw new Error(`duplicate coding-bench record id: ${record.id}`);
    ids.add(record.id);
  }
  records.blocks = blocks;
  return records;
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const only = args.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  const outIdx = args.indexOf("--out");
  const out = outIdx === -1 ? undefined : args[outIdx + 1];
  buildCodingBenchTasks({
    offline: args.includes("--offline"),
    subbenches: only ? only.split(",") : undefined,
  }).then((records) => {
    const byFamily = {};
    for (const r of records) byFamily[r.family] = (byFamily[r.family] ?? 0) + 1;
    if (out !== undefined) writeFileSync(resolve(out), JSON.stringify(records, null, 2));
    console.log(JSON.stringify({ total: records.length, byFamily, blocks: records.blocks }, null, 2));
  }).catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
