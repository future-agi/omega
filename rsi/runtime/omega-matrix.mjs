#!/usr/bin/env node
// ============================================================================
// omega-matrix.mjs
//
// Single control point for the Omega RSI society.
//
// The matrix does not solve benchmark tasks directly. It sets the standing goal, writes live governance that
// omega-org already reads, starts/stops the fleet, audits traces/memory/counters, and records source-change
// proposals. Source-code changes are promoted only through the architect gate below, then the whole society is
// restarted as one matrix version.
// ============================================================================
import "../components/policy-governance-secrets.mjs"; // FIRST (C3b): the operator's key passphrase leaves this process's environment before any other module runs
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  candidateCommitTouchedPaths,
  createMatrixManifest,
  ensureRsiGitStore,
  matrixRuntimeSummary,
  promoteSourceCandidate,
  runSourceFitnessCanary,
  sourceFitnessCanaryBenchmarks,
  sourceProposalGovernanceRefusal,
  proposeSourcePatch,
  readActiveMatrix,
  currentSourceLiveCommit,
  seedAgentPopulation,
  restageMatrixPopulation,
  recombineMatrices,
  runEvolutionCycle,
  runEvolutionLoop,
} from "./rsi-git-matrix.mjs";
import { createSocietyMutationRuntime } from "./matrix-society-mutations.mjs";
import { honestFitness, honestScoreboard, ledgerOutcomeStatus } from "../components/honest-scoreboard.mjs";
import { recombineLineages } from "../components/matrix-evolution.mjs";
import { aggregateFitnessJsonl } from "../components/fitness-attribution.mjs";
import { repriorizeGoals, DYNAMIC_PRIORITY_PROTOCOL } from "../components/dynamic-priority.mjs";
import { championCandidateVerdict } from "../components/champion-candidate.mjs";
import { ladderDecision } from "../components/promotion-ladder.mjs";
import { selectionFromLedger } from "../components/population-selection.mjs";
import { buildMatrixFeedbackGoal, renderMatrixFeedbackGovernance } from "../components/matrix-feedback-loop.mjs";
import { planMatrixAutopilotCycle } from "../components/matrix-autopilot.mjs";
import { closeMatrixGoals, compactMatrixGoals, resumeMatrixGoalForAnswer, summarizeMatrixGoals } from "../components/matrix-goal-state.mjs";
import { buildFleetTeams } from "../components/fleet-topology.mjs";
import { withSyncFileLock } from "../components/sync-file-lock.mjs";
import { hardenRsiEntryPoint } from "./harden-process.mjs";
import { excludeViolatingGenomes, flagViolatingLineages, genomePolicyViolations, governanceLedgerFile, withoutOperatorSecrets } from "../components/policy-governance.mjs";

const RUNS = dirname(fileURLToPath(import.meta.url));
const LIVE_REPO = process.env.OMEGA_LIVE_REPO || resolve(RUNS, "../..");
const CORE = process.env.OMEGA_CORE_ROOT || dirname(LIVE_REPO);
const CTX = process.env.OMEGA_CTX || resolve(CORE, "omega_ctx");
const BRAIN = process.env.OMEGA_BRAIN_DIR || resolve(RUNS, "omega-brain");
const FLEET = resolve(RUNS, "omega-fleet.mjs");
const ORG = resolve(RUNS, "omega-org.mjs");
const MUTATION_PARENT_RUNNER = process.env.OMEGA_MUTATION_PARENT_RUNNER || ORG;
const SCALE = resolve(BRAIN, "scale.json");
const GOALS = resolve(BRAIN, "goals.json");
const GOALS_LOCK = resolve(BRAIN, ".goals.lock");
const GOV = process.env.OMEGA_GOVERNANCE_FILE || resolve(RUNS, "governance-feedback.md");
const LEDGER = resolve(RUNS, "omega-org.ledger.jsonl");
const CONSCIOUSNESS = resolve(BRAIN, "consciousness.json");
const VERIFIED_TREE = resolve(BRAIN, "verified-tree.json");
const ROOMS = resolve(BRAIN, "rooms");
const PIDS = resolve(CTX, "omega-fleet.pids.json");
const RUN_START = resolve(CTX, "omega-fleet.run-start.json");
const MATRIX_STATE = resolve(BRAIN, "matrix-state.json");
const MATRIX_EVENTS = resolve(BRAIN, "matrix-events.jsonl");
const MATRIX_PROPOSALS = resolve(BRAIN, "matrix-source-proposals.jsonl");
const MATRIX_FEEDBACK = resolve(BRAIN, "matrix-feedback.jsonl");
const LLM_CALLS = resolve(CTX, "llm-calls.jsonl");
const MATRIX_V2_MISSION = resolve(BRAIN, "matrix-v2-mission.json");
const MATRIX_ESCALATIONS = resolve(BRAIN, "matrix-escalations.jsonl");
const SOCIETY_MUTATION_QUEUE = process.env.OMEGA_SOCIETY_MUTATION_QUEUE || resolve(BRAIN, "society-mutation-queue.jsonl");
const SOCIETY_MUTATION_ACTUATIONS = process.env.OMEGA_SOCIETY_MUTATION_ACTUATIONS || resolve(BRAIN, "society-mutation-actuations.jsonl");
const SOURCE_LINEAGE_LEDGER = process.env.OMEGA_SOURCE_LINEAGE_LEDGER || resolve(BRAIN, "source-lineage.jsonl");

function matrixFeedbackEvidenceFiles() {
  return {
    feedback: MATRIX_FEEDBACK,
    events: MATRIX_EVENTS,
    goals: GOALS,
    orgAudit: resolve(RUNS, "omega-org.audit.jsonl"),
    llmCalls: LLM_CALLS,
    sourceLedger: SOURCE_LINEAGE_LEDGER,
  };
}

const TASK_TOTALS = { gaia: 165, arc: 120, finance: 27, swe: 731, tb2: 89 };
const TARGET_RATES = { gaia: 0.95, arc: 0.90, finance: 0.70, swe: 0.75, tb2: 0.95 };
const FITNESS_WEIGHTS = { gaia: 1.15, arc: 1.25, finance: 0.75, swe: 1.25, tb2: 1.10 };
const STATUS_RANK = { unknown: 0, skip: 1, fail: 2, pass: 3 };
const HEAVY_RUNTIME_WALL_MS = 6 * 60 * 60 * 1000;

const DEFAULT_SCALE = {
  perBenchmark: { gaia: 3, arc: 4, finance: 2, swe: 1, tb2: 2 },
  depth: 2,
  maxDepth: 4,
  effort: "high",
  maxTurns: 1000,
  gemCeil: 120,
  perSubtaskMs: 120000,
  budgetMs: 300000,
  popGenerations: 2,
  selfHeal: true,
};

const DEFAULT_MATRIX_GOAL =
  "Reach benchmark targets honestly: GAIA >=95% of 165, ARC-AGI-2 >=90% of 120, SWE-Pro/SWE-bench >=75% of 731, Finance-Agent-v2 >=70% of 27, and Terminal-Bench 2 >=95% of 89. Every pass must be oracle/execution proven. Use memory, rooms, task decomposition, curiosity/pressure, forged tools, and git lineage. Do not inflate counters. If society source code must change, propose it through the matrix architect gate, then restart the whole society version.";

function nowIso() {
  return new Date().toISOString();
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, file);
}

function appendJsonl(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(value) + "\n");
}

function readJsonl(file, maxRows = Infinity) {
  const rows = [];
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
        if (rows.length > maxRows) rows.shift();
      } catch {}
    }
  } catch {}
  return rows;
}

function rowsSince(rows, sinceMs) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (!sinceMs) return list;
  return list.filter((row) => {
    const ts = Date.parse(row && (row.ts || row.timestamp || row.time || 0));
    return Number.isFinite(ts) && ts >= sinceMs;
  });
}

function readTail(file, maxBytes = 65536) {
  try {
    const st = statSync(file);
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buf, 0, len, st.size - len);
    } finally {
      closeSync(fd);
    }
    return buf.toString("utf8");
  } catch {
    return "";
  }
}

function flag(name) {
  return process.argv.includes(name);
}

const MULTI_WORD_OPTIONS = new Set([
  "--goal",
  "--issue",
  "--feedback",
  "--action",
  "--ask",
  "--answer",
  "--reason",
  "--prompt",
  "--proposal",
  "--rationale",
  "--expected-delta",
  "--verification-plan",
  "--rollback-plan",
  "--diff",
]);

const VALUE_OPTIONS = new Set([
  ...MULTI_WORD_OPTIONS,
  "--gem-ceil",
  "--per-subtask-ms",
  "--budget-ms",
  "--heavy-wall-ms",
  "--heavy-budget-ms",
  "--pop-generations",
  "--max-parallel",
  "--parallel",
  "--global-workers",
  "--task-workers",
  "--global-society-workers",
  "--benchmarks",
  "--priority",
  "--severity",
  "--area",
  "--id",
  "--ids",
  "--status",
  "--files",
  "--min-delta",
  "--source-repo",
  "--roles",
  "--fitness-file",
  "--fitness-ledger",
  "--parent-a",
  "--parent-b",
  "--max-cycles",
  "--patch-file",
  "--risk-class",
  "--proposer",
  "--proposal-id",
  "--society-mutation-id",
  "--mutation-id",
  "--before-fitness",
  "--after-fitness",
  "--canary-timeout-ms",
  "--max-rows",
  "--max-feedback",
  "--max-matrix-governance-feedback",
  "--max-source-promotions",
  "--promotion-bake-ms",
  "--interval-ms",
  "--limit",
  "--eval-tasks",
  "--source-proposal-id",
  "--parent-score",
  "--child-score",
  "--timeout-ms",
  "--eval-root",
]);

function optionWordCount(name) {
  if (!VALUE_OPTIONS.has(name)) return 0;
  const i = process.argv.indexOf(name);
  if (i < 0) return 0;
  if (!process.argv[i + 1] || process.argv[i + 1].startsWith("--")) return 0;
  if (!MULTI_WORD_OPTIONS.has(name)) return 1;
  let count = 0;
  for (let j = i + 1; j < process.argv.length && !process.argv[j].startsWith("--"); j++) count++;
  return count;
}

function optionValue(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return "";
  if (!process.argv[i + 1] || process.argv[i + 1].startsWith("--")) return "";
  if (!MULTI_WORD_OPTIONS.has(name)) return String(process.argv[i + 1] || "").trim();
  const parts = [];
  for (let j = i + 1; j < process.argv.length && !process.argv[j].startsWith("--"); j++) {
    parts.push(process.argv[j]);
  }
  return parts.join(" ").trim();
}

function numericOption(name) {
  const raw = optionValue(name);
  if (!raw) return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function trailingText(afterIndex = 3) {
  const out = [];
  for (let i = afterIndex; i < process.argv.length; i++) {
    if (process.argv[i].startsWith("--")) {
      i += optionWordCount(process.argv[i]);
      continue;
    }
    out.push(process.argv[i]);
  }
  return out.join(" ").trim();
}

function loadScale() {
  const raw = loadJson(SCALE, {});
  const exactPerBenchmark = raw.matrixVersion === "v2" || raw.perBenchmarkExact === true;
  return {
    ...DEFAULT_SCALE,
    ...raw,
    perBenchmark: exactPerBenchmark
      ? { ...(raw.perBenchmark || {}) }
      : { ...DEFAULT_SCALE.perBenchmark, ...(raw.perBenchmark || {}) },
  };
}

function targetPassCount(benchmark) {
  const n = TASK_TOTALS[benchmark];
  const r = TARGET_RATES[benchmark];
  return n && r ? Math.ceil(n * r) : null;
}

function alive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

function teamList(scale = loadScale()) {
  return buildFleetTeams(scale, { env: process.env }).map((team) => ({
    ...team,
    benchTeams: Math.max(1, Number(team.benchTeams) || Number(team.processCount) || 1),
    benchTeamId: Math.max(0, Number(team.benchTeamId) || Number(team.processIndex) || 0),
  }));
}

function teamLogPath(team) {
  return resolve(CTX, "omega-team-" + team.bench + "-" + team.benchTeamId + ".log");
}

function currentTeamTail(team, startMs = runStartMs()) {
  const tail = readTail(teamLogPath(team), 262144)
    .trim()
    .split(/\n/)
    .filter(Boolean)
    .map((x) => x.replace(/\x1b\[[0-9;]*m/g, ""));
  if (!startMs) return tail;
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    if (!line.startsWith("[")) continue;
    const m = line.match(/^\[[^\]]+\]\s+(\S+)/);
    if (m && Date.parse(m[1]) === startMs) return tail.slice(i);
  }
  return tail;
}

function teamCompleted(team, startMs = runStartMs()) {
  return currentTeamTail(team, startMs).some((x) => /===== STOPPED =====/.test(x));
}

function fleetHealth() {
  const scale = loadScale();
  const pids = loadJson(PIDS, []);
  const teams = teamList(scale);
  const byBenchmark = {};
  const startMs = runStartMs();
  let completed = 0;
  for (let i = 0; i < teams.length; i++) {
    const t = teams[i];
    const b = (byBenchmark[t.bench] ||= { teams: 0, alive: 0, completed: 0 });
    b.teams += 1;
    if (alive(pids[i])) b.alive += 1;
    if (teamCompleted(t, startMs)) {
      b.completed += 1;
      completed += 1;
    }
  }
  return {
    teams: teams.length,
    alive: pids.filter(alive).length,
    completed,
    byBenchmark,
    scale,
  };
}

