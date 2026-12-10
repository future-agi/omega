// Source-integrity evidence for the real Terminal-Bench 2.1 ten-trial gate.
// This module deliberately reads only task metadata and hashed grading material;
// it never serializes prompts, tests, or solution contents into a receipt.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  TERMINAL_BENCH_SOURCE_LOCK_PATH,
  validateTerminalBenchSourceLock,
} from "./terminal-bench-corpus.mjs";
import {
  readTerminalBenchTaskMaterial,
  TERMINAL_BENCH_ROOT_ENV,
} from "./terminal-bench-environment.mjs";

export const TERMINAL_BENCH_QUARANTINE_ENV = "TUI_SIM_TERMINAL_BENCH_QUARANTINE";
export const TERMINAL_BENCH_SELECTED_TASKS_ENV = "TUI_SIM_TERMINAL_BENCH_SELECTED_TASKS";
export const TERMINAL_BENCH_RECEIPT_ENV = "TUI_SIM_TERMINAL_BENCH_SOURCE_INTEGRITY_RECEIPT";
export const TERMINAL_BENCH_REAL_TRIAL_COUNT = 10;
export const TERMINAL_BENCH_CANONICAL_LOCK_SHA256 =
  "3b6a5a2571df50cb9933e929a961e01ab62aef995ec61e031c73b116b8374a91";
export const TERMINAL_BENCH_CANONICAL_RECORD_COUNT = 89;

export const REAL_TEN_TRIAL_CANDIDATE_IDS = [
  "cobol-modernization",
  "overfull-hbox",
  "adaptive-rejection-sampler",
  "break-filter-js-from-html",
  "build-cython-ext",
  "db-wal-recovery",
  "extract-elf",
  "git-leak-recovery",
  "gcode-to-text",
  "log-summary-date-ranges",
];

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(here, "..", "..", "..", "..");
const SHA256_HEX = /^[a-f0-9]{64}$/u;

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function parseExactIdList(value, label) {
  const text = cleanText(value);
  if (text === undefined) return [];
  const ids = text.split(",").map((id) => id.trim());
  if (ids.some((id) => id.length === 0)) {
    throw new Error(`${label} must be a comma-separated list of non-empty task IDs`);
  }
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  if (duplicates.length > 0) {
    throw new Error(`${label} contains duplicate task IDs: ${[...new Set(duplicates)].sort().join(", ")}`);
  }
  return ids;
}

