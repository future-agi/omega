import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  campaignFingerprintKey,
  durableCampaignResultFingerprint,
} from "./batch-drive.mjs";
import {
  materialTaskEvidenceFingerprints,
  materialTaskFingerprint,
  sha256Hex,
} from "./corpus-task-fingerprint.mjs";
import {
  isTerminalBenchTask,
  resolveTerminalBenchTaskDir,
} from "./terminal-bench-environment.mjs";
import { getWebArenaSiteDefinition } from "./webarena-docker-factory.mjs";
import { webArenaOfficialEvaluatorSupport } from "./webarena-official-evaluator.mjs";
import {
  BUILTIN_WEBARENA_FACTORY,
  parseWebArenaFactoryArgv,
} from "./webarena-task-isolation.mjs";
// New benchmark-family gradeability predicates.
import { bfclCategoryDataPaths, isBfclTask, resolveBfclPython, resolveBfclRoot } from "./bfcl-evaluator.mjs";
import { browseCompTaskIsGradeable, isBrowseCompTask } from "./browsecomp-evaluator.mjs";
import { gaiaTaskIsRunnable } from "./gaia-corpus.mjs";
import { webVoyagerEvaluatorSupport } from "./webvoyager-evaluator.mjs";
import { isCodingBenchTask, defaultCodingBenchCacheDir } from "./coding-bench-environment.mjs";
import { isSpider2Task, spider2TaskIsRunnable } from "./spider2-evaluator.mjs";
import { isAssistantBenchTask, assistantBenchTaskIsRunnable } from "./assistantbench-evaluator.mjs";
import { isAppWorldTask, appworldTaskIsRunnable } from "./appworld-environment.mjs";
import { isToolathlonTask, resolveToolathlonTaskDir } from "./toolathlon-environment.mjs";
import { annotationQuarantineIdSet, isTaskAnnotationQuarantined } from "./annotation-quarantine.mjs";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";
import { familyDefaultBudgets, resolveTaskTimeoutMs } from "./task-wall-clock-budget.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");

