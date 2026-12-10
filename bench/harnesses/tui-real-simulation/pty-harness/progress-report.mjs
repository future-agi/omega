import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  materialTaskFingerprint,
  parseMaterialTaskEvidenceFingerprints,
  sha256Hex,
} from "./corpus-task-fingerprint.mjs";
import { outcome } from "./outcome.mjs";
import { publicSelectedBatch } from "./public-selected-batch.mjs";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");

const args = process.argv.slice(2);
let runsDir = process.env.TUI_SIM_RUNS_DIR ?? tuiSimulationRunsDir();
let corpusPath = process.env.TUI_SIM_CORPUS ?? resolve(programDir, "corpus-10k.json");
let seed = Number(process.env.TUI_SIM_NEXT_SEED ?? 1);
let count = Number(process.env.TUI_SIM_NEXT_COUNT ?? 4);
let jsonOnly = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--runs-dir") {
    runsDir = args[++i] ?? runsDir;
  } else if (arg === "--corpus") {
    corpusPath = args[++i] ?? corpusPath;
  } else if (arg === "--seed") {
    seed = Number(args[++i] ?? seed);
  } else if (arg === "--count") {
    count = Number(args[++i] ?? count);
  } else if (arg === "--json") {
    jsonOnly = true;
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node progress-report.mjs [--runs-dir dir] [--corpus path] [--seed n] [--count n] [--json]");
    process.exit(2);
  } else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

runsDir = resolve(runsDir);
corpusPath = resolve(corpusPath);

const diagnoseCachePath = resolve(runsDir, ".progress-diagnose-cache.json");
const diagnoseDependencyPaths = [resolve(here, "diagnose.mjs"), resolve(here, "pty-capture-parser.mjs")];
const diagnoseVersion = createHash("sha256")
  .update(diagnoseDependencyPaths.map((path) => readFileSync(path)).join("\0"))
  .digest("hex");
let diagnoseCacheHits = 0;
let diagnoseCacheMisses = 0;
let diagnoseCacheDirty = false;
let diagnoseCacheEntries = {};
try {
  const parsed = JSON.parse(readFileSync(diagnoseCachePath, "utf8"));
  if (parsed?.version === 1 && parsed?.diagnoseVersion === diagnoseVersion && parsed?.entries && typeof parsed.entries === "object") {
    diagnoseCacheEntries = parsed.entries;
  }
} catch {
  // A missing or stale cache is rebuilt from authoritative raw captures.
}

function persistDiagnoseCache() {
  if (!diagnoseCacheDirty) return;
  const tempPath = `${diagnoseCachePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify({
      version: 1,
      diagnoseVersion,
      entries: diagnoseCacheEntries,
    })}\n`);
    renameSync(tempPath, diagnoseCachePath);
  } catch {
    // Reporting remains correct when cache persistence fails; only the next run is slower.
  }
}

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
      if (name === ".private" || name.startsWith(".omega-probe-private-")) continue;
      walkFiles(path, predicate, out);
    } else if (predicate(path)) {
      out.push(path);
    }
  }
  return out;
}

function parseJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { parseError: error instanceof Error ? error.message : String(error) };
  }
}

const corpusRecords = parseJson(corpusPath);
const sourceCorpusSha256 = existsSync(corpusPath) ? sha256Hex(readFileSync(corpusPath)) : undefined;
const currentCorpusTasks = new Map(
  (Array.isArray(corpusRecords) ? corpusRecords : [])
    .filter((task) => task?.id !== undefined)
    .map((task) => [String(task.id), task]),
);
const currentCorpusFingerprints = new Map(
  [...currentCorpusTasks.entries()].map(([id, task]) => [id, materialTaskFingerprint(task)]),
);

