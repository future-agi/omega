// Terminal-Bench 2.1 corpus builder: turn the locked local dataset checkout into
// normalized, deterministically-gradeable corpus records. One concern: task-material
// -> corpus-record normalization for the "terminal-bench" family (dataset 2.1 — a
// point release; never label it 2.0). Provisioning/grading live in
// terminal-bench-environment.mjs; shared-file registration is documented in
// INTEGRATION-terminal-bench.md.
//
// Oracle discipline: the only model-visible material is instruction.md (the single
// turn). tests/ and solution/ stay operator-side on disk, referenced from the record
// exclusively through the locked content hash; solution/ is not even part of that
// hash, so no record field can encode answer material.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import {
  readTerminalBenchTaskMaterial,
  TERMINAL_BENCH_DATASET_VERSION,
  TERMINAL_BENCH_FAMILY,
  TERMINAL_BENCH_ROOT_ENV,
  TERMINAL_BENCH_RUNTIME,
  TERMINAL_BENCH_TESTS_KIND,
} from "./terminal-bench-environment.mjs";

export const TERMINAL_BENCH_LOCK_KEY = "terminal-bench-2-1";
export const TERMINAL_BENCH_SOURCE_LOCK_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "source-locks",
  "terminal-bench-2-1.lock.json",
);
// The lock's `path` is relative to the same repo root build-corpus-10k.mjs uses
// (the omega checkout: pty-harness -> tui-real-simulation -> programs -> docs -> omega).
const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SHA256_HEX = /^[a-f0-9]{64}$/u;

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate the family source lock. The version gate is strict: Terminal-Bench
 * 2.1 is a point release and the lock must never drift to "2.0" or any other
 * label.
 */
export function validateTerminalBenchSourceLock(lock) {
  if (!isRecord(lock)) throw new Error("Terminal-Bench source lock must be a JSON object");
  if (lock.version !== TERMINAL_BENCH_DATASET_VERSION) {
    throw new Error(`Terminal-Bench source lock version must be ${TERMINAL_BENCH_DATASET_VERSION}, got ${String(lock.version)}`);
  }
  if (cleanText(lock.dataset) === undefined) throw new Error("Terminal-Bench source lock is missing dataset");
  if (cleanText(lock.path) === undefined) throw new Error("Terminal-Bench source lock is missing path");
  if (!Number.isInteger(lock.records) || lock.records < 1) {
    throw new Error("Terminal-Bench source lock records must be a positive integer");
  }
  if (!isRecord(lock.tasks)) throw new Error("Terminal-Bench source lock is missing per-task content hashes");
  const names = Object.keys(lock.tasks);
  if (names.length !== lock.records) {
    throw new Error(`Terminal-Bench source lock must hash exactly ${lock.records} tasks, found ${names.length}`);
  }
  for (const name of names) {
    if (!SHA256_HEX.test(String(lock.tasks[name]))) {
      throw new Error(`Terminal-Bench task ${name} must lock a lowercase sha256 content hash`);
    }
  }
  return lock;
}

export function loadTerminalBenchSourceLock(lockPath = TERMINAL_BENCH_SOURCE_LOCK_PATH) {
  return validateTerminalBenchSourceLock(JSON.parse(readFileSync(lockPath, "utf8")));
}

function resolveDatasetRoot(lock, options) {
  const override = cleanText(options.datasetRoot)
    ?? cleanText((options.env ?? process.env)[TERMINAL_BENCH_ROOT_ENV]);
  if (override !== undefined) return resolve(override);
  return resolve(options.root ?? DEFAULT_REPO_ROOT, lock.path);
}

/**
 * Normalize one task's material into a corpus record. This shape is the
 * family's record contract; build-corpus-10k.mjs must produce byte-identical
 * records so material fingerprints agree across builders.
 */