function runStartMs() {
  const marker = loadJson(RUN_START, {});
  const parsed = marker && marker.startedAt ? Date.parse(marker.startedAt) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function emptyBenchmarkStats(benchmark) {
  const taskTotal = TASK_TOTALS[benchmark] || null;
  const targetRate = TARGET_RATES[benchmark] || null;
  const targetPass = targetPassCount(benchmark);
  return {
    uniqueTasks: 0,
    rawRows: 0,
    pass: 0,
    fail: 0,
    skip: 0,
    unknown: 0,
    taskTotal,
    targetRate,
    targetPass,
    remainingToTarget: targetPass,
    passCoverage: taskTotal ? 0 : null,
    targetCoverage: targetPass ? 0 : null,
  };
}

function summarizeLedger({ sinceMs = null, freshOnly = true } = {}) {
  const byBenchmark = {};
  for (const b of Object.keys(TASK_TOTALS)) byBenchmark[b] = emptyBenchmarkStats(b);

  const taskStatus = new Map();
  let rawRows = 0;
  let malformedRows = 0;
  const text = existsSync(LEDGER) ? readFileSync(LEDGER, "utf8") : "";
  for (const line of text.split(/\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      malformedRows++;
      continue;
    }
    if (freshOnly && (row.fresh === false || row.memorySeeded === true || row.recalled === true)) continue;
    const ts = row.ts || row.timestamp;
    if (sinceMs && (!ts || Date.parse(ts) < sinceMs)) continue;
    const benchmark = String(row.benchmark || "").toLowerCase();
    const task = String(row.task || row.id || "").trim();
    if (!benchmark || !task) continue;
    rawRows++;
    const bench = (byBenchmark[benchmark] ||= emptyBenchmarkStats(benchmark));
    bench.rawRows++;
    const status = ledgerOutcomeStatus(row);
    const key = benchmark + ":" + task;
    const prev = taskStatus.get(key);
    if (!prev || STATUS_RANK[status] > STATUS_RANK[prev.status]) {
      taskStatus.set(key, { benchmark, task, status, ts });
    }
  }

  const totals = {
    uniqueTasks: 0,
    rawRows,
    pass: 0,
    fail: 0,
    skip: 0,
    unknown: 0,
    taskTotal: Object.values(TASK_TOTALS).reduce((a, b) => a + b, 0),
    targetPass: Object.keys(TASK_TOTALS).reduce((a, b) => a + targetPassCount(b), 0),
    malformedRows,
  };

  for (const item of taskStatus.values()) {
    const bench = (byBenchmark[item.benchmark] ||= emptyBenchmarkStats(item.benchmark));
    bench.uniqueTasks++;
    bench[item.status] = (bench[item.status] || 0) + 1;
    totals.uniqueTasks++;
    totals[item.status] = (totals[item.status] || 0) + 1;
  }

  for (const [benchmark, bench] of Object.entries(byBenchmark)) {
    bench.remainingToTarget = bench.targetPass == null ? null : Math.max(0, bench.targetPass - bench.pass);
    bench.passCoverage = bench.taskTotal ? bench.pass / bench.taskTotal : null;
    bench.targetCoverage = bench.targetPass ? bench.pass / bench.targetPass : null;
    bench.coveredAccuracy = bench.pass + bench.fail ? bench.pass / (bench.pass + bench.fail) : null;
    bench.cracked = bench.targetPass != null && bench.pass >= bench.targetPass;
    byBenchmark[benchmark] = bench;
  }

  totals.remainingToTarget = Math.max(0, totals.targetPass - totals.pass);
  totals.passCoverage = totals.taskTotal ? totals.pass / totals.taskTotal : null;
  totals.targetCoverage = totals.targetPass ? totals.pass / totals.targetPass : null;
  totals.coveredAccuracy = totals.pass + totals.fail ? totals.pass / (totals.pass + totals.fail) : null;
  totals.crackedBenchmarks = Object.values(byBenchmark).filter((b) => b.cracked).length;

  return { totals, byBenchmark };
}

function memoryHealth() {
  const tree = loadJson(VERIFIED_TREE, {});
  const verified = Array.isArray(tree.verified) ? tree.verified : [];
  let artifactless = 0;
  let withAnswer = 0;
  let withPatch = 0;
  let withCode = 0;
  for (const rec of verified) {
    const code = typeof rec.code === "string" ? rec.code : "";
    const patch = typeof rec.patch === "string" ? rec.patch : "";
    const answer = typeof rec.answer === "string" ? rec.answer : "";
    const output = typeof rec.output === "string" ? rec.output : "";
    if (code.trim()) withCode++;
    if (patch.trim()) withPatch++;
    if (answer.trim()) withAnswer++;
    if (!code.trim() && !patch.trim() && !answer.trim() && !output.trim()) artifactless++;
  }
  return {
    verifiedWins: verified.length,
    artifactlessWins: artifactless,
    withCode,
    withPatch,
    withAnswer,
    artifactlessRate: verified.length ? artifactless / verified.length : 0,
  };
}

function roomHealth() {
  try {
    const files = readdirSync(ROOMS)
      .filter((f) => f.endsWith(".jsonl") || f.endsWith(".md") || f.endsWith(".txt"))
      .map((f) => {
        const full = resolve(ROOMS, f);
        let st = null;
        try {
          st = statSync(full);
        } catch {}
        return { file: f, size: st ? st.size : 0, mtimeMs: st ? st.mtimeMs : 0 };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { rooms: files.length, recent: files.slice(0, 5) };
  } catch {
    return { rooms: 0, recent: [] };
  }
}

function parseElapsedSeconds(s) {
  const parts = String(s || "").trim().split("-").reverse();
  let daySec = 0;
  let time = parts[0] || "";
  if (parts.length > 1) daySec = (Number(parts[1]) || 0) * 86400;
  const bits = time.split(":").map((x) => Number(x) || 0);
  if (bits.length === 3) return daySec + bits[0] * 3600 + bits[1] * 60 + bits[2];
  if (bits.length === 2) return daySec + bits[0] * 60 + bits[1];
  return daySec + (bits[0] || 0);
}

function inflightHealth() {
  try {
    const out = execFileSync("ps", ["-axo", "pid,etime,command"], { encoding: "utf8", maxBuffer: 1024 * 1024 });
    const tb2Tests = [];
    const tb2Commands = [];
    for (const line of out.split(/\n/)) {
      if (!/docker exec .*omega-tb2-work-/.test(line)) continue;
      const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
      if (!m) continue;
      const rec = { pid: Number(m[1]), etime: m[2], seconds: parseElapsedSeconds(m[2]), command: m[3].slice(0, 220) };
      if (/\/tests\/test\.sh/.test(line)) tb2Tests.push(rec);
      else tb2Commands.push(rec);
    }
    tb2Tests.sort((a, b) => b.seconds - a.seconds);
    tb2Commands.sort((a, b) => b.seconds - a.seconds);
    return { tb2OfficialTests: tb2Tests.slice(0, 8), tb2OtherCommands: tb2Commands.slice(0, 8) };
  } catch {
    return { tb2OfficialTests: [], tb2OtherCommands: [] };
  }
}

function computeFitness(progress, mem = memoryHealth()) {
  let score = 0;
  let weightTotal = 0;
  const parts = {};
  for (const [benchmark, weight] of Object.entries(FITNESS_WEIGHTS)) {
    const bench = progress.byBenchmark[benchmark] || emptyBenchmarkStats(benchmark);
    const target = bench.targetPass || 1;
    const ratio = Math.max(0, Math.min(1, bench.pass / target));
    parts[benchmark] = ratio;
    score += weight * ratio;
    weightTotal += weight;
  }
  const normalized = weightTotal ? score / weightTotal : 0;
  const artifactPenalty = Math.min(0.15, mem.artifactlessRate * 0.15);
  const failDenom = progress.totals.pass + progress.totals.fail + progress.totals.skip;
  const failurePenalty = failDenom ? Math.min(0.25, (progress.totals.fail / failDenom) * 0.25) : 0;
  return {
    score: Number((normalized - artifactPenalty - failurePenalty).toFixed(6)),
    parts,
    penalties: {
      artifactlessMemory: Number(artifactPenalty.toFixed(6)),
      failedAttempts: Number(failurePenalty.toFixed(6)),
    },
  };
}

function compactGovernanceText(goal, kind = "START") {
  return [
    "## [MATRIX " + kind + " " + nowIso() + "]",
    "Standing goal: " + String(goal).replace(/\s+/g, " ").trim().slice(0, 900),
    "Operational law: solve benchmark tasks with propose_solution only after real computation/proof; counters count unique oracle-proven tasks, not retries.",
    "Organs required: recover verified memory, failed memory, rooms, shared consciousness, forge, task decomposition, curiosity/pressure, self-heal, and git lineage before/after solving.",
    "Source law: tools may evolve through the forge, but society source code changes must be proposed to matrix architect with expected metric delta, verification plan, and touched files. Promote only after positive fitness delta, syntax/smoke pass, no regression, and then restart the whole fleet as one society version.",
  ].join("\n");
}

function appendGovernance(text) {
  mkdirSync(dirname(GOV), { recursive: true });
  appendFileSync(GOV, "\n\n" + text.trim() + "\n");
}

function withGoalsLock(fn) {
  return withSyncFileLock(GOALS_LOCK, fn, {
    timeoutMs: Math.max(1000, Number(process.env.OMEGA_GOALS_LOCK_TIMEOUT_MS || 120000)),
    staleMs: Math.max(60000, Number(process.env.OMEGA_GOALS_LOCK_STALE_MS || 600000)),
  });
}

function persistGoalsState(state, { maxOpen = null, maxTerminal = null } = {}) {
  const compacted = compactMatrixGoals(state, {
    maxOpen: Math.max(1, Number(maxOpen ?? process.env.OMEGA_GOALS_MAX_OPEN ?? 128)),
    maxTerminal: Math.max(1, Number(maxTerminal ?? process.env.OMEGA_GOALS_MAX_TERMINAL ?? 512)),
  });
  writeJsonAtomic(GOALS, compacted.state);
  return compacted;
}

function cmdCompactGoals() {
  const maxOpen = Math.max(1, Number(optionValue("--max-open") || process.env.OMEGA_GOALS_MAX_OPEN || 128));
  const maxTerminal = Math.max(1, Number(optionValue("--max-terminal") || process.env.OMEGA_GOALS_MAX_TERMINAL || 512));
  const compacted = withGoalsLock(() => persistGoalsState(loadJson(GOALS, { goals: [] }), { maxOpen, maxTerminal }));
  appendJsonl(MATRIX_EVENTS, {
    ts: nowIso(),
    kind: "matrix-goals-compacted",
    maxOpen,
    maxTerminal,
    openBefore: compacted.openBefore,
    openAfter: compacted.openAfter,
    superseded: compacted.superseded,
    droppedTerminal: compacted.state && compacted.state.goalStore && compacted.state.goalStore.droppedTerminal,
  });
  console.log(JSON.stringify({ ok: true, maxOpen, maxTerminal, openBefore: compacted.openBefore, openAfter: compacted.openAfter, terminalAfter: compacted.terminalAfter, superseded: compacted.superseded }, null, 2));
}

function setActiveGoal(text) {
  mkdirSync(BRAIN, { recursive: true });
  return withGoalsLock(() => {
    const state = loadJson(GOALS, { goals: [] });
    const now = nowIso();
    const goal = {
      id: "matrix-benchmark-targets",
      kind: "benchmark",
      benchmark: "all",
      status: "active",
      priority: 100000,
      text,
      targets: {
        taskTotals: TASK_TOTALS,
        targetRates: TARGET_RATES,
        targetPassCounts: Object.fromEntries(Object.keys(TASK_TOTALS).map((b) => [b, targetPassCount(b)])),
      },
      createdAt: now,
      updatedAt: now,
      owner: "matrix",
    };
    const goals = Array.isArray(state.goals) ? state.goals.filter((g) => g && g.id !== goal.id) : [];
    persistGoalsState({ ...state, goals: [goal, ...goals] });
    return goal;
  });
}

function knownBenchmarks() {
  return Object.keys(TASK_TOTALS);
}

function parseBenchmarkSelection(raw, goalText = "") {
  const text = String((raw || "") + " " + (goalText || "")).toLowerCase();
  if (/\b(all|benchmarks|benchmark suite|target scores?)\b/.test(text)) return knownBenchmarks();
  const selected = new Set();
  const aliases = {
    gaia: ["gaia"],
    arc: ["arc", "arc-agi", "arc agi"],
    finance: ["finance", "finance-agent"],
    swe: ["swe", "swe-bench", "swebench"],
    tb2: ["tb2", "terminal-bench", "terminal bench"],
  };
  for (const [bench, names] of Object.entries(aliases)) {
    if (names.some((name) => text.includes(name))) selected.add(bench);
  }
  return [...selected].filter((b) => TASK_TOTALS[b]);
}

function matrixV2Complexity(goalText) {
  const text = String(goalText || "").toLowerCase();
  let score = 1;
  if (text.length > 500) score++;
  if (/\b(implement|build|fix|debug|repair|integrate|rewrite|autonomous|rsi|society|matrix)\b/.test(text)) score++;
  if (/\b(research|papers|oracle|benchmark|multi[- ]?agent|memory|lineage|forge|tool)\b/.test(text)) score++;
  if (/\b(all|multiple|parallel|sub[- ]?team|teams|decompose|complex)\b/.test(text)) score++;
  return Math.max(1, Math.min(6, score));
}

function allocateBenchmarkTeams(benchmarks, slots) {
  const per = {};
  if (!benchmarks.length || slots <= 0) return per;
  const progress = summarizeLedger({ freshOnly: true });
  const weights = Object.fromEntries(benchmarks.map((b) => {
    const stats = progress.byBenchmark[b] || emptyBenchmarkStats(b);
    const gap = Math.max(1, Number(stats.remainingToTarget || stats.targetPass || TASK_TOTALS[b] || 1));
    return [b, gap * (FITNESS_WEIGHTS[b] || 1)];
  }));
  const ordered = [...benchmarks].sort((a, b) => (weights[b] || 0) - (weights[a] || 0));
  for (const b of ordered) {
    if (slots <= 0) break;
    per[b] = 1;
    slots--;
  }
  while (slots > 0) {
    let best = ordered[0];
    let bestScore = -Infinity;
    for (const b of ordered) {
      const score = (weights[b] || 1) / Math.pow((per[b] || 0) + 1, 1.25);
      if (score > bestScore) {
        best = b;
        bestScore = score;
      }
    }
    per[best] = (per[best] || 0) + 1;
    slots--;
  }
  return per;
}

function buildMatrixV2Plan({ goalText, maxParallel, benchmarks }) {
  const cap = Math.max(1, Math.min(256, Number(maxParallel) || 4));
  const selectedBenchmarks = [...new Set((benchmarks || []).filter((b) => TASK_TOTALS[b]))];
  const complexity = matrixV2Complexity(goalText);
  const allowSmallHeavyWalls = flag("--allow-small-heavy-walls") || flag("--allow-small-heavy") || process.env.OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS === "1";
  const heavyMinMs = allowSmallHeavyWalls ? 60000 : HEAVY_RUNTIME_WALL_MS;
  const hasGeneralMission = selectedBenchmarks.length === 0 || !flag("--benchmarks-only");
  let missionTeams = hasGeneralMission ? Math.min(complexity, cap) : 0;
  if (selectedBenchmarks.length && hasGeneralMission) {
    missionTeams = cap > selectedBenchmarks.length ? 1 : 0;
  }
  const benchmarkSlots = Math.max(0, cap - missionTeams);
  const perBenchmark = {
    ...(missionTeams ? { matrix: missionTeams } : {}),
    ...allocateBenchmarkTeams(selectedBenchmarks, benchmarkSlots),
  };
  if (!Object.keys(perBenchmark).length) perBenchmark.matrix = 1;
  const plannedLogicalSlots = Object.values(perBenchmark).reduce((a, b) => a + (Number(b) || 0), 0);
  const taskSlots = Object.entries(perBenchmark).reduce((sum, [bench, slots]) => {
    return bench === "matrix" ? sum : sum + Math.max(0, Math.floor(Number(slots) || 0));
  }, 0);
  const matrixProcesses = Number(perBenchmark.matrix || 0) > 0 ? 1 : 0;
  const workerRaw =
    optionValue("--global-workers") ||
    optionValue("--task-workers") ||
    optionValue("--global-society-workers") ||
    process.env.OMEGA_FLEET_GLOBAL_WORKERS ||
    "";
  const workerRequested = Math.floor(Number(workerRaw));
  const maxTaskWorkers = Math.max(1, cap - matrixProcesses);
  const taskWorkerProcesses = taskSlots > 0
    ? Math.max(1, Math.min(maxTaskWorkers, Number.isFinite(workerRequested) && workerRequested > 0 ? workerRequested : taskSlots))
    : 0;
  const plannedProcesses = matrixProcesses + taskWorkerProcesses;
  const depth = Math.max(2, Math.min(5, 1 + Math.ceil(complexity / 2)));
  const maxDepth = Math.max(depth + 1, Math.min(7, depth + 2));
  return {
    protocol: "omega-matrix-v2-plan/v0",
    createdAt: nowIso(),
    goal: goalText,
    maxParallelProcesses: cap,
    plannedProcesses,
    plannedLogicalSlots,
    taskWorkerProcesses,
    complexity,
    selectedBenchmarks,
    perBenchmark,
    scale: {
      matrixVersion: "v2",
      processTopology: taskWorkerProcesses > 1 ? "federated-global-society" : "global-society",
      globalSocietyProcess: true,
      singleGlobalSocietyProcess: taskWorkerProcesses <= 1,
      federatedGlobalSociety: taskWorkerProcesses > 1,
      singleSocietyProcess: true,
      perBenchmarkExact: true,
      perBenchmark,
      ...(taskWorkerProcesses ? { globalWorkers: taskWorkerProcesses } : {}),
      depth,
      maxDepth,
      effort: "high",
      maxTurns: 1000,
      gemCeil: Math.max(80, Number(optionValue("--gem-ceil") || 120)),
      perSubtaskMs: Math.max(60000, Number(optionValue("--per-subtask-ms") || 120000)),
      budgetMs: Math.max(120000, Number(optionValue("--budget-ms") || 300000)),
      heavyWallMs: Math.max(heavyMinMs, Number(optionValue("--heavy-wall-ms") || HEAVY_RUNTIME_WALL_MS)),
      heavyBudgetMs: Math.max(heavyMinMs, Number(optionValue("--heavy-budget-ms") || HEAVY_RUNTIME_WALL_MS)),
      popGenerations: Math.max(2, Number(optionValue("--pop-generations") || 2)),
      selfHeal: true,
      // no selfRewrite: --self-rewrite sets OMEGA_ORG_SELF_REWRITE=1 in the launched fleet's environment
      persistFleet: true,
      matrixV2: true,
      allowSmallHeavyWalls,
      goalRouting: {
        mode: "mission-first",
        missionTeamKey: "matrix",
        benchmarksAreGoals: true,
        escalationFile: MATRIX_ESCALATIONS,
      },
    },
  };
}

function writeMatrixV2Goals(plan) {
  return withGoalsLock(() => {
    const state = loadJson(GOALS, { goals: [] });
    const now = nowIso();
    const mission = {
    id: "matrix-v2-mission",
    kind: "mission",
    benchmark: "matrix",
    status: "active",
    priority: 200000,
    text: plan.goal,
    maxParallelProcesses: plan.maxParallelProcesses,
    teamPlan: plan.perBenchmark,
    selectedBenchmarks: plan.selectedBenchmarks,
    createdAt: now,
    updatedAt: now,
    owner: "matrix-v2",
  };
    const benchmarkGoals = plan.selectedBenchmarks.map((benchmark, i) => ({
    id: "matrix-v2-benchmark-" + benchmark,
    kind: "benchmark",
    benchmark,
    status: "active",
    priority: 190000 - i,
    text: "Benchmark goal under Matrix v2 mission: " + benchmark + " target " + Math.round((TARGET_RATES[benchmark] || 0) * 100) + "%.",
    parentId: mission.id,
    targetPass: targetPassCount(benchmark),
    createdAt: now,
    updatedAt: now,
    owner: "matrix-v2",
  }));
    const existing = Array.isArray(state.goals)
      ? state.goals.filter((g) => g && !String(g.id || "").startsWith("matrix-v2-") && g.id !== "matrix-benchmark-targets")
      : [];
    persistGoalsState({ ...state, goals: [mission, ...benchmarkGoals, ...existing] });
    return { mission, benchmarkGoals };
  });
}

function matrixV2Governance(plan, kind = "START") {
  return [
    "## [MATRIX V2 " + kind + " " + nowIso() + "]",
    "Standing mission: " + String(plan.goal).replace(/\s+/g, " ").trim().slice(0, 1200),
    "Single-entry law: benchmarks are only one goal type. The matrix may also work product goals, research goals, coding goals, debugging goals, and operator-steered chat goals.",
    "Team law: max outer processes=" + plan.maxParallelProcesses + "; planned outer processes=" + plan.plannedProcesses + "; logical slots=" + (plan.plannedLogicalSlots || plan.plannedProcesses) + "; task workers=" + (plan.taskWorkerProcesses || 0) + "; current plan=" + JSON.stringify(plan.perBenchmark) + ". Inside each team, decompose by complexity, form specialists only for real capability gaps, and use shared memory/rooms/forge/lineage.",
    "Escalation law: if a decision, missing input, credential, safety gate, or ambiguous acceptance criterion blocks progress, call ask_matrix with a concise question and continue only on reversible work.",
    "Truth law: producer-independent verification promotes benchmark/source claims. For non-benchmark goals, write audit evidence and proposed artifacts; source changes still go through matrix architect/promotion.",
  ].join("\n");
}

function cmdV2() {
  const goalText = optionValue("--goal") || trailingText(3);
  if (!goalText) {
    console.error("usage: node omega-matrix.mjs v2 --goal \"...\" [--max-parallel 8] [--benchmarks arc,gaia|all] [--global-workers N] [--allow-small-heavy-walls] [--no-benchmarks] [--no-restart]");
    process.exitCode = 2;
    return;
  }
  const maxParallel = Number(optionValue("--max-parallel") || optionValue("--parallel") || 4);
  const rawBenchmarks = optionValue("--benchmarks");
  const benchmarks = flag("--no-benchmarks") ? [] : parseBenchmarkSelection(rawBenchmarks, rawBenchmarks ? "" : goalText);
  const activeMatrix = ensureActiveMatrix("matrix v2 bootstrap");
  const plan = buildMatrixV2Plan({ goalText, maxParallel, benchmarks });
  const goals = writeMatrixV2Goals(plan);
  writeJsonAtomic(SCALE, plan.scale);
  writeJsonAtomic(MATRIX_V2_MISSION, { ...plan, activeMatrixId: activeMatrix.matrixId, goals });
  appendGovernance(matrixV2Governance(plan, "START"));
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "matrix-v2-start", matrixId: activeMatrix.matrixId, plan });
  updateMatrixState({
    status: "starting",
    protocol: "omega-matrix/v2",
    mode: "matrix-v2",
    goalId: goals.mission.id,
    goal: goalText,
    activeMatrixId: activeMatrix.matrixId,
    maxParallelProcesses: plan.maxParallelProcesses,
    teamPlan: plan.perBenchmark,
  });
  const noRestart = flag("--no-restart");
  if (!noRestart) {
    runFleet("start");
    const start = loadJson(RUN_START, {});
    updateMatrixState({ status: "running", startedAt: start.startedAt || nowIso(), mode: "matrix-v2", activeMatrixId: activeMatrix.matrixId });
  } else {
    updateMatrixState({ status: "configured", configuredAt: nowIso(), startedAt: null, mode: "matrix-v2", activeMatrixId: activeMatrix.matrixId });
  }
  printStatus({ includeFleetLines: false });
}

function cmdAddGoal() {
  const text = optionValue("--goal") || trailingText(3);
  if (!text) {
    console.error("usage: node omega-matrix.mjs goal --goal \"...\" [--priority 210000]");
    process.exitCode = 2;
    return;
  }
  const now = nowIso();
  const selectedBenchmarks = parseBenchmarkSelection(optionValue("--benchmarks"), text);
  const goal = {
    id: "matrix-v2-goal-" + now.replace(/[^0-9]/g, "").slice(0, 14),
    kind: selectedBenchmarks.length && flag("--benchmark-goal") ? "benchmark" : "mission",
    benchmark: selectedBenchmarks.length === 1 && flag("--benchmark-goal") ? selectedBenchmarks[0] : "matrix",
    status: "active",
    priority: Number(optionValue("--priority") || 210000),
    text,
    selectedBenchmarks,
    createdAt: now,
    updatedAt: now,
    owner: "matrix-v2",
  };
  withGoalsLock(() => {
    const state = loadJson(GOALS, { goals: [] });
    persistGoalsState({ ...state, goals: [goal, ...(Array.isArray(state.goals) ? state.goals : [])] });
  });
  appendGovernance([
    "## [MATRIX V2 GOAL " + now + "]",
    "New active goal: " + text.replace(/\s+/g, " ").slice(0, 1200),
    "Existing teams should finish irreversible work, then adjust decomposition/team formation to this goal if it has higher priority.",
  ].join("\n"));
  appendJsonl(MATRIX_EVENTS, { ts: now, kind: "matrix-v2-goal", goal });
  updateMatrixState({ lastGoalAt: now, lastGoalId: goal.id, lastGoal: text.slice(0, 500), mode: "matrix-v2" });
  console.log(JSON.stringify(goal, null, 2));
}

function recordMatrixFeedback(rec, { owner = "matrix-feedback", eventKind = "matrix-feedback" } = {}) {
  const now = rec.ts || nowIso();
  const id = String(rec.id || ("matrix-feedback-" + now.replace(/[^0-9]/g, "").slice(0, 14))).slice(0, 180);
  const feedback = {
    protocol: "omega-matrix-feedback/v0",
    ts: now,
    id,
    severity: String(rec.severity || "normal").slice(0, 60),
    area: String(rec.area || "matrix").slice(0, 80),
    issue: String(rec.issue || "").replace(/\s+/g, " ").trim().slice(0, 3000),
    action: String(rec.action || "Diagnose the issue, propose a source patch when it is a reusable architecture/runtime bug, and otherwise adjust the society plan through memory/governance.").replace(/\s+/g, " ").trim().slice(0, 3000),
    evidence: rec.evidence || undefined,
    by: String(rec.by || owner || "matrix-feedback").slice(0, 120),
  };
  if (rec.classification && typeof rec.classification === "object" && !Array.isArray(rec.classification)) feedback.classification = rec.classification;
  if (rec.actuationPolicy && typeof rec.actuationPolicy === "object" && !Array.isArray(rec.actuationPolicy)) feedback.actuationPolicy = rec.actuationPolicy;
  if (Array.isArray(rec.targetOrgans)) feedback.targetOrgans = rec.targetOrgans.map((x) => String(x).slice(0, 120)).filter(Boolean);
  if (Array.isArray(rec.allowedActions)) feedback.allowedActions = rec.allowedActions.map((x) => String(x).slice(0, 160)).filter(Boolean);
  if (rec.targetBenchmark) feedback.targetBenchmark = String(rec.targetBenchmark).slice(0, 80);
  for (const key of ["executionOwner", "governanceOwner", "improvementOwner", "sourceLineageOwner", "lineageScope", "matrixIssueBudgetClass"]) {
    if (rec[key]) feedback[key] = String(rec[key]).slice(0, 120);
  }
  if (rec.matrixIssue === true) feedback.matrixIssue = true;
  if (!feedback.issue) return { ok: false, reason: "feedback issue is required" };
  appendJsonl(MATRIX_FEEDBACK, feedback);
  appendJsonl(MATRIX_EVENTS, { ts: now, kind: eventKind, id, severity: feedback.severity, area: feedback.area, routingBenchmark: "matrix" });
  const goal = buildMatrixFeedbackGoal(feedback, { now, owner, evidenceFiles: matrixFeedbackEvidenceFiles() });
  withGoalsLock(() => {
    const state = loadJson(GOALS, { goals: [] });
    const existing = Array.isArray(state.goals) ? state.goals.filter((g) => g && g.id !== id) : [];
    persistGoalsState({ ...state, goals: [goal, ...existing] });
  });
  appendGovernance(renderMatrixFeedbackGovernance(feedback, { now, evidenceFiles: matrixFeedbackEvidenceFiles() }));
  updateMatrixState({ lastFeedbackAt: now, lastFeedbackId: id, lastFeedback: feedback.issue.slice(0, 500), mode: "matrix-v2" });
  return { ok: true, feedback, goal };
}

function cmdFeedback() {
  const issue = optionValue("--issue") || optionValue("--feedback") || trailingText(3);
  const action = optionValue("--action") || optionValue("--ask") || "Diagnose the issue, propose a source patch when it is a reusable architecture/runtime bug, and otherwise adjust the society plan through memory/governance.";
  const severity = optionValue("--severity") || "normal";
  const area = optionValue("--area") || "matrix";
  if (!issue) {
    console.error("usage: node omega-matrix.mjs feedback --issue \"...\" [--action \"...\"] [--severity normal|critical] [--area arc|matrix|tb2]");
    process.exitCode = 2;
    return;
  }
  const now = nowIso();
  const id = "matrix-feedback-" + now.replace(/[^0-9]/g, "").slice(0, 14);
  const result = recordMatrixFeedback({
    ts: now,
    id,
    severity: String(severity).slice(0, 60),
    area: String(area).slice(0, 80),
    issue: String(issue).replace(/\s+/g, " ").trim().slice(0, 3000),
    action: String(action).replace(/\s+/g, " ").trim().slice(0, 3000),
    by: "operator",
  }, { owner: "matrix-feedback", eventKind: "matrix-feedback" });
  console.log(JSON.stringify(result, null, 2));
}

function escalationRows() {
  const rows = [];
  try {
    for (const line of readFileSync(MATRIX_ESCALATIONS, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch {}
    }
  } catch {}
  return rows;
}

function cmdQuestions() {
  const rows = escalationRows();
  const answered = new Set(rows.filter((r) => r && r.kind === "answer" && r.id).map((r) => r.id));
  const open = rows.filter((r) => r && r.kind !== "answer" && r.id && !answered.has(r.id));
  if (!open.length) {
    console.log("no open Matrix v2 questions");
    return;
  }
  for (const q of open.slice(-20)) {
    console.log(q.id + " [" + (q.urgency || "normal") + "] team=" + (q.team ?? "?") + " role=" + (q.by || "?") + " goal=" + (q.goalId || "?"));
    console.log("  " + String(q.question || "").replace(/\s+/g, " ").slice(0, 500));
    if (q.options) console.log("  options: " + String(q.options).replace(/\s+/g, " ").slice(0, 500));
  }
}

function recordMatrixAnswer({ id, answer, by = "operator", eventKind = "matrix-v2-answer" } = {}) {
  if (!id || !answer) return { ok: false, reason: "id and answer are required" };
  const rec = { ts: nowIso(), kind: "answer", id, answer, by };
  appendJsonl(MATRIX_ESCALATIONS, rec);
  appendGovernance([
    "## [MATRIX V2 ANSWER " + rec.ts + "]",
    "Answer to " + id + ": " + String(answer).replace(/\s+/g, " ").slice(0, 1200),
  ].join("\n"));
  appendJsonl(MATRIX_EVENTS, { ts: rec.ts, kind: eventKind, id, by });
  const goalResume = withGoalsLock(() => {
    const result = resumeMatrixGoalForAnswer(loadJson(GOALS, { goals: [] }), {
      questionId: id,
      escalationRows: escalationRows(),
      now: rec.ts,
      actor: by,
    });
    if (result.ok) persistGoalsState(result.state);
    return result;
  });
  if (goalResume.ok) {
    appendJsonl(MATRIX_EVENTS, {
      ts: rec.ts,
      kind: "matrix-goal-resumed",
      id,
      goalId: goalResume.resumed && goalResume.resumed.id,
      previousStatus: goalResume.resumed && goalResume.resumed.previousStatus,
      by,
    });
  }
  updateMatrixState({
    lastAnswerAt: rec.ts,
    lastAnsweredQuestionId: id,
    lastAnswerBy: by,
    lastAnswerGoalResumed: !!goalResume.ok,
    mode: "matrix-v2",
  });
  return { ok: true, id, rec, goalResume };
}

function cmdAnswer() {
  const id = optionValue("--id");
  const answer = optionValue("--answer") || trailingText(3);
  if (!id || !answer) {
    console.error("usage: node omega-matrix.mjs answer --id q-... --answer \"...\"");
    process.exitCode = 2;
    return;
  }
  const result = recordMatrixAnswer({ id, answer, by: "operator" });
  console.log("answer recorded for " + id + (result.goalResume && result.goalResume.ok ? " (resumed " + result.goalResume.resumed.id + ")" : ""));
}

function cmdCloseGoal() {
  const ids = optionValue("--ids") || optionValue("--id") || trailingText(3);
  const status = optionValue("--status") || (flag("--superseded") ? "superseded" : "completed");
  const reason = optionValue("--reason") || "closed by Matrix goal lifecycle";
  if (!ids) {
    console.error("usage: node omega-matrix.mjs close-goal --id goal-id[,goal-id] [--status completed|superseded|cancelled|failed] [--reason \"...\"]");
    process.exitCode = 2;
    return;
  }
  const now = nowIso();
  const result = withGoalsLock(() => {
    const state = loadJson(GOALS, { goals: [] });
    const closed = closeMatrixGoals(state, { ids, status, reason, now, actor: "operator" });
    if (closed.ok) persistGoalsState(closed.state);
    return closed;
  });
  if (!result.ok) {
    console.error(result.reason || "no goals closed");
    if (result.missing && result.missing.length) console.error("missing=" + result.missing.join(","));
    process.exitCode = 1;
    return;
  }
  appendJsonl(MATRIX_EVENTS, {
    ts: now,
    kind: "matrix-goals-closed",
    status,
    reason,
    closed: result.closed,
    missing: result.missing,
    summary: summarizeMatrixGoals(result.state),
  });
  appendGovernance([
    "## [MATRIX GOALS CLOSED " + now + "]",
    "Status: " + status,
    "Closed: " + result.closed.map((g) => g.id).join(", "),
    result.missing.length ? "Missing: " + result.missing.join(", ") : "",
    "Reason: " + String(reason).replace(/\s+/g, " ").slice(0, 1200),
  ].filter(Boolean).join("\n"));
  updateMatrixState({ lastGoalCloseAt: now, lastClosedGoalIds: result.closed.map((g) => g.id), mode: "matrix-v2" });
  console.log(JSON.stringify({ ok: true, closed: result.closed, missing: result.missing, summary: summarizeMatrixGoals(result.state) }, null, 2));
}

function updateMatrixState(patch) {
  const prev = loadJson(MATRIX_STATE, {});
  const protocol = patch.protocol || prev.protocol || (patch.mode === "matrix-v2" || prev.mode === "matrix-v2" ? "omega-matrix/v2" : "omega-matrix/v1");
  const next = { ...prev, ...patch, updatedAt: nowIso(), protocol };
  writeJsonAtomic(MATRIX_STATE, next);
  return next;
}

const societyMutationRuntime = createSocietyMutationRuntime({
  paths: {
    queueFile: SOCIETY_MUTATION_QUEUE,
    actuationFile: SOCIETY_MUTATION_ACTUATIONS,
    sourceLineageLedger: SOURCE_LINEAGE_LEDGER,
    goalsFile: GOALS,
    matrixEventsFile: MATRIX_EVENTS,
    ctxDir: CTX,
    mutationParentRunner: MUTATION_PARENT_RUNNER,
    defaultArcDir: resolve(CTX, "ARC-AGI-2/data/evaluation"),
  },
  optionValue,
  numericOption,
  flag,
  trailingText,
  loadJson,
  writeJsonAtomic,
  appendJsonl,
  appendGovernance,
  updateMatrixState,
  nowIso,
  env: process.env,
});

// RULING 89 (c) (C3b round 2): OMEGA_ORG_SELF_REWRITE is the environment's only. --self-rewrite sets it to 1 in the fleet
// process this launches (which passes it to its runners); nothing writes it to scale.json, and the fleet ignores a
// scale.json selfRewrite and records the read in the governance ledger. It never passes the operator's key passphrase.
function fleetLaunchEnv() {
  return withoutOperatorSecrets(flag("--self-rewrite") ? { ...process.env, OMEGA_ORG_SELF_REWRITE: "1" } : process.env);
}

function runFleet(command) {
  execFileSync(process.execPath, [FLEET, command], { stdio: "inherit", env: fleetLaunchEnv() });
}

function ensureActiveMatrix(reason = "matrix bootstrap") {
  ensureRsiGitStore({ sourceRepo: LIVE_REPO });
  const active = readActiveMatrix();
  if (active && active.runnerScript && existsSync(active.runnerScript)) return active;
  return createMatrixManifest({ reason, sourceRepo: LIVE_REPO, activate: true });
}

function cmdStart() {
  const goalText = optionValue("--goal") || trailingText(3) || DEFAULT_MATRIX_GOAL;
  const activeMatrix = ensureActiveMatrix("matrix start bootstrap");
  const goal = setActiveGoal(goalText);
  appendGovernance(compactGovernanceText(goalText, "START"));
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "start", goalId: goal.id, goal: goalText, matrixId: activeMatrix.matrixId });
  updateMatrixState({ status: "starting", goalId: goal.id, goal: goalText, activeMatrixId: activeMatrix.matrixId });
  if (!flag("--no-restart")) runFleet("start");
  const start = loadJson(RUN_START, {});
  updateMatrixState({ status: "running", startedAt: start.startedAt || nowIso(), goalId: goal.id, activeMatrixId: activeMatrix.matrixId });
  printStatus({ includeFleetLines: false });
}