const args = process.argv.slice(2);
const positional = [];
let asSpec = false;
let skipAttempted = process.env.TUI_SIM_SKIP_ATTEMPTED === "1" || process.env.TUI_SIM_SKIP_ATTEMPTED === "true";
let requireRunnable = process.env.TUI_SIM_REQUIRE_RUNNABLE_BATCH === "1" || process.env.TUI_SIM_REQUIRE_RUNNABLE_BATCH === "true";
let runsDir = process.env.TUI_SIM_RUNS_DIR;
const requestedFamilies = new Set(
  String(process.env.TUI_SIM_FAMILIES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);
const excludedSites = new Set(
  String(process.env.TUI_SIM_EXCLUDE_SITES ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
);

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--spec") {
    asSpec = true;
  } else if (arg === "--runnable") {
    requireRunnable = true;
  } else if (arg === "--skip-attempted") {
    skipAttempted = true;
    if (args[i + 1] !== undefined && !args[i + 1].startsWith("--")) {
      runsDir = args[++i];
    }
  } else if (arg === "--runs-dir") {
    runsDir = args[++i];
  } else if (arg === "--family") {
    const family = String(args[++i] ?? "").trim();
    if (family.length > 0) requestedFamilies.add(family);
  } else if (arg === "--families") {
    for (const family of String(args[++i] ?? "").split(",").map((value) => value.trim()).filter(Boolean)) {
      requestedFamilies.add(family);
    }
  } else if (arg === "--exclude-site") {
    const site = String(args[++i] ?? "").trim().toLowerCase();
    if (site.length > 0) excludedSites.add(site);
  } else if (arg === "--exclude-sites") {
    for (const site of String(args[++i] ?? "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean)) {
      excludedSites.add(site);
    }
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node select-batch.mjs [seed] [count] [corpusPath] [--spec] [--runnable] [--skip-attempted [runsDir]] [--runs-dir dir] [--family name|--families a,b] [--exclude-site name|--exclude-sites a,b]");
    process.exit(2);
  } else if (arg.startsWith("--")) {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  } else {
    positional.push(arg);
  }
}

const seed = Number(positional[0] ?? 1);
const count = Number(positional[1] ?? 4);
const explicitPath = positional[2];
const defaultCorpus = resolve(programDir, "corpus-10k.json");
const fallbackSeed = resolve(programDir, "seed-batch.json");
const corpusPath = process.env.TUI_SIM_CORPUS ?? explicitPath ?? (existsSync(defaultCorpus) ? defaultCorpus : fallbackSeed);
const attemptedRunsDir = resolve(runsDir ?? tuiSimulationRunsDir());

const corpusBytes = readFileSync(corpusPath);
const sourceCorpusSha256 = sha256Hex(corpusBytes);
const corpus = JSON.parse(corpusBytes.toString("utf8"));
const tasks = Array.isArray(corpus) ? corpus : [];

// Annotation-quality quarantine: tasks whose gold is defective (canonical vs
// spec conflict, drifted/contested reference, unstated-edge convention). These
// are excluded from the runnable/scored pool regardless of whether the persisted
// corpus record has already been marked quarantined:true, so the exclusion holds
// even on a corpus built before the marking hook ran.
const annotationQuarantineIds = annotationQuarantineIdSet(
  process.env.TUI_SIM_ANNOTATION_QUARANTINE,
);
function annotationQuarantineTaskIsRunnable(task) {
  return !isTaskAnnotationQuarantined(task, annotationQuarantineIds);
}

function taskSites(task) {
  return [...new Set([
    ...(Array.isArray(task?.sites) ? task.sites : [task?.sites]),
    ...(Array.isArray(task?.webarena?.sourceTask?.sites) ? task.webarena.sourceTask.sites : []),
    ...(Array.isArray(task?.webarena?.source_task?.sites) ? task.webarena.source_task.sites : []),
  ].filter(Boolean).map((site) => String(site).trim().toLowerCase()).filter(Boolean))];
}

function webArenaTaskIsRunnable(task) {
  if (task?.family !== "webarena") return true;
  const evaluatorSupport = webArenaOfficialEvaluatorSupport(task);
  if (!evaluatorSupport.supported) return false;
  const sites = taskSites(task);
  if (sites.length !== 1) return false;
  if (
    Array.isArray(evaluatorSupport.requiredFactorySites) &&
    !evaluatorSupport.requiredFactorySites.includes(sites[0])
  ) {
    return false;
  }
  try {
    const factoryArgv = parseWebArenaFactoryArgv(process.env);
    if (
      factoryArgv.length !== 2 ||
      factoryArgv[0] !== process.execPath ||
      factoryArgv[1] !== BUILTIN_WEBARENA_FACTORY
    ) {
      return false;
    }
    getWebArenaSiteDefinition(sites[0], process.env);
    return true;
  } catch {
    return false;
  }
}

/**
 * swe-bench-train corpus entries ship no test material (empty failToPass, no
 * testPatch), so the hidden-tests oracle fails every attempt by construction —
 * even a gold patch can never pass. They are not runnable for graded selection
 * until the corpus backfills test directives for the train split.
 */
function sweBenchTaskIsGradeable(task) {
  if (!/^swe-bench/iu.test(String(task?.family ?? ""))) return true;
  const meta = task?.swebench ?? {};
  const failToPass = Array.isArray(meta.failToPass) ? meta.failToPass : [];
  const hasTestPatch = typeof meta.testPatch === "string" && meta.testPatch.length > 0;
  return failToPass.length > 0 || hasTestPatch;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * Terminal-Bench 2.1 tasks ship their official deterministic verifier in the
 * local dataset checkout; they are runnable whenever that material is present.
 */
function terminalBenchTaskIsRunnable(task) {
  if (!isTerminalBenchTask(task)) return true;
  // The RECORD must carry the material digests the driver demands, not just have material on disk.
  //
  // These two checks used to disagree, and the disagreement was invisible: this function asked
  // "is the material present?" while `terminal-bench-environment.mjs`'s `requiredSha256` asks
  // "does the record carry a lowercase sha256 for that material?" — a tamper-evidence guarantee the
  // corpus builder only started emitting AFTER `corpus-10k.json` was built (2026-07-26). So all 88
  // terminal-bench records in the pinned corpus pass the disk check and are refused by the driver at
  // run time, reported as `terminal-bench-environment-unavailable` — which reads as a broken machine
  // and is really a stale corpus field. Measured 2026-08-20: 0/88 carry the digest.
  //
  // A selector that offers a task the driver will refuse burns a campaign slot and mislabels the
  // cause. One precondition, asked in both places.
  const evaluator = task?.evaluator ?? {};
  if (!SHA256_HEX_PATTERN.test(String(evaluator.materialSnapshotSha256 ?? ""))) return false;
  if (!SHA256_HEX_PATTERN.test(String(evaluator.testsSnapshotSha256 ?? ""))) return false;
  try {
    const taskDir = resolveTerminalBenchTaskDir(task, process.env);
    return existsSync(resolve(taskDir, "tests", "test.sh")) && existsSync(resolve(taskDir, "instruction.md"));
  } catch {
    return false;
  }
}

/**
 * BFCL tasks are runnable only when the record is runnable, the pinned checkout
 * material is present, and the grading interpreter exists.
 */
function bfclTaskIsRunnable(task) {
  if (!isBfclTask(task)) return true;
  if (task?.runnable === false) return false;
  const category = task?.evaluator?.bfclCategory ?? task?.bfcl?.category;
  const sourceId = task?.evaluator?.sourceId ?? task?.bfcl?.sourceId;
  if (typeof category !== "string" || typeof sourceId !== "string") return false;
  try {
    const root = resolveBfclRoot(process.env);
    const { questionPath, possibleAnswerPath } = bfclCategoryDataPaths(root, category);
    return existsSync(questionPath) && existsSync(possibleAnswerPath) && existsSync(resolveBfclPython(process.env));
  } catch {
    return false;
  }
}

/**
 * BrowseComp records are runnable iff their official encrypted gold decodes to
 * text that survives normalization non-empty.
 */
function browseCompTaskIsRunnable(task) {
  if (!isBrowseCompTask(task)) return true;
  return browseCompTaskIsGradeable(task);
}

/**
 * WebVoyager is gradeable only on the deterministic golden subset: runnable:true
 * at build AND the stored reference still classifies as checkable (drift guard).
 */
function webVoyagerTaskIsRunnable(task) {
  if (String(task?.family ?? "") !== "webvoyager") return true;
  return task.runnable === true && webVoyagerEvaluatorSupport(task).supported;
}

/**
 * EvalPlus / BigCodeBench embed their official test material in the record;
 * LiveCodeBench keeps tests by-reference, runnable only when the pinned slice is
 * cached.
 */
function codingBenchTaskIsRunnable(task) {
  if (!isCodingBenchTask(task)) return true;
  const cb = task.codingBench ?? {};
  if (cb.subbench === "livecodebench") {
    const cacheFile = cb.testsRef?.cacheFile;
    if (typeof cacheFile !== "string" || cacheFile.length === 0) return false;
    return existsSync(resolve(defaultCodingBenchCacheDir(process.env), cacheFile));
  }
  return typeof cb.test === "string" && cb.test.length > 0;
}

/**
 * Diverse-agentic bundle: spider2 local-SQLite instances and assistantbench are
 * runnable when their local data + scorer venv are present; bq/sf spider2 and
 * all appworld records are runnable:false and excluded.
 */
function diverseAgenticTaskIsRunnable(task) {
  if (isSpider2Task(task)) return spider2TaskIsRunnable(task, process.env);
  if (isAssistantBenchTask(task)) return assistantBenchTaskIsRunnable(task, process.env);
  if (isAppWorldTask(task)) return appworldTaskIsRunnable(task, process.env);
  return true;
}

/**
 * Toolathlon tasks are runnable only when the record is local-pure
 * (runnable:true) AND the official checker material is present in the checkout.
 */
function toolathlonTaskIsRunnable(task) {
  if (!isToolathlonTask(task)) return true;
  if (task?.toolathlon?.runnable !== true) return false;
  try {
    const dir = resolveToolathlonTaskDir(task, process.env);
    return existsSync(resolve(dir, "evaluation", "main.py")) && existsSync(resolve(dir, "docs", "task.md"));
  } catch {
    return false;
  }
}

/**
 * Blocked families (judge-only / GUI-VM / GPU-data / harness-unreleased) ship
 * runnable:false for every record and must never enter graded selection. These
 * families are provenance-only and are not materialized into corpus-10k.json;
 * the predicates are defense-in-depth against a leaked record.
 */
const BLOCKED_FAMILIES = new Set(["mcp-atlas", "osworld-verified", "mle-bench", "jobbench", "zclawbench"]);
function blockedFamilyTaskIsRunnable(task) {
  if (!BLOCKED_FAMILIES.has(String(task?.family ?? ""))) return true;
  return task?.runnable === true && task?.classification?.runnable === true;
}

const eligibleTasks = tasks.filter((task) => {
  if (requestedFamilies.size > 0 && !requestedFamilies.has(String(task?.family ?? ""))) return false;
  if (taskSites(task).some((site) => excludedSites.has(site))) return false;
  if (requireRunnable && !sweBenchTaskIsGradeable(task)) return false;
  if (requireRunnable && !terminalBenchTaskIsRunnable(task)) return false;
  if (requireRunnable && !bfclTaskIsRunnable(task)) return false;
  if (requireRunnable && !browseCompTaskIsRunnable(task)) return false;
  if (requireRunnable && !gaiaTaskIsRunnable(task)) return false;
  if (requireRunnable && !webVoyagerTaskIsRunnable(task)) return false;
  if (requireRunnable && !codingBenchTaskIsRunnable(task)) return false;
  if (requireRunnable && !diverseAgenticTaskIsRunnable(task)) return false;
  if (requireRunnable && !toolathlonTaskIsRunnable(task)) return false;
  if (requireRunnable && !blockedFamilyTaskIsRunnable(task)) return false;
  if (requireRunnable && !annotationQuarantineTaskIsRunnable(task)) return false;
  return !requireRunnable || webArenaTaskIsRunnable(task);
});

function walkFiles(root, predicate, out = []) {
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    const path = resolve(root, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      // `.private` MUST be descended into. It holds the authoritative durable result
      // ledger, and it is the only copy whose `evidence.artifact` paths resolve — the
      // public mirror in the run root records the same attempts but its evidence does not
      // verify, so `durableCampaignResultFingerprint` returns undefined for every row.
      //
      // Skipping it made `--skip-attempted` see ZERO completed work no matter how much had
      // finished: resume re-ran everything, and the supervisor's "no selectable work
      // remains" stop condition could never fire. That `durableCampaignResultFingerprint`
      // contains an explicit `basename(dir) === ".private"` branch is the proof this
      // traversal was always meant to reach these files.
      //
      // This does NOT weaken the gate. Every row found here still has to pass the full
      // durable-attempt predicate — executed, evaluator_ran, accepted, non-mock provider,
      // plus verified raw-PTY, action and exact-timeline evidence — before it counts.
      //
      // `.omega-probe-private-*` stays skipped: those are throwaway probe scratch dirs, not
      // campaign attempts.
      if (name.startsWith(".omega-probe-private-")) continue;
      walkFiles(path, predicate, out);
    } else if (predicate(path)) {
      out.push(path);
    }
  }
  return out;
}

function attemptedTaskFingerprints(root) {
  const fingerprints = new Set();
  const files = walkFiles(root, (path) => path.endsWith("/result.json"));
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      for (const result of Array.isArray(parsed?.results) ? parsed.results : []) {
        const fingerprint = durableCampaignResultFingerprint(result, file);
        if (fingerprint !== undefined) fingerprints.add(fingerprint);
      }
    } catch {
      // Ignore partial/interrupted artifacts; they are not durable attempts.
    }
  }
  return fingerprints;
}