function fileMtimeMs(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function inc(map, key, by = 1) {
  const name = String(key ?? "unknown");
  map[name] = (map[name] ?? 0) + by;
}

function addSelectedIds(value, ids, tasksById = undefined) {
  const selected = value?.selected;
  if (!Array.isArray(selected)) return;
  for (const task of selected) {
    if (task?.id !== undefined) ids.add(String(task.id));
    if (task?.id !== undefined && tasksById !== undefined && !tasksById.has(String(task.id))) {
      tasksById.set(String(task.id), task);
    }
  }
}

function resultEntriesFromArtifact(path, parsed, hasSiblingResult) {
  if (path.endsWith("/cycle.json")) {
    if (hasSiblingResult) return [];
    return Array.isArray(parsed?.batch?.results) ? parsed.batch.results : [];
  }
  return Array.isArray(parsed?.results) ? parsed.results : [];
}

function rawCaptureId(path) {
  const name = basename(path);
  if (name.endsWith(".raw.txt")) return name.slice(0, -".raw.txt".length);
  if (name.endsWith(".raw")) return name.slice(0, -".raw".length);
  return undefined;
}

function addCounts(target, counts) {
  for (const [key, value] of Object.entries(counts ?? {})) {
    target[key] = (target[key] ?? 0) + Number(value ?? 0);
  }
}

const artifactFiles = walkFiles(runsDir, (path) => path.endsWith("/result.json") || path.endsWith("/cycle.json")).sort();
const artifactSet = new Set(artifactFiles);
const artifacts = artifactFiles.map((path) => ({ path, parsed: parseJson(path), mtimeMs: fileMtimeMs(path) }));
const selectedBatchFiles = walkFiles(runsDir, (path) => path.endsWith("/selected-batch.json")).sort();
const rawTextFiles = walkFiles(runsDir, (path) => path.endsWith(".raw.txt")).sort();
const timelineFiles = walkFiles(runsDir, (path) => path.endsWith(".timeline.json")).sort();
const screenFiles = walkFiles(runsDir, (path) => path.endsWith(".screen.json")).sort();
const probeFiles = walkFiles(runsDir, (path) => path.endsWith(".probe.json")).sort();
const preflightFiles = walkFiles(runsDir, (path) => path.endsWith("/preflight.json")).sort();
const selectedIds = new Set();
const selectedTasksById = new Map();
const attemptedIds = new Set();
const rawCaptureIds = new Set(rawTextFiles.map(rawCaptureId).filter(Boolean));
const resultAttempts = [];
const representedRawText = new Set();
const representedTimelines = new Set();

for (const file of selectedBatchFiles) {
  const parsed = parseJson(file);
  if (Array.isArray(parsed)) {
    for (const task of parsed) {
      if (task?.id === undefined) continue;
      selectedIds.add(String(task.id));
      if (!selectedTasksById.has(String(task.id))) selectedTasksById.set(String(task.id), task);
    }
  }
}

for (const artifact of artifacts) {
  addSelectedIds(artifact.parsed, selectedIds, selectedTasksById);
  addSelectedIds(artifact.parsed?.batch, selectedIds, selectedTasksById);
  const siblingResult = artifact.path.endsWith("/cycle.json")
    ? resolve(dirname(artifact.path), "result.json")
    : undefined;
  const entries = resultEntriesFromArtifact(
    artifact.path,
    artifact.parsed,
    siblingResult !== undefined && artifactSet.has(siblingResult),
  );
  for (const result of entries) {
    if (result?.id === undefined) continue;
    attemptedIds.add(String(result.id));
    resultAttempts.push({ artifact: artifact.path, artifactMtimeMs: artifact.mtimeMs, result });
    if (typeof result.verdict?.out === "string") {
      representedRawText.add(resolve(`${result.verdict.out}.txt`));
      representedTimelines.add(resolve(`${result.verdict.out}.timeline.json`));
    }
    if (typeof result.timeline?.path === "string") {
      representedTimelines.add(resolve(result.timeline.path));
    }
  }
}
for (const id of selectedIds) {
  attemptedIds.add(id);
}

function recomputeDiag(result) {
  const out = typeof result?.verdict?.out === "string" ? result.verdict.out : undefined;
  if (out === undefined) return result?.diag ?? {};
  const textPath = `${out}.txt`;
  if (!existsSync(textPath)) return result?.diag ?? {};
  const task = selectedTasksById.get(String(result?.id ?? "")) ?? result;
  let cacheKey;
  try {
    const stat = statSync(textPath);
    cacheKey = createHash("sha256").update(JSON.stringify({
      textPath: resolve(textPath),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      gold: task?.gold ?? null,
      want: task?.want ?? null,
      cols: process.env.TUI_SIM_COLS ?? "100",
      rows: process.env.TUI_SIM_ROWS ?? "40",
    })).digest("hex");
    if (diagnoseCacheEntries[cacheKey] !== undefined) {
      diagnoseCacheHits += 1;
      return diagnoseCacheEntries[cacheKey];
    }
  } catch {
    cacheKey = undefined;
  }
  diagnoseCacheMisses += 1;
  const run = spawnSync("node", [
    resolve(here, "diagnose.mjs"),
    textPath,
    task?.gold ?? "-",
    task?.want ?? "-",
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) return result?.diag ?? {};
  try {
    const parsed = JSON.parse(run.stdout || "{}");
    if (cacheKey !== undefined) {
      diagnoseCacheEntries[cacheKey] = parsed;
      diagnoseCacheDirty = true;
    }
    return parsed;
  } catch {
    return result?.diag ?? {};
  }
}

const byCategory = {};
const byFamily = {};
const reasons = {};
const currentCorpusProgress = {
  resultAttempts: 0,
  legacyUnboundAttempts: 0,
  invalidBindingAttempts: 0,
  boundMismatchAttempts: 0,
  staleOrUnknownIdAttempts: 0,
  materialFingerprintMismatchAttempts: 0,
  sourceCorpusMismatchAttempts: 0,
  uiOk: 0,
  taskOk: 0,
  reasons: {},
  byCategory: {},
  byFamily: {},
  uniqueTaskIds: new Set(),
  failures: [],
  bindingFailures: [],
};
const organs = {
  toolCards: 0,
  shellCommands: 0,
  cloneActions: 0,
  codeMutations: 0,
  testActions: 0,
  societyOrTree: 0,
  planChecklists: 0,
  coalescedReceipts: 0,
  timelineArtifacts: 0,
  providerErrors: 0,
  rawJsonLeaks: 0,
  stuckWorking: 0,
  noMeaningfulProgress: 0,
  timelineToolDone: 0,
  timelineShellCommands: 0,
  timelineCloneActions: 0,
  timelineCodeMutations: 0,
  timelineTestActions: 0,
  timelineProviderErrors: 0,
  timelineFailovers: 0,
  timelineProviderRetries: 0,
  timelineProviderRecoveries: 0,
};
let uiOk = 0;
let taskOk = 0;
const failures = [];
const rawEvidence = {
  memoryToolEvidence: 0,
  memoryPromptMentions: 0,
  toolForgingToolEvidence: 0,
  toolForgingPromptMentions: 0,
  toolForgingAdoptionEvidence: 0,
};
const probeEvidence = {
  total: 0,
  ok: 0,
  byMode: {},
  okByMode: {},
  scriptedProvider: 0,
  nonScriptedProvider: 0,
  steeringProviderSawSteer: 0,
  steeringDelivered: 0,
  capabilityToolSchemaSeen: 0,
  followupProviderSawHistory: 0,
  memoryRememberRecall: 0,
  codingEditAndTest: 0,
  forgeToolsVisible: 0,
  forgeStatusToolResult: 0,
  forgeAdoption: 0,
  societyToolExecution: 0,
  societyStatusToolResult: 0,
  societyDelegateToolResult: 0,
  files: [],
};
const scriptedProbeDiagnostics = { total: 0, ok: 0, byMode: {}, okByMode: {}, files: [] };
const liveProviderAcceptance = { total: 0, accepted: 0, byMode: {}, acceptedByMode: {}, files: [] };
const failedProbeCoverage = { total: 0, byMode: {}, files: [] };
const preflightEvidence = {
  total: 0,
  ok: 0,
  usableBackends: {},
  usableNonMockBackends: {},
  latestByBackend: {},
  recentFiles: [],
};

function isMockBackend(backend) {
  const value = String(backend ?? "").toLowerCase();
  return value === "echo" || value.includes("probe") || value.includes("mock") || value.includes("fixture");
}

function isolatedLiveProbeArtifact(parsed) {
  return parsed?.provider?.scripted === false &&
    parsed?.ok === true &&
    parsed?.semanticOracle?.pass === true &&
    parsed?.isolation?.kind === "omega-tui-sim-hard-isolation/v1" &&
    parsed?.isolation?.commandIsolation === "docker" &&
    parsed?.isolation?.network === "none" &&
    parsed?.isolation?.inheritedHostEnvironment === false &&
    parsed?.isolation?.extraReadRoots === false &&
    parsed?.isolation?.mcpServers === false &&
    parsed?.launch?.workspaceInitiallyEmpty === true &&
    parsed?.launch?.automaticMemoryRecall === false;
}

function rememberLatestBackendResult(result, file, mtimeMs) {
  const backend = String(result?.backend ?? "unknown");
  const prior = preflightEvidence.latestByBackend[backend];
  if (prior !== undefined && Number(prior.mtimeMs ?? 0) >= mtimeMs) return;
  preflightEvidence.latestByBackend[backend] = {
    backend,
    file,
    mtimeMs,
    taskOk: result?.summary?.taskOk === true,
    uiOk: result?.summary?.uiOk === true,
    reason: result?.summary?.reason ?? "unknown",
    providerError: result?.diag?.providerError === true,
    answerPreview: String(result?.diag?.answerPreview ?? "").slice(0, 160),
  };
}

for (const file of preflightFiles) {
  const parsed = parseJson(file);
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    // Leave as zero; the file still contributes parseable evidence.
  }
  preflightEvidence.total += 1;
  if (parsed?.ok === true) preflightEvidence.ok += 1;
  const usable = Array.isArray(parsed?.usableBackends) ? parsed.usableBackends.map(String) : [];
  for (const backend of usable) {
    inc(preflightEvidence.usableBackends, backend);
    if (!isMockBackend(backend)) inc(preflightEvidence.usableNonMockBackends, backend);
  }
  const results = Array.isArray(parsed?.results) ? parsed.results : [];
  for (const result of results) {
    rememberLatestBackendResult(result, file, mtimeMs);
  }
  preflightEvidence.recentFiles.push({
    file,
    ok: parsed?.ok === true,
    usableBackends: usable,
  });
}
preflightEvidence.recentFiles = preflightEvidence.recentFiles.slice(-12);

function countRawEvidence() {
  const memoryToolRe = /(?:^|\n)\s*[✓›]\s*(?:Remember|Recall|Memory(?: Status)?)\b|\b(?:name|toolName)"?\s*:\s*"?(?:remember|recall|memory_status)"?\b|\b(?:remember|recall|memory_status)\s*\(/iu;
  const memoryPromptRe = /▌ you[\s\S]{0,500}\b(?:remember|recall|memory)\b/iu;
  const forgeToolRe = /(?:^|\n)\s*[✓›]\s*(?:Forge(?: Tool)?|Improve Tool|Tool Forge)\b|\b(?:forge_tool|improve_tool)\b|\b(?:name|toolName)"?\s*:\s*"?(?:forge_tool|improve_tool)"?\b/iu;
  const forgePromptRe = /▌ you[\s\S]{0,500}\b(?:forge|tool[- ]?forg(?:e|ing)|create (?:a )?tool|improve (?:a )?tool)\b/iu;
  const forgeAdoptionRe = /forge_tool:\s*forged\s*\+\s*adopted\b|"adopted"\s*:\s*true\b|now callable this turn/iu;
  for (const file of rawTextFiles) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (memoryToolRe.test(text)) rawEvidence.memoryToolEvidence += 1;
    if (memoryPromptRe.test(text)) rawEvidence.memoryPromptMentions += 1;
    if (forgeToolRe.test(text)) rawEvidence.toolForgingToolEvidence += 1;
    if (forgePromptRe.test(text)) rawEvidence.toolForgingPromptMentions += 1;
    if (forgeAdoptionRe.test(text)) rawEvidence.toolForgingAdoptionEvidence += 1;
  }
}

