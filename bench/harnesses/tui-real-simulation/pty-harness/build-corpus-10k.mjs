// Build exactly 10,000 materially distinct tasks from immutable source inputs.
//
// Usage:
//   node build-corpus-10k.mjs [--root <repo>] [--out-dir <dir>]
//     [--lock <corpus-sources.lock.json>] [--cache-dir <dir>] [--offline]
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditCorpusRecords } from "./corpus-content-audit.mjs";
import { canonicalJson, materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import {
  readTerminalBenchTaskMaterial,
  TERMINAL_BENCH_DATASET_VERSION,
  TERMINAL_BENCH_FAMILY,
  TERMINAL_BENCH_RUNTIME,
  TERMINAL_BENCH_TESTS_KIND,
} from "./terminal-bench-environment.mjs";
// New runnable benchmark families (each owns its builder + family source-lock).
import { buildSweBenchVerifiedTasks } from "./swe-bench-verified-corpus.mjs";
import { buildBfclTasks } from "./bfcl-corpus.mjs";
import { buildBrowseCompTasks, BROWSECOMP_LOCK_KEY } from "./browsecomp-corpus.mjs";
import { buildCodingBenchTasks } from "./coding-bench-corpus.mjs";
import { buildGaiaTasks, GAIA_LOCK_KEY } from "./gaia-corpus.mjs";
import { buildWebVoyagerTasks, WEBVOYAGER_LOCK_KEY } from "./webvoyager-corpus.mjs";
import { buildDiverseAgenticTasks } from "./diverse-agentic-corpus.mjs";
import { buildToolathlonTasks } from "./toolathlon-corpus.mjs";
import { markAnnotationQuarantinedRecords } from "./annotation-quarantine.mjs";

const TERMINAL_BENCH_LOCK_KEY = "terminal-bench-2-1";
const TOOLATHLON_LOCK_KEY = "toolathlon";

// Blocked families: registered in the source lock for provenance, never
// materialized into the runnable corpus (judge-only / GUI-VM / GPU-data /
// harness-unreleased). Kept OUT of corpus-10k.json; surfaced as a blocked
// manifest entry in the summary instead.
const BLOCKED_FAMILY_LOCK_KEYS = [
  "mcp-atlas",
  "osworld-verified",
  "mle-bench",
  "jobbench",
  "zclawbench",
];

// Nominal target used only for the swe-bench legacy fill guard; the real corpus
// total is emergent from the gradeable families (see buildCorpus). No padding.
const TARGET_COUNT = 10_000;

// Diversity cap: no single family may exceed this fraction of the corpus.
const FAMILY_CAP_FRACTION = 0.25;
// Fixed seed so the (rare) cap down-sample is byte-reproducible across builds.
const FAMILY_CAP_SEED = 0x0e11a5ed;
const here = dirname(fileURLToPath(import.meta.url));
const defaultRoot = resolve(here, "../../../..");

function compareText(left, right) {
  const leftText = String(left);
  const rightText = String(right);
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function parseJsonList(value, label) {
  if (Array.isArray(value)) return value.map(String);
  if (value === null || value === undefined || value === "") return [];
  if (typeof value !== "string") throw new Error(`${label} must be a JSON array or encoded JSON array`);
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error(`${label} must decode to an array`);
  return parsed.map(String);
}

function requiredRecord(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function verifySha256(bytes, expected, label) {
  const actual = sha256(bytes);
  if (actual !== expected) throw new Error(`${label} sha256 mismatch: expected ${expected}, got ${actual}`);
}

function gitHead(path) {
  const run = spawnSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`failed to read git HEAD for ${path}: ${(run.stderr || run.stdout || "").trim()}`);
  }
  return run.stdout.trim();
}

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

let nextFetchAt = 0;

export function webArenaCacheFileName(source) {
  return `webarena-${source.commit}-test.raw.json`;
}

export function sweBenchCacheFileName(source, split, offset) {
  return `swebench-${source.revision}-${split}-${offset}.json`;
}

export function sweBenchParquetCacheFileName(source, split) {
  return `swebench-${source.revision}-${split}.parquet`;
}

async function loadCachedBytes({ path, url, offline, label }) {
  if (existsSync(path)) return readFileSync(path);
  if (offline) throw new Error(`${label} is not cached at ${path} and --offline was requested`);
  const bytes = await fetchBytes(url, label);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return bytes;
}

function validateLock(lock) {
  requiredRecord(lock, "source lock");
  if (lock.schemaVersion !== 1) throw new Error(`unsupported source lock schemaVersion ${String(lock.schemaVersion)}`);
  // The corpus total is emergent from the gradeable families (no fixed padding).
  // corpus.records documents the measured total and must be a positive integer.
  if (!Number.isInteger(lock.corpus?.records) || lock.corpus.records < 1) {
    throw new Error("source lock corpus.records must be a positive integer (the measured total)");
  }
  const sources = requiredRecord(lock.sources, "source lock sources");
  const tau2 = requiredRecord(sources.tau2, "source lock Tau2 source");
  const webarena = requiredRecord(sources.webarena, "source lock WebArena source");
  const swebench = requiredRecord(sources.swebench, "source lock SWE-bench source");
  requiredString(tau2.commit, "Tau2 commit");
  requiredString(tau2.checkout, "Tau2 checkout");
  const taskSet = requiredRecord(tau2.taskSet, "Tau2 task set");
  requiredString(taskSet.path, "Tau2 task set path");
  requiredString(taskSet.sha256, "Tau2 task set sha256");
  const taskSplit = requiredRecord(tau2.taskSplit, "Tau2 task split");
  requiredString(taskSplit.path, "Tau2 task split path");
  requiredString(taskSplit.sha256, "Tau2 task split sha256");
  requiredString(taskSplit.name, "Tau2 task split name");
  if (!Number.isInteger(taskSplit.records) || taskSplit.records < 1) {
    throw new Error("Tau2 task split records must be positive");
  }
  if (!Array.isArray(tau2.runtimeFiles) || tau2.runtimeFiles.length === 0) {
    throw new Error("Tau2 runtimeFiles must be a non-empty array");
  }
  for (const [index, artifact] of tau2.runtimeFiles.entries()) {
    requiredString(artifact?.path, `Tau2 runtimeFiles[${index}] path`);
    requiredString(artifact?.sha256, `Tau2 runtimeFiles[${index}] sha256`);
  }
  requiredRecord(tau2.runtime, "Tau2 runtime metadata");
  requiredString(webarena.commit, "WebArena commit");
  requiredString(webarena.url, "WebArena URL");
  requiredString(webarena.sha256, "WebArena sha256");
  if (!Number.isInteger(webarena.records) || webarena.records < 1) throw new Error("WebArena records must be positive");
  requiredString(swebench.revision, "SWE-bench revision");
  requiredString(swebench.rowsApi, "SWE-bench rows API");
  requiredString(swebench.dataset, "SWE-bench dataset");
  requiredString(swebench.config, "SWE-bench config");
  if (!Number.isInteger(swebench.pageSize) || swebench.pageSize < 1) throw new Error("SWE-bench pageSize must be positive");
  for (const split of ["test", "train"]) {
    const splitLock = requiredRecord(swebench.splits?.[split], `SWE-bench ${split} lock`);
    if (!Number.isInteger(splitLock.records) || splitLock.records < 1) throw new Error(`SWE-bench ${split} records must be positive`);
    requiredString(splitLock.parquetPath, `SWE-bench ${split} parquetPath`);
    requiredString(splitLock.parquetSha256, `SWE-bench ${split} parquetSha256`);
  }
  if (sources[TERMINAL_BENCH_LOCK_KEY] !== undefined) {
    const terminalBench = requiredRecord(sources[TERMINAL_BENCH_LOCK_KEY], "source lock Terminal-Bench source");
    // 2.1 is a point release; never allow the lock to drift to another label.
    if (terminalBench.version !== TERMINAL_BENCH_DATASET_VERSION) {
      throw new Error(`Terminal-Bench source lock version must be ${TERMINAL_BENCH_DATASET_VERSION}`);
    }
    requiredString(terminalBench.path, "Terminal-Bench path");
    if (!Number.isInteger(terminalBench.records) || terminalBench.records < 1) {
      throw new Error("Terminal-Bench records must be positive");
    }
    const taskHashes = requiredRecord(terminalBench.tasks, "Terminal-Bench task hashes");
    const names = Object.keys(taskHashes);
    if (names.length !== terminalBench.records) {
      throw new Error(`Terminal-Bench lock must hash exactly ${terminalBench.records} tasks`);
    }
    for (const name of names) {
      if (!/^[a-f0-9]{64}$/u.test(String(taskHashes[name]))) {
        throw new Error(`Terminal-Bench task ${name} must lock a sha256 content hash`);
      }
    }
  }
}

/**
 * Load Terminal-Bench task material, verifying every locked content hash.
 *
 * `quarantineIds` is an explicit acknowledgement of source drift, never a skip.
 * It mirrors terminal-bench-source-integrity.mjs's assertExactQuarantine in both
 * directions: it must name EVERY mismatched task and ONLY mismatched tasks. A
 * quarantine that names a lock-matching task is itself an error, so a stale
 * quarantine can never silently shrink the corpus. With the default empty
 * quarantine any mismatch still throws the original message, so the fail-closed
 * behaviour of every existing caller is bit-for-bit unchanged.
 *
 * Quarantined tasks are EXCLUDED from the corpus and returned for the
 * completeness manifest — never silently dropped, never silently included.
 */
function loadTerminalBenchTasks(root, source, quarantineIds = []) {
  const datasetDir = resolve(root, source.path);
  const quarantine = new Set(quarantineIds);
  const rows = [];
  const quarantined = [];
  for (const name of Object.keys(source.tasks).sort(compareText)) {
    const material = readTerminalBenchTaskMaterial(resolve(datasetDir, name));
    if (material.contentSha256 !== source.tasks[name]) {
      if (!quarantine.has(name)) {
        throw new Error(`Terminal-Bench task ${name} does not match its locked content hash`);
      }
      quarantined.push({
        id: name,
        reason: "content-hash-mismatch",
        expectedSha256: source.tasks[name],
        actualSha256: material.contentSha256,
      });
      continue;
    }
    if (material.toml.dockerImage.length === 0) {
      throw new Error(`Terminal-Bench task ${name} has no prebuilt docker_image`);
    }
    rows.push(material);
  }
  const mismatchedIds = new Set(quarantined.map((entry) => entry.id));
  const notMismatched = [...quarantine].filter((id) => !mismatchedIds.has(id)).sort(compareText);
  if (notMismatched.length > 0) {
    throw new Error(
      `Terminal-Bench quarantine must name only mismatched tasks; these match the lock or are not locked: ${notMismatched.join(", ")}`,
    );
  }
  return { rows, quarantined: quarantined.sort((left, right) => compareText(left.id, right.id)) };
}

export function terminalBenchTask(material, source) {
  const instruction = material.instruction.trim();
  requiredString(instruction, `Terminal-Bench ${material.taskName} instruction`);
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
      // The two SNAPSHOT digests are not optional: `terminal-bench-environment.mjs`'s
      // `requiredSha256` refuses any task whose record lacks them. `terminal-bench-corpus.mjs`
      // emits all three and states the contract — "build-corpus-10k.mjs must produce byte-identical
      // records so material fingerprints agree across builders" — and this builder emitted only
      // `contentSha256`. `corpus-10k.json` was built HERE, which is why 0 of its 88 terminal-bench
      // records carried the digest and the entire family was refused at run time as
      // `terminal-bench-environment-unavailable`. Two builders, one contract, one of them updated.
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
      // The driver reads the digest from `task.terminalBench`, so it must be here too, not only
      // under `evaluator`.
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

export function buildTerminalBenchTasks(root, source, quarantineIds = []) {
  return loadTerminalBenchTasks(root, source, quarantineIds)
    .rows
    .map((material) => terminalBenchTask(material, source));
}

function loadTau2Tasks(root, source) {
  const checkout = resolve(root, source.checkout);
  const head = gitHead(checkout);
  if (head !== source.commit) {
    throw new Error(`Tau2 checkout must be at ${source.commit}, got ${head}`);
  }
  const lockedArtifacts = [source.taskSet, source.taskSplit, ...source.runtimeFiles];
  for (const artifact of lockedArtifacts) {
    const bytes = readFileSync(resolve(checkout, artifact.path));
    verifySha256(bytes, artifact.sha256, `Tau2 runtime artifact ${artifact.path}`);
  }
  const tasks = JSON.parse(readFileSync(resolve(checkout, source.taskSet.path), "utf8"));
  if (!Array.isArray(tasks)) throw new Error("locked Tau2 tasks file must contain an array");
  const split = requiredRecord(
    JSON.parse(readFileSync(resolve(checkout, source.taskSplit.path), "utf8")),
    "locked Tau2 split file",
  );
  const baseIds = split[source.taskSplit.name];
  if (!Array.isArray(baseIds) || baseIds.length !== source.taskSplit.records) {
    throw new Error(`Tau2 ${source.taskSplit.name} split must contain exactly ${source.taskSplit.records} ids`);
  }
  if (new Set(baseIds).size !== baseIds.length) throw new Error(`Tau2 ${source.taskSplit.name} split contains duplicate ids`);
  const sourceIds = new Set();
  for (const task of tasks) {
    if (typeof task?.id !== "string" || task.id.length === 0) throw new Error("Tau2 source task is missing an id");
    if (sourceIds.has(task.id)) throw new Error(`Tau2 source task id is duplicated: ${task.id}`);
    sourceIds.add(task.id);
  }
  const baseIdSet = new Set(baseIds);
  const missingIds = baseIds.filter((id) => !sourceIds.has(id));
  if (missingIds.length > 0) throw new Error(`Tau2 split ids are absent from the task set: ${missingIds.join(", ")}`);
  const memberships = new Map(tasks.map((task) => [
    task.id,
    Object.entries(split)
      .filter(([, ids]) => Array.isArray(ids) && ids.includes(task.id))
      .map(([name]) => name),
  ]));
  const rows = tasks
    .filter((task) => baseIdSet.has(task.id))
    .map((task) => ({ task, splitMembership: memberships.get(task.id) ?? [] }));
  if (rows.length !== source.taskSplit.records) {
    throw new Error(`Tau2 task set resolved ${rows.length}/${source.taskSplit.records} ${source.taskSplit.name} tasks`);
  }
  return rows;
}

async function loadWebArenaTasks(cacheDir, source, offline) {
  const path = resolve(cacheDir, webArenaCacheFileName(source));
  const bytes = await loadCachedBytes({ path, url: source.url, offline, label: "WebArena task config" });
  verifySha256(bytes, source.sha256, "WebArena task config");
  const tasks = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(tasks) || tasks.length !== source.records) {
    throw new Error(`WebArena source must contain exactly ${source.records} records`);
  }
  return tasks;
}

function sweBenchPageUrl(source, split, offset) {
  const url = new URL(source.rowsApi);
  url.searchParams.set("dataset", source.dataset);
  url.searchParams.set("config", source.config);
  url.searchParams.set("split", split);
  url.searchParams.set("offset", String(offset));
  url.searchParams.set("length", String(source.pageSize));
  url.searchParams.set("revision", source.revision);
  return url.toString();
}

function sweBenchParquetUrl(source, split) {
  const path = requiredString(source.splits?.[split]?.parquetPath, `SWE-bench ${split} parquetPath`)
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return `https://huggingface.co/datasets/${source.dataset}/resolve/${source.revision}/${path}?download=true`;
}

async function verifySweBenchParquet(cacheDir, source, split, offline) {
  const splitLock = source.splits[split];
  const path = resolve(cacheDir, sweBenchParquetCacheFileName(source, split));
  const bytes = await loadCachedBytes({
    path,
    url: sweBenchParquetUrl(source, split),
    offline,
    label: `SWE-bench ${split} parquet`,
  });
  verifySha256(bytes, splitLock.parquetSha256, `SWE-bench ${split} parquet`);
  return { path: splitLock.parquetPath, sha256: splitLock.parquetSha256, bytes: bytes.length };
}

async function loadSweBenchPage(cacheDir, source, split, offset, offline) {
  const path = resolve(cacheDir, sweBenchCacheFileName(source, split, offset));
  const bytes = await loadCachedBytes({
    path,
    url: sweBenchPageUrl(source, split, offset),
    offline,
    label: `SWE-bench ${split} rows at offset ${offset}`,
  });
  const page = JSON.parse(bytes.toString("utf8"));
  const expectedRows = source.splits[split].records;
  if (page.num_rows_total !== expectedRows || !Array.isArray(page.rows)) {
    throw new Error(`SWE-bench ${split} page ${offset} does not match locked row count ${expectedRows}`);
  }
  page.rows.forEach((entry, index) => {
    if (entry?.row_idx !== offset + index || entry?.row === undefined) {
      throw new Error(`SWE-bench ${split} page ${offset} has a non-contiguous row index`);
    }
  });
  return page.rows.map((entry) => entry.row);
}

function webArenaTask(row, source) {
  requiredRecord(row, "WebArena task");
  const taskId = row.task_id;
  if ((typeof taskId !== "number" && typeof taskId !== "string") || typeof row.intent !== "string") {
    throw new Error("WebArena task is missing task_id or intent");
  }
  return {
    id: `webarena-${taskId}`,
    family: "webarena",
    benchlmKey: "webArena",
    category: "browser",
    longRunning: true,
    turns: [row.intent],
    sourcePrompt: row.intent,
    sites: row.sites,
    require_login: row.require_login,
    storage_state: row.storage_state,
    start_url: row.start_url,
    geolocation: row.geolocation,
    require_reset: row.require_reset,
    eval: row.eval,
    webarena: { sourceTask: row },
    source: {
      dataset: "web-arena-x/webarena",
      revision: source.commit,
      sourceTaskId: taskId,
    },
  };
}

function tau2Task(row, splitMembership, source) {
  const instructions = requiredRecord(row.user_scenario?.instructions, `Tau2 task ${row.id} instructions`);
  const opening = [instructions.reason_for_call, instructions.known_info]
    .filter((value) => typeof value === "string" && value.length > 0)
    .join("\n\n");
  if (opening.length === 0) throw new Error(`Tau2 task ${row.id} has no opening prompt`);
  return {
    id: `tau2-telecom-${sha256(String(row.id))}`,
    family: "tau2-telecom",
    benchlmKey: "tau2Bench",
    category: "tool-call",
    longRunning: true,
    turns: [opening],
    sourcePrompt: opening,
    tau2: {
      runtime: source.runtime,
      sourceCommit: source.commit,
      taskSplit: source.taskSplit.name,
      splitMembership,
      sourceTaskId: row.id,
      persona: row.user_scenario?.persona ?? null,
      userScenario: row.user_scenario,
      initialState: row.initial_state ?? null,
      evaluationCriteria: row.evaluation_criteria ?? null,
      requiredActions: row.evaluation_criteria?.actions ?? [],
      sourceTask: row,
    },
    source: {
      dataset: "sierra-research/tau2-bench",
      revision: source.commit,
      sourceTaskId: row.id,
    },
  };
}

function sweBenchTask(row, split, source) {
  requiredRecord(row, `SWE-bench ${split} row`);
  const instanceId = requiredString(row.instance_id, "SWE-bench instance_id");
  const repo = requiredString(row.repo, `SWE-bench ${instanceId} repo`);
  const problemStatement = requiredString(row.problem_statement, `SWE-bench ${instanceId} problem_statement`);
  const baseCommit = requiredString(row.base_commit, `SWE-bench ${instanceId} base_commit`);
  const failToPass = parseJsonList(row.FAIL_TO_PASS, `${instanceId} FAIL_TO_PASS`);
  const passToPass = parseJsonList(row.PASS_TO_PASS, `${instanceId} PASS_TO_PASS`);
  const setup = [
    `Important SWE-bench setup: after cloning ${repo}, check out base commit ${baseCommit}; this is a historical issue and latest upstream may already be fixed.`,
    failToPass.length > 0 ? `Target regression tests include: ${failToPass.join(", ")}.` : undefined,
    "Implement the fix and run the most relevant tests on that checkout before reporting completion.",
    "When running Python tests, use the harness-provided isolated environment with PYTHONPATH unset and PYTHONNOUSERSITE=1.",
  ].filter(Boolean).join(" ");
  const family = split === "train" ? "swe-bench-train" : "swe-bench";
  return {
    id: `${split === "train" ? "swebench-train" : "swebench"}-${instanceId}`,
    family,
    benchlmKey: "openHandsIndex",
    category: "coding",
    longRunning: true,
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
      ...(row.test_patch ? { testPatch: String(row.test_patch) } : {}),
    },
    source: {
      dataset: source.dataset,
      revision: source.revision,
      split,
      sourceTaskId: instanceId,
    },
  };
}