export function terminalBenchCorpusRecord(material) {
  const instruction = material.instruction.trim();
  if (instruction.length === 0) {
    throw new Error(`Terminal-Bench task ${material.taskName} has an empty instruction.md`);
  }
  const toml = material.toml;
  return {
    id: `terminal-bench-2-1-${material.taskName}`,
    family: TERMINAL_BENCH_FAMILY,
    benchlmKey: "terminalBench",
    category: "terminal",
    longRunning: true,
    runtime: TERMINAL_BENCH_RUNTIME,
    timeout: Math.ceil(toml.agentTimeoutSec * 1000),
    turns: [instruction],
    sourcePrompt: instruction,
    // Material scoring identity: image + grading-material hash + verifier budget.
    evaluator: {
      kind: TERMINAL_BENCH_TESTS_KIND,
      dockerImage: toml.dockerImage,
      contentSha256: material.contentSha256,
      materialSnapshotSha256: material.materialSnapshotSha256,
      testsSnapshotSha256: material.testsSnapshotSha256,
      verifierTimeoutSec: toml.verifierTimeoutSec,
    },
    terminalBench: {
      taskName: material.taskName,
      dataset: "terminal-bench",
      version: TERMINAL_BENCH_DATASET_VERSION,
      dockerImage: toml.dockerImage,
      verifierTimeoutSec: toml.verifierTimeoutSec,
      agentTimeoutSec: toml.agentTimeoutSec,
      difficulty: toml.difficulty,
      category: toml.category,
      tags: toml.tags,
      cpus: toml.cpus,
      memoryMb: toml.memoryMb,
      storageMb: toml.storageMb,
      allowInternet: toml.allowInternet,
      contentSha256: material.contentSha256,
      materialSnapshotSha256: material.materialSnapshotSha256,
      testsSnapshotSha256: material.testsSnapshotSha256,
    },
    source: {
      dataset: "laude-institute/terminal-bench",
      version: TERMINAL_BENCH_DATASET_VERSION,
      sourceTaskId: material.taskName,
    },
  };
}

/**
 * Build every Terminal-Bench 2.1 corpus record from the locked local dataset.
 * Fails loud on any drift: missing tasks, content-hash mismatches, duplicate
 * material fingerprints, or a record count different from the lock.
 */
export async function buildTerminalBenchTasks(options = {}) {
  const lock = options.lock !== undefined
    ? validateTerminalBenchSourceLock(options.lock)
    : loadTerminalBenchSourceLock(options.lockPath ?? TERMINAL_BENCH_SOURCE_LOCK_PATH);
  const datasetRoot = resolveDatasetRoot(lock, options);
  const records = [];
  const fingerprints = new Set();
  for (const name of Object.keys(lock.tasks).sort()) {
    const material = readTerminalBenchTaskMaterial(resolve(datasetRoot, name));
    if (material.contentSha256 !== lock.tasks[name]) {
      throw new Error(`Terminal-Bench task ${name} does not match its locked content hash`);
    }
    const record = terminalBenchCorpusRecord(material);
    const fingerprint = materialTaskFingerprint(record);
    if (fingerprints.has(fingerprint)) {
      throw new Error(`Terminal-Bench task ${name} duplicates another task's material fingerprint`);
    }
    fingerprints.add(fingerprint);
    records.push(record);
  }
  if (records.length !== lock.records) {
    throw new Error(`Terminal-Bench dataset produced ${records.length}/${lock.records} locked records`);
  }
  return records;
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const records = await buildTerminalBenchTasks();
  const byDifficulty = {};
  for (const record of records) {
    const difficulty = record.terminalBench.difficulty ?? "unlabelled";
    byDifficulty[difficulty] = (byDifficulty[difficulty] ?? 0) + 1;
  }
  console.log(JSON.stringify({
    family: TERMINAL_BENCH_FAMILY,
    datasetVersion: TERMINAL_BENCH_DATASET_VERSION,
    records: records.length,
    byDifficulty,
    firstId: records[0]?.id,
    lastId: records.at(-1)?.id,
  }, null, 2));
}