function normalizeExplicitIdList(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of task IDs`);
  return parseExactIdList(value.map((id) => String(id)).join(","), label);
}

function resolveDatasetRoot(lock, { datasetRoot, env = process.env, root = DEFAULT_REPO_ROOT } = {}) {
  const override = cleanText(datasetRoot) ?? cleanText(env[TERMINAL_BENCH_ROOT_ENV]);
  return override === undefined ? resolve(root, lock.path) : resolve(override);
}

function loadPinnedLock(lockPath) {
  const resolvedPath = resolve(lockPath);
  const bytes = readFileSync(resolvedPath);
  return {
    lock: validateTerminalBenchSourceLock(JSON.parse(bytes.toString("utf8"))),
    file: basename(resolvedPath),
    sha256: sha256Hex(bytes),
  };
}

/**
 * Release mode has one immutable source of truth. The pinned full-file digest
 * binds the complete 89-task map, not merely the selected ten task hashes.
 */
export function loadCanonicalTerminalBenchSourceLock() {
  const loaded = loadPinnedLock(TERMINAL_BENCH_SOURCE_LOCK_PATH);
  if (loaded.sha256 !== TERMINAL_BENCH_CANONICAL_LOCK_SHA256) {
    throw new Error("Terminal-Bench release mode requires the canonical lock's pinned full-file SHA-256");
  }
  const taskCount = Object.keys(loaded.lock.tasks).length;
  if (
    loaded.lock.records !== TERMINAL_BENCH_CANONICAL_RECORD_COUNT ||
    taskCount !== TERMINAL_BENCH_CANONICAL_RECORD_COUNT
  ) {
    throw new Error(`Terminal-Bench release mode requires the full ${TERMINAL_BENCH_CANONICAL_RECORD_COUNT}-task lock map`);
  }
  return loaded;
}

function assertReleaseSourceInputs(options, env) {
  if (options.lockPath !== undefined) {
    throw new Error("Terminal-Bench release mode rejects --lock overrides");
  }
  if (options.datasetRoot !== undefined) {
    throw new Error("Terminal-Bench release mode rejects --dataset-root overrides");
  }
  if (cleanText(env[TERMINAL_BENCH_ROOT_ENV]) !== undefined) {
    throw new Error(`Terminal-Bench release mode rejects ${TERMINAL_BENCH_ROOT_ENV} overrides`);
  }
}

function sourceMismatch(taskId, expectedHash, datasetRoot) {
  try {
    const actualHash = readTerminalBenchTaskMaterial(resolve(datasetRoot, taskId)).contentSha256;
    return actualHash === expectedHash
      ? null
      : { id: taskId, expectedHash, actualHash, reason: "content-hash-mismatch" };
  } catch {
    return { id: taskId, expectedHash, actualHash: null, reason: "task-material-unreadable" };
  }
}

function assertExactQuarantine({ lockTaskIds, mismatches, quarantineIds }) {
  const locked = new Set(lockTaskIds);
  const mismatchIds = new Set(mismatches.map((entry) => entry.id));
  const nonexistent = quarantineIds.filter((id) => !locked.has(id));
  const matching = quarantineIds.filter((id) => locked.has(id) && !mismatchIds.has(id));
  const missing = [...mismatchIds].filter((id) => !quarantineIds.includes(id)).sort();
  if (nonexistent.length === 0 && matching.length === 0 && missing.length === 0) return;

  const problems = [];
  if (nonexistent.length > 0) problems.push(`nonexistent=${nonexistent.sort().join(",")}`);
  if (matching.length > 0) problems.push(`lock-matched=${matching.sort().join(",")}`);
  if (missing.length > 0) problems.push(`unquarantined-mismatch=${missing.join(",")}`);
  throw new Error(`Terminal-Bench quarantine must exactly name every and only mismatched task: ${problems.join("; ")}`);
}

function assertSelectedTasks({ selectedTaskIds, lockTaskIds, mismatchIds, quarantineIds }) {
  if (selectedTaskIds.length === 0) return;
  if (selectedTaskIds.length !== TERMINAL_BENCH_REAL_TRIAL_COUNT) {
    throw new Error(`Terminal-Bench real gate requires exactly ${TERMINAL_BENCH_REAL_TRIAL_COUNT} selected task IDs, got ${selectedTaskIds.length}`);
  }
  const locked = new Set(lockTaskIds);
  const invalid = selectedTaskIds.filter((id) => !locked.has(id));
  if (invalid.length > 0) {
    throw new Error(`Selected Terminal-Bench task IDs are not in the lock: ${invalid.sort().join(", ")}`);
  }
  const unverified = selectedTaskIds.filter((id) => mismatchIds.has(id) || quarantineIds.includes(id));
  if (unverified.length > 0) {
    throw new Error(`Selected Terminal-Bench tasks must be lock-verified and not quarantined: ${unverified.sort().join(", ")}`);
  }
}

/**
 * Verify every lock record against the local Terminal-Bench 2.1 checkout.
 * A quarantine is an explicit acknowledgement of every mismatch, never a skip.
 */
export function verifyTerminalBenchSourceIntegrity(options = {}) {
  const env = options.env ?? process.env;
  const release = options.release === true;
  if (release) assertReleaseSourceInputs(options, env);
  const loaded = release
    ? loadCanonicalTerminalBenchSourceLock()
    : loadPinnedLock(options.lockPath ?? TERMINAL_BENCH_SOURCE_LOCK_PATH);
  const { lock, file: lockFile, sha256: lockSha256 } = loaded;
  const datasetRoot = resolveDatasetRoot(lock, {
    ...(release ? {} : { datasetRoot: options.datasetRoot }),
    env,
    root: options.root,
  });
  if (!existsSync(datasetRoot)) throw new Error("Terminal-Bench dataset root does not exist");

  const quarantineIds = options.quarantineIds === undefined
    ? parseExactIdList(env[TERMINAL_BENCH_QUARANTINE_ENV], TERMINAL_BENCH_QUARANTINE_ENV)
    : normalizeExplicitIdList(options.quarantineIds, "quarantineIds");
  const selectedTaskIds = options.selectedTaskIds === undefined
    ? parseExactIdList(env[TERMINAL_BENCH_SELECTED_TASKS_ENV], TERMINAL_BENCH_SELECTED_TASKS_ENV)
    : normalizeExplicitIdList(options.selectedTaskIds, "selectedTaskIds");
  const lockTaskIds = Object.keys(lock.tasks).sort();
  const mismatches = lockTaskIds
    .map((taskId) => sourceMismatch(taskId, lock.tasks[taskId], datasetRoot))
    .filter((entry) => entry !== null);

  assertExactQuarantine({ lockTaskIds, mismatches, quarantineIds });
  const mismatchIds = new Set(mismatches.map((entry) => entry.id));
  assertSelectedTasks({ selectedTaskIds, lockTaskIds, mismatchIds, quarantineIds });

  const quarantined = mismatches
    .filter((entry) => quarantineIds.includes(entry.id))
    .sort((left, right) => left.id.localeCompare(right.id));
  return {
    kind: "terminal-bench-2-1-source-integrity-receipt/v1",
    sourceEvidenceOnly: true,
    dataset: lock.dataset,
    version: lock.version,
    lock: { file: lockFile, sha256: lockSha256 },
    verifiedCount: lockTaskIds.length - quarantined.length,
    quarantined,
    selectedTaskIds,
    selectedTasks: selectedTaskIds.map((id) => ({ id, contentSha256: lock.tasks[id] })),
  };
}

export function writeTerminalBenchSourceIntegrityReceipt(receipt, outputPath) {
  writeFileSync(resolve(outputPath), `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
}

