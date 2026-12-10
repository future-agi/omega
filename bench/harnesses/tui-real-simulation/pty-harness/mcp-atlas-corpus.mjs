// MCP-Atlas corpus builder — the 500 public tasks of Scale AI's MCP-Atlas
// benchmark (ScaleAI/MCP-Atlas on Hugging Face, arXiv 2602.00933) normalized
// into PTY-harness corpus records.
//
// HONEST CLASSIFICATION (feasibility-first, verified 2026-07-12):
//   (a) public + official deterministic checker .......... 0 tasks
//   (b) held-out split ................................... 500 tasks, NOT
//       enumerable (private validation set: ids/prompts/claims unreleased),
//       so no records can be emitted for them at all;
//   (c) judge-only ....................................... all 500 public
//       tasks. The only official scorer is LLM-as-judge claim coverage
//       (services/scoring/score_claims.py, default judge
//       gemini/gemini-3.1-pro-preview); the reference TRAJECTORY column is
//       documented as post-evaluation diagnostics, never scoring.
// Every emitted record is therefore classification.runnable === false with
// class "judge-only", and evaluateMcpAtlasTask fails closed. No unofficial
// substitute grader is wired.
//
// Reference material (GTFA_CLAIMS, TRAJECTORY) is OPERATOR-SIDE ONLY: it lives
// in mcpAtlas.oracleMaterial, is flagged redacted via the oracle marker, and
// never appears in model-visible turn text (the turn is exactly the official
// PROMPT).
//
// Usage:
//   node mcp-atlas-corpus.mjs [--lock <lock.json>] [--cache-dir <dir>] [--offline]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MCP_ATLAS_BLOCK_CLASS,
  MCP_ATLAS_BLOCK_REASON,
  MCP_ATLAS_CHECK_KIND,
  MCP_ATLAS_FAMILY,
  MCP_ATLAS_RUNTIME,
} from "./mcp-atlas-environment.mjs";

export const MCP_ATLAS_LOCK_KEY = "mcp-atlas";
export const MCP_ATLAS_RECORDS = 500;
export const MCP_ATLAS_HELD_OUT = Object.freeze({
  records: 500,
  enumerable: false,
  reason: "held-out split",
  detail: "private validation set: ids, prompts, and claims were never released, so no corpus records can exist for it",
});
// Matches the long-running tool-use families (tau2/swe-bench-verified) so
// scheduling parity is explicit rather than implied.
export const MCP_ATLAS_TIMEOUT_MS = 230_000;

const TASK_KEY_PATTERN = /^[a-f0-9]{24}$/u;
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

export function defaultMcpAtlasLockPath() {
  return resolve(here, "source-locks", "mcp-atlas.lock.json");
}