function cmdStop() {
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "stop" });
  updateMatrixState({ status: "stopping" });
  runFleet("stop");
  updateMatrixState({ status: "stopped" });
}

function cmdRestart() {
  const reason = optionValue("--reason") || trailingText(3) || "matrix restart";
  const force = flag("--force") || process.env.OMEGA_FLEET_FORCE_RESTART === "1";
  if (!force) {
    const startMarker = loadJson(RUN_START, {});
    const lastStartMs = startMarker && startMarker.startedAt ? Date.parse(startMarker.startedAt) : 0;
    const cooldownMs = Math.max(0, Number(process.env.OMEGA_FLEET_HOT_RESTART_COOLDOWN_MS || 15 * 60 * 1000));
    if (lastStartMs && Date.now() - lastStartMs < cooldownMs) {
      const leftMin = Math.ceil((cooldownMs - (Date.now() - lastStartMs)) / 60000);
      console.warn("[matrix] REFUSED: Fleet restart requested too soon (" + Math.round((Date.now() - lastStartMs) / 60000) + " min ago). Cooldown has " + leftMin + " min left. Skipping restart to protect in-flight tasks.");
      appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "fleet-restart-refused", reason: "cooldown", leftMin });
      return;
    }
  }
  const activeMatrix = ensureActiveMatrix("matrix restart bootstrap");
  appendGovernance(compactGovernanceText("Restarting whole society version after matrix-approved change. Reason: " + reason, "RESTART"));
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "restart", reason, matrixId: activeMatrix.matrixId });
  updateMatrixState({ status: "restarting", restartReason: reason, activeMatrixId: activeMatrix.matrixId });
  runFleet("start");
  const start = loadJson(RUN_START, {});
  updateMatrixState({ status: "running", startedAt: start.startedAt || nowIso(), restartReason: reason, activeMatrixId: activeMatrix.matrixId });
  printStatus({ includeFleetLines: false });
}