function countBy(records, key) {
  const counts = new Map();
  for (const record of records) counts.set(record[key], (counts.get(record[key]) ?? 0) + 1);
  return Object.fromEntries([...counts.entries()].sort(([left], [right]) => compareText(left, right)));
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(items, rand) {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Spread key preserves category variety when a big pool must be down-sampled
// (e.g. bfcl's 10 AST sub-categories, the coding sub-benches).
function familySpreadKey(task) {
  if (task.family === "bfcl") {
    return String(task.evaluator?.bfclCategory ?? task.bfcl?.category ?? task.category ?? "");
  }
  if (task.family === "evalplus" || task.family === "bigcodebench" || task.family === "livecodebench") {
    return String(task.codingBench?.subbench ?? task.codingBench?.variant ?? task.category ?? "");
  }
  return String(task.category ?? "");
}

/**
 * Diversity cap: no single family may exceed `fraction` of the corpus. The cap
 * is computed once against the pre-cap total; any over-cap family is
 * deterministically (seeded) down-sampled with full sub-category spread
 * preserved (round-robin across spread buckets). Under-cap corpora are returned
 * untouched (capApplied:false), so the common case is a no-op.
 */
export function applyFamilyCap(records, fraction, seed) {
  const total = records.length;
  const cap = Math.floor(total * fraction);
  const counts = countBy(records, "family");
  const over = Object.entries(counts).filter(([, n]) => n > cap).map(([family]) => family);
  if (over.length === 0) {
    return { records, cap, fraction, trimmed: {}, capApplied: false };
  }
  const overSet = new Set(over);
  const kept = [];
  const byFamily = new Map();
  for (const record of records) {
    if (!overSet.has(record.family)) {
      kept.push(record);
      continue;
    }
    if (!byFamily.has(record.family)) byFamily.set(record.family, []);
    byFamily.get(record.family).push(record);
  }
  const trimmed = {};
  for (const [family, familyRecords] of [...byFamily.entries()].sort(([l], [r]) => compareText(l, r))) {
    const buckets = new Map();
    for (const record of familyRecords) {
      const bucketKey = familySpreadKey(record);
      if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
      buckets.get(bucketKey).push(record);
    }
    const rand = mulberry32((seed ^ Number.parseInt(sha256(family).slice(0, 8), 16)) >>> 0);
    const shuffled = [...buckets.keys()]
      .sort(compareText)
      .map((bucketKey) => seededShuffle(buckets.get(bucketKey), rand));
    const selected = [];
    for (let index = 0; selected.length < cap; index++) {
      let progressed = false;
      for (const bucket of shuffled) {
        if (index < bucket.length) {
          selected.push(bucket[index]);
          progressed = true;
          if (selected.length >= cap) break;
        }
      }
      if (!progressed) break;
    }
    trimmed[family] = familyRecords.length - selected.length;
    kept.push(...selected);
  }
  return { records: kept, cap, fraction, trimmed, capApplied: true };
}

export async function buildCorpus(options = {}) {
  const root = resolve(options.root ?? defaultRoot);
  const outDir = resolve(options.outDir ?? here);
  const lockPath = resolve(options.lockPath ?? resolve(here, "corpus-sources.lock.json"));
  const cacheDir = resolve(
    options.cacheDir ??
    process.env.TUI_SIM_CORPUS_CACHE ??
    resolve(process.env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
  const offline = options.offline === true;
  const capFraction = typeof options.capFraction === "number" ? options.capFraction : FAMILY_CAP_FRACTION;
  const terminalBenchQuarantine = parseJsonList(
    options.terminalBenchQuarantine ?? [],
    "terminalBenchQuarantine",
  );
  // Families whose material the operator has explicitly declared absent (e.g.
  // an access-gated dataset with no token). Opt-in only: an undeclared missing
  // family still fails the build, so a partial corpus can never be produced by
  // accident. Every declared absence is recorded in the completeness manifest
  // with the builder's verbatim error, so the hole is self-describing.
  const allowMissing = new Set(parseJsonList(options.allowMissing ?? [], "allowMissing"));
  const declaredMissing = [];
  const lockBytes = readFileSync(lockPath);
  const lock = JSON.parse(lockBytes.toString("utf8"));
  validateLock(lock);

  const unknownAllowMissing = [...allowMissing]
    .filter((key) => lock.sources[key] === undefined)
    .sort(compareText);
  if (unknownAllowMissing.length > 0) {
    throw new Error(`--allow-missing names sources absent from the lock: ${unknownAllowMissing.join(", ")}`);
  }

  /**
   * Run one family's builder. If it fails AND the operator declared that family
   * missing, record the absence (with the real error text and the locked record
   * counts it would have contributed) instead of aborting. Any other failure
   * propagates untouched.
   */
  async function withDeclaredAbsence(lockKey, source, build) {
    try {
      return { present: true, tasks: await build() };
    } catch (error) {
      if (!allowMissing.has(lockKey)) throw error;
      // The family sub-lock carries the human-facing access note and the level
      // breakdown; surface them so the hole says what would fill it.
      let subLock;
      try {
        const subLockName = String(source?.lock ?? "").split("/").at(-1);
        if (subLockName !== undefined && subLockName.length > 0) {
          subLock = JSON.parse(readFileSync(resolve(here, "source-locks", subLockName), "utf8"))?.source;
        }
      } catch { subLock = undefined; }
      declaredMissing.push({
        lockKey,
        dataset: source?.dataset ?? source?.repository ?? null,
        revision: source?.revision ?? source?.commit ?? null,
        split: source?.split ?? null,
        records: source?.records ?? null,
        runnableRecords: source?.runnableRecords ?? null,
        levels: subLock?.levels ?? null,
        gated: source?.gated === true,
        access: source?.access ?? subLock?.access ?? null,
        grading: source?.grading ?? null,
        reason: error instanceof Error ? error.message : String(error),
      });
      return { present: false, tasks: [] };
    }
  }

  const records = [];
  const ids = new Set();
  const fingerprints = new Map();
  const duplicateCandidates = new Map();
  const consumed = {
    webarena: 0,
    tau2: 0,
    terminalBench21: 0,
    sweBenchVerified: 0,
    bfcl: 0,
    browsecomp: 0,
    codingBench: 0,
    gaia: 0,
    webvoyager: 0,
    diverseAgentic: 0,
    toolathlon: 0,
    swebenchTest: 0,
    swebenchTrain: 0,
  };

  function add(task) {
    if (ids.has(task.id)) throw new Error(`duplicate corpus id candidate: ${task.id}`);
    const fingerprint = materialTaskFingerprint(task);
    const prior = fingerprints.get(fingerprint);
    if (prior !== undefined) {
      const family = String(task.family ?? "(missing)");
      duplicateCandidates.set(family, (duplicateCandidates.get(family) ?? 0) + 1);
      return false;
    }
    ids.add(task.id);
    fingerprints.set(fingerprint, task.id);
    records.push(task);
    return true;
  }

  const webArenaRows = await loadWebArenaTasks(cacheDir, lock.sources.webarena, offline);
  for (const row of webArenaRows) {
    consumed.webarena += 1;
    add(webArenaTask(row, lock.sources.webarena));
  }

  const tau2Rows = loadTau2Tasks(root, lock.sources.tau2);
  let acceptedTau2 = 0;
  for (const { task: row, splitMembership } of tau2Rows) {
    consumed.tau2 += 1;
    if (add(tau2Task(row, splitMembership, lock.sources.tau2))) acceptedTau2 += 1;
  }
  if (acceptedTau2 !== lock.sources.tau2.taskSplit.records) {
    throw new Error(
      `Tau2 ${lock.sources.tau2.taskSplit.name} contributed ${acceptedTau2}/${lock.sources.tau2.taskSplit.records} materially distinct tasks`,
    );
  }

  // Terminal-Bench 2.1 (89 gradeable local-verifier tasks).
  const terminalBenchSource = lock.sources[TERMINAL_BENCH_LOCK_KEY];
  let terminalBenchQuarantined = [];
  if (terminalBenchSource !== undefined) {
    let acceptedTerminalBench = 0;
    const loaded = loadTerminalBenchTasks(root, terminalBenchSource, terminalBenchQuarantine);
    terminalBenchQuarantined = loaded.quarantined;
    for (const material of loaded.rows) {
      consumed.terminalBench21 += 1;
      if (add(terminalBenchTask(material, terminalBenchSource))) acceptedTerminalBench += 1;
    }
    // Quarantined tasks are excluded by explicit declaration, so the expected
    // contribution is the locked count minus exactly those acknowledged drifts.
    const expectedTerminalBench = terminalBenchSource.records - terminalBenchQuarantined.length;
    if (acceptedTerminalBench !== expectedTerminalBench) {
      throw new Error(
        `Terminal-Bench 2.1 contributed ${acceptedTerminalBench}/${expectedTerminalBench} materially distinct tasks`,
      );
    }
  }

  // ----- New gradeable/runnable families -----------------------------------
  // All added BEFORE the swe-bench test fill. This ordering is load-bearing for
  // swe-bench-verified: its 500 human-validated rows must win material-fingerprint
  // dedup against their swe-bench test-split twins (499 of 500), which are then
  // retired from the test fill. The ungradeable swe-bench-train filler is retired
  // entirely in favour of these real families (no padding to a vanity total).

  // SWE-Bench Verified (500) — reuses the existing swebench runtime with zero
  // evaluator changes; must precede the swe-bench test fill (dedup ordering).
  const sweBenchVerifiedSource = lock.sources["swe-bench-verified"];
  if (sweBenchVerifiedSource !== undefined) {
    let acceptedSweBenchVerified = 0;
    const verifiedTasks = await buildSweBenchVerifiedTasks({
      lockPath: resolve(here, "source-locks", sweBenchVerifiedSource.lock),
      cacheDir,
      offline,
    });
    for (const task of verifiedTasks) {
      consumed.sweBenchVerified += 1;
      if (add(task)) acceptedSweBenchVerified += 1;
    }
    if (acceptedSweBenchVerified !== sweBenchVerifiedSource.records) {
      throw new Error(
        `SWE-Bench Verified contributed ${acceptedSweBenchVerified}/${sweBenchVerifiedSource.records} materially distinct tasks`,
      );
    }
  }

  // BFCL (2501) — deterministic official AST-checker grading.
  const bfclSource = lock.sources.bfcl;
  if (bfclSource !== undefined) {
    let acceptedBfcl = 0;
    for (const record of await buildBfclTasks(root, bfclSource)) {
      consumed.bfcl += 1;
      if (add(record)) acceptedBfcl += 1;
    }
    if (acceptedBfcl !== bfclSource.records) {
      throw new Error(`BFCL contributed ${acceptedBfcl}/${bfclSource.records} materially distinct tasks`);
    }
  }

  // BrowseComp (1266) — deterministic normalized exact-match grading.
  const browseCompSource = lock.sources[BROWSECOMP_LOCK_KEY];
  if (browseCompSource !== undefined) {
    let acceptedBrowseComp = 0;
    for (const task of await buildBrowseCompTasks({ cacheDir, offline })) {
      consumed.browsecomp += 1;
      if (add(task)) acceptedBrowseComp += 1;
    }
    if (acceptedBrowseComp !== browseCompSource.records) {
      throw new Error(`BrowseComp contributed ${acceptedBrowseComp}/${browseCompSource.records} materially distinct tasks`);
    }
  }

  // Coding bundle (EvalPlus + BigCodeBench materialized; LiveCodeBench blocked
  // on its 1.25 GB jsonl). `.blocks` lists any sub-bench that could not build —
  // log it, never throw.
  let codingBenchBlocks = [];
  if (lock.sources.codingBench !== undefined) {
    const codingBenchRecords = await buildCodingBenchTasks({
      cacheDir,
      offline,
      subbenches: ["evalplus-humanevalplus", "evalplus-mbppplus", "bigcodebench"],
    });
    for (const task of codingBenchRecords) {
      consumed.codingBench += 1;
      add(task);
    }
    codingBenchBlocks = Array.isArray(codingBenchRecords.blocks) ? codingBenchRecords.blocks : [];
    if (codingBenchBlocks.length > 0) {
      console.error(`[corpus] coding-bench sub-benches blocked: ${JSON.stringify(codingBenchBlocks)}`);
    }
  }

  // GAIA validation (165) — official deterministic question_scorer port.
  // Access-gated upstream: absent unless an HF token with an accepted licence
  // has staged it. Its absence is only tolerated when explicitly declared via
  // allowMissing, and is then recorded in the completeness manifest.
  const gaiaSource = lock.sources[GAIA_LOCK_KEY];
  if (gaiaSource !== undefined) {
    let acceptedGaia = 0;
    const gaia = await withDeclaredAbsence(GAIA_LOCK_KEY, gaiaSource, () =>
      buildGaiaTasks({ cacheDir, env: process.env }));
    for (const task of gaia.tasks) {
      consumed.gaia += 1;
      if (add(task)) acceptedGaia += 1;
    }
    if (gaia.present && acceptedGaia !== gaiaSource.records) {
      throw new Error(`GAIA contributed ${acceptedGaia}/${gaiaSource.records} materially distinct tasks`);
    }
  }

  // WebVoyager (643; 115 runnable golden subset) — deterministic fact-token match.
  const webVoyagerSource = lock.sources[WEBVOYAGER_LOCK_KEY];
  if (webVoyagerSource !== undefined) {
    let acceptedWebVoyager = 0;
    for (const task of await buildWebVoyagerTasks()) {
      consumed.webvoyager += 1;
      if (add(task)) acceptedWebVoyager += 1;
    }
    if (acceptedWebVoyager !== webVoyagerSource.records) {
      throw new Error(`WebVoyager contributed ${acceptedWebVoyager}/${webVoyagerSource.records} materially distinct tasks`);
    }
  }

  // Diverse-agentic bundle (AppWorld + Spider2 + AssistantBench; 168 runnable).
  if (lock.sources.diverseAgentic !== undefined) {
    const diverseAgentic = await buildDiverseAgenticTasks({ env: process.env });
    let acceptedDiverseAgentic = 0;
    for (const task of diverseAgentic) {
      consumed.diverseAgentic += 1;
      if (add(task)) acceptedDiverseAgentic += 1;
    }
    if (acceptedDiverseAgentic !== diverseAgentic.length) {
      throw new Error(`diverse-agentic contributed ${acceptedDiverseAgentic}/${diverseAgentic.length} materially distinct tasks`);
    }
  }

  // Toolathlon (108; 15 runnable local-pure) — official per-task state check.
  const toolathlonSource = lock.sources[TOOLATHLON_LOCK_KEY];
  if (toolathlonSource !== undefined) {
    const toolathlonLock = JSON.parse(
      readFileSync(resolve(here, "source-locks", "toolathlon.lock.json"), "utf8"),
    );
    let acceptedToolathlon = 0;
    for (const record of buildToolathlonTasks(root, toolathlonLock)) {
      consumed.toolathlon += 1;
      if (add(record)) acceptedToolathlon += 1;
    }
    if (acceptedToolathlon !== toolathlonLock.records) {
      throw new Error(`Toolathlon contributed ${acceptedToolathlon}/${toolathlonLock.records} materially distinct tasks`);
    }
  }

  // SWE-bench test split (gradeable hidden-tests). The train split is retired
  // (ungradeable filler). No TARGET_COUNT cap — the corpus total is emergent.
  const sweSource = lock.sources.swebench;
  const verifiedSweBenchParquets = {};
  for (const split of ["test"]) {
    verifiedSweBenchParquets[split] = await verifySweBenchParquet(cacheDir, sweSource, split, offline);
    const expected = sweSource.splits[split].records;
    for (let offset = 0; offset < expected; offset += sweSource.pageSize) {
      const rows = await loadSweBenchPage(cacheDir, sweSource, split, offset, offline);
      if (rows.length === 0) throw new Error(`SWE-bench ${split} ended before locked row count ${expected}`);
      for (const row of rows) {
        consumed[split === "test" ? "swebenchTest" : "swebenchTrain"] += 1;
        add(sweBenchTask(row, split, sweSource));
      }
    }
  }

  // Diversity cap: no single family may exceed capFraction of the corpus.
  const cap = applyFamilyCap(records.splice(0, records.length), capFraction, FAMILY_CAP_SEED);
  records.push(...cap.records);

  const total = records.length;
  const audit = auditCorpusRecords(records);
  if (
    audit.totalRecords !== total ||
    audit.uniqueIds !== total ||
    audit.uniqueMaterialFingerprints !== total ||
    audit.duplicateIdRecords !== 0 ||
    audit.duplicateMaterialRecords !== 0
  ) {
    throw new Error(`final corpus audit failed: ${canonicalJson(audit)}`);
  }

  // Annotation-quality quarantine: mark records whose gold is defective
  // (canonical vs spec conflict, drifted/contested reference, unstated-edge
  // convention) as quarantined:true / runnable:false so they self-describe as
  // excluded-from-scoring. quarantined/runnable live outside the material
  // projection, so this runs AFTER the identity audit and cannot perturb task
  // fingerprints or the emergent total. select-batch enforces the same exclusion
  // at selection time as defense-in-depth.
  const annotationQuarantine = markAnnotationQuarantinedRecords(records);

  // Blocked families are provenance-only: registered in the source lock, never
  // materialized into the runnable corpus.
  const blockedFamilies = {};
  for (const key of BLOCKED_FAMILY_LOCK_KEYS) {
    const blockedSource = lock.sources[key];
    if (blockedSource === undefined) continue;
    blockedFamilies[key] = {
      records: blockedSource.records ?? null,
      runnableRecords: 0,
      reason: blockedSource.blockedReason ?? blockedSource.blocked ?? blockedSource.status ?? blockedSource.grading ?? "blocked",
    };
  }

  const corpusJson = JSON.stringify(records);
  const builderBytes = readFileSync(fileURLToPath(import.meta.url));
  const summary = {
    schemaVersion: 2,
    total: records.length,
    uniqueIds: audit.uniqueIds,
    uniqueMaterialFingerprints: audit.uniqueMaterialFingerprints,
    materialFingerprintAlgorithm: audit.algorithm,
    longRunning: records.filter((task) => task.longRunning).length,
    byFamily: countBy(records, "family"),
    byCategory: countBy(records, "category"),
    sha256: sha256(corpusJson),
    bytes: Buffer.byteLength(corpusJson),
    sourceLock: {
      path: "corpus-sources.lock.json",
      sha256: sha256(lockBytes),
    },
    builder: {
      path: "build-corpus-10k.mjs",
      sha256: sha256(builderBytes),
    },
    sourceRowsConsumed: consumed,
    duplicateCandidatesRemoved: Object.fromEntries([...duplicateCandidates.entries()].sort(([left], [right]) => compareText(left, right))),
    sources: {
      tau2: {
        commit: lock.sources.tau2.commit,
        taskSplit: lock.sources.tau2.taskSplit,
        runtime: lock.sources.tau2.runtime,
      },
      webarena: { commit: lock.sources.webarena.commit, sha256: lock.sources.webarena.sha256 },
      ...(lock.sources[TERMINAL_BENCH_LOCK_KEY] !== undefined
        ? {
            [TERMINAL_BENCH_LOCK_KEY]: {
              version: lock.sources[TERMINAL_BENCH_LOCK_KEY].version,
              path: lock.sources[TERMINAL_BENCH_LOCK_KEY].path,
              records: lock.sources[TERMINAL_BENCH_LOCK_KEY].records,
            },
          }
        : {}),
      swebench: {
        revision: lock.sources.swebench.revision,
        testParquetSha256: lock.sources.swebench.splits.test.parquetSha256,
        note: "train split retired (ungradeable filler); test split only",
        verifiedParquets: verifiedSweBenchParquets,
      },
    },
    composition: {
      policy: `gradeable/runnable material only; no ungradeable padding; single-family cap <= ${FAMILY_CAP_FRACTION * 100}% of the corpus`,
      familyCap: {
        fraction: cap.fraction,
        capCount: cap.cap,
        applied: cap.capApplied,
        trimmed: cap.trimmed,
        largestFamily: (() => {
          const byFamily = countBy(records, "family");
          const [name, n] = Object.entries(byFamily).sort(([, a], [, b]) => b - a)[0] ?? [null, 0];
          return { family: name, records: n, fraction: total > 0 ? Number((n / total).toFixed(4)) : 0 };
        })(),
      },
      ...(codingBenchBlocks.length > 0 ? { codingBenchBlocks } : {}),
      blockedFamilies,
      // Structural completeness manifest. A corpus built without a source is
      // NOT the full corpus, and must never be mistaken for it: `complete` is
      // false whenever any locked source is absent or any locked task was
      // excluded, `shortfall` is the exact number of missing records, and every
      // hole names the dataset, the pin, and what would fill it.
      completeness: (() => {
        const lockedTotal = typeof lock.corpus?.records === "number" ? lock.corpus.records : null;
        const missingRecords = declaredMissing.reduce((sum, entry) => sum + (entry.records ?? 0), 0);
        const excludedTasks = terminalBenchQuarantined.map((entry) => ({
          family: TERMINAL_BENCH_FAMILY,
          lockKey: TERMINAL_BENCH_LOCK_KEY,
          id: entry.id,
          reason: entry.reason,
          expectedSha256: entry.expectedSha256,
          actualSha256: entry.actualSha256,
          disposition:
            "locked source material and the local checkout disagree; the task is EXCLUDED from the corpus rather than graded against a hash the material does not have",
        }));
        return {
          policy:
            "every locked gradeable source is either present in full or named here as a hole with its pin, its record count, and what would fill it; complete:false means this corpus is a strict subset of the locked corpus and is NOT comparable to a full-corpus run",
          complete: declaredMissing.length === 0 && excludedTasks.length === 0,
          lockedCorpusRecords: lockedTotal,
          builtRecords: total,
          shortfall: lockedTotal === null ? null : lockedTotal - total,
          missingSourceRecords: missingRecords,
          excludedTaskCount: excludedTasks.length,
          presentSources: Object.entries(countBy(records, "family"))
            .sort(([left], [right]) => compareText(left, right))
            .map(([family, n]) => ({ family, records: n })),
          missingSources: [...declaredMissing].sort((left, right) => compareText(left.lockKey, right.lockKey)),
          excludedTasks,
        };
      })(),
      annotationQuarantine: {
        policy: "defective-gold tasks marked quarantined:true / runnable:false and excluded from the runnable/scored pool; never counted as model failures. id + prose reason + evidence only (no gold values).",
        listedCount: annotationQuarantine.listedCount,
        quarantinedCount: annotationQuarantine.quarantinedCount,
        quarantinedIds: annotationQuarantine.quarantinedIds,
        ...(annotationQuarantine.missingIds.length > 0
          ? { listedButNotPresent: annotationQuarantine.missingIds }
          : {}),
        entries: annotationQuarantine.entries,
      },
    },
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(resolve(outDir, "corpus-10k.json"), corpusJson);
  writeFileSync(resolve(outDir, "corpus-10k.summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  // Standalone completeness manifest: travels with the corpus so a consumer can
  // check "is this the full corpus?" without parsing the whole summary.
  writeFileSync(
    resolve(outDir, "corpus-10k.completeness.json"),
    `${JSON.stringify({
      corpusSha256: summary.sha256,
      sourceLockSha256: summary.sourceLock.sha256,
      ...summary.composition.completeness,
    }, null, 2)}\n`,
  );
  return { records, summary };
}

function cliOptions(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--root") options.root = argv[++index];
    else if (arg === "--out-dir") options.outDir = argv[++index];
    else if (arg === "--lock") options.lockPath = argv[++index];
    else if (arg === "--cache-dir") options.cacheDir = argv[++index];
    else if (arg === "--offline") options.offline = true;
    else if (arg === "--quarantine-terminal-bench") {
      options.terminalBenchQuarantine = [
        ...(options.terminalBenchQuarantine ?? []),
        ...String(argv[++index] ?? "").split(",").map((id) => id.trim()).filter((id) => id.length > 0),
      ];
    } else if (arg === "--allow-missing") {
      options.allowMissing = [
        ...(options.allowMissing ?? []),
        ...String(argv[++index] ?? "").split(",").map((key) => key.trim()).filter((key) => key.length > 0),
      ];
    } else if (arg === "--help" || arg === "-h") {
      console.log([
        "usage: node build-corpus-10k.mjs [--root dir] [--out-dir dir] [--lock file] [--cache-dir dir] [--offline]",
        "                                 [--quarantine-terminal-bench id[,id...]] [--allow-missing lockKey[,lockKey...]]",
        "",
        "  --quarantine-terminal-bench  Explicitly acknowledge Terminal-Bench tasks whose local material no longer",
        "                               matches the locked content hash. Must name EVERY and ONLY mismatched tasks.",
        "                               Named tasks are EXCLUDED from the corpus and recorded in the completeness",
        "                               manifest. Omit it and any mismatch still fails the build.",
        "  --allow-missing              Explicitly declare a locked source absent (e.g. an access-gated dataset with",
        "                               no token). The build proceeds, marks the corpus complete:false, and records",
        "                               the hole with its pin, record count and the builder's verbatim error.",
      ].join("\n"));
      return undefined;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = cliOptions(process.argv.slice(2));
    if (options !== undefined) {
      const { summary } = await buildCorpus(options);
      console.log(`[corpus] ${summary.total} tasks, ${summary.uniqueMaterialFingerprints} material fingerprints`);
      console.log(`[corpus] sha256 ${summary.sha256}`);
      const completeness = summary.composition.completeness;
      if (completeness.complete) {
        console.log(`[corpus] COMPLETE: every locked source present (${completeness.lockedCorpusRecords} locked records)`);
      } else {
        console.log(
          `[corpus] INCOMPLETE: ${summary.total}/${completeness.lockedCorpusRecords} locked records `
          + `(shortfall ${completeness.shortfall}) — this is NOT the full corpus`,
        );
        for (const hole of completeness.missingSources) {
          console.log(
            `[corpus]   missing source ${hole.lockKey}: ${hole.records} records`
            + `${hole.gated ? " (ACCESS-GATED)" : ""}`,
          );
        }
        for (const task of completeness.excludedTasks) {
          console.log(`[corpus]   excluded task ${task.lockKey}/${task.id}: ${task.reason}`);
        }
      }
    }
  } catch (error) {
    console.error(`[corpus] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