export function defaultMcpAtlasCacheDir(env = process.env) {
  return resolve(
    env.TUI_SIM_CORPUS_CACHE ??
    resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
}

export function mcpAtlasCacheFileName(source, split, offset) {
  return `mcp-atlas-${source.revision}-${split}-${offset}.json`;
}

export function mcpAtlasParquetCacheFileName(source) {
  return `mcp-atlas-${source.revision}.parquet`;
}

export function validateMcpAtlasLock(lock) {
  requiredRecord(lock, "MCP-Atlas source lock");
  if (lock.schemaVersion !== 1) {
    throw new Error(`unsupported MCP-Atlas lock schemaVersion ${String(lock.schemaVersion)}`);
  }
  const source = requiredRecord(lock.source, "MCP-Atlas lock source");
  if (source.family !== MCP_ATLAS_FAMILY) {
    throw new Error(`MCP-Atlas lock family must be ${MCP_ATLAS_FAMILY}`);
  }
  requiredString(source.dataset, "MCP-Atlas dataset");
  if (!/^[a-f0-9]{40}$/u.test(String(source.revision ?? ""))) {
    throw new Error("MCP-Atlas revision must be a 40-char git sha");
  }
  requiredString(source.config, "MCP-Atlas config");
  requiredString(source.rowsApi, "MCP-Atlas rows API");
  if (!Number.isInteger(source.pageSize) || source.pageSize < 1) {
    throw new Error("MCP-Atlas pageSize must be positive");
  }
  const split = requiredRecord(source.splits?.train, "MCP-Atlas train split lock");
  if (split.records !== MCP_ATLAS_RECORDS) {
    throw new Error(`MCP-Atlas train split must lock exactly ${MCP_ATLAS_RECORDS} records`);
  }
  requiredString(split.parquetPath, "MCP-Atlas train parquetPath");
  if (!/^[a-f0-9]{64}$/u.test(String(split.parquetSha256 ?? ""))) {
    throw new Error("MCP-Atlas train parquetSha256 must be a sha256 hex digest");
  }
  const harness = requiredRecord(source.harness, "MCP-Atlas harness lock");
  requiredString(harness.sandboxImage, "MCP-Atlas sandbox image");
  if (!/^sha256:[0-9a-f]{64}$/u.test(String(harness.sandboxImageDigest ?? ""))) {
    throw new Error("MCP-Atlas sandboxImageDigest must be a sha256 digest");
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

function parquetUrl(source) {
  const path = requiredString(source.splits?.train?.parquetPath, "MCP-Atlas train parquetPath")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return `https://huggingface.co/datasets/${source.dataset}/resolve/${source.revision}/${path}?download=true`;
}

async function verifyParquetPin(cacheDir, source, offline) {
  const splitLock = source.splits.train;
  const path = resolve(cacheDir, mcpAtlasParquetCacheFileName(source));
  const bytes = await loadCachedBytes({
    path,
    url: parquetUrl(source),
    offline,
    label: "MCP-Atlas parquet",
  });
  verifySha256(bytes, splitLock.parquetSha256, "MCP-Atlas parquet");
  return { path: splitLock.parquetPath, sha256: splitLock.parquetSha256, bytes: bytes.length };
}

async function loadRowsPage(cacheDir, source, offset, offline) {
  const path = resolve(cacheDir, mcpAtlasCacheFileName(source, "train", offset));
  const bytes = await loadCachedBytes({
    path,
    url: rowsPageUrl(source, "train", offset),
    offline,
    label: `MCP-Atlas train rows at offset ${offset}`,
  });
  const page = JSON.parse(bytes.toString("utf8"));
  const expectedRows = source.splits.train.records;
  if (page.num_rows_total !== expectedRows || !Array.isArray(page.rows)) {
    throw new Error(`MCP-Atlas train page ${offset} does not match locked row count ${expectedRows}`);
  }
  page.rows.forEach((entry, index) => {
    if (entry?.row_idx !== offset + index || entry?.row === undefined) {
      throw new Error(`MCP-Atlas train page ${offset} has a non-contiguous row index`);
    }
  });
  return page.rows.map((entry) => entry.row);
}

function parseEnabledTools(raw, label) {
  const parsed = JSON.parse(requiredString(raw, label));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${label} must decode to a non-empty array`);
  }
  return parsed.map((name) => requiredString(String(name), `${label} entry`));
}

function trajectoryToolCallCount(raw, label) {
  const parsed = JSON.parse(requiredString(raw, label));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${label} must decode to a non-empty message array`);
  }
  let count = 0;
  for (const message of parsed) {
    if (Array.isArray(message?.tool_calls)) count += message.tool_calls.length;
  }
  return count;
}

/**
 * GTFA_CLAIMS ships as a Python-repr list string (mixed quote styles), not
 * JSON. We keep the raw string as the operator-side reference and only count
 * claims when the payload happens to parse as JSON; the count is metadata,
 * never grading.
 */
function tryClaimCount(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : null;
  } catch {
    return null;
  }
}

/**
 * Normalize one MCP-Atlas row into a corpus record. The model-visible turn is
 * exactly the official PROMPT; ENABLED_TOOLS is environment configuration
 * (the official controlled tool exposure), and GTFA_CLAIMS/TRAJECTORY are
 * operator-side oracle material flagged redacted for public projection.
 */