function cmdSteer() {
  const prompt = optionValue("--prompt") || trailingText(3);
  if (!prompt) {
    console.error("usage: node omega-matrix.mjs steer --prompt \"...\"");
    process.exitCode = 2;
    return;
  }
  const text = [
    "## [MATRIX STEER " + nowIso() + "]",
    String(prompt).trim(),
    "Remember: preserve honest unique counters, use memory/rooms/forge/lineage, and route source-code changes through matrix architect.",
  ].join("\n");
  appendGovernance(text);
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "steer", prompt });
  updateMatrixState({ lastSteerAt: nowIso(), lastSteer: prompt.slice(0, 500) });
  console.log("steer recorded; omega-org will read it from governance-feedback.md on the next prompt/round.");
}

function pathAllowedForSocietySource(pathText) {
  if (!pathText) return false;
  const abs = resolve(LIVE_REPO, String(pathText).trim().replace(/^["']|["']$/g, ""));
  const relRepo = relative(LIVE_REPO, abs).replace(/\\/g, "/");
  if (!relRepo || relRepo === ".." || relRepo.startsWith("../") || relRepo.includes("\0")) return false;
  if (!["rsi/runtime/", "rsi/components/", "rsi/adapters/"].some((root) => relRepo.startsWith(root))) return false;
  if (/\/omega-brain\//.test("/" + relRepo)) return false;
  if (/(^|\/)(gold|answer-key|oracle-gold|secret)/i.test(relRepo)) return false;
  if (/(^|\/)(omega-matrix|omega-fleet|rsi-git-matrix|.*adapter)\.mjs$/.test(relRepo)) return false;
  if (/(^|\/)(verify-by-execution|acceptance-gate|safe-modify|lineage-ledger)\.mjs$/.test(relRepo)) return false;
  if (/(ledger\.jsonl|verified-tree\.json|scale\.json)$/.test(relRepo)) return false;
  return /\.(mjs|js|cjs|py|json|md)$/.test(relRepo);
}

function cmdArchitect() {
  const proposal = optionValue("--proposal") || trailingText(3);
  if (!proposal) {
    console.error("usage: node omega-matrix.mjs architect --proposal \"...\" [--files a,b] [--before-fitness n] [--after-fitness n] [--syntax-ok] [--smoke-ok] [--no-regression]");
    process.exitCode = 2;
    return;
  }
  const files = (optionValue("--files") || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const progress = summarizeLedger({ sinceMs: runStartMs(), freshOnly: true });
  const fitness = computeFitness(progress);
  const beforeFitness = numericOption("--before-fitness");
  const afterFitness = numericOption("--after-fitness");
  const minDelta = Number(optionValue("--min-delta") || 0.0025);
  const delta = Number.isFinite(beforeFitness) && Number.isFinite(afterFitness) ? afterFitness - beforeFitness : null;
  const syntaxOk = flag("--syntax-ok");
  const smokeOk = flag("--smoke-ok");
  const noRegression = flag("--no-regression");
  const filesOk = files.length > 0 && files.every(pathAllowedForSocietySource);
  const promotable =
    filesOk &&
    syntaxOk &&
    smokeOk &&
    noRegression &&
    delta != null &&
    delta >= minDelta;
  const rec = {
    ts: nowIso(),
    kind: "source-change-proposal",
    proposal,
    files,
    filesOk,
    syntaxOk,
    smokeOk,
    noRegression,
    beforeFitness: Number.isFinite(beforeFitness) ? beforeFitness : null,
    afterFitness: Number.isFinite(afterFitness) ? afterFitness : null,
    delta,
    minDelta,
    currentFitness: fitness,
    decision: promotable ? "promotable-restart-required" : "hold",
    protocol: "omega-matrix-architect-gate/v1",
    formula: "promote iff filesOk and syntaxOk and smokeOk and noRegression and afterFitness-beforeFitness >= minDelta; after promote, restart the whole fleet as one society version",
  };
  appendJsonl(MATRIX_PROPOSALS, rec);
  appendJsonl(MATRIX_EVENTS, { ts: rec.ts, kind: "architect", decision: rec.decision, proposal: proposal.slice(0, 300) });
  updateMatrixState({ lastArchitectAt: rec.ts, lastArchitectDecision: rec.decision, lastArchitectProposal: proposal.slice(0, 500) });
  console.log(JSON.stringify(rec, null, 2));
  if (promotable && flag("--restart")) cmdRestart();
}

function cmdInit() {
  const store = ensureRsiGitStore({ sourceRepo: LIVE_REPO });
  const active = readActiveMatrix() || createMatrixManifest({ reason: "matrix init", sourceRepo: LIVE_REPO, activate: true });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "matrix-init", matrixId: active.matrixId, store: store.root });
  updateMatrixState({ status: "initialized", activeMatrixId: active.matrixId, rsiGitRoot: store.root });
  console.log(JSON.stringify({ store, activeMatrix: active }, null, 2));
}

function cmdManifest() {
  const reason = optionValue("--reason") || trailingText(3) || "manual matrix manifest";
  const sourceRepo = optionValue("--source-repo") || undefined;   // fold a reconciled branch's runner into rsi/source/live (default = live OMEGA_REPO)
  const manifest = createMatrixManifest({ reason, activate: flag("--activate"), ...(sourceRepo ? { sourceRepo } : {}) });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "matrix-manifest", matrixId: manifest.matrixId, active: flag("--activate") });
  updateMatrixState({ lastManifestId: manifest.matrixId, ...(flag("--activate") ? { activeMatrixId: manifest.matrixId } : {}) });
  console.log(JSON.stringify(manifest, null, 2));
}

// ── RSI POPULATION / EVOLUTION (the controller drives the loop; the substrate owns the git I/O) ──
function cmdSeedPopulation() {
  const roles = (optionValue("--roles") || "").split(",").map((r) => r.trim()).filter(Boolean);
  const sourceRepo = optionValue("--source-repo") || undefined;
  const out = seedAgentPopulation({ ...(roles.length ? { roles } : {}), activate: flag("--activate"), reason: optionValue("--reason") || "seed agent-branch population", resync: flag("--resync") || !!sourceRepo, ...(sourceRepo ? { sourceRepo } : {}) });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "population-seeded", matrixId: out.manifest && out.manifest.matrixId, genomes: out.agents.length, active: flag("--activate") });
  console.log(JSON.stringify({ manifestId: out.manifest && out.manifest.matrixId, genomes: out.agents.length, results: out.results }, null, 2));
}
function cmdRestage() {
  const fitFile = optionValue("--fitness-file");
  const fitLedger = optionValue("--fitness-ledger") || resolve(BRAIN, "fitness-attribution.jsonl");
  let fitnessByAgent = {};
  if (fitFile) {
    fitnessByAgent = loadJson(resolve(process.cwd(), fitFile), {}) || {};
  } else if (existsSync(fitLedger)) {
    fitnessByAgent = aggregateFitnessJsonl(readFileSync(fitLedger, "utf8"));
  }
  const out = restageMatrixPopulation(fitnessByAgent, { activate: flag("--activate") });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "population-restaged", matrixId: out.manifest && out.manifest.matrixId, active: flag("--activate"), fitnessAgents: Object.keys(fitnessByAgent).length });
  console.log(JSON.stringify(out, null, 2));
}
function cmdRecombine() {
  console.log(JSON.stringify(recombineMatrices(optionValue("--parent-a"), optionValue("--parent-b"), { activate: flag("--activate") }), null, 2));
}
function cmdEvolve() {
  const out = runEvolutionCycle({ activate: flag("--activate") });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "evolution-cycle", upgraded: out.upgraded, generation: out.generation, converged: out.convergence && out.convergence.converged });
  console.log(JSON.stringify(out, null, 2));
}
function cmdDrive() {
  const out = runEvolutionLoop({ maxCycles: optionValue("--max-cycles") ? Number(optionValue("--max-cycles")) : 10, activate: flag("--activate") });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "evolution-loop", cycles: out.cycles, stopped: out.stopped });
  console.log(JSON.stringify(out, null, 2));
}