countRawEvidence();

for (const file of probeFiles) {
  const parsed = parseJson(file);
  const mode = String(parsed?.mode ?? "unknown");
  probeEvidence.total += 1;
  inc(probeEvidence.byMode, mode);
  if (parsed?.provider?.scripted === true) probeEvidence.scriptedProvider += 1;
  else if (parsed?.provider?.scripted === false) probeEvidence.nonScriptedProvider += 1;
  if (parsed?.ok === true) {
    probeEvidence.ok += 1;
    inc(probeEvidence.okByMode, mode);
  }
  if (parsed?.provider?.scripted === true) {
    scriptedProbeDiagnostics.total += 1;
    inc(scriptedProbeDiagnostics.byMode, mode);
    if (parsed?.ok === true) {
      scriptedProbeDiagnostics.ok += 1;
      inc(scriptedProbeDiagnostics.okByMode, mode);
    }
    scriptedProbeDiagnostics.files.push({ file, mode, ok: parsed?.ok === true, why: parsed?.why });
  }
  if (parsed?.provider?.scripted === false) {
    liveProviderAcceptance.total += 1;
    inc(liveProviderAcceptance.byMode, mode);
    const accepted = isolatedLiveProbeArtifact(parsed);
    if (accepted) {
      liveProviderAcceptance.accepted += 1;
      inc(liveProviderAcceptance.acceptedByMode, mode);
    }
    liveProviderAcceptance.files.push({ file, mode, accepted, why: parsed?.why });
  }
  if (parsed?.ok !== true) {
    failedProbeCoverage.total += 1;
    inc(failedProbeCoverage.byMode, mode);
    failedProbeCoverage.files.push({ file, mode, scripted: parsed?.provider?.scripted, why: parsed?.why });
  }
  const markers = parsed?.markers ?? {};
  if (mode === "steer") {
    if (markers.providerSawSteer === true) probeEvidence.steeringProviderSawSteer += 1;
    if (markers.deliveredReceipt === true) probeEvidence.steeringDelivered += 1;
  }
  if (mode === "capability" && markers.toolSchemaSeen === true) {
    probeEvidence.capabilityToolSchemaSeen += 1;
  }
  if (mode === "followup" && markers.providerSawHistory === true) {
    probeEvidence.followupProviderSawHistory += 1;
  }
  if (mode === "memory" && markers.providerSawRemember === true && markers.providerSawRecall === true) {
    probeEvidence.memoryRememberRecall += 1;
  }
  if (
    mode === "coding" &&
    markers.sourceWriteSeen === true &&
    markers.testFileWriteSeen === true &&
    markers.testRunSeen === true &&
    markers.testMarkerSeen === true
  ) {
    probeEvidence.codingEditAndTest += 1;
  }
  if (mode === "forge") {
    if (markers.forgeToolsAdvertised === true) probeEvidence.forgeToolsVisible += 1;
    if (markers.statusToolResult === true) probeEvidence.forgeStatusToolResult += 1;
  }
  if ((mode === "live-forge" || mode === "forge") && markers.adoptedToolResult === true && markers.forgedToolInvocation === true) {
    probeEvidence.forgeAdoption += 1;
  }
  if (mode === "society") {
    if (markers.statusToolResult === true) probeEvidence.societyStatusToolResult += 1;
    if (markers.delegateToolResult === true) probeEvidence.societyDelegateToolResult += 1;
    if (
      markers.societyToolsAdvertised === true &&
      markers.statusToolResult === true &&
      markers.delegateToolResult === true
    ) {
      probeEvidence.societyToolExecution += 1;
    }
  }
  probeEvidence.files.push({
    file,
    mode,
    ok: parsed?.ok === true,
    provider: parsed?.provider?.kind,
    scripted: parsed?.provider?.scripted === true,
    why: parsed?.why,
  });
}