export function parseTerminalBenchSourceIntegrityCli(argv, env = process.env) {
  const parsed = { env, quarantineValues: [], selectedValues: [], release: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--release") {
      parsed.release = true;
      continue;
    }
    if (["--lock", "--dataset-root", "--quarantine", "--selected", "--out"].includes(arg)) {
      const value = argv[++index];
      if (cleanText(value) === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--lock") parsed.lockPath = value;
      if (arg === "--dataset-root") parsed.datasetRoot = value;
      if (arg === "--quarantine") parsed.quarantineValues.push(value);
      if (arg === "--selected") parsed.selectedValues.push(value);
      if (arg === "--out") parsed.outputPath = value;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  if (parsed.quarantineValues.length > 0 && cleanText(env[TERMINAL_BENCH_QUARANTINE_ENV]) !== undefined) {
    throw new Error(`Use either --quarantine or ${TERMINAL_BENCH_QUARANTINE_ENV}, not both`);
  }
  if (parsed.selectedValues.length > 0 && cleanText(env[TERMINAL_BENCH_SELECTED_TASKS_ENV]) !== undefined) {
    throw new Error(`Use either --selected or ${TERMINAL_BENCH_SELECTED_TASKS_ENV}, not both`);
  }
  const result = {
    ...parsed,
  };
  if (parsed.quarantineValues.length > 0) {
    result.quarantineIds = parseExactIdList(parsed.quarantineValues.join(","), "--quarantine");
  }
  if (parsed.selectedValues.length > 0) {
    result.selectedTaskIds = parseExactIdList(parsed.selectedValues.join(","), "--selected");
  }
  if (result.release === true) assertReleaseSourceInputs(result, env);
  return result;
}

export const TERMINAL_BENCH_SOURCE_INTEGRITY_HELP = `usage: node terminal-bench-source-integrity.mjs [options]

Verify every Terminal-Bench 2.1 lock record before a real ten-trial gate.
This is source-integrity evidence only; it does not execute a benchmark.

Options:
  --lock <path>          Pinned lock JSON (default: repository Terminal-Bench 2.1 lock)
  --dataset-root <path>  Local Terminal-Bench checkout (default: lock path or ${TERMINAL_BENCH_ROOT_ENV})
  --release              Require the canonical repository lock, pinned full-file SHA-256, and canonical dataset root
  --quarantine <ids>     Exact comma-separated mismatch task IDs; may be repeated
  --selected <ids>       Exactly 10 comma-separated task IDs; may be repeated
  --out <path>           Also write the deterministic JSON receipt to this path
  -h, --help             Show this help

Environment:
  ${TERMINAL_BENCH_QUARANTINE_ENV}=id[,id...]
  ${TERMINAL_BENCH_SELECTED_TASKS_ENV}=id[,id...]
  ${TERMINAL_BENCH_RECEIPT_ENV}=path

Example:
  node terminal-bench-source-integrity.mjs --quarantine install-windows-3.11 --selected cobol-modernization,overfull-hbox,adaptive-rejection-sampler,break-filter-js-from-html,build-cython-ext,db-wal-recovery,extract-elf,git-leak-recovery,gcode-to-text,log-summary-date-ranges`;

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const options = parseTerminalBenchSourceIntegrityCli(process.argv.slice(2));
    if (options.help) {
      console.log(TERMINAL_BENCH_SOURCE_INTEGRITY_HELP);
    } else {
      const receipt = verifyTerminalBenchSourceIntegrity(options);
      const outputPath = options.outputPath ?? cleanText(process.env[TERMINAL_BENCH_RECEIPT_ENV]);
      if (outputPath !== undefined) writeTerminalBenchSourceIntegrityReceipt(receipt, outputPath);
      console.log(JSON.stringify(receipt, null, 2));
    }
  } catch (error) {
    console.error(`Terminal-Bench source-integrity preflight failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