function cmdProposePatch() {
  const patchFile = optionValue("--patch-file");
  const diff = optionValue("--diff") || (patchFile ? readFileSync(resolve(process.cwd(), patchFile), "utf8") : (flag("--stdin") ? readFileSync(0, "utf8") : ""));
  if (!diff.trim()) {
    console.error("usage: node omega-matrix.mjs propose-patch --patch-file patch.diff | --diff \"...\" | --stdin");
    process.exitCode = 2;
    return;
  }
  const rec = proposeSourcePatch({
    diff,
    rationale: optionValue("--rationale") || optionValue("--proposal") || "matrix CLI source proposal",
    expectedMetricDelta: optionValue("--expected-delta") || null,
    riskClass: optionValue("--risk-class") || "ordinary",
    verificationPlan: optionValue("--verification-plan") || "",
    rollbackPlan: optionValue("--rollback-plan") || "",
    proposer: optionValue("--proposer") || "matrix-cli",
    sourceRepo: LIVE_REPO,
  });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "source-patch-proposed", proposalId: rec.proposalId, decision: rec.decision });
  updateMatrixState({ lastSourceProposalId: rec.proposalId, lastSourceProposalDecision: rec.decision });
  console.log(JSON.stringify(rec, null, 2));
}

// FAIL-CLOSED FITNESS GATE (2026-07-03) — shared by EVERY activating promotion entry point.
// Two live bypasses closed tonight: (1) promote-source (the society's own promotionCommand path)
// never ran the fitness canary — only the ~30s smoke canary gated it, so a 38-second-old self-edit
// (src-20260703T192408) activated with zero fitness evidence; (2) the autopilot path silently
// SKIPPED the canary when the proposal record was missing or unsealed (no childCommit) — young
// proposals raced the gate. Missing/unsealed proposal → HELD. Canary error → HELD. Verdict not
// promote → HELD. There is no environment-variable bypass for an activating promotion.
function enforceFitnessCanaryGate(proposalId, { stage = "controller" } = {}) {
  let proposal = null;
  try { proposal = loadSourceProposalById(proposalId); } catch {}
  if (!proposal || !proposal.childCommit) {
    return { held: true, reason: "proposal record missing or unsealed (no childCommit) — fitness canary impossible; re-run promotion after the proposal is sealed" };
  }
  // C3b round 3: a change from a genome with an uncleared policy violation runs no canary (named, its lineage flagged).
  const governance = sourceProposalGovernanceRefusal(proposal, { stage });
  if (governance) {
    appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "fitness-canary-refused", proposalId, genomeId: governance.genomeId, reason: governance.reason });
    return { held: true, reason: governance.reason, governance };
  }
  try {
    // C3b round 3: the benchmarks come from the diff (git's view of the candidate commit plus the recorded paths), never
    // from the proposal's benchmark field or text; one canary per benchmark, each sized by the policy on that view; every
    // one must promote.
    const plan = sourceFitnessCanaryBenchmarks(proposal);
    const verdicts = [];
    for (const bench of plan.benchmarks) {
      const verdict = runSourceFitnessCanary(proposal, { sampleSize: null, benchmark: bench });
      verdicts.push(verdict);
      appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "fitness-canary", proposalId, benchmark: bench, benchmarks: plan.benchmarks, benchmarkReason: plan.reason, verdict: verdict.verdict, promote: verdict.promote, b: verdict.b, c: verdict.c, pairedTasks: verdict.pairedTasks, candidateRowsAccrued: verdict.candidateRowsAccrued });
      if (!verdict.promote) return { held: true, verdict, verdicts, reason: "fitness canary verdict: " + (verdict.verdict || "hold") + " (benchmark " + bench + " of " + plan.benchmarks.join(", ") + ")" };
    }
    return { held: false, verdict: verdicts[verdicts.length - 1] || null, verdicts };
  } catch (e) {
    appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "fitness-canary-error", proposalId, reason: String((e && e.message) || e).slice(0, 200) });
    return { held: true, reason: "fitness canary error (fail-closed)" };
  }
}

function cmdPromoteSource() {
  const proposalId = optionValue("--proposal-id");
  if (!proposalId) {
    console.error("usage: node omega-matrix.mjs promote-source --proposal-id src-... [--authorize-amendment] [--society-mutation-id socmut-...] [--require-society-mutation] [--canary-timeout-ms 120000] [--dry-run] [--restart]");
    process.exitCode = 2;
    return;
  }
  const dryRun = flag("--dry-run") || flag("--no-activate");
  if (!dryRun) {
    const gate = enforceFitnessCanaryGate(proposalId, { stage: "promote-source" });
    if (gate.held) {
      const rec = { ok: false, ts: nowIso(), kind: "source-promotion-held", proposalId, reason: gate.reason, canaryVerdict: gate.verdict || null, ...(gate.governance ? { governance: gate.governance } : {}) };
      appendJsonl(MATRIX_EVENTS, rec);
      updateMatrixState({ lastPromotedProposalId: proposalId, lastPromotionGateOk: false, lastPromotionHeldReason: gate.reason });
      console.log(JSON.stringify(rec, null, 2));
      process.exitCode = 1;
      return;
    }
  }
  const societyMutationId = optionValue("--society-mutation-id") || optionValue("--mutation-id");
  const societyMutationEvidence = societyMutationRuntime.promotionEvidenceForSource({
    sourceProposalId: proposalId,
    mutationId: societyMutationId,
  });
  const requireSocietyMutation = flag("--require-society-mutation") || !!societyMutationId;
  if (requireSocietyMutation && !societyMutationEvidence.usable) {
    const rec = {
      ok: false,
      ts: nowIso(),
      kind: "source-promotion-held",
      proposalId,
      reason: "required society mutation evaluation is missing or not promotable",
      societyMutationEvidence,
    };
    appendJsonl(MATRIX_EVENTS, rec);
    updateMatrixState({ lastPromotedProposalId: proposalId, lastPromotionGateOk: false, lastPromotionHeldReason: rec.reason, lastSocietyMutationPromotionEvidence: societyMutationEvidence });
    console.log(JSON.stringify(rec, null, 2));
    process.exitCode = 1;
    return;
  }
  const beforeFitnessArg = optionValue("--before-fitness");
  const afterFitnessArg = optionValue("--after-fitness");
  const minDeltaArg = optionValue("--min-delta");
  const manifest = promoteSourceCandidate({
    proposalId,
    sourceRepo: LIVE_REPO,
    noRegression: flag("--no-regression") || societyMutationEvidence.noRegression === true,
    beforeFitness: beforeFitnessArg || (societyMutationEvidence.usable ? societyMutationEvidence.beforeFitness : null),
    afterFitness: afterFitnessArg || (societyMutationEvidence.usable ? societyMutationEvidence.afterFitness : null),
    minDelta: Number(minDeltaArg || (societyMutationEvidence.usable ? societyMutationEvidence.minDelta : 0)),
    force: flag("--force"),
    amendmentAuthorized: flag("--authorize-amendment"),
    canary: !flag("--skip-canary"),
    canaryTimeoutMs: optionValue("--canary-timeout-ms") ? Number(optionValue("--canary-timeout-ms")) : null,
    activate: !dryRun,
  });
  const gateOk = !!(manifest.promotionEvidence && manifest.promotionEvidence.gateOk);
  const activated = gateOk && !dryRun;
  appendJsonl(MATRIX_EVENTS, {
    ts: nowIso(),
    kind: "source-promotion",
    proposalId,
    matrixId: manifest.matrixId,
    gateOk,
    dryRun,
    activated,
    societyMutationEvidence,
  });
  updateMatrixState({
    lastPromotedProposalId: proposalId,
    activeMatrixId: activated ? manifest.matrixId : loadJson(MATRIX_STATE, {}).activeMatrixId,
    lastPromotionGateOk: gateOk,
    lastPromotionDryRun: dryRun,
    lastSocietyMutationPromotionEvidence: societyMutationEvidence,
  });
  console.log(JSON.stringify(manifest, null, 2));
  if (gateOk && flag("--restart") && !dryRun) cmdRestart();
}