function currentCorpusMembership(result) {
  const binding = parseMaterialTaskEvidenceFingerprints(result);
  if (binding.status === "legacy-unbound") {
    return { status: "legacy-unbound", reason: binding.reason };
  }
  if (binding.status !== "bound") {
    return { status: "invalid-binding", reason: binding.reason };
  }

  const id = String(result.id);
  const currentCorpusTask = currentCorpusTasks.get(id);
  if (currentCorpusTask === undefined) {
    return { status: "bound-mismatch", reason: "stale-or-unknown-task-id", binding };
  }
  const expectedMaterialTaskSha256 = currentCorpusFingerprints.get(id);
  if (binding.materialTaskSha256 !== expectedMaterialTaskSha256) {
    return {
      status: "bound-mismatch",
      reason: "material-task-fingerprint-mismatch",
      binding,
      expectedMaterialTaskSha256,
    };
  }
  if (binding.sourceCorpusSha256 !== sourceCorpusSha256) {
    return {
      status: "bound-mismatch",
      reason: "source-corpus-sha256-mismatch",
      binding,
      expectedSourceCorpusSha256: sourceCorpusSha256,
    };
  }
  return { status: "current-corpus", binding, currentCorpusTask };
}

for (const { artifact, artifactMtimeMs, result } of resultAttempts) {
  const diag = recomputeDiag(result);
  const taskBase = selectedTasksById.get(String(result.id)) ?? result;
  const taskSpec = result.oracle !== undefined ? { ...taskBase, oracle: result.oracle } : taskBase;
  // Reuse the capability gate the run already recorded. Recomputing the summary
  // without it would report an evidence-less attempt as a pass in the very place
  // the numbers are read from.
  const summary = outcome(
    result.verdict ?? {},
    diag,
    taskSpec,
    undefined,
    undefined,
    undefined,
    result.capabilityEvidence,
  );
  inc(byCategory, result.category);
  inc(byFamily, result.family);
  inc(reasons, summary.reason);
  if (summary.uiOk === true) uiOk++;
  if (summary.taskOk === true) taskOk++;
  const membership = currentCorpusMembership(result);
  if (membership.status === "legacy-unbound") {
    currentCorpusProgress.legacyUnboundAttempts += 1;
  } else if (membership.status === "invalid-binding") {
    currentCorpusProgress.invalidBindingAttempts += 1;
    currentCorpusProgress.bindingFailures.push({
      id: result.id,
      reason: membership.reason,
      artifact,
      artifactMtimeMs,
    });
  } else if (membership.status === "bound-mismatch") {
    currentCorpusProgress.boundMismatchAttempts += 1;
    if (membership.reason === "stale-or-unknown-task-id") {
      currentCorpusProgress.staleOrUnknownIdAttempts += 1;
    } else if (membership.reason === "material-task-fingerprint-mismatch") {
      currentCorpusProgress.materialFingerprintMismatchAttempts += 1;
    } else if (membership.reason === "source-corpus-sha256-mismatch") {
      currentCorpusProgress.sourceCorpusMismatchAttempts += 1;
    }
    currentCorpusProgress.bindingFailures.push({
      id: result.id,
      reason: membership.reason,
      materialTaskSha256: membership.binding?.materialTaskSha256,
      expectedMaterialTaskSha256: membership.expectedMaterialTaskSha256,
      sourceCorpusSha256: membership.binding?.sourceCorpusSha256,
      expectedSourceCorpusSha256: membership.expectedSourceCorpusSha256,
      artifact,
      artifactMtimeMs,
    });
  } else {
    const currentCorpusTask = membership.currentCorpusTask;
    currentCorpusProgress.resultAttempts += 1;
    currentCorpusProgress.uniqueTaskIds.add(String(result.id));
    inc(currentCorpusProgress.byCategory, currentCorpusTask.category ?? result.category);
    inc(currentCorpusProgress.byFamily, currentCorpusTask.family ?? result.family);
    inc(currentCorpusProgress.reasons, summary.reason);
    if (summary.uiOk === true) currentCorpusProgress.uiOk += 1;
    if (summary.taskOk === true) currentCorpusProgress.taskOk += 1;
    if (summary.taskOk !== true) {
      currentCorpusProgress.failures.push({
        id: result.id,
        category: currentCorpusTask.category ?? result.category,
        family: currentCorpusTask.family ?? result.family,
        reason: summary.reason ?? "unknown",
        providerError: diag.providerError === true,
        artifact,
        artifactMtimeMs,
        answerPreview: diag.answerPreview ?? "",
      });
    }
  }

  if ((diag.toolCount ?? 0) > 0) organs.toolCards += 1;
  if (Array.isArray(diag.shellCommands) && diag.shellCommands.length > 0) organs.shellCommands += 1;
  if (diag.hasCloneAction === true) organs.cloneActions += 1;
  if (diag.hasCodeMutation === true) organs.codeMutations += 1;
  if (diag.hasTestAction === true) organs.testActions += 1;
  if (diag.societyTree === true) organs.societyOrTree += 1;
  if (diag.planChecklist === true) organs.planChecklists += 1;
  if (diag.coalesced === true) organs.coalescedReceipts += 1;
  if (diag.providerError === true) organs.providerErrors += 1;
  if (diag.rawJsonLeak === true) organs.rawJsonLeaks += 1;
  if (diag.stuckWorking === true) organs.stuckWorking += 1;
  if (summary.reason === "no-meaningful-progress") organs.noMeaningfulProgress += 1;
  if (summary.taskOk !== true) {
    failures.push({
      id: result.id,
      category: result.category,
      family: result.family,
      reason: summary.reason ?? "unknown",
      uiOk: summary.uiOk === true,
      providerError: diag.providerError === true,
      artifact,
      artifactMtimeMs,
      answerPreview: diag.answerPreview ?? "",
    });
  }
}