export function mcpAtlasTask(row, source) {
  requiredRecord(row, "MCP-Atlas row");
  const taskKey = requiredString(row.TASK, "MCP-Atlas TASK");
  if (!TASK_KEY_PATTERN.test(taskKey)) {
    throw new Error(`MCP-Atlas TASK must be 24-char lowercase hex: ${taskKey}`);
  }
  const prompt = requiredString(row.PROMPT, `MCP-Atlas ${taskKey} PROMPT`);
  const enabledTools = parseEnabledTools(row.ENABLED_TOOLS, `MCP-Atlas ${taskKey} ENABLED_TOOLS`);
  const gtfaClaims = requiredString(row.GTFA_CLAIMS, `MCP-Atlas ${taskKey} GTFA_CLAIMS`);
  const trajectory = requiredString(row.TRAJECTORY, `MCP-Atlas ${taskKey} TRAJECTORY`);
  const toolCallCount = trajectoryToolCallCount(trajectory, `MCP-Atlas ${taskKey} TRAJECTORY`);
  const harness = source.harness ?? {};
  return {
    id: `mcp-atlas-${taskKey}`,
    family: MCP_ATLAS_FAMILY,
    benchlmKey: "mcpAtlas",
    category: "tool-call",
    longRunning: true,
    timeout: MCP_ATLAS_TIMEOUT_MS,
    turns: [prompt],
    sourcePrompt: prompt,
    mcpAtlas: {
      taskKey,
      runtime: MCP_ATLAS_RUNTIME,
      enabledTools,
      toolCallCount,
      claimCount: tryClaimCount(gtfaClaims),
      sandbox: {
        image: String(harness.sandboxImage ?? ""),
        imageDigest: String(harness.sandboxImageDigest ?? ""),
      },
      // Operator-side reference material; see the oracle marker below.
      oracleMaterial: { gtfaClaims, trajectory },
    },
    classification: {
      runnable: false,
      class: MCP_ATLAS_BLOCK_CLASS,
      reason: MCP_ATLAS_BLOCK_REASON,
    },
    // Marker only: the reference material lives in mcpAtlas.oracleMaterial and
    // is operator-side by construction (never rendered into turns, redacted
    // from public receipts like the existing swe-bench/webarena families).
    oracle: {
      kind: MCP_ATLAS_CHECK_KIND,
      operatorSide: true,
      redacted: true,
      grader: "evaluateMcpAtlasTask",
      referenceFields: ["mcpAtlas.oracleMaterial.gtfaClaims", "mcpAtlas.oracleMaterial.trajectory"],
    },
    source: {
      dataset: source.dataset,
      revision: source.revision,
      split: "train",
      sourceTaskId: taskKey,
    },
  };
}

/**
 * Build all 500 public MCP-Atlas corpus records from the pinned dataset.
 * Verifies the locked parquet sha256 and consumes the cached rows-API pages,
 * mirroring buildSweBenchVerifiedTasks. The 500 held-out tasks cannot be
 * built: see MCP_ATLAS_HELD_OUT.
 */
export async function buildMcpAtlasTasks(options = {}) {
  const lockPath = resolve(options.lockPath ?? defaultMcpAtlasLockPath());
  const cacheDir = resolve(options.cacheDir ?? defaultMcpAtlasCacheDir());
  const offline = options.offline === true;
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const source = validateMcpAtlasLock(lock);
  await verifyParquetPin(cacheDir, source, offline);

  const records = [];
  const ids = new Set();
  const expected = source.splits.train.records;
  for (let offset = 0; offset < expected; offset += source.pageSize) {
    const rows = await loadRowsPage(cacheDir, source, offset, offline);
    if (rows.length === 0) {
      throw new Error(`MCP-Atlas train rows ended before locked row count ${expected}`);
    }
    for (const row of rows) {
      const task = mcpAtlasTask(row, source);
      if (ids.has(task.id)) throw new Error(`duplicate MCP-Atlas id: ${task.id}`);
      ids.add(task.id);
      records.push(task);
    }
  }
  if (records.length !== expected) {
    throw new Error(`MCP-Atlas produced ${records.length}/${expected} records`);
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
      console.error("usage: node mcp-atlas-corpus.mjs [--lock file] [--cache-dir dir] [--offline]");
      process.exit(2);
    }
  }
  try {
    const records = await buildMcpAtlasTasks(options);
    const runnable = records.filter((task) => task.classification?.runnable === true).length;
    const judgeOnly = records.filter((task) => task.classification?.class === MCP_ATLAS_BLOCK_CLASS).length;
    console.log(`[mcp-atlas] ${records.length} records, ${runnable} runnable, ${judgeOnly} judge-only`);
    console.log(`[mcp-atlas] held-out: ${MCP_ATLAS_HELD_OUT.records} tasks, not enumerable (${MCP_ATLAS_HELD_OUT.reason})`);
    console.log(`[mcp-atlas] corpus sha256 ${sha256(JSON.stringify(records))}`);
  } catch (error) {
    console.error(`[mcp-atlas] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