function autopilotInputs(maxRows) {
  const active = readActiveMatrix();
  const sinceMs = runStartMs();
  const matrixEvents = readJsonl(MATRIX_EVENTS, maxRows);
  if (active && active.proposalId) {
    matrixEvents.push({
      ts: nowIso(),
      kind: "source-promotion",
      proposalId: active.proposalId,
      gateOk: true,
      activated: true,
      synthetic: "active-matrix",
    });
  }
  return {
    auditRows: readJsonl(resolve(RUNS, "omega-org.audit.jsonl"), maxRows),
    matrixEvents,
    llmRows: rowsSince(readJsonl(LLM_CALLS, maxRows), sinceMs),
    goalsState: loadJson(GOALS, { goals: [] }),
    feedbackRows: readJsonl(MATRIX_FEEDBACK, maxRows),
    sourceRows: readJsonl(SOURCE_LINEAGE_LEDGER, Infinity),
    escalationRows: escalationRows(),
    ledgerRows: readJsonl(resolve(RUNS, "omega-org.ledger.jsonl"), maxRows), // capability-plateau self-feedback
    now: nowIso(),
    context: {
      activeMatrixId: active && active.matrixId || "",
      // "Current base" = the live REF, not the active-matrix manifest. The manifest lags when an
      // operator (or fallback) advances rsi/source/live without a promotion, which used to filter
      // EVERY fresh candidate as stale (readySourcePromotions:0 deadlock). The promote gate's
      // tree-hash freshness check remains the authoritative guard.
      activeSourceCommit: currentSourceLiveCommit() || (active && active.sourceCommit) || "",
    },
  };
}

// SHADOW champion-vs-candidate fitness: compute honest per-source-commit fitness
// from the (now attributable) ledger and log the verdict WITHOUT gating. Fitness
// can only be known after a runner produces fresh solves, so pre-promotion the
// candidate usually has 0 trials → "insufficient"; the value accrues as attributed
// data builds, letting us watch whether promotions actually improve fresh pass@1
// before turning enforcement on (OMEGA_PROMOTE_REQUIRE_FITNESS). Log-only, safe.
// Fitness admission: compute champion-vs-candidate honest fitness + multi-tier
// ladder placement per benchmark from the (attributable) ledger. Both engines are
// LIVE CALLERS here. Returns {champion, candidate} aggregate fitness for the gate
// and logs the per-bench verdict/tier. enforce (OMEGA_PROMOTE_REQUIRE_FITNESS)
// controls whether the fitness is FED to promoteSourceCandidate's executedProof
// gate; off => log-only (data still accruing), on => the built-in Wilson gate blocks
// a candidate that doesn't beat the champion.
// CORRECT selection (DGM/SICA reframe): read the candidate's ACCRUED fitness from the ledger, restrict
// to tasks the champion ALSO ran (paired → drift cancels, can't cherry-pick), and decide by the
// noise-robust CI rule (population-selection.selectionFromLedger). Replaces the mis-wired per-bench
// pre-run comparison. A candidate with no paired accrued evidence → verdict "insufficient" (correct:
// it hasn't proven itself yet — it must RUN as a canary/population member first, see task 21 next slice).
function computeFitnessAdmission(candidateCommit) {
  try {
    const rows = readJsonl(resolve(RUNS, "omega-org.ledger.jsonl"), Infinity);
    const championCommit = currentSourceLiveCommit();
    const sel = selectionFromLedger({ ledgerRows: rows, championCommit, candidateCommit });
    const enforce = process.env.OMEGA_PROMOTE_REQUIRE_FITNESS === "1";
    appendJsonl(MATRIX_EVENTS, {
      ts: nowIso(), kind: "champion-candidate-shadow", championCommit, candidateCommit,
      verdict: sel.verdict, promote: sel.promote, pairedTasks: sel.pairedTasks,
      championFitness: sel.championFitness, candidateFitness: sel.candidateFitness,
      enforce, note: enforce ? "ENFORCING selection (CI on paired held-out)" : "log-only; needs candidate to accrue paired fitness (canary/population)",
    });
    return { champion: sel.championFitness || { successes: 0, trials: 0 }, candidate: sel.candidateFitness || { successes: 0, trials: 0 }, verdict: sel.verdict, enforce, anyPromote: sel.promote === true };
  } catch (e) {
    appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "champion-candidate-shadow-error", reason: String((e && e.message) || e).slice(0, 200) });
    return { champion: null, candidate: null, verdict: "error", enforce: false, anyPromote: false, error: true };
  }
}

// Load a source proposal record (with childCommit + worktreeRepo) by id from the lineage ledger.
function loadSourceProposalById(proposalId) {
  if (!proposalId) return null;
  const rows = readJsonl(SOURCE_LINEAGE_LEDGER, Infinity);
  // last record for this id that carries a childCommit + worktreeRepo (candidate-ready)
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r && r.proposalId === proposalId && r.childCommit && r.worktreeRepo) return r;
  }
  return null;
}

// The benchmarks the fleet actually runs (scale.json perBenchmark minus the "matrix" self-lane), ordered
// tb2-first (cheapest mission canary). Falls back to swe,tb2 if scale.json is unreadable.
function activeCanaryBenchmarks() {
  try {
    const s = loadJson(resolve(BRAIN, "scale.json"), {});
    const keys = Object.keys(s.perBenchmark || {}).filter((b) => b !== "matrix" && ["arc", "tb2", "swe", "gaia", "finance"].includes(b));
    if (keys.length) return keys.sort((a, b) => (a === "tb2" ? -1 : b === "tb2" ? 1 : 0));
  } catch {}
  return ["tb2", "swe"];
}

function executeAutopilotSourcePromotion(action, { activate = false, restart = false } = {}) {
  // FITNESS CANARY (the real unblock): before ACTIVATING a candidate, run it on held-out tasks so it
  // accrues attributable fitness, then decide by the new-solves criterion (fires near ceiling). A
  // candidate that does not add an execution-verified solve with no regression is NOT activated. Only
  // runs in promote/activate mode (dry-run promotions skip it — nothing goes live). Gated by
  // OMEGA_AUTOPILOT_PROMOTE upstream, so this is the verification that makes promotion safe.
  // Fitness canary via the SHARED fail-closed gate (see enforceFitnessCanaryGate): a missing or
  // unsealed proposal record now HOLDS instead of silently skipping the canary — the silent skip
  // let sub-minute-old proposals race past fitness verification entirely.
  let canaryVerdict = null;
  if (activate) {
    const gate = enforceFitnessCanaryGate(action.proposalId, { stage: "autopilot" });
    canaryVerdict = gate.verdict || null;
    if (gate.held) {
      updateMatrixState({ lastPromotedProposalId: action.proposalId, lastPromotionGateOk: false, lastPromotionDryRun: true, lastAutopilotAt: nowIso(), lastPromotionHeldReason: gate.reason });
      appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "source-promotion-held", proposalId: action.proposalId, reason: gate.reason, by: "matrix-autopilot" });
      return { ok: true, proposalId: action.proposalId, gateOk: false, activated: false, canaryVerdict, held: true, heldReason: gate.reason };
    }
  }
  // Fitness admission runs BEFORE the git promotion so, when enforcement is on, the
  // honest champion/candidate fitness feeds promoteSourceCandidate's executedProof
  // (Wilson) gate — a candidate that does not beat the champion is not activated.
  const adm = computeFitnessAdmission(action && action.childCommit);
  const enforceFitness = adm.enforce && adm.champion && adm.candidate;
  const manifest = promoteSourceCandidate({
    proposalId: action.proposalId,
    sourceRepo: LIVE_REPO,
    force: flag("--force"),
    canary: !flag("--skip-canary"),
    canaryTimeoutMs: optionValue("--canary-timeout-ms") ? Number(optionValue("--canary-timeout-ms")) : null,
    activate,
    ...(enforceFitness ? { challengerFitness: adm.candidate, championFitness: adm.champion } : {}),
  });
  const gateOk = !!(manifest.promotionEvidence && manifest.promotionEvidence.gateOk);
  const activated = gateOk && activate;
  appendJsonl(MATRIX_EVENTS, {
    ts: nowIso(),
    kind: "source-promotion",
    proposalId: action.proposalId,
    matrixId: manifest.matrixId,
    gateOk,
    dryRun: !activate,
    activated,
    by: "matrix-autopilot",
  });
  updateMatrixState({
    lastPromotedProposalId: action.proposalId,
    activeMatrixId: activated ? manifest.matrixId : loadJson(MATRIX_STATE, {}).activeMatrixId,
    lastPromotionGateOk: gateOk,
    lastPromotionDryRun: !activate,
    lastAutopilotAt: nowIso(),
  });
  return { ok: true, proposalId: action.proposalId, gateOk, activated, restartRequested: activated && restart, manifest };
}

function activeMatrixRepairGoalCount() {
  const state = loadJson(GOALS, { goals: [] });
  return (Array.isArray(state.goals) ? state.goals : []).filter((goal) => {
    if (!goal || String(goal.status || "active") !== "active") return false;
    const id = String(goal.id || "");
    const owner = String(goal.owner || "");
    const kind = String(goal.kind || "");
    const benchmark = String(goal.benchmark || "");
    return benchmark === "matrix" && (
      kind === "feedback" ||
      kind === "society-mutation" ||
      id.startsWith("matrix-autoissue-") ||
      id.startsWith("matrix-feedback-") ||
      owner === "matrix-feedback-auto" ||
      owner === "matrix-society-genome"
    );
  }).length;
}

function matrixLaneDead() {
  const fleet = fleetHealth();
  const matrix = fleet.byBenchmark && fleet.byBenchmark.matrix;
  return !!(matrix && matrix.teams > 0 && matrix.alive === 0);
}

function wakeMatrixLane(reason = "matrix-autopilot") {
  execFileSync(process.execPath, [FLEET, "restart-bench", "matrix"], {
    stdio: "inherit",
    env: { ...fleetLaunchEnv(), OMEGA_FLEET_SKIP_UNTRACKED_KILL: "1" },
  });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "matrix-autopilot-wake-matrix", reason });
  updateMatrixState({ lastAutopilotWakeAt: nowIso(), lastAutopilotWakeReason: reason });
  return { ok: true, reason };
}

// DYNAMIC ATTENTION: recompute every goal's priority from the LIVE capability landscape (gap-to-target
// per benchmark, from the honest ledger) each cycle. This is what replaces the hardcoded per-benchmark
// priority constants — the matrix self-allocates to the biggest real gap, for ANY benchmark, and as a gap
// closes attention shifts on its own. No benchmark names in the decision; it scales to 100s of benchmarks.
function repriorizeGoalsFromLedger(maxRows = 4000) {
  try {
    const board = honestScoreboard(readJsonl(resolve(RUNS, "omega-org.ledger.jsonl"), maxRows)).byBenchmark || {};
    const rateByBenchmark = {};
    for (const [b, v] of Object.entries(board)) rateByBenchmark[b] = v.honestRate;
    const goalUpdate = withGoalsLock(() => {
      const state = loadJson(GOALS, { goals: [] });
      const goals = Array.isArray(state.goals) ? state.goals : [];
      if (!goals.length) return { count: 0, changed: false, reprioritized: [] };
      const before = goals.map((g) => (g && g.id) + ":" + (g && g.priority));
      const reprioritized = repriorizeGoals(goals, { rateByBenchmark, targetByBenchmark: TARGET_RATES });
      const changed = reprioritized.some((g, i) => (g && g.id) + ":" + (g && g.priority) !== before[i]);
      if (changed) persistGoalsState({ ...state, goals: reprioritized });
      return { count: reprioritized.length, changed, reprioritized };
    });
    if (!goalUpdate.count) return { ok: true, count: 0 };
    const { changed, reprioritized } = goalUpdate;
    const top = repriorized.slice().sort((a, b) => (Number(b && b.priority) || 0) - (Number(a && a.priority) || 0)).slice(0, 3)
      .map((g) => ({ id: g.id, benchmark: g.priorityBenchmark || g.benchmark, priority: g.priority, gap: g.priorityGap != null ? Math.round(g.priorityGap * 100) / 100 : null }));
    appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "goal-repriorize", protocol: DYNAMIC_PRIORITY_PROTOCOL, count: repriorized.length, changed, rateByBenchmark, top });
    return { ok: true, count: repriorized.length, changed, top };
  } catch (e) {
    appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "goal-repriorize-error", reason: String((e && e.message) || e).slice(0, 200) });
    return { ok: false };
  }
}