const timelineEventCounts = {};
const standaloneTimelineEventCounts = {};
const timelinePreviews = [];
const standaloneTimelinePreviews = [];
const screenSnapshotPreviews = [];
let screenSnapshotErrors = 0;
let screenSnapshotRepaints = 0;
let screenSnapshotFrames = 0;
for (const file of screenFiles) {
  const parsed = parseJson(file);
  if (parsed?.parseError !== undefined || parsed?.snapshotError !== undefined) {
    screenSnapshotErrors += 1;
  }
  screenSnapshotRepaints += Number(parsed?.repaintCount ?? 0);
  screenSnapshotFrames += Array.isArray(parsed?.frames) ? parsed.frames.length : 0;
  if (screenSnapshotPreviews.length < 12) {
    screenSnapshotPreviews.push({
      file,
      repaintCount: parsed?.repaintCount ?? 0,
      lineCount: parsed?.final?.lineCount ?? 0,
      frameCount: Array.isArray(parsed?.frames) ? parsed.frames.length : 0,
      finalPreview: Array.isArray(parsed?.final?.lines)
        ? parsed.final.lines.slice(-8).join("\n").slice(0, 900)
        : "",
    });
  }
}
const mutationShellRe = /\b(?:apply_patch|sed\s+-i|perl\s+-pi|python3?\s+-\s*<<|python3?\s+-c\s+["'][\s\S]{0,200}(?:write_text|open\([^)]*,\s*["']w|Path\())\b|(?:^|[;&|]\s*)(?:cat|printf|echo)\b[\s\S]{0,200}(?:>|>>)\s*\S+/i;
const mutationToolRe = /(?:^|\n)\s*[✓›]\s*(?:Write|Edit|Write file|Edit file)\b|\b(?:file_write|edit_file)\b/i;
const testShellRe = /\b(?:pytest|tox|unittest|runtests?\.py|python3?\s+-m\s+(?:pytest|unittest)|vitest|jest|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|node\s+--test)\b/i;
for (const file of timelineFiles) {
  const parsed = parseJson(file);
  const counts = parsed?.summary?.counts ?? {};
  addCounts(timelineEventCounts, counts);
  organs.timelineToolDone += Number(counts.tool_done ?? 0);
  organs.timelineShellCommands += Number(counts.shell_command ?? 0);
  organs.timelineProviderErrors += Number(counts.provider_error ?? 0);
  organs.timelineFailovers += Number(counts.provider_failover ?? 0);
  organs.timelineProviderRetries += Number(counts.provider_retry ?? 0);
  organs.timelineProviderRecoveries += Number(counts.provider_recovery ?? 0);
  const eventTexts = Array.isArray(parsed?.events)
    ? parsed.events.map((event) => String(event?.text ?? "")).join("\n")
    : "";
  if (/\bgit\s+clone\b/i.test(eventTexts)) organs.timelineCloneActions += 1;
  if (mutationShellRe.test(eventTexts) || mutationToolRe.test(eventTexts)) organs.timelineCodeMutations += 1;
  if (testShellRe.test(eventTexts)) organs.timelineTestActions += 1;
  if (!representedTimelines.has(resolve(file))) {
    addCounts(standaloneTimelineEventCounts, counts);
    standaloneTimelinePreviews.push({
      file,
      actionCount: parsed?.summary?.actionCount ?? 0,
      finalProviderError: parsed?.summary?.finalProviderError ?? null,
      actionsPreview: parsed?.summary?.actionsPreview ?? [],
    });
  }
  timelinePreviews.push({
    file,
    actionCount: parsed?.summary?.actionCount ?? 0,
    finalProviderError: parsed?.summary?.finalProviderError ?? null,
  });
}
organs.timelineArtifacts = timelineFiles.length;

function gate(id, label, passed, evidence, status = undefined) {
  return {
    id,
    label,
    status: status ?? (passed ? "pass" : "missing"),
    evidence,
  };
}

function countFor(map, key) {
  return Number(map[key] ?? 0);
}

function objectiveCoverageGates() {
  const totalToolEvidence = organs.toolCards + organs.timelineToolDone;
  const totalShellEvidence = organs.shellCommands + organs.timelineShellCommands;
  const totalCloneEvidence = organs.cloneActions + organs.timelineCloneActions;
  const totalMutationEvidence = organs.codeMutations + organs.timelineCodeMutations;
  const totalTestEvidence = organs.testActions + organs.timelineTestActions;
  const hasCodingEditAndTestEvidence = (totalMutationEvidence > 0 && totalTestEvidence > 0) || probeEvidence.codingEditAndTest > 0;
  const latestUsableNonMock = Object.values(preflightEvidence.latestByBackend)
    .filter((result) => result?.taskOk === true && !isMockBackend(result.backend))
    .map((result) => result.backend);
  const next = nextBatch();
  const nextCount = Array.isArray(next) ? next.length : 0;
  const categories = ["research", "browser", "coding", "tool-call", "terminal", "computer-use", "render"];
  const categoryGates = categories.map((category) => {
    const allAttempts = countFor(byCategory, category);
    const currentCorpusAttempts = countFor(currentCorpusProgress.byCategory, category);
    return gate(
      `category_${category}`,
      `Attempted ${category} tasks`,
      currentCorpusAttempts > 0,
      {
        currentCorpusAttempts,
        allRunHistoryAttempts: allAttempts,
        scope: currentCorpusAttempts > 0
          ? "current-corpus"
          : allAttempts > 0
            ? "legacy-or-ad-hoc-only"
            : "none",
      },
      currentCorpusAttempts > 0 ? "pass" : allAttempts > 0 ? "partial" : "missing",
    );
  });
  return {
    requiredCategoryCoverage: categoryGates,
    gates: [
      gate("corpus_10k", "10k benchmark corpus available", (corpusSummary?.total ?? 0) >= 10000, {
        total: corpusSummary?.total ?? 0,
        sha256: corpusSummary?.sha256,
      }),
      gate("real_tui_raw_captures", "Real PTY/TUI captures exist", rawTextFiles.length > 0, {
        rawText: rawTextFiles.length,
        standaloneRawText: rawTextFiles.filter((file) => !representedRawText.has(resolve(file))).length,
      }),
      gate("screen_snapshot_artifacts", "Terminal screen snapshot artifacts exist", screenFiles.length > 0 && screenSnapshotErrors === 0, {
        screenSnapshots: screenFiles.length,
        errors: screenSnapshotErrors,
        repaintCount: screenSnapshotRepaints,
        frameCount: screenSnapshotFrames,
      }),
      gate("user_visible_timelines", "User-visible action timelines exist", timelineFiles.length > 0, {
        timelineArtifacts: timelineFiles.length,
        timelineEventCounts,
      }),
      gate("batch_of_four_repeat_loop", "Next four-task batch can be selected while skipping attempted ids", nextCount === count, {
        requested: count,
        selected: nextCount,
        ids: Array.isArray(next) ? next.map((task) => task.id) : next,
      }),
      gate("ui_result_separation", "UI success and task success are scored separately", resultAttempts.length > 0 && uiOk !== taskOk, {
        resultAttempts: resultAttempts.length,
        uiOk,
        taskOk,
        reasons,
      }),
      gate("tool_action_evidence", "Tool/action evidence captured", totalToolEvidence > 0, {
        batchToolCards: organs.toolCards,
        timelineToolDone: organs.timelineToolDone,
      }),
      gate("shell_action_evidence", "Shell command evidence captured", totalShellEvidence > 0, {
        batchShellCommands: organs.shellCommands,
        timelineShellCommands: organs.timelineShellCommands,
      }),
      gate("remote_clone_evidence", "Remote repository clone evidence captured", totalCloneEvidence > 0, {
        batchCloneActions: organs.cloneActions,
        timelineCloneActions: organs.timelineCloneActions,
      }),
      gate("coding_edit_and_test_evidence", "Coding edit and test evidence captured", hasCodingEditAndTestEvidence, {
        batchCodeMutations: organs.codeMutations,
        timelineCodeMutations: organs.timelineCodeMutations,
        batchTestActions: organs.testActions,
        timelineTestActions: organs.timelineTestActions,
        probeEditAndTest: probeEvidence.codingEditAndTest,
      }),
      gate("society_or_task_tree_evidence", "Society/task-tree evidence captured", organs.societyOrTree > 0 || organs.planChecklists > 0 || probeEvidence.societyToolExecution > 0, {
        societyOrTree: organs.societyOrTree,
        planChecklists: organs.planChecklists,
        probeSocietyToolExecution: probeEvidence.societyToolExecution,
        probeSocietyStatusToolResult: probeEvidence.societyStatusToolResult,
        probeSocietyDelegateToolResult: probeEvidence.societyDelegateToolResult,
      }),
      gate("memory_probe_evidence", "Memory organ evidence captured", rawEvidence.memoryToolEvidence > 0 || probeEvidence.memoryRememberRecall > 0, {
        toolEvidence: rawEvidence.memoryToolEvidence,
        promptMentions: rawEvidence.memoryPromptMentions,
        probeRememberRecall: probeEvidence.memoryRememberRecall,
        note: "Prompt mentions alone do not prove memory organ execution.",
      }),
      gate("tool_forging_probe_evidence", "Tool-forging surface evidence captured", rawEvidence.toolForgingToolEvidence > 0 || probeEvidence.forgeToolsVisible > 0, {
        toolEvidence: rawEvidence.toolForgingToolEvidence,
        promptMentions: rawEvidence.toolForgingPromptMentions,
        probeForgeToolsVisible: probeEvidence.forgeToolsVisible,
        probeForgeStatusToolResult: probeEvidence.forgeStatusToolResult,
        note: "Prompt mentions alone do not prove tool-forging execution; the focused probe proves opt-in forge_tool/improve_tool surface visibility, not generated-code adoption.",
      }),
      gate("tool_forge_adoption_evidence", "A forged tool was test-gated, adopted, and called through the TUI", rawEvidence.toolForgingAdoptionEvidence > 0 || probeEvidence.forgeAdoption > 0, {
        rawAdoptionReceipts: rawEvidence.toolForgingAdoptionEvidence,
        acceptedForgeAdoptionProbes: probeEvidence.forgeAdoption,
        note: "Surface visibility is insufficient; this gate requires an adoption receipt and a subsequent forged-tool invocation.",
      }),
      gate("live_society_coordination_evidence", "A non-scripted isolated provider completed society delegation and merge", countFor(liveProviderAcceptance.acceptedByMode, "live-society") > 0, {
        accepted: countFor(liveProviderAcceptance.acceptedByMode, "live-society"),
        scriptedDiagnostics: countFor(scriptedProbeDiagnostics.okByMode, "society"),
        note: "Scripted society probes verify wiring but do not establish organic decomposition or merged-answer quality.",
      }),
      gate("ongoing_task_steering_probe_evidence", "Ongoing-task steering reached the provider after a tool boundary", probeEvidence.steeringProviderSawSteer > 0, {
        okSteerProbes: countFor(probeEvidence.okByMode, "steer"),
        providerSawSteer: probeEvidence.steeringProviderSawSteer,
        deliveredReceipts: probeEvidence.steeringDelivered,
      }),
      gate("capability_self_awareness_probe_evidence", "Capability self-awareness surface was visible and rendered", probeEvidence.capabilityToolSchemaSeen > 0, {
        okCapabilityProbes: countFor(probeEvidence.okByMode, "capability"),
        toolSchemaSeen: probeEvidence.capabilityToolSchemaSeen,
        note: "Scripted local provider proves the live capability surface and TUI rendering; live frontier-model self-description quality still depends on live_provider_available.",
      }),
      gate("followup_reaction_probe_evidence", "Follow-up prompt reaction preserved chat history", probeEvidence.followupProviderSawHistory > 0, {
        okFollowupProbes: countFor(probeEvidence.okByMode, "followup"),
        providerSawHistory: probeEvidence.followupProviderSawHistory,
      }),
      gate("live_steer_acceptance", "Non-scripted isolated live-steer acceptance passed", countFor(liveProviderAcceptance.acceptedByMode, "live-steer") > 0, {
        accepted: countFor(liveProviderAcceptance.acceptedByMode, "live-steer"),
        note: "Scripted and historical failed probes cannot satisfy this gate.",
      }),
      gate("live_capability_acceptance", "Non-scripted isolated capability self-awareness acceptance passed", countFor(liveProviderAcceptance.acceptedByMode, "live-capability") > 0, {
        accepted: countFor(liveProviderAcceptance.acceptedByMode, "live-capability"),
      }),
      gate("live_reopen_acceptance", "Non-scripted isolated explicit-recall reopen acceptance passed", countFor(liveProviderAcceptance.acceptedByMode, "live-reopen") > 0, {
        accepted: countFor(liveProviderAcceptance.acceptedByMode, "live-reopen"),
        note: "The detailed interaction audit additionally requires the Recall card itself to contain the nonce.",
      }),
      gate("live_reopen_memory_disabled_control", "Non-scripted isolated memory-disabled reopen control passed", countFor(liveProviderAcceptance.acceptedByMode, "live-reopen-memory-disabled") > 0, {
        accepted: countFor(liveProviderAcceptance.acceptedByMode, "live-reopen-memory-disabled"),
      }),
      gate("live_provider_available", "Live non-mock provider preflight succeeded", latestUsableNonMock.length > 0, {
        latestUsableNonMock,
        usableNonMockBackends: preflightEvidence.usableNonMockBackends,
        latestByBackend: preflightEvidence.latestByBackend,
        batchProviderErrors: organs.providerErrors,
        timelineProviderErrors: organs.timelineProviderErrors,
        timelineFailovers: organs.timelineFailovers,
        timelineProviderRetries: organs.timelineProviderRetries,
        timelineProviderRecoveries: organs.timelineProviderRecoveries,
        note: "Historical provider errors remain task-quality evidence, but do not erase successful backend preflights.",
      }),
    ],
  };
}

function nextBatch() {
  if (!existsSync(corpusPath)) {
    return { error: `corpus not found: ${corpusPath}` };
  }
  const run = spawnSync("node", [
    resolve(here, "select-batch.mjs"),
    String(seed),
    String(count),
    corpusPath,
    "--spec",
    "--skip-attempted",
    runsDir,
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    return {
      error: run.error?.message ?? `select-batch exited ${run.status}`,
      stderr: (run.stderr || "").slice(-1000),
    };
  }
  try {
    const selected = JSON.parse(run.stdout || "[]");
    if (!Array.isArray(selected) || selected.length === 0) return selected;
    const publicSelected = publicSelectedBatch(selected);
    return publicSelected.map((task, index) => {
      const binding = parseMaterialTaskEvidenceFingerprints(selected[index]);
      if (binding.status !== "bound" || task.fingerprints?.materialTaskSha256 !== binding.materialTaskSha256) {
        throw new Error(`selected task ${String(selected[index]?.id ?? "unknown")} has an invalid public identity projection`);
      }
      return {
        ...task,
        fingerprints: {
          materialFingerprintAlgorithm: binding.materialFingerprintAlgorithm,
          materialTaskSha256: binding.materialTaskSha256,
          sourceCorpusSha256: binding.sourceCorpusSha256,
        },
      };
    });
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "failed to parse selected batch",
    };
  }
}

const corpusSummaryPath = resolve(programDir, "corpus-10k.summary.json");
const corpusSummary = existsSync(corpusSummaryPath) ? parseJson(corpusSummaryPath) : undefined;
const output = {
  runsDir,
  corpusPath,
  artifacts: {
    scanned: artifacts.length,
    parseErrors: artifacts.filter((artifact) => artifact.parsed?.parseError !== undefined).length,
  },
  diagnoseCache: {
    version: 1,
    path: diagnoseCachePath,
    hits: diagnoseCacheHits,
    misses: diagnoseCacheMisses,
    entries: Object.keys(diagnoseCacheEntries).length,
  },
  captures: {
    rawText: rawTextFiles.length,
    representedRawText: rawTextFiles.filter((file) => representedRawText.has(resolve(file))).length,
    standaloneRawText: rawTextFiles.filter((file) => !representedRawText.has(resolve(file))).length,
    rawCaptureIds: rawCaptureIds.size,
    timelineArtifacts: timelineFiles.length,
    screenSnapshots: screenFiles.length,
    screenSnapshotErrors,
    screenSnapshotRepaints,
    screenSnapshotFrames,
    screenSnapshotPreviews,
    representedTimelineArtifacts: timelineFiles.filter((file) => representedTimelines.has(resolve(file))).length,
    standaloneTimelineArtifacts: timelineFiles.filter((file) => !representedTimelines.has(resolve(file))).length,
    probeArtifacts: probeFiles.length,
    preflightArtifacts: preflightFiles.length,
    timelineEventCounts,
    standaloneTimelineEventCounts,
    standaloneTimelinePreviews: standaloneTimelinePreviews.slice(-8),
  },
  corpus: corpusSummary !== undefined ? {
    total: corpusSummary.total,
    longRunning: corpusSummary.longRunning,
    byCategory: corpusSummary.byCategory,
    sha256: sourceCorpusSha256,
    sourceCorpusSha256,
    materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  } : undefined,
  progress: {
    selectedOrAttemptedTaskIds: attemptedIds.size,
    resultAttempts: resultAttempts.length,
    uiOk,
    taskOk,
    reasons,
    byCategory,
    byFamily,
    currentCorpus: {
      corpusTaskCount: currentCorpusTasks.size,
      materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
      sourceCorpusSha256,
      resultAttempts: currentCorpusProgress.resultAttempts,
      externalOrLegacyAttempts: resultAttempts.length - currentCorpusProgress.resultAttempts,
      legacyUnboundAttempts: currentCorpusProgress.legacyUnboundAttempts,
      invalidBindingAttempts: currentCorpusProgress.invalidBindingAttempts,
      boundMismatchAttempts: currentCorpusProgress.boundMismatchAttempts,
      staleOrUnknownIdAttempts: currentCorpusProgress.staleOrUnknownIdAttempts,
      materialFingerprintMismatchAttempts: currentCorpusProgress.materialFingerprintMismatchAttempts,
      sourceCorpusMismatchAttempts: currentCorpusProgress.sourceCorpusMismatchAttempts,
      uniqueTaskIds: currentCorpusProgress.uniqueTaskIds.size,
      uiOk: currentCorpusProgress.uiOk,
      taskOk: currentCorpusProgress.taskOk,
      reasons: currentCorpusProgress.reasons,
      byCategory: currentCorpusProgress.byCategory,
      byFamily: currentCorpusProgress.byFamily,
      recentFailures: currentCorpusProgress.failures
        .slice()
        .sort((a, b) => Number(a.artifactMtimeMs ?? 0) - Number(b.artifactMtimeMs ?? 0))
        .slice(-12),
      recentBindingFailures: currentCorpusProgress.bindingFailures
        .slice()
        .sort((a, b) => Number(a.artifactMtimeMs ?? 0) - Number(b.artifactMtimeMs ?? 0))
        .slice(-12),
      caveat: "Current-corpus evidence requires an exact source-corpus digest and matching task id plus material-execution-v2 fingerprint; older hash-only or id-only artifacts remain legacy/unbound.",
    },
    organs,
    rawEvidence,
    preflightEvidence,
    probeEvidence: {
      ...probeEvidence,
      files: probeEvidence.files.slice(-12),
    },
    scriptedProbeDiagnostics: {
      ...scriptedProbeDiagnostics,
      files: scriptedProbeDiagnostics.files.slice(-12),
    },
    liveProviderAcceptance: {
      ...liveProviderAcceptance,
      files: liveProviderAcceptance.files.slice(-12),
    },
    failedProbeCoverage: {
      ...failedProbeCoverage,
      files: failedProbeCoverage.files.slice(-12),
    },
  },
  recentFailures: failures.slice().sort((a, b) => Number(a.artifactMtimeMs ?? 0) - Number(b.artifactMtimeMs ?? 0)).slice(-12),
  nextBatch: nextBatch(),
};
output.coverage = objectiveCoverageGates();
persistDiagnoseCache();

if (jsonOnly) {
  console.log(JSON.stringify(output, null, 2));
} else {
  console.log(`runs: ${runsDir}`);
  console.log(`artifacts: ${output.artifacts.scanned} scanned, ${output.artifacts.parseErrors} parse errors`);
  console.log(`captures: rawText=${output.captures.rawText}, standaloneRawText=${output.captures.standaloneRawText}, screens=${output.captures.screenSnapshots}, timelines=${output.captures.timelineArtifacts}, standaloneTimelines=${output.captures.standaloneTimelineArtifacts}`);
  if (output.corpus !== undefined) {
    console.log(`corpus: ${output.corpus.total} tasks (${output.corpus.longRunning} long-running), sha256=${output.corpus.sha256}`);
  }
  console.log(`progress: ${output.progress.selectedOrAttemptedTaskIds} unique selected/attempted ids, ${output.progress.resultAttempts} result attempts`);
  console.log(`ui/task: uiOk=${uiOk}/${resultAttempts.length}, taskOk=${taskOk}/${resultAttempts.length}`);
  console.log(`reasons: ${JSON.stringify(reasons)}`);
  console.log(`categories: ${JSON.stringify(byCategory)}`);
  console.log(`organs: ${JSON.stringify(organs)}`);
  console.log(`preflights: ${JSON.stringify(output.progress.preflightEvidence)}`);
  console.log(`probes: ${JSON.stringify(output.progress.probeEvidence)}`);
  console.log(`scripted diagnostics: ${JSON.stringify(output.progress.scriptedProbeDiagnostics)}`);
  console.log(`live provider acceptance: ${JSON.stringify(output.progress.liveProviderAcceptance)}`);
  const missingGates = [
    ...output.coverage.requiredCategoryCoverage,
    ...output.coverage.gates,
  ].filter((item) => item.status !== "pass").map((item) => item.id);
  console.log(`coverage: missing=${JSON.stringify(missingGates)}`);
  const next = Array.isArray(output.nextBatch) ? output.nextBatch.map((task) => task.id) : output.nextBatch;
  console.log(`nextBatch(seed=${seed}, count=${count}): ${JSON.stringify(next)}`);
}