const attemptedFingerprints = skipAttempted ? attemptedTaskFingerprints(attemptedRunsDir) : new Set();

function currentTaskFingerprint(task) {
  return campaignFingerprintKey({
    fingerprints: materialTaskEvidenceFingerprints(task, sourceCorpusSha256),
  });
}

function rng(initial) {
  let state = (initial >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(items, random) {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Mixed-family seeded selection (default): a batch of N deliberately spans
// multiple benchmark families. Tasks are grouped by family, each family's pool
// is seeded-shuffled (shuffle WITHIN a family), the family order is itself
// seeded-shuffled (mix ACROSS families), and families are drawn round-robin so
// the batch is stratified across families. Fully deterministic for a given
// (corpus, seed). `--family`/`--families` narrows the pool first (targeted
// reruns), so the escape hatch still works because `eligibleTasks` is already
// family-filtered above.
const candidateTasks = eligibleTasks.filter(
  (task) => !attemptedFingerprints.has(currentTaskFingerprint(task)),
);

const byFamily = new Map();
for (const task of candidateTasks) {
  const family = String(task.family ?? "uncategorized");
  if (!byFamily.has(family)) byFamily.set(family, []);
  byFamily.get(family).push(task);
}

const random = rng(seed);
// Deterministic family order: seeded shuffle of families sorted for stability.
const familyQueues = seededShuffle(
  [...byFamily.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
  random,
).map((family) => seededShuffle(byFamily.get(family), random));

const picks = [];
const pickedIds = new Set();
let progressed = true;
while (picks.length < count && progressed) {
  progressed = false;
  for (const queue of familyQueues) {
    if (picks.length >= count) break;
    const task = queue.shift();
    if (task === undefined) continue;
    progressed = true;
    if (pickedIds.has(task.id)) continue;
    pickedIds.add(task.id);
    picks.push(task);
  }
}

const FAMILY_DEFAULT_BUDGETS = familyDefaultBudgets(tasks);

function timeoutFor(task) {
  return resolveTaskTimeoutMs(task, FAMILY_DEFAULT_BUDGETS);
}

function compactSWEbenchMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const instanceId = meta.instanceId ?? meta.instance_id;
  const repo = meta.repo;
  const baseCommit = meta.baseCommit ?? meta.base_commit;
  const environmentSetupCommit = meta.environmentSetupCommit ?? meta.environment_setup_commit;
  const version = meta.version;
  const failToPass = meta.failToPass ?? meta.fail_to_pass ?? meta.FAIL_TO_PASS;
  const passToPass = meta.passToPass ?? meta.pass_to_pass ?? meta.PASS_TO_PASS;
  const testPatch = meta.testPatch ?? meta.test_patch;
  const output = {
    ...(instanceId !== undefined ? { instanceId } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(baseCommit !== undefined ? { baseCommit } : {}),
    ...(environmentSetupCommit !== undefined ? { environmentSetupCommit } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(failToPass !== undefined ? { failToPass } : {}),
    ...(passToPass !== undefined ? { passToPass } : {}),
    ...(testPatch !== undefined ? { testPatch } : {}),
  };
  return Object.keys(output).length > 0 ? output : undefined;
}

function compactTau2Meta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const sourceTask = meta.sourceTask && typeof meta.sourceTask === "object"
    ? meta.sourceTask
    : {};
  const output = {
    ...(meta.sourceTaskId ?? meta.source_task_id) !== undefined
      ? { sourceTaskId: meta.sourceTaskId ?? meta.source_task_id }
      : {},
    ...(meta.runtime !== undefined ? { runtime: meta.runtime } : {}),
    ...(meta.sourceCommit !== undefined ? { sourceCommit: meta.sourceCommit } : {}),
    ...((meta.userScenario ?? sourceTask.user_scenario) !== undefined
      ? { userScenario: meta.userScenario ?? sourceTask.user_scenario }
      : {}),
    ...((meta.initialState ?? sourceTask.initial_state) !== undefined
      ? { initialState: meta.initialState ?? sourceTask.initial_state }
      : {}),
    ...((meta.evaluationCriteria ?? sourceTask.evaluation_criteria) !== undefined
      ? { evaluationCriteria: meta.evaluationCriteria ?? sourceTask.evaluation_criteria }
      : {}),
  };
  return Object.keys(output).length > 0 ? output : undefined;
}

function compactWebArenaMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const source = meta.sourceTask ?? meta.source_task;
  if (!source || typeof source !== "object") return undefined;
  return { sourceTask: source };
}

function compactTerminalBenchMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const output = Object.fromEntries(
    [
      "taskName",
      "dataset",
      "version",
      "dockerImage",
      "verifierTimeoutSec",
      "agentTimeoutSec",
      "difficulty",
      "category",
      "tags",
      "cpus",
      "memoryMb",
      "storageMb",
      "allowInternet",
      // The three MATERIAL DIGESTS the driver demands. `contentSha256` was here from the start; the
      // corpus builder later added `materialSnapshotSha256` and `testsSnapshotSha256` as a
      // tamper-evidence guarantee, `terminal-bench-environment.mjs` began REQUIRING them, and this
      // projection was never told. A spec built from a perfectly good corpus therefore arrived at the
      // driver with the fields stripped, and every terminal-bench task was refused as
      // `terminal-bench-environment-unavailable` — a corpus problem by every appearance, and really a
      // field that fell out in transit. Measured 2026-08-21: corpus 88/88 valid, spec 0/5.
      "contentSha256",
      "materialSnapshotSha256",
      "testsSnapshotSha256",
    ]
      .map((key) => [key, meta[key]])
      .filter(([, value]) => value !== undefined),
  );
  return Object.keys(output).length > 0 ? output : undefined;
}

function compactBfclMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const output = Object.fromEntries(
    ["dataset", "category", "language", "sourceId", "contentSha256", "astCheckable"]
      .map((key) => [key, meta[key]])
      .filter(([, value]) => value !== undefined),
  );
  return Object.keys(output).length > 0 ? output : undefined;
}

function compactBrowseCompMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const output = Object.fromEntries(
    ["rowIndex", "topic", "answerEncrypted", "canary", "goldSha256"]
      .map((key) => [key, meta[key]])
      .filter(([, value]) => value !== undefined),
  );
  return Object.keys(output).length > 0 ? output : undefined;
}

function compactGaiaMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const output = Object.fromEntries(
    ["taskId", "level", "fileName", "fileWorkspacePath", "fileSha256", "sourceFilePath"]
      .map((key) => [key, meta[key]])
      .filter(([, value]) => value !== undefined),
  );
  return Object.keys(output).length > 0 ? output : undefined;
}

// The entire webvoyager block is operator-side execution + grading material
// (never public; public-selected-batch.mjs is an allowlist that drops it).
function compactWebVoyagerMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  return meta;
}

function compactCodingBenchMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const output = Object.fromEntries(
    ["subbench", "variant", "problemId", "entryPoint", "functionName", "libs",
      "pipPackages", "test", "canonicalSolution", "completePrompt", "testsRef", "fnName"]
      .map((key) => [key, meta[key]])
      .filter(([, value]) => value !== undefined),
  );
  return Object.keys(output).length > 0 ? output : undefined;
}

// Toolathlon block carries no reference values (state check runs the official
// checker against operator-side groundtruth) — safe to forward for provisioning.
function compactToolathlonMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  return meta;
}

function structuredMetadata(task) {
  const swebench = compactSWEbenchMeta(task.swebench);
  const tau2 = compactTau2Meta(task.tau2);
  const webarena = compactWebArenaMeta(task.webarena);
  const terminalBench = compactTerminalBenchMeta(task.terminalBench);
  const bfcl = compactBfclMeta(task.bfcl);
  const browsecomp = compactBrowseCompMeta(task.browsecomp);
  const gaia = compactGaiaMeta(task.gaia);
  const webvoyager = compactWebVoyagerMeta(task.webvoyager);
  const codingBench = compactCodingBenchMeta(task.codingBench);
  const toolathlon = compactToolathlonMeta(task.toolathlon);
  return {
    ...(swebench !== undefined ? { swebench } : {}),
    ...(tau2 !== undefined ? { tau2 } : {}),
    ...(webarena !== undefined ? { webarena } : {}),
    ...(terminalBench !== undefined ? { terminalBench } : {}),
    ...(bfcl !== undefined ? { bfcl } : {}),
    ...(browsecomp !== undefined ? { browsecomp } : {}),
    ...(gaia !== undefined ? { gaia } : {}),
    ...(webvoyager !== undefined ? { webvoyager } : {}),
    ...(codingBench !== undefined ? { codingBench } : {}),
    ...(toolathlon !== undefined ? { toolathlon } : {}),
  };
}