function runAutopilotCycle() {
  repriorizeGoalsFromLedger();  // dynamic attention BEFORE planning, so selection sees current gaps
  const maxRows = Math.max(100, Number(optionValue("--max-rows") || 2000) | 0);
  const promote = flag("--promote") || flag("--auto-promote");
  const activate = promote && !flag("--dry-run") && !flag("--no-activate");
  const restart = activate && flag("--restart");
  const maxNewFeedback = Math.max(0, Number(optionValue("--max-feedback") || 8) | 0);
  const maxMatrixGovernanceFeedbackRaw = optionValue("--max-matrix-governance-feedback") || process.env.OMEGA_AUTOPILOT_MAX_MATRIX_GOVERNANCE_FEEDBACK;
  const maxSourcePromotions = Math.max(0, Number(optionValue("--max-source-promotions") || 1) | 0);
  const autopilotOpts = {
    owner: "matrix-autopilot",
    maxNewFeedback,
    maxSourcePromotions,
    ...(maxMatrixGovernanceFeedbackRaw != null && String(maxMatrixGovernanceFeedbackRaw).trim() !== "" ? { maxMatrixGovernanceFeedback: Math.max(0, Number(maxMatrixGovernanceFeedbackRaw) | 0) } : {}),
    // Autonomous cycles never promote protected amendments. Operators use the
    // dedicated promote-source path with --authorize-amendment after review.
    allowAmendments: false,
    // The source-path firewall judges git's view of each candidate commit, read from the store (C3b).
    candidateCommitTouchedPaths,
    sourceProposalGovernanceRefusal,
    // Anti-flapping bake window: no second promotion within this dwell after an
    // activated one (each promotion restarts the whole fleet). Default 10 min.
    promotionBakeMs: Number(optionValue("--promotion-bake-ms") || process.env.OMEGA_PROMOTION_BAKE_MS || 600000),
    now: nowIso(),
    // Only raise capability-plateau goals for ACTIVE benchmarks (scale.json). A paused benchmark (arc) is
    // permanently flat on its stale ledger rows — flagging it spawns useless source-goals + plateau noise.
    observer: { activeBenchmarks: activeCanaryBenchmarks() },
  };
  const plan = planMatrixAutopilotCycle(autopilotInputs(maxRows), autopilotOpts);
  const results = [];
  let restartNeeded = false;
  appendJsonl(MATRIX_EVENTS, {
    ts: plan.ts,
    kind: "matrix-autopilot-cycle",
    issuesDetected: plan.issuesDetected,
    newFeedback: plan.newFeedback,
    societyImprovementFeedback: plan.societyImprovementFeedback,
    matrixGovernanceFeedback: plan.matrixGovernanceFeedback,
    feedbackBudget: plan.feedbackBudget,
    readySourcePromotions: plan.readySourcePromotions,
    sourceFirewallRefusalCount: (plan.sourceFirewallRefusals || []).length,
    sourceFirewallRefusals: (plan.sourceFirewallRefusals || []).slice(0, 10),
    questionResponses: plan.questionResponses || 0,
    promote,
    activate,
    restart,
  });

  for (const action of plan.actions) {
    if (action.kind === "answer-question") {
      const result = recordMatrixAnswer({
        id: action.questionId || action.id,
        answer: action.answer,
        by: "matrix-autopilot",
        eventKind: "matrix-autopilot-answer",
      });
      appendJsonl(MATRIX_EVENTS, {
        ts: nowIso(),
        kind: "matrix-autopilot-question-response",
        id: action.questionId || action.id,
        goalId: action.goalId,
        reason: action.reason,
        goalResumed: !!(result.goalResume && result.goalResume.ok),
      });
      results.push({
        action: action.kind,
        id: action.questionId || action.id,
        ok: result.ok,
        reason: action.reason,
        goalResumed: !!(result.goalResume && result.goalResume.ok),
        goalId: result.goalResume && result.goalResume.resumed && result.goalResume.resumed.id,
      });
    } else if (action.kind === "record-feedback") {
      const result = recordMatrixFeedback({ ...action.feedback, ts: plan.ts }, {
        owner: "matrix-feedback-auto",
        eventKind: "matrix-feedback-auto",
      });
      results.push({ action: action.kind, id: action.id, ok: result.ok, goalId: result.goal && result.goal.id });
    } else if (action.kind === "promote-source") {
      if (!promote) {
        appendJsonl(MATRIX_EVENTS, {
          ts: nowIso(),
          kind: "matrix-autopilot-source-ready",
          proposalId: action.proposalId,
          decision: action.decision,
          childCommit: action.childCommit,
          note: "run autopilot with --promote to execute the source promotion gate",
        });
        results.push({ action: action.kind, proposalId: action.proposalId, ok: true, promoted: false, reason: "promotion disabled" });
        continue;
      }
      try {
        const result = executeAutopilotSourcePromotion(action, { activate, restart });
        restartNeeded = restartNeeded || result.restartRequested;
        results.push({ action: action.kind, proposalId: action.proposalId, ok: result.ok, gateOk: result.gateOk, activated: result.activated, held: !!result.held, matrixId: result.manifest && result.manifest.matrixId });
      } catch (e) {
        const message = String(e && e.message || e).slice(0, 1000);
        appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "matrix-autopilot-source-promotion-error", proposalId: action.proposalId, message });
        results.push({ action: action.kind, proposalId: action.proposalId, ok: false, message });
      }
    }
  }
  if (!flag("--no-wake-matrix") && matrixLaneDead()) {
    const activeRepairGoals = activeMatrixRepairGoalCount();
    if (activeRepairGoals > 0) {
      try {
        const wake = wakeMatrixLane("active matrix repair goals=" + activeRepairGoals);
        results.push({ action: "wake-matrix", ok: wake.ok, activeRepairGoals });
      } catch (e) {
        const message = String(e && e.message || e).slice(0, 1000);
        appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "matrix-autopilot-wake-error", message });
        results.push({ action: "wake-matrix", ok: false, message, activeRepairGoals });
      }
    }
  }
  // ── GENOME EVOLUTION STEP (autonomous replication + recombination) ─────────────────────────
  //   The self-EDIT loop (above) promotes CODE. This is the self-SELECT loop: it re-weights how
  //   many task-cells each lineage runs by its EXECUTED fitness (replication — proven lineages
  //   grow their share), advances the generation when population fitness climbs, and recombines
  //   two divergent proven lineages when they exist. Interval-gated + self-gated on evidence, so
  //   it is cheap to call every autopilot cycle. Non-restarting: new quotas apply at the next
  //   natural worker respawn (the lineage binding reads active-matrix.json fresh each spawn).
  try {
    const evo = autopilotEvolutionStep();
    if (evo && evo.acted) results.push({ action: "evolution", ok: true, upgraded: evo.upgraded, recombined: evo.recombined, generation: evo.generation, reason: evo.reason });
  } catch (e) {
    appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "matrix-autopilot-evolution-error", message: String(e && e.message || e).slice(0, 500) });
  }
  updateMatrixState({ lastAutopilotAt: nowIso(), lastAutopilotPlan: { issuesDetected: plan.issuesDetected, newFeedback: plan.newFeedback, readySourcePromotions: plan.readySourcePromotions, questionResponses: plan.questionResponses || 0 } });
  if (restartNeeded) cmdRestart();
  return { ok: true, plan, results, restartNeeded };
}

// Interval + evidence gate for the evolution step. Pure enough to keep here; the heavy lifting is
// in runEvolutionCycle (restage by executed fitness + generation advance) and recombineMatrices.
function autopilotEvolutionStep() {
  if (process.env.OMEGA_AUTOPILOT_EVOLVE === "0") return { acted: false, reason: "disabled" };
  const intervalMs = Math.max(60000, Number(process.env.OMEGA_EVOLUTION_INTERVAL_MS || 60 * 60 * 1000));
  const state = loadJson(MATRIX_STATE, {});
  const lastMs = Date.parse(String(state && state.lastEvolutionAt || "")) || 0;
  const nowMs = Date.parse(nowIso()) || 0;
  if (lastMs && nowMs - lastMs < intervalMs) return { acted: false, reason: "within evolution interval" };

  // Need executed fitness split across ≥2 distinct lineages, else there is nothing to select between
  // (this is exactly what the pre-2026-07-03 single-clone bug prevented).
  const ledgerFile = resolve(BRAIN, "fitness-attribution.jsonl");
  const fit = existsSync(ledgerFile) ? aggregateFitnessJsonl(readFileSync(ledgerFile, "utf8")) : {};
  const withEvidence = Object.entries(fit).filter(([, f]) => (Number(f.trials) || 0) >= 1);
  if (withEvidence.length < 2) {
    updateMatrixState({ lastEvolutionAt: nowIso() });
    appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "evolution-skip", reason: "need ≥2 lineages with executed evidence", lineagesWithEvidence: withEvidence.length });
    return { acted: true, upgraded: false, recombined: false, reason: "insufficient lineage evidence" };
  }

  // REPLICATION + generation advance (activates the restaged quotas on the SAME source commit —
  // no code change, no forced restart; the next worker respawn binds by the new quotas).
  const cycle = runEvolutionCycle({ activate: true });
  appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "evolution-cycle", upgraded: !!cycle.upgraded, generation: cycle.generation, popFitness: cycle.popFitness, converged: !!(cycle.convergence && cycle.convergence.converged), lineagesWithEvidence: withEvidence.length });

  // RECOMBINATION: only meaningful once two lineages have DIVERGENT code (distinct commits from
  // lineage-specific promotions) AND both are proven. Until a per-lineage promotion diverges a
  // branch, all lineages share the base commit and a crossover is a no-op — so we detect and log
  // readiness rather than emit a vacuous child.
  let recombined = false;
  try {
    const active = readActiveMatrix();
    const proven = new Set(withEvidence.filter(([, f]) => (Number(f.successes) || 0) >= 1).map(([id]) => id));
    // ruling 89 (a): a genome with a policy violation in the governance ledger is never a crossover parent.
    // Each proven genome it leaves out is flagged in the ledger (stage "crossover").
    const crossable = excludeViolatingGenomes(((active && active.agents) || []).filter((a) => a && proven.has(a.agentId)), genomePolicyViolations(governanceLedgerFile(CTX)));
    flagViolatingLineages(governanceLedgerFile(CTX), crossable.excluded, { stage: "crossover" });
    const byRole = {};
    for (const a of crossable.agents) (byRole[a.role] = byRole[a.role] || []).push(a);
    const pair = Object.values(byRole).map((v) => {
      const commits = new Set(v.map((a) => a.commit).filter(Boolean));
      return commits.size >= 2 ? v : null;
    }).find(Boolean);
    if (pair) {
      // IN-MATRIX crossover (2026-07-03 review fix): the divergent proven lineages live inside
      // the ACTIVE matrix — the old call recombined active.parentMatrixIds[0]×[1] (the current
      // manifest's PARENT manifests, which carry at most one entry and are not the detected
      // pair). Split the role's agents by commit into two parents, attach executed fitness,
      // and cross them with the Wilson-lower-bound rule.
      const byCommit = {};
      for (const a of pair) (byCommit[a.commit] = byCommit[a.commit] || []).push({ ...a, fitness: fit[a.agentId] || null });
      const [parentA, parentB] = Object.values(byCommit);
      const child = recombineLineages(parentA, parentB);
      recombined = !!(child && child.agents && child.agents.length);
      appendJsonl(MATRIX_EVENTS, {
        ts: nowIso(), kind: "evolution-recombine", ok: recombined,
        role: pair[0].role, parents: Object.keys(byCommit).map((c) => String(c).slice(0, 12)),
        childAgents: recombined ? child.agents.map((a) => a.agentId) : [],
        note: "crossover computed from the divergent proven lineages inside the active matrix (non-activating; restage adopts the winner's quota)",
      });
    } else {
      appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "evolution-recombine-skip", reason: "no two proven lineages with divergent code yet" });
    }
  } catch (e) {
    appendJsonl(MATRIX_EVENTS, { ts: nowIso(), kind: "evolution-recombine-error", message: String(e && e.message || e).slice(0, 400) });
  }

  updateMatrixState({ lastEvolutionAt: nowIso() });
  return { acted: true, upgraded: !!cycle.upgraded, recombined, generation: cycle.generation, reason: cycle.upgraded ? "restaged + generation advanced" : "restaged (no generation climb)" };
}

async function cmdAutopilot() {
  const loop = flag("--loop") || flag("--daemon");
  const requestedMaxCycles = Number(optionValue("--max-cycles") || Number.MAX_SAFE_INTEGER);
  const maxCycles = loop ? Math.max(1, Math.floor(Number.isFinite(requestedMaxCycles) ? requestedMaxCycles : Number.MAX_SAFE_INTEGER)) : 1;
  const requestedIntervalMs = Number(optionValue("--interval-ms") || 30000);
  const intervalMs = Math.max(5000, Math.floor(Number.isFinite(requestedIntervalMs) ? requestedIntervalMs : 30000));
  const outputs = [];
  for (let cycle = 0; cycle < maxCycles; cycle++) {
    const out = runAutopilotCycle();
    outputs.push(out);
    console.log(JSON.stringify({
      ok: out.ok,
      cycle: cycle + 1,
      issuesDetected: out.plan.issuesDetected,
      newFeedback: out.plan.newFeedback,
      readySourcePromotions: out.plan.readySourcePromotions,
      questionResponses: out.plan.questionResponses || 0,
      actions: out.results.map((r) => ({ action: r.action, id: r.id, proposalId: r.proposalId, ok: r.ok, gateOk: r.gateOk, activated: r.activated, reason: r.reason, goalResumed: r.goalResumed, goalId: r.goalId, activeRepairGoals: r.activeRepairGoals })),
      restartNeeded: out.restartNeeded,
    }, null, 2));
    if (!loop || cycle + 1 >= maxCycles) break;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, intervalMs));
  }
  return outputs;
}

function lastImportantLine(logFile) {
  const linesAll = readTail(logFile, 196608)
    .split(/\n/)
    .map((x) => x.replace(/\x1b\[[0-9;]*m/g, "").trim())
    .filter(Boolean);
  const start = loadJson(RUN_START, {}).startedAt || "";
  const startMs = start ? Date.parse(start) : 0;
  const markerIndex = start ? linesAll.findLastIndex((x) => x.includes(start)) : -1;
  const lines = markerIndex >= 0 ? linesAll.slice(markerIndex) : linesAll;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith("{") && /(ORACLE (PASS|FAIL)|SOLVED|RECALL|CONTEXT-ROT|incomplete|task \d|FORGE|room|BENCHMARK|sub-team|STOPPED|ERROR|FAIL)/i.test(line)) {
      return line.replace(/\[omega-org\]\s*/, "").slice(0, 180);
    }
    if (line.startsWith("{")) {
      try {
        const e = JSON.parse(line);
        if (startMs && e.timestamp && Date.parse(e.timestamp) < startMs) continue;
        const kind = e.kind || e.name || "trace";
        const name = e.data && e.data.name ? " " + e.data.name : "";
        const ts = e.timestamp ? " @" + String(e.timestamp).slice(11, 19) : "";
        return ("trace " + kind + name + ts).slice(0, 180);
      } catch {}
    }
  }
  return "";
}

function recentTeamSignals(maxPerBenchmark = 2) {
  const scale = loadScale();
  const pids = loadJson(PIDS, []);
  const teams = teamList(scale);
  const grouped = {};
  for (let i = 0; i < teams.length; i++) {
    const t = teams[i];
    const pid = pids[i];
    const log = resolve(CTX, "omega-team-" + t.bench + "-" + t.benchTeamId + ".log");
    const line = lastImportantLine(log);
    const arr = (grouped[t.bench] ||= []);
    arr.push({ team: t.benchTeamId, alive: alive(pid), line });
  }
  return Object.fromEntries(
    Object.entries(grouped).map(([bench, items]) => [
      bench,
      items
        .filter((x) => x.line)
        .sort((a, b) => Number(b.alive) - Number(a.alive) || a.team - b.team)
        .slice(0, maxPerBenchmark),
    ]),
  );
}

function printProgress(label, progress) {
  const t = progress.totals;
  const scale = loadScale();
  const activeBenchmarks = Object.entries(scale.perBenchmark || {})
    .filter(([, n]) => (Number(n) | 0) > 0)
    .map(([b]) => b)
    .filter((b) => TASK_TOTALS[b]);
  const isSingleScope =
    activeBenchmarks.length > 0 &&
    activeBenchmarks.length < Object.keys(TASK_TOTALS).length;
  const activeTargetPass = activeBenchmarks.reduce(
    (sum, b) => sum + ((progress.byBenchmark[b] || emptyBenchmarkStats(b)).targetPass || 0),
    0,
  );
  const activePass = activeBenchmarks.reduce(
    (sum, b) => sum + ((progress.byBenchmark[b] || emptyBenchmarkStats(b)).pass || 0),
    0,
  );
  const targetText = isSingleScope
    ? " activeTargetPass=" +
      activeTargetPass +
      " activeRemaining=" +
      Math.max(0, activeTargetPass - activePass) +
      " activeTargetCoverage=" +
      pct(activeTargetPass ? activePass / activeTargetPass : null) +
      " overallTargetPass=" +
      t.targetPass
    : " targetPass=" + t.targetPass + " remaining=" + t.remainingToTarget + " targetCoverage=" + pct(t.targetCoverage);
  console.log(
    label +
      ": unique=" +
      t.uniqueTasks +
      " rawRows=" +
      t.rawRows +
      " pass=" +
      t.pass +
      " fail=" +
      t.fail +
      " skip=" +
      t.skip +
      targetText,
  );
  for (const b of Object.keys(TASK_TOTALS)) {
    const x = progress.byBenchmark[b] || emptyBenchmarkStats(b);
    console.log(
      "  " +
        b.padEnd(7) +
        " pass=" +
        String(x.pass).padStart(3) +
        "/" +
        String(x.targetPass).padEnd(3) +
        " unique=" +
        String(x.uniqueTasks).padStart(3) +
        " raw=" +
        String(x.rawRows).padStart(3) +
        " fail=" +
        String(x.fail).padStart(3) +
        " skip=" +
        String(x.skip).padStart(3) +
        " targetCoverage=" +
        pct(x.targetCoverage) +
        (x.cracked ? " cracked" : ""),
    );
  }
}

function pct(v) {
  return v == null ? "?" : (100 * Number(v)).toFixed(1) + "%";
}

function printStatus({ includeFleetLines = false, audit = false } = {}) {
  const state = loadJson(MATRIX_STATE, {});
  const matrix = matrixRuntimeSummary();
  const fleet = fleetHealth();
  const sinceMs = runStartMs();
  const start = sinceMs ? new Date(sinceMs).toISOString() : "?";
  const all = summarizeLedger({ freshOnly: true });
  const current = summarizeLedger({ sinceMs, freshOnly: true });
  const mem = memoryHealth();
  const rooms = roomHealth();
  const inflight = inflightHealth();
  const consciousness = loadJson(CONSCIOUSNESS, {});
  const fitness = computeFitness(current, mem);

  console.log("MATRIX status=" + (state.status || "unknown") + (state.status === "configured"
    ? " configuredAt=" + (state.configuredAt || "?") + " lastRunAt=" + start
    : " startedAt=" + start));
  console.log(
    "activeMatrix=" +
      (matrix.activeMatrixId || "?") +
      " runner=" +
      (matrix.activeRunnerScript ? matrix.activeRunnerScript.replace(CORE + "/", "") : "?") +
      " exists=" +
      matrix.activeExists,
  );
  console.log(
    "fleet alive=" +
      fleet.alive +
      "/" +
      fleet.teams +
      (fleet.completed ? " completed=" + fleet.completed : "") +
      " scale=" +
      JSON.stringify(fleet.scale.perBenchmark || {}),
  );
  for (const [b, x] of Object.entries(fleet.byBenchmark)) {
    console.log(
      "  " +
        b.padEnd(7) +
        " teams alive=" +
        x.alive +
        "/" +
        x.teams +
        (x.completed ? " completed=" + x.completed : ""),
    );
  }
  printProgress("current-run fresh", current);
  if (audit) printProgress("all-time fresh", all);
  console.log(
    "memory verifiedWins=" +
      mem.verifiedWins +
      " artifactless=" +
      mem.artifactlessWins +
      " withCode=" +
      mem.withCode +
      " withPatch=" +
      mem.withPatch +
      " withAnswer=" +
      mem.withAnswer,
  );
  console.log("rooms=" + rooms.rooms + " recent=" + rooms.recent.map((r) => r.file).join(","));
  if (inflight.tb2OfficialTests.length || inflight.tb2OtherCommands.length) {
    console.log(
      "inflight tb2 tests=" +
        inflight.tb2OfficialTests.length +
        (inflight.tb2OfficialTests[0] ? " oldest=" + inflight.tb2OfficialTests[0].etime + " pid=" + inflight.tb2OfficialTests[0].pid : "") +
        " otherCommands=" +
        inflight.tb2OtherCommands.length,
    );
  }
  console.log("fitness current=" + fitness.score + " penalties=" + JSON.stringify(fitness.penalties));
  const v2 = loadJson(MATRIX_V2_MISSION, null);
  if (v2 && v2.protocol) {
    const openQuestions = (() => {
      const rows = escalationRows();
      const answered = new Set(rows.filter((r) => r && r.kind === "answer" && r.id).map((r) => r.id));
      return rows.filter((r) => r && r.kind !== "answer" && r.id && !answered.has(r.id)).length;
    })();
    console.log(
      "matrix-v2 maxParallel=" +
        (v2.maxParallelProcesses || "?") +
        " planned=" +
        (v2.plannedProcesses || "?") +
        " logicalSlots=" +
        (v2.plannedLogicalSlots || "?") +
        " taskWorkers=" +
        (v2.taskWorkerProcesses || 0) +
        " complexity=" +
        (v2.complexity || "?") +
        " selectedBenchmarks=" +
        (Array.isArray(v2.selectedBenchmarks) ? v2.selectedBenchmarks.join(",") : "") +
        " openQuestions=" +
        openQuestions,
    );
  }
  if (consciousness && consciousness.updatedAt) {
    console.log(
      "shared-consciousness updatedAt=" +
        consciousness.updatedAt +
        " currentRunFreshVerifiedWins=" +
        (consciousness.currentRunFreshVerifiedWins ?? "?") +
        " unique=" +
        (consciousness.currentRunFreshLedgerRows ?? "?") +
        " raw=" +
        (consciousness.currentRunFreshRawLedgerRows ?? "?"),
    );
  }

  const signals = recentTeamSignals(audit ? 3 : 1);
  console.log("recent team signals:");
  const signalBenchmarks = [...new Set([...Object.keys(TASK_TOTALS), ...Object.keys(fleet.scale.perBenchmark || {}), ...Object.keys(signals)])];
  for (const b of signalBenchmarks) {
    const items = signals[b] || [];
    if (!items.length) {
      console.log("  " + b.padEnd(7) + " (no signal yet)");
      continue;
    }
    for (const item of items) {
      console.log("  " + b.padEnd(7) + "#" + item.team + " " + (item.alive ? "alive" : "dead") + " " + item.line);
    }
  }

  if (includeFleetLines) runFleet("status");
}

function cmdAudit() {
  printStatus({ audit: true, includeFleetLines: flag("--fleet") });
}

function cmdHelp() {
  console.log(`usage: node omega-matrix.mjs <command>

commands:
  init                       initialize omega_ctx/rsi-git and active matrix
  manifest [--activate]      create a full matrix manifest from the current source
  v2 --goal "..."            start Matrix v2: one mission entry, auto team plan
                              benchmark slots default to real global worker processes
                              use --allow-small-heavy-walls for sub-6h TB2/SWE canaries
  goal --goal "..."          add a live Matrix v2 mission without replacing history
  close-goal --id ID         mark stale Matrix goals terminal without hand-editing JSON
  compact-goals              bound open/terminal goal history with explicit lifecycle records
  feedback --issue "..."     add operator feedback as governance plus an active Matrix goal
  mutations                  list queued society-genome mutation work items
  enact-mutation --id ID     turn a queued society-genome mutation into a Matrix goal
  evaluate-mutation --id ID  record parent-vs-child mutation gate evidence
  questions                  list open Matrix v2 society questions/escalations
  answer --id q --answer "..." answer a Matrix v2 escalation and steer workers
  start [--goal "..."]       set matrix benchmark goal and restart the fleet
  steer --prompt "..."       append live governance for the running society
  status [--fleet]           compact live status, unique counters, traces, memory
  audit [--fleet]            deeper status with all-time counters
  architect --proposal "..." record a source-change proposal and gate decision
  propose-patch              write a source patch into a child Git lineage
  promote-source             activate a candidate source lineage as the next matrix; can require society-mutation evidence
  autopilot                  observe logs, enqueue Matrix repair goals, and optionally promote ready source lineages
  restart [--reason "..."]   restart the whole society version
  stop                       stop omega-org fleet processes

architect gate:
  source-patch promotion runs an isolated candidate smoke canary and activates
  only when syntax/path/canary/fitness/executed-proof gates are green. --force
  is recorded but cannot bypass evidence; protected amendments additionally
  require the operator-only --authorize-amendment flag.

source lineage:
  node omega-matrix.mjs propose-patch --patch-file patch.diff --rationale "..."
  node omega-matrix.mjs promote-source --proposal-id src-... --dry-run
  node omega-matrix.mjs promote-source --proposal-id src-... --society-mutation-id socmut-... --require-society-mutation --dry-run
  node omega-matrix.mjs promote-source --proposal-id src-... --restart
  node omega-matrix.mjs autopilot
  node omega-matrix.mjs autopilot --loop --promote --restart --interval-ms 30000
  node omega-matrix.mjs autopilot --no-wake-matrix

Matrix v2:
  node omega-matrix.mjs v2 --goal "build/fix/research ..." --max-parallel 8
  node omega-matrix.mjs v2 --goal "reach benchmarks" --benchmarks all --max-parallel 16
  node omega-matrix.mjs v2 --goal "tb2 canary" --benchmarks tb2 --max-parallel 17 --global-workers 16
  node omega-matrix.mjs goal --goal "also improve the memory translator"
  node omega-matrix.mjs close-goal --id matrix-v2-goal-... --status superseded
  node omega-matrix.mjs feedback --issue "oracle handoff is slow" --action "diagnose and propose a source patch"
  node omega-matrix.mjs mutations --limit 20
  node omega-matrix.mjs enact-mutation --id socmut-...
  node omega-matrix.mjs evaluate-mutation --id socmut-... --source-proposal-id src-... --run-paired
  node omega-matrix.mjs evaluate-mutation --id socmut-... --source-proposal-id src-... --parent-score 0.1 --child-score 0.2 --syntax-ok --smoke-ok --no-regression
  node omega-matrix.mjs questions
  node omega-matrix.mjs answer --id q-... --answer "..."
`);
}

mkdirSync(BRAIN, { recursive: true });
mkdirSync(CTX, { recursive: true });

// P-POLL ruling 51: freeze the built-in prototypes before reading the command (OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
await hardenRsiEntryPoint({ entry: "omega-matrix" });
const command = String(process.argv[2] || "status").toLowerCase();
if (command === "init") cmdInit();
else if (command === "manifest") cmdManifest();
else if (command === "v2" || command === "mission" || command === "run") cmdV2();
else if (command === "goal" || command === "add-goal") cmdAddGoal();
else if (command === "close-goal" || command === "complete-goal" || command === "resolve-goal") cmdCloseGoal();
else if (command === "compact-goals" || command === "prune-goals") cmdCompactGoals();
else if (command === "feedback" || command === "note" || command === "operator-feedback") cmdFeedback();
else if (command === "mutations" || command === "mutation-queue" || command === "society-mutations") societyMutationRuntime.cmdMutations();
else if (command === "enact-mutation" || command === "actuate-mutation") societyMutationRuntime.cmdEnactMutation();
else if (command === "evaluate-mutation" || command === "eval-mutation" || command === "mutation-eval") societyMutationRuntime.cmdEvaluateMutation();
else if (command === "questions" || command === "asks") cmdQuestions();
else if (command === "answer" || command === "reply") cmdAnswer();
else if (command === "start") cmdStart();
else if (command === "stop") cmdStop();
else if (command === "restart") cmdRestart();
else if (command === "steer") cmdSteer();
else if (command === "status") printStatus({ includeFleetLines: flag("--fleet") });
else if (command === "audit") cmdAudit();
else if (command === "architect" || command === "propose-source-change") cmdArchitect();
else if (command === "propose-patch" || command === "source-propose") cmdProposePatch();
else if (command === "promote-source" || command === "source-promote") cmdPromoteSource();
else if (command === "autopilot" || command === "closed-loop" || command === "self-sufficient") await cmdAutopilot();
else if (command === "seed-population" || command === "seed") cmdSeedPopulation();
else if (command === "restage") cmdRestage();
else if (command === "recombine") cmdRecombine();
else if (command === "evolve") cmdEvolve();
else if (command === "drive") cmdDrive();
else if (command === "help" || command === "--help" || command === "-h") cmdHelp();
else {
  console.error("unknown command: " + command);
  cmdHelp();
  process.exitCode = 2;
}