function toSpec(task) {
  const turns = Array.isArray(task.turns) ? task.turns.map(String) : undefined;
  const metadata = structuredMetadata(task);
  const webArenaSource = metadata.webarena?.sourceTask;
  const spec = {
    id: task.id,
    category: task.category,
    family: task.family,
    timeout: timeoutFor(task),
    ...(turns !== undefined ? { turns } : {}),
    ...(task.prompt !== undefined ? { prompt: task.prompt } : {}),
    ...(task.question !== undefined ? { question: task.question } : {}),
    ...(task.runtime !== undefined ? { runtime: task.runtime } : {}),
    ...(task.sourcePrompt !== undefined ? { sourcePrompt: task.sourcePrompt } : {}),
    ...(task.fixture !== undefined ? { fixture: task.fixture } : {}),
    ...(task.initialState !== undefined ? { initialState: task.initialState } : {}),
    ...(task.evaluator !== undefined ? { evaluator: task.evaluator } : {}),
    ...(task.eval !== undefined ? { eval: task.eval } : {}),
    ...(task.oracle !== undefined ? { oracle: task.oracle } : {}),
    ...metadata,
    ...(webArenaSource !== undefined ? {
      ...(webArenaSource.sites !== undefined ? { sites: webArenaSource.sites } : {}),
      ...(webArenaSource.storage_state !== undefined ? { storage_state: webArenaSource.storage_state } : {}),
      ...(webArenaSource.start_url !== undefined ? { start_url: webArenaSource.start_url } : {}),
      ...(webArenaSource.require_login !== undefined ? { require_login: webArenaSource.require_login } : {}),
      ...(webArenaSource.require_reset !== undefined ? { require_reset: webArenaSource.require_reset } : {}),
    } : {}),
    ...(task.gold !== undefined ? { gold: task.gold } : {}),
    ...(task.want !== undefined ? { want: task.want } : {}),
    ...(task.runnable !== undefined ? { runnable: task.runnable } : {}),
    ...(task.runnableReason !== undefined ? { runnableReason: task.runnableReason } : {}),
  };
  const sourceFingerprint = materialTaskFingerprint(task);
  const selectedFingerprint = materialTaskFingerprint(spec);
  if (selectedFingerprint !== sourceFingerprint) {
    throw new Error(`selected task ${String(task.id)} changed its material execution payload`);
  }
  return {
    ...spec,
    fingerprints: materialTaskEvidenceFingerprints(task, sourceCorpusSha256),
  };
}

if (asSpec) {
  console.log(JSON.stringify(picks.map(toSpec), null, 2));
} else {
  if (skipAttempted) {
    process.stderr.write(`skipping ${attemptedFingerprints.size} durable provider attempts from ${attemptedRunsDir}\n`);
  }
  if (excludedSites.size > 0) {
    process.stderr.write(`excluding task sites: ${[...excludedSites].sort().join(", ")}\n`);
  }
  for (const task of picks) {
    const turns = Array.isArray(task.turns) ? task.turns : [task.prompt ?? task.question ?? ""];
    const first = String(turns[0] ?? "").replace(/\s+/g, " ").slice(0, 220);
    process.stdout.write(`${task.id}\t${task.category ?? "-"}\t${task.family ?? "-"}\t${task.longRunning ? "long" : "short"}\t${first}\n`);
  }
}
