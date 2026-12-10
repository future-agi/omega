// ============================================================================
// omega-fleet.mjs — the SOCIETY HIERARCHY. Launches a team per benchmark, with N sub-teams each, and each
// sub-team's society recurses into sub-/sub-sub-societies (grow-on-struggle + depth). So the structure is:
//
//   ORG (the mission)
//    ├─ GAIA team   → sub-teams (processes) → recursive societies (in-process)
//    ├─ ARC team    → sub-teams → recursive societies
//    ├─ SWE team    → …
//    ├─ FINANCE team
//    └─ TB2 team
//
// All sub-teams share the canonical BRAIN (compounding memory + forged tools);
// each has its OWN git lineage repo. Controlled by scale.json:
//   { perBenchmark:{gaia,arc,finance,swe,tb2}, depth, maxDepth, effort, maxTurns, gemCeil }
//
//   node omega-fleet.mjs start | stop | status
// ============================================================================
import "../components/policy-governance-secrets.mjs"; // FIRST (C3b): the operator's key passphrase leaves this process's environment before any other module runs
import { appendFileSync, readFileSync, writeFileSync, openSync, mkdirSync, statSync, writeSync, readSync, closeSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, relative, resolve } from "node:path";
import { matrixRuntimeSummary, readActiveMatrix, resolveActiveRunnerScript, resolveActiveAgentGenome, resolveActiveLineageRoster, matchAgentSlot, reconcileActiveMatrixToLiveRef, currentSourceLiveCommit, freshAgentsForMatrix, refuseViolatingBindings } from "./rsi-git-matrix.mjs";
import { lineageMemoryDir } from "../components/lineage-memory.mjs"; // A10: per-lineage brain dir (each genome's memory grows on its branch)
import { resolveOmegaCoreDist } from "../components/runtime-paths.mjs";
import { applyGenomePolicyEnv, genomeGovernanceLedgerFile, hardenRsiEntryPoint } from "./harden-process.mjs";
import { buildFleetTeams, summarizeFleetTopology } from "../components/fleet-topology.mjs";
import { assignGlobalWorkerLineage } from "../components/global-worker-lineage.mjs";
import { HEAVY_RUNTIME_MIN_MS, heavyRuntimeMs } from "../components/heavy-runtime-policy.mjs";
import { autopilotPromotionDecision } from "../components/autopilot-promotion-policy.mjs";
import { tb2OrphanWorkContainerDecision } from "../components/tb2-verifier-process-hygiene.mjs";
import { dropOperatorSecrets, dropScaleOperatorSwitches, governanceLedgerFile, selfRewriteFromEnvironment } from "../components/policy-governance.mjs";
const require = createRequire(import.meta.url);
const { spawn, execSync, spawnSync } = require("node:child_process");

// Persisted rotation counter so K global workers walk across all L lineages over restarts
// (explore all lineages, not just the top-K). Bumped once per full start / hot-restart of the
// 'all' lane; read (not bumped) when a single worker respawns via recover. Path is computed
// lazily because CTX is declared further down this module.
const globalLineageRotationFile = () => CTX + "/global-lineage-rotation.json";
function globalLineageRotationOffset() {
  try { return Math.max(0, Number(loadJSON(globalLineageRotationFile(), { offset: 0 }).offset) || 0); } catch { return 0; }
}
function bumpGlobalLineageRotation() {
  try { writeFileSync(globalLineageRotationFile(), JSON.stringify({ offset: globalLineageRotationOffset() + 1, updatedAt: new Date().toISOString() })); } catch {}
}
function existsSyncSafe(p) { try { return !!p && statSync(p) && true; } catch { return false; } }

// Resolve a global-society worker's DISTINCT genome lineage (shared by both spawn paths —
// start()'s inline loop and spawnTeamProcess). Returns the bound agent or null (non-global
// teams / no matching lineage → caller keeps the default matchAgentSlot agent).
function bindGlobalWorkerLineage(t, activeMatrix) {
  if (!isGlobalTeam(t) || !activeMatrix || !Array.isArray(activeMatrix.agents)) return null;
  // ANCESTRY FILTER (2026-07-03 review fix): only lineages whose commit descends from the
  // manifest's sourceCommit are bindable — same rule resolveActiveRunnerScript/-AgentEnv/
  // -LineageRoster apply. Without it, a resync/demotion that moves rsi/source/live leaves
  // stale pre-resync worktrees bound and running OLD code stamped with NEW provenance.
  const fresh = freshAgentsForMatrix(activeMatrix);
  if (!fresh.length) return null;
  return assignGlobalWorkerLineage(
    fresh, teamBenchmarks(t),
    Number(t.benchTeamId) || 0, Math.max(1, Number(t.benchTeams) || 1),
    globalLineageRotationOffset(),
  );
}
// C3b round 3: every binding resolver above and below (matchAgentSlot, freshAgentsForMatrix, resolveActive*) leaves out a
// genome with an uncleared policy violation in the governance ledger. Each spawn names the genomes refused for its team
// in the team log and flags them in the ledger (stage "fleet-bind").
function logRefusedBindings(out, activeMatrix, selector, t, gid) {
  let refused = [];
  try { refused = refuseViolatingBindings(activeMatrix, selector, { context: { team: t.bench + "-" + t.benchTeamId, gid } }); } catch {}
  for (const r of refused) { try { writeSync(out, "[fleet] refused genome " + r.genomeId + " for team " + t.bench + "-" + t.benchTeamId + " (gid " + gid + "): " + r.reason + "\n"); } catch {} }
  return refused;
}
// Apply a bound lineage's identity (agent id + policy env) to a spawn env. No-op when null.
function applyGlobalLineageEnv(env, lineage, out, gid) {
  if (!lineage) return false;
  env.OMEGA_MATRIX_AGENT_ID = lineage.agentId || env.OMEGA_MATRIX_AGENT_ID || "";
  // Only the names GENOME_POLICY_ENV_ALLOWED lists reach its runner; any other variable is dropped, logged in the team log, and recorded in CTX's governance ledger as a policy violation of the lineage.
  applyGenomePolicyEnv(env, lineage.policy && lineage.policy.env, { source: "lineage " + lineage.agentId, genomeId: lineage.agentId, ledgerFile: genomeGovernanceLedgerFile(CTX), log: (text) => { try { if (out) writeSync(out, "[fleet] " + text); else process.stderr.write(text); } catch {} } });
  try { if (out) writeSync(out, "[fleet] global worker gid=" + gid + " bound to lineage " + lineage.agentId + " (variant " + lineage.variant + ", rotationOffset " + globalLineageRotationOffset() + ")\n"); } catch {}
  return true;
}

// Apply the per-agent genome "policy" env (the seed variation channel) as FINAL overrides, so each agent-type's branch runs
// with its own code+config while sharing brain/tools. Only the names GENOME_POLICY_ENV_ALLOWED lists reach its runner; any other variable is dropped, logged on stderr, and recorded in CTX's governance ledger as a policy violation of the genome.
function applyAgentEnv(env, selector) {
  const genome = resolveActiveAgentGenome(selector) || {};
  return applyGenomePolicyEnv(env, genome.env, { source: "the active agent genome " + genome.agentId, genomeId: genome.agentId, ledgerFile: genomeGovernanceLedgerFile(CTX), log: (text) => process.stderr.write(text) });
}

// A10: when per-lineage memory is enabled (OMEGA_RSI_LINEAGE_MEMORY=1), point this genome at its OWN brain dir so its
// memory grows on its branch (tools stay shared via the forge store). Default-off → the shared brain stays the default.
function applyLineageMemory(env, agent) {
  if (process.env.OMEGA_RSI_LINEAGE_MEMORY === "1" && agent && agent.agentId) {
    const baseDir = env.OMEGA_BRAIN_DIR || BRAIN;
    const brainDir = lineageMemoryDir(baseDir, agent.agentId);
    env.OMEGA_LINEAGE_MEMORY_ENABLED = "1";
    env.OMEGA_LINEAGE_MEMORY_AGENT_ID = agent.agentId;
    env.OMEGA_LINEAGE_MEMORY_BASE_DIR = baseDir;
    env.OMEGA_LINEAGE_MEMORY_DIR = brainDir;
    env.OMEGA_BRAIN_DIR = brainDir;
  }
  return env;
}

const RUNS = dirname(fileURLToPath(import.meta.url));                  // <repo>/rsi/runtime
const LIVE_REPO = process.env.OMEGA_LIVE_REPO || resolve(RUNS, "../.."); // <repo> (the omega repo root)
const CORE_ROOT = process.env.OMEGA_CORE_ROOT || dirname(LIVE_REPO);    // <core>
const CTX = process.env.OMEGA_CTX || resolve(CORE_ROOT, "omega_ctx");   // shared, outside the repo
const BRAIN = process.env.OMEGA_BRAIN_DIR || (RUNS + "/omega-brain");
const ORG = RUNS + "/omega-org.mjs";
const CORE_DIST = resolveOmegaCoreDist({ liveRepo: LIVE_REPO, coreRoot: CORE_ROOT });
const SCALE = BRAIN + "/scale.json";
const PIDS = CTX + "/omega-fleet.pids.json";
const RUN_START = CTX + "/omega-fleet.run-start.json";
const ACTIVE_LEASES = BRAIN + "/active-task-leases.json";
mkdirSync(CTX, { recursive: true });
const loadJSON = (f, d) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return d; } };
const isPidAlive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
function cleanupActiveTaskLeases(reason = "fleet-maintain", { clearAll = false } = {}) {
  const doc = loadJSON(ACTIVE_LEASES, {});
  const leases = doc && doc.leases && typeof doc.leases === "object" ? doc.leases : {};
  const runStartedAt = loadJSON(RUN_START, {}).startedAt || "";
  const now = Date.now();
  const next = {};
  const dropped = [];
  for (const [key, rec] of Object.entries(leases)) {
    const why = clearAll ? "clear-all"
      : (rec && rec.runStartedAt && runStartedAt && rec.runStartedAt !== runStartedAt) ? "stale-run"
      : !isPidAlive(rec && rec.pid) ? "dead-pid"
      : Number(rec && rec.expiresAtMs || 0) <= now ? "expired"
      : "";
    if (why) dropped.push({ key, owner: rec && rec.owner, pid: rec && rec.pid, reason: why });
    else next[key] = rec;
  }
  if (dropped.length || clearAll) {
    writeFileSync(ACTIVE_LEASES, JSON.stringify({ protocol: "omega-active-task-leases/v1", updatedAt: new Date().toISOString(), leases: next }, null, 2));
    try { appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "fleet-active-lease-cleanup", reason, dropped }) + "\n"); } catch {}
  }
  return dropped;
}
// weighted by task-count + difficulty: gaia 165→3, arc 120(hard)→4, finance 27→2, swe 4→1, tb2 89→2  = 12 teams
const DEFAULT = { perBenchmark: { gaia: 3, arc: 4, finance: 2, swe: 1, tb2: 2 }, depth: 2, maxDepth: 4, effort: "high", maxTurns: 1000, gemCeil: 120, perSubtaskMs: 120000, budgetMs: 300000, heavyWallMs: 21600000, heavyBudgetMs: 21600000, popGenerations: 2, selfHeal: true };
// RULING 89 (c) (C3b round 2): OMEGA_ORG_SELF_REWRITE comes from this process's environment only (omega-matrix
// --self-rewrite sets it there). A scale.json selfRewrite is dropped here, logged and recorded in the governance ledger.
const scale = () => {
  const raw = dropScaleOperatorSwitches(loadJSON(SCALE, {}), {
    scaleFile: SCALE, ledgerFile: governanceLedgerFile(CTX), log: (text) => process.stderr.write(text),
  }).scale;
  const s = { ...DEFAULT, ...raw };
  const exact = raw.matrixVersion === "v2" || raw.perBenchmarkExact === true;
  s.perBenchmark = exact ? { ...(raw.perBenchmark || {}) } : { ...DEFAULT.perBenchmark, ...(raw.perBenchmark || {}) };
  // scale.json allowSmallHeavyWalls:true lets heavyWallMs go below the 6h floor (2026-07-03:
  // 90min, so a single heavy task can't eat a multi-hour tail). Set the env flag HERE, before
  // the clamp below AND before any worker spawn (workers inherit process.env), so it's honored
  // in one place instead of threaded through both spawn paths.
  if (s.allowSmallHeavyWalls === true && !process.env.OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS) {
    process.env.OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS = "1";
  }
  s.heavyWallMs = heavyRuntimeMs(s.heavyWallMs, { benchmark: "swe", env: process.env, fallback: HEAVY_RUNTIME_MIN_MS });
  s.heavyBudgetMs = heavyRuntimeMs(s.heavyBudgetMs, { benchmark: "swe", env: process.env, fallback: HEAVY_RUNTIME_MIN_MS });
  return s;
};
const alive = () => loadJSON(PIDS, []).filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const teamList = (s) => buildFleetTeams(s, { env: process.env });
const teamLog = (t) => CTX + "/omega-team-" + t.bench + "-" + t.benchTeamId + ".log";
const isGlobalTeam = (t) => !!(t && (t.globalSociety || t.federatedGlobalSociety || t.societyMode === "global-society" || t.societyMode === "federated-global-society-worker" || t.bench === "all" || t.bench === "global"));
const teamBenchmarks = (t) => {
  if (isGlobalTeam(t)) return Array.isArray(t.selectedBenchmarks) ? t.selectedBenchmarks.map(String).filter(Boolean) : [];
  return t && t.bench ? [String(t.bench)] : [];
};
const teamIncludesBench = (t, bench) => teamBenchmarks(t).includes(String(bench));
const teamIncludesAny = (t, benches) => (benches || []).some((bench) => teamIncludesBench(t, bench));
const isSharedSocietyTeam = (t) => t && (t.societyMode === "single-society" || t.societyMode === "global-society" || t.societyMode === "federated-global-society-worker");
const logicalSlots = (t) => Math.max(1, Number(t && (t.populationSlots || t.benchTeams) || 1));
function positiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function contextWindowTokensForTeam(s, t) {
  const configured = positiveInt(s && (s.contextWindowMaxTokens || s.orgContextWindowMaxTokens));
  if (configured) return configured;
  if (t && t.bench === "matrix") return 1000000;
  if (teamIncludesAny(t, ["tb2", "swe"])) return 1000000;
  return 1000000;
}
const orgBenchmarkForTeam = (t) => isGlobalTeam(t) ? "" : t.bench;
const safePart = (x) => String(x || "live").replace(/[^A-Za-z0-9_.-]/g, "_");
const teamToolCwd = (matrixId, t, gid) => resolve(CTX, "tool-runs", safePart(matrixId), t.bench + "-" + t.benchTeamId + "-gid" + gid);
const teamRuntimeCwd = (matrixId, t, gid) => t.bench === "matrix"
  ? (process.env.OMEGA_MATRIX_TOOL_CWD || LIVE_REPO)
  : teamToolCwd(matrixId, t, gid);
const heavyRuntimeEnvForTeam = (s, t) => {
  const out = {};
  if (!teamIncludesAny(t, ["tb2", "swe"])) return out;
  const wallMsNumber = Math.max(60000, Number(s && s.heavyWallMs) || DEFAULT.heavyWallMs);
  const budgetMsNumber = Math.max(60000, Number(s && s.heavyBudgetMs) || Number(s && s.heavyWallMs) || DEFAULT.heavyBudgetMs);
  const wallMs = String(wallMsNumber);
  const budgetMs = String(budgetMsNumber);
  const specialistMsNumber = Math.max(60000, Math.min(600000, Math.floor(wallMsNumber / 6)));
  const specialistToolMsNumber = Math.min(wallMsNumber, specialistMsNumber + 30000);
  for (const bench of ["tb2", "swe"]) {
    if (!teamIncludesBench(t, bench)) continue;
    const upper = bench.toUpperCase();
    const defaults = {
      ["OMEGA_ORG_CELL_ROLE_" + upper + "_WALL_MS"]: wallMs,
      ["OMEGA_ORG_CELL_ROLE_" + upper + "_TURNS"]: "256",
      ["OMEGA_ORG_ROTATION_" + upper + "_MEMBER_WALL_MS"]: wallMs,
      ["OMEGA_ORG_ROTATION_" + upper + "_TASK_CELL_WALL_MS"]: wallMs,
      ["OMEGA_ORG_ROTATION_" + upper + "_FINALIZE_MS"]: wallMs,
      ["OMEGA_ORG_ORACLE_" + upper + "_WALL_MS"]: budgetMs,
      OMEGA_ORG_SPECIALIST_MS: String(specialistMsNumber),
      OMEGA_ORG_SPECIALIST_TOOL_MS: String(specialistToolMsNumber),
      OMEGA_ORG_SPECIALIST_TURNS: "32",
    };
    for (const [key, value] of Object.entries(defaults)) out[key] = process.env[key] || value;
  }
  return out;
};
const lineageSelector = (t, gid) => ({
  role: isGlobalTeam(t) ? "global" : t.bench,
  roles: isGlobalTeam(t) ? teamBenchmarks(t) : undefined,
  benchTeamId: Number.isFinite(Number(t.populationSlotId)) ? Number(t.populationSlotId) : Number(t.benchTeamId || 0),
  benchTeams: logicalSlots(t),
  populationSlots: logicalSlots(t),
  slotId: gid,
});
// The lineages a team's runner may run its members as, which it gets in OMEGA_MATRIX_LINEAGE_ROSTER_JSON. Each lineage's policy env
// travels there with only the names GENOME_POLICY_ENV_ALLOWED lists: any other variable is dropped, logged in the team log and recorded
// in CTX's governance ledger, as where it is applied, so its value does not reach the runner as data either.
function lineageRosterForTeam(t, out) {
  return resolveActiveLineageRoster({
    role: isGlobalTeam(t) ? "global" : t.bench,
    roles: isGlobalTeam(t) ? teamBenchmarks(t) : undefined,
    populationSlots: logicalSlots(t),
    benchTeams: logicalSlots(t),
  }).map((lineage) => {
    const policyEnv = lineage && lineage.policy && lineage.policy.env;
    if (!policyEnv || typeof policyEnv !== "object") return lineage;
    const env = applyGenomePolicyEnv({}, policyEnv, { source: "the lineage roster entry " + lineage.agentId, genomeId: lineage.agentId, ledgerFile: genomeGovernanceLedgerFile(CTX), log: (text) => { try { if (out) writeSync(out, "[fleet] " + text); else process.stderr.write(text); } catch {} } });
    return { ...lineage, policy: { ...lineage.policy, env } };
  });
}
const writeMatrixLine = (fd, matrix, orgScript, agent, roster, t) => {
  const rosterText = roster && roster.length ? " lineages=" + roster.map((r) => r.agentId + ":" + r.variant).join(",") : "";
  const benchText = isGlobalTeam(t) ? " benchmarks=" + teamBenchmarks(t).join(",") : "";
  writeSync(fd, "[matrix] id=" + ((matrix && matrix.matrixId) || "live") + " runner=" + orgScript + (agent ? " genome=" + agent.agentId : "") + " mode=" + (t.societyMode || "legacy") + " populationSlots=" + logicalSlots(t) + benchText + rosterText + "\n");
};
const runnerScriptForTeam = (selector, roster, t) => {
  if (isSharedSocietyTeam(t) && roster && roster.length > 1) return resolveActiveRunnerScript(null) || ORG;
  return resolveActiveRunnerScript(selector) || ORG;
};
export function runnerSafetyPreflight(runnerScript) {
  const runner = String(runnerScript || "");
  const failures = [];
  let source = "";
  try { source = readFileSync(runner, "utf8"); } catch { failures.push("runner unreadable"); }
  const required = [
    ["forged code default-off", "FORGE_CODE_EXECUTION_ON"],
    ["unsafe forge double opt-in", "OMEGA_FORGE_UNSAFE_IN_PROCESS"],
    ["host Python default-off", "HOST_PYTHON_EXECUTION_ON"],
    ["container-scoped refutation", "benchmarkExecutor"],
    ["owner-checked state lock", "withSyncFileLock"],
    ["fatal exception handling", "terminateOnFatalProcessError"],
    ["behavioral startup preflight", "--startup-preflight-selftest"],
  ];
  for (const [name, marker] of required) if (!source.includes(marker)) failures.push(name);
  const componentDir = resolve(dirname(runner), "../components");
  const readinessPath = resolve(componentDir, "candidate-oracle-readiness.mjs");
  let readiness = "";
  try { readiness = readFileSync(readinessPath, "utf8"); } catch { failures.push("candidate readiness unreadable"); }
  const readinessImplementation = readiness.replace(/\nif\s*\(process\.argv\[1\][\s\S]*$/, "");
  if (/process\.argv\.includes\(\s*["']--selftest["']\s*\)/.test(readinessImplementation)) failures.push("candidate readiness differs between selftest and production");

  let behavioralPreflight = { ran: false, status: null };
  if (failures.length === 0) {
    const env = {
      ...process.env,
      OMEGA_LIVE_REPO: LIVE_REPO,
      OMEGA_CORE_ROOT: CORE_ROOT,
      OMEGA_CORE_DIST: CORE_DIST,
      OMEGA_CTX: CTX,
      OMEGA_BRAIN_DIR: BRAIN,
      OMEGA_CANONICAL_RUNS: RUNS,
      OMEGA_ORG_AUDIT_LEDGER: "/dev/null",
      OMEGA_ORG_LEDGER: "/dev/null",
      OMEGA_ORG_RECALL_LEDGER: "/dev/null",
      OMEGA_BRAIN_SQLITE: "0",
      OMEGA_BRAIN_CONSOLIDATE: "0",
      OMEGA_ORG_DEBUG: "0",
    };
    for (const key of [
      "OMEGA_ALLOW_HOST_EXEC",
      "OMEGA_FORGE_CODE_EXECUTION",
      "OMEGA_FORGE_UNSAFE_IN_PROCESS",
      "OMEGA_FORGE_SANDBOX",
      "OMEGA_FORGE_UNSAFE_LOCAL_SANDBOX",
      "OMEGA_ALLOW_HOST_PYTHON",
      "OMEGA_UNSAFE_HOST_PYTHON",
    ]) delete env[key];
    const result = spawnSync(process.execPath, [runner, "--startup-preflight-selftest"], {
      cwd: LIVE_REPO,
      env,
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const output = String(result.stdout || "") + "\n" + String(result.stderr || "");
    behavioralPreflight = { ran: true, status: result.status };
    if (result.error) failures.push("behavioral startup preflight error: " + String(result.error.message || result.error).slice(0, 180));
    else if (result.status !== 0) failures.push("behavioral startup preflight exited " + String(result.status));
    else if (!output.includes("[startup-preflight-selftest] ALL PASS")) failures.push("behavioral startup preflight produced no PASS witness");
  }
  return { ok: failures.length === 0, runner, failures, behavioralPreflight };
}

function activeRunnerSafetyPreflight() {
  const active = readActiveMatrix();
  const paths = new Set([resolveActiveRunnerScript(null) || ORG]);
  for (const agent of (active ? freshAgentsForMatrix(active) : [])) {
    if (agent && agent.runnerScript) paths.add(agent.runnerScript);
  }
  const checks = [...paths].map(runnerSafetyPreflight);
  return { ok: checks.every((check) => check.ok), checks };
}
const currentTeamLines = (t, startedAt) => {
  try {
    const lines = readFileSync(teamLog(t), "utf8").trim().split("\n").map((x) => x.replace(/\x1b\[[0-9;]*m/g, ""));
    const marker = "] " + startedAt + " bench=" + t.bench + " sub-team=" + t.benchTeamId + "/";
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes(marker)) return lines.slice(i);
    }
    return lines;
  } catch { return []; }
};
const teamCompleted = (t, startedAt) => currentTeamLines(t, startedAt).some((x) => /===== STOPPED =====/.test(x));
const killExisting = () => {
  try { execSync("pkill -CONT -f '[o]mega-org.mjs' 2>/dev/null"); } catch {}
  try { execSync("pkill -TERM -f '[o]mega-org.mjs' 2>/dev/null"); } catch {}
  let waited = 0;
  while (waited < 10) {
    try {
      const output = execSync("pgrep -f '[o]mega-org.mjs' 2>/dev/null").toString().trim();
      if (!output) break;
    } catch {
      break;
    }
    try { execSync("sleep 1"); } catch {}
    waited += 1;
  }
  try { execSync("pkill -KILL -f '[o]mega-org.mjs' 2>/dev/null"); } catch {}
};
const parseEtimeSec = (s) => {
  const text = String(s || "").trim();
  const m = text.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return NaN;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const mins = Number(m[3] || 0);
  const secs = Number(m[4] || 0);
  return (((days * 24 + hours) * 60 + mins) * 60) + secs;
};
const killOrphanBenchmarkWork = () => {
  const staleSec = Math.max(1800, Number(process.env.OMEGA_TB2_ORPHAN_EXEC_KILL_SEC || 14400));
  let ps = "";
  let ageMode = "etimes";
  try {
    ps = execSync("ps -axo pid=,etimes=,command= 2>/dev/null", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  } catch {
    ageMode = "etime";
    try { ps = execSync("ps -axo pid=,etime=,command= 2>/dev/null", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }); } catch { return; }
  }
  for (const line of ps.split("\n")) {
    if (!/docker\s+exec\b/.test(line) || !/omega-tb2-work-/.test(line)) continue;
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const age = ageMode === "etimes" ? Number(m[2]) : parseEtimeSec(m[2]);
    if (!Number.isFinite(pid) || !Number.isFinite(age) || age < staleSec) continue;
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
  // Work containers outlive their `docker exec` clients. Remove only containers
  // carrying Omega TB2 work labels whose recorded omega-org owner is no longer
  // an alive omega-org process; unrelated and live-owner containers fail closed.
  const listed = spawnSync("docker", ["ps", "-q", "--filter", "label=omega.rsi=tb2", "--filter", "label=omega.kind=work"], { encoding: "utf8", timeout: 20000 });
  const removed = [];
  for (const id of String(listed.stdout || "").split(/\s+/).filter(Boolean)) {
    const inspected = spawnSync("docker", ["inspect", "--format", "{{json .Config.Labels}}", id], { encoding: "utf8", timeout: 10000 });
    if (inspected.status !== 0) continue;
    let labels = null;
    try { labels = JSON.parse(String(inspected.stdout || "").trim()); } catch { continue; }
    const ownerPid = Number(labels && labels["omega.pid"]);
    let ownerAlive = false;
    if (Number.isFinite(ownerPid) && ownerPid > 0 && isAlive(ownerPid)) {
      const owner = spawnSync("ps", ["-p", String(ownerPid), "-o", "command="], { encoding: "utf8", timeout: 5000 });
      ownerAlive = owner.status === 0 && /node\s+.*omega-org\.mjs\b/.test(String(owner.stdout || ""));
    }
    const decision = tb2OrphanWorkContainerDecision({ labels, ownerAlive });
    if (!decision.remove) continue;
    const rm = spawnSync("docker", ["rm", "-f", id], { encoding: "utf8", timeout: 30000 });
    if (rm.status === 0) removed.push({ id, ownerPid: decision.ownerPid, task: labels["omega.task"] || "" });
  }
  if (removed.length) {
    console.log("cleaned dead-owner TB2 work container(s): " + removed.map((item) => item.id.slice(0, 12) + (item.task ? ":" + item.task : "")).join(","));
    try { appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "fleet-orphan-work-container-cleanup", removed }) + "\n"); } catch {}
  }
  return removed;
};
const killOrphanPythonKernels = () => {
  const staleSec = Math.max(600, Number(process.env.OMEGA_PY_ORPHAN_KILL_SEC || 1800));
  let ps = "";
  let ageMode = "etimes";
  try {
    ps = execSync("ps -axo pid=,ppid=,etimes=,command= 2>/dev/null", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  } catch {
    ageMode = "etime";
    try { ps = execSync("ps -axo pid=,ppid=,etime=,command= 2>/dev/null", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }); } catch { return; }
  }
  let killed = 0;
  for (const line of ps.split("\n")) {
    if (!/futureagi\/\.venv\/bin\/python\s+-u\s+-c\s+import sys, base64/.test(line)) continue;
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const age = ageMode === "etimes" ? Number(m[3]) : parseEtimeSec(m[3]);
    if (!Number.isFinite(pid) || ppid !== 1 || !Number.isFinite(age) || age < staleSec) continue;
    try { process.kill(pid, "SIGTERM"); killed++; } catch {}
  }
  if (killed) console.log("cleaned stale orphan python kernel(s): " + killed);
};
const childPids = (pid) => {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return [];
  try {
    return execSync("pgrep -P " + n + " 2>/dev/null || true", { encoding: "utf8" })
      .trim().split(/\s+/).filter(Boolean).map(Number).filter((x) => Number.isFinite(x) && x > 0);
  } catch { return []; }
};
const descendantPids = (pid) => {
  const root = Number(pid);
  if (!Number.isFinite(root) || root <= 0) return [];
  const seen = new Set([root]);
  const out = [];
  const stack = [root];
  while (stack.length) {
    const parent = stack.pop();
    for (const child of childPids(parent)) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      stack.push(child);
    }
  }
  return out;
};
const signalProcessGroup = (pid, signal) => {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(-n, signal); return true; } catch { return false; }
};
const terminateProcessTree = (pid) => {
  const root = Number(pid);
  if (!Number.isFinite(root) || root <= 0) return;
  signalProcessGroup(root, "SIGTERM");
  const ids = [...descendantPids(root).reverse(), root].filter((x) => Number.isFinite(x) && x > 0);
  for (const id of ids) { try { process.kill(id, "SIGTERM"); } catch {} }
  try { execSync("sleep 1"); } catch {}
  signalProcessGroup(root, "SIGKILL");
  const hardIds = [...new Set([...descendantPids(root).reverse(), ...ids])];
  for (const id of hardIds) { if (isAlive(id)) { try { process.kill(id, "SIGKILL"); } catch {} } }
};
const killOrphanSweProEvaluators = ({ force = false } = {}) => {
  const staleSec = Math.max(600, Number(process.env.OMEGA_SWE_ORPHAN_EVAL_KILL_SEC || 1800));
  let ps = "";
  let ageMode = "etimes";
  try {
    ps = execSync("ps -axo pid=,ppid=,etimes=,command= 2>/dev/null", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  } catch {
    ageMode = "etime";
    try { ps = execSync("ps -axo pid=,ppid=,etime=,command= 2>/dev/null", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }); } catch { return 0; }
  }
  let killed = 0;
  for (const line of ps.split("\n")) {
    if (!/swe_pro_eval_one\.py\b/.test(line) || !/\.swe-pro-eval\/omega-swe-pro-/.test(line)) continue;
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const age = ageMode === "etimes" ? Number(m[3]) : parseEtimeSec(m[3]);
    if (!Number.isFinite(pid)) continue;
    if (!force && (ppid !== 1 || !Number.isFinite(age) || age < staleSec)) continue;
    try { process.kill(pid, "SIGTERM"); killed++; } catch {}
  }
  if (killed) console.log("cleaned stale SWE-Pro evaluator(s): " + killed);
  return killed;
};
const killUntrackedOrgProcesses = (allowedPids = loadJSON(PIDS, [])) => {
  if (process.env.OMEGA_FLEET_SKIP_UNTRACKED_KILL === "1") return [];
  const allowed = new Set((allowedPids || []).map(Number).filter((x) => Number.isFinite(x) && x > 0));
  let ps = "";
  try { ps = execSync("ps -axo pid=,etime=,command= 2>/dev/null", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }); } catch { return []; }
  // GRACE PERIOD (2026-07-03 review fix): a worker spawned by a concurrent restart-bench may
  // not be in the caller's (stale) pids snapshot yet — never reap a process younger than the
  // grace window, so PIDS read/write races degrade to a delayed reap instead of murdering a
  // freshly spawned lineage worker mid-task.
  const graceSec = Math.max(0, Number(process.env.OMEGA_FLEET_UNTRACKED_GRACE_SEC || 180));
  const killed = [];
  for (const line of ps.split("\n")) {
    if (!/node\s+.*omega-org\.mjs\b/.test(line)) continue;
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ageSec = parseEtimeSec(m[2]);
    // CANARY EXEMPTION (2026-07-03, age-bounded per review): fitness/smoke canary candidates
    // run omega-org from a proposal worktree as children of the autopilot one-shot — never in
    // the pids file. Without the exemption every 10-min recover pulse murdered in-flight
    // canaries (observed live: pid 92758). But an UNBOUNDED exemption made a hung canary
    // permanently unreapable — so it expires after the canary-lifetime ceiling.
    const canaryMaxSec = Math.max(3600, Number(process.env.OMEGA_FLEET_CANARY_MAX_SEC || 8 * 3600));
    if (m[3].includes("/rsi-git/worktrees/source/") && (!Number.isFinite(ageSec) || ageSec < canaryMaxSec)) continue;
    if (!Number.isFinite(pid) || pid <= 0 || allowed.has(pid)) continue;
    if (Number.isFinite(ageSec) && ageSec < graceSec) continue;
    terminateProcessTree(pid);
    killed.push(pid);
  }
  if (killed.length) {
    try { appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "fleet-untracked-org-kill", killed }) + "\n"); } catch {}
    console.log("FLEET KILLED " + killed.length + " untracked omega-org worker(s): " + killed.join(","));
  }
  return killed;
};
const killStaleLiveTeams = (teams, pids, startedAt) => {
  if (process.env.OMEGA_FLEET_STALE_LOG_RECOVER === "0") return [];
  // LIVE benches in the default allowlist (2026-07-03 root-cause fix): the old default
  // `gaia,arc,finance` matched nothing in the running topology (matrix/tb2/swe/all), so the only
  // liveness check was a structural no-op — a livelocked swe worker sat 10.5h and nothing killed it.
  // THRESHOLD 30min→75min (2026-07-03 22:00, false-positive fix): at 16 workers a SWE cell blocks
  // SILENTLY inside a slow synchronous SWE-under-QEMU eval (NodeBB: redis + mocha under amd64
  // emulation) for >30min emitting no log lines — the 30min threshold was killing PRODUCTIVE workers
  // mid-eval and wiping their candidate pools (pools don't rehydrate on respawn yet). 75min clears
  // the slowest observed eval while still catching a genuine wedge (those sat for HOURS) well under
  // the heavy wall; recover() respawns on the next pulse.
  const staleSec = Math.max(300, Number(process.env.OMEGA_FLEET_STALE_LOG_KILL_SEC || 4500));
  const allowed = new Set(String(process.env.OMEGA_FLEET_STALE_LOG_BENCHES || "all,matrix,tb2,swe,gaia,arc,finance")
    .split(",").map((x) => x.trim()).filter(Boolean));
  const now = Date.now();
  const killed = [];
  for (let i = 0; i < teams.length; i++) {
    const t = teams[i];
    const pid = Number(pids[i]);
    if (teamCompleted(t, startedAt)) continue;
    if (!allowed.has(t.bench) || !isAlive(pid)) continue;
    let ageSec = 0;
    try { ageSec = Math.floor((now - statSync(teamLog(t)).mtimeMs) / 1000); } catch { continue; }
    if (!Number.isFinite(ageSec) || ageSec < staleSec) continue;
    terminateProcessTree(pid);
    killed.push({ gid: i, bench: t.bench, team: t.benchTeamId, pid, logStaleSec: ageSec });
  }
  if (killed.length) {
    try { appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "fleet-stale-kill", killed, staleSec }) + "\n"); } catch {}
    console.log("FLEET STALE-KILLED " + killed.length + " live slot(s) with no recent log output.");
    for (const r of killed) console.log("  " + r.bench.padEnd(8) + "#" + r.team + " gid=" + r.gid + " oldPid=" + r.pid + " stale=" + r.logStaleSec + "s");
  }
  return killed;
};

function spawnTeamProcess(s, t, gid, total, startedAt, label = "fleet-recover") {
  const out = openSync(teamLog(t), "a");
  writeSync(out, "\n[" + label + "] " + startedAt + " bench=" + t.bench + " sub-team=" + t.benchTeamId + "/" + t.benchTeams + " global-team=" + gid + "/" + total + "\n");
  const activeMatrix = readActiveMatrix();
  const _sel = lineageSelector(t, gid);
  logRefusedBindings(out, activeMatrix, _sel, t, gid);
  // GENOME BINDING (2026-07-03): a global-society worker binds to a DISTINCT lineage
  // (was: all K workers collapsed onto one agentId, so fitness never split per lineage).
  // Worker j → lineage (j + rotationOffset*K) mod L, quota-weighted, rotation walking all
  // lineages across restarts. This is what gives replication/restaging a real signal.
  let _agent = matchAgentSlot(activeMatrix && activeMatrix.agents, _sel);
  // IDENTITY = CODE (2026-07-03 review fix): a lineage binding is only valid when its OWN
  // runner actually runs. If the worktree is pruned/missing, drop the binding entirely —
  // stamping OMEGA_MATRIX_AGENT_ID for code that didn't run corrupts fitness attribution.
  let _globalLineage = bindGlobalWorkerLineage(t, activeMatrix);
  if (_globalLineage && !(_globalLineage.runnerScript && existsSyncSafe(_globalLineage.runnerScript))) {
    writeSync(out, "[fleet] global worker gid=" + gid + " lineage " + _globalLineage.agentId + " worktree missing — binding dropped (no identity without its code)\n");
    _globalLineage = null;
  }
  if (_globalLineage) _agent = _globalLineage;
  const _lineageRoster = lineageRosterForTeam(t, out);
  const orgScript = _globalLineage ? _globalLineage.runnerScript : runnerScriptForTeam(_sel, _lineageRoster, t);
  const safety = runnerSafetyPreflight(orgScript);
  if (!safety.ok) {
    writeSync(out, "[fleet] REFUSED unsafe runner " + orgScript + " missing=" + safety.failures.join(",") + "\n");
    closeSync(out);
    return null;
  }
  const toolCwd = teamRuntimeCwd(activeMatrix && activeMatrix.matrixId, t, gid);
  mkdirSync(toolCwd, { recursive: true });
  writeMatrixLine(out, activeMatrix, orgScript, _agent, _lineageRoster, t);
  const env = { ...process.env,
    TEAM_ID: String(gid), NUM_TEAMS: String(total),
    OMEGA_MATRIX_ID: (activeMatrix && activeMatrix.matrixId) || "",
    OMEGA_MATRIX_SOURCE_COMMIT: (activeMatrix && activeMatrix.sourceCommit) || currentSourceLiveCommit() || "",
    OMEGA_MATRIX_RUNNER_SCRIPT: orgScript,
    OMEGA_LIVE_REPO: process.env.OMEGA_LIVE_REPO || LIVE_REPO,
    OMEGA_CORE_ROOT: process.env.OMEGA_CORE_ROOT || CORE_ROOT,
    OMEGA_CORE_DIST: CORE_DIST,
    OMEGA_CTX: process.env.OMEGA_CTX || CTX,
    OMEGA_TOOL_CWD: process.env.OMEGA_TOOL_CWD || toolCwd,
    OMEGA_CANONICAL_RUNS: process.env.OMEGA_CANONICAL_RUNS || RUNS,
    OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR || BRAIN,
    // Research-grounded memory path: durable activation store + surprise salience + dry-run
    // consolidation. omega-org fail-softs to the legacy insight reader if the backend is unavailable.
    OMEGA_BRAIN_SQLITE: process.env.OMEGA_BRAIN_SQLITE || "1",
    OMEGA_BRAIN_SURPRISE: process.env.OMEGA_BRAIN_SURPRISE || "1",
    OMEGA_BRAIN_CONSOLIDATE: process.env.OMEGA_BRAIN_CONSOLIDATE || "1",
    OMEGA_GOVERNANCE_FILE: process.env.OMEGA_GOVERNANCE_FILE || (RUNS + "/governance-feedback.md"),
    OMEGA_ORG_LEDGER: process.env.OMEGA_ORG_LEDGER || (RUNS + "/omega-org.ledger.jsonl"),
    OMEGA_ORG_AUDIT_LEDGER: process.env.OMEGA_ORG_AUDIT_LEDGER || (RUNS + "/omega-org.audit.jsonl"),
    OMEGA_ORG_RECALL_LEDGER: process.env.OMEGA_ORG_RECALL_LEDGER || (RUNS + "/omega-org.recall.jsonl"),
    OMEGA_ORG_MESH_FILE: process.env.OMEGA_ORG_MESH_FILE || (RUNS + "/omega-org.mesh.json"),
    OMEGA_ORG_BENCHMARK: orgBenchmarkForTeam(t), OMEGA_ORG_SELECTED_BENCHMARKS: teamBenchmarks(t).join(","), OMEGA_BENCH_TEAMS: String(t.benchTeams), OMEGA_BENCH_TEAM_ID: String(t.benchTeamId),
    OMEGA_MATRIX_SOCIETY_MODE: t.societyMode || "legacy-sharded",
    OMEGA_FLEET_TEAM_KEY: t.bench + "-" + t.benchTeamId,
    OMEGA_MATRIX_POPULATION_SLOTS: String(logicalSlots(t)),
    OMEGA_MATRIX_POPULATION_SLOT_IDS: JSON.stringify(t.populationSlotIds || [t.benchTeamId]),
    OMEGA_MATRIX_LINEAGE_ROSTER_JSON: JSON.stringify(_lineageRoster || []),
    OMEGA_ORG_WORKBOARD_WIDTH: process.env.OMEGA_ORG_WORKBOARD_WIDTH || (t.bench === "matrix" ? "" : String(Math.min(24, logicalSlots(t)))),
    OMEGA_ORG_WORKBOARD_MAX: process.env.OMEGA_ORG_WORKBOARD_MAX || (t.bench === "matrix" ? "" : String(Math.min(24, logicalSlots(t)))),
    OMEGA_FLEET_RUN_STARTED_AT: startedAt,
    OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS: process.env.OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS || String(contextWindowTokensForTeam(s, t)),
    OMEGA_ORG_DEBUG: "1", OMEGA_GEM_EFFORT: (process.env.OMEGA_GEM_EFFORT || "high"), OMEGA_ORG_MAXTURNS: String(s.maxTurns),
    OMEGA_ORG_GAIA_MAXTURNS: process.env.OMEGA_ORG_GAIA_MAXTURNS || ((s.matrixVersion === "v2" || s.matrixV2) && teamIncludesBench(t, "gaia") ? "12" : "64"),
    OMEGA_ORG_DEPTH: String(s.depth), OMEGA_ORG_MAXDEPTH: String(s.maxDepth),
    OMEGA_GEM_CEIL: String(s.gemCeil),
    // P34 SOLVE attempt: finance tasks are heavy multi-step SEC analysis (download filings → parse → DCF/LBO math →
    // exact format). Members hit the 2-min wall 140× before converging → 0 fresh solves. Give finance a 10-min wall +
    // 20-min budget so a member can actually finish the analysis. (Testable: does finance fresh-solve start landing?)
    OMEGA_ORG_BUDGET_MS: (teamIncludesBench(t, "finance") ? "1200000" : String(s.budgetMs)), OMEGA_ORG_LIGHT_BUDGET_MS: (teamIncludesBench(t, "finance") ? "1200000" : String(s.budgetMs)), OMEGA_ORG_PER_SUBTASK_MS: (teamIncludesBench(t, "finance") ? "600000" : String(s.perSubtaskMs)), OMEGA_ORG_LIGHT_WALL_MS: (teamIncludesBench(t, "finance") ? "600000" : String(s.perSubtaskMs)),
    OMEGA_ORG_ARC_WALL_MS: process.env.OMEGA_ORG_ARC_WALL_MS || (teamIncludesBench(t, "arc") ? String(Math.max(600000, Number(s.perSubtaskMs || 0))) : String(s.perSubtaskMs)),
    OMEGA_ORG_EXIT_ON_MEMBER_WALL: process.env.OMEGA_ORG_EXIT_ON_MEMBER_WALL || (teamIncludesBench(t, "arc") ? "0" : "1"),
    OMEGA_ORG_HEAVY_WALL_MS: String(s.heavyWallMs), OMEGA_ORG_HEAVY_BUDGET_MS: String(s.heavyBudgetMs),
    OMEGA_ORG_HEAVY_NESTED_AGENT_MS: process.env.OMEGA_ORG_HEAVY_NESTED_AGENT_MS || String(s.heavyWallMs),
    ...heavyRuntimeEnvForTeam(s, t),
    OMEGA_ORG_ACTIVE_LEASE_MS: process.env.OMEGA_ORG_ACTIVE_LEASE_MS || (teamIncludesAny(t, ["tb2", "swe"]) ? String(s.heavyBudgetMs) : "1200000"),
    OMEGA_ORG_PRESSURE: "1",
    OMEGA_ORG_DECOMPOSE: "1",
    OMEGA_ORG_FRESH_COVERAGE: process.env.OMEGA_ORG_FRESH_COVERAGE || "1",
    OMEGA_ORG_FRESH_COVERAGE_WINDOW_H: process.env.OMEGA_ORG_FRESH_COVERAGE_WINDOW_H || "1",
    OMEGA_ORG_RECALL_PROBE_TASKS: process.env.OMEGA_ORG_RECALL_PROBE_TASKS || "0",
    // ARC solvers often call propose_solution early, then spend minutes in the RSI loop
    // before certify sees the candidate. Early certify lets the execution oracle ledger
    // verified ARC wins immediately without changing the final oracle gate.
    OMEGA_ORG_EARLY_CERTIFY: process.env.OMEGA_ORG_EARLY_CERTIFY || (teamIncludesAny(t, ["arc", "swe", "tb2"]) || ((s.matrixVersion === "v2" || s.matrixV2) && teamIncludesBench(t, "gaia")) ? "1" : "0"),
    OMEGA_ORG_SINGLE_PASS_BENCHES: process.env.OMEGA_ORG_SINGLE_PASS_BENCHES || (teamIncludesBench(t, "arc") ? "arc,gaia,finance" : "gaia,finance"),
    OMEGA_ORG_TRIANGULATE: process.env.OMEGA_ORG_TRIANGULATE || (teamIncludesBench(t, "arc") ? "1" : "0"),
    OMEGA_ORG_TRIANGULATION_AGENT_MS: process.env.OMEGA_ORG_TRIANGULATION_AGENT_MS || (teamIncludesBench(t, "arc") ? "45000" : (teamIncludesAny(t, ["tb2", "swe"]) ? String(s.heavyWallMs) : "90000")),
    OMEGA_ORG_SURVIVAL: "1",
    OMEGA_ORG_DISTILL_FAILURES: "1",
    OMEGA_ORG_PEER_TRACE: "1",
    OMEGA_ORG_TEAM_ROOMS: "1",
    OMEGA_ORG_MENTORSHIP: "1",
    OMEGA_ORG_ARC_TTA: process.env.OMEGA_ORG_ARC_TTA ?? "1",
    OMEGA_ORG_ARC_PREFLIGHT_CODEGEN: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN || "0",
    OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_SEEDS: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_SEEDS || (teamIncludesBench(t, "arc") ? "2" : "1"),
    OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_CONC: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_CONC || (teamIncludesBench(t, "arc") ? "2" : "1"),
    OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_AGENT_MS: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_AGENT_MS || (teamIncludesBench(t, "arc") ? "75000" : "30000"),
    OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_MS: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_MS || (teamIncludesBench(t, "arc") ? "90000" : "30000"),
    OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_ROUNDS: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_ROUNDS || (teamIncludesBench(t, "arc") ? "1" : "1"),
    OMEGA_ORG_ARC_PREFLIGHT_TTA: process.env.OMEGA_ORG_ARC_PREFLIGHT_TTA || "0",
    OMEGA_ORG_ARC_PREFLIGHT_TTA_MS: process.env.OMEGA_ORG_ARC_PREFLIGHT_TTA_MS || (teamIncludesBench(t, "arc") ? "360000" : "120000"),
    OMEGA_ORG_ARC_TTA_SEEDS: process.env.OMEGA_ORG_ARC_TTA_SEEDS || (teamIncludesBench(t, "arc") ? "3" : "1"),
    OMEGA_ORG_ARC_TTA_AGENT_MS: process.env.OMEGA_ORG_ARC_TTA_AGENT_MS || (teamIncludesBench(t, "arc") ? "45000" : "30000"),
    OMEGA_ARC_TTA_AUG_CONC: process.env.OMEGA_ARC_TTA_AUG_CONC || (teamIncludesBench(t, "arc") ? "2" : "1"),
    OMEGA_ORG_ARC_FORCE_FINALIZE: process.env.OMEGA_ORG_ARC_FORCE_FINALIZE || (teamIncludesBench(t, "arc") ? "1" : "0"),
    // P29: tb2/swe heavy builds (compile-compcert, make-doom-for-mips, compile-* etc.) timed out at the 60s
    // FINALIZE step ("member-finalize:lead timeout") even with a long member wall — the final build+grade needs
    // far more than 1min. Give heavy benches a 6hr finalize so a passing heavy build actually gets graded+saved.
    OMEGA_ORG_FINALIZE_MS: process.env.OMEGA_ORG_FINALIZE_MS || (teamIncludesAny(t, ["tb2", "swe"]) ? "21600000" : (teamIncludesBench(t, "arc") ? "120000" : "60000")),
    OMEGA_ORG_ARC_RUNPY_AUDIT: process.env.OMEGA_ORG_ARC_RUNPY_AUDIT || (teamIncludesBench(t, "arc") ? "1" : "0"),
    OMEGA_ORG_POP_GENERATIONS: String(Math.max(2, Number(s.popGenerations || 0))),
    OMEGA_ORG_SELF_HEAL: s.selfHeal === false ? "0" : "1",
    OMEGA_ORG_SELF_REWRITE: selfRewriteFromEnvironment(process.env),   // the environment's only
    OMEGA_ORG_DIRECT_SELF_REWRITE: process.env.OMEGA_ORG_DIRECT_SELF_REWRITE || "0",
    OMEGA_PY_MEM_MB: "1536",
    OMEGA_OR_MAX_FALLBACKS: String(process.env.OMEGA_OR_MAX_FALLBACKS ?? s.openRouterFallbacks ?? 0),
    OMEGA_FORGE_SELFHEAL: "1",
    PYTHONPATH: CTX + "/pyguard" + (process.env.PYTHONPATH ? ":" + process.env.PYTHONPATH : "") };
  if (s.matrixVersion === "v2" || s.matrixV2) {
    env.OMEGA_MATRIX_V2 = "1";
    env.OMEGA_ORG_PERSIST_FLEET = process.env.OMEGA_ORG_PERSIST_FLEET || "1";
    env.OMEGA_ORG_MATRIX_ROLE = t.bench === "matrix" ? "mission" : "benchmark";
  }
  if (s.peerRounds !== undefined) env.OMEGA_ORG_PEER_ROUNDS = String(s.peerRounds);
  if (teamIncludesBench(t, "finance")) {
    env.OMEGA_FINANCE_ALLOW_PROXY = process.env.OMEGA_FINANCE_ALLOW_PROXY || "0";
  }
  env.OMEGA_MATRIX_AGENT_ID = (_agent && _agent.agentId) || "";
  // A bound global worker IS a specific genome: apply ITS policy env so lineages differ.
  if (!applyGlobalLineageEnv(env, _globalLineage, out, gid)
      && !((isSharedSocietyTeam(t)) && _lineageRoster && _lineageRoster.length > 1)) {
    applyAgentEnv(env, _sel);
  }
  applyLineageMemory(env, _agent);
  const child = spawn(process.execPath, [orgScript], { env, cwd: toolCwd, stdio: ["ignore", out, out], detached: true });
  child.unref();
  return child.pid;
}

function start() {
  // Reconcile first, while the current fleet is still alive. The reconcile path
  // preflights the prospective runner before activating it; the second check
  // below covers the final active manifest and any fresh lineage runners.
  const reconciliation = reconcileToLiveRef("fleet-start");
  if (!reconciliation || reconciliation.ok !== true) {
    console.error("REFUSED FLEET START: live source reconciliation failed before process shutdown: " + String(reconciliation && reconciliation.reason || "unknown reconciliation failure"));
    process.exitCode = 1;
    return;
  }
  const safety = activeRunnerSafetyPreflight();
  if (!safety.ok) {
    console.error("REFUSED FLEET START: active runner safety preflight failed.");
    for (const check of safety.checks.filter((entry) => !entry.ok)) console.error("  " + check.runner + " missing=" + check.failures.join(","));
    process.exitCode = 1;
    return;
  }
  killExisting();
  killOrphanBenchmarkWork();
  killOrphanSweProEvaluators({ force: true });
  try { require("node:fs").rmSync(CTX + "/omega-org.stop", { force: true }); } catch {}
  bumpGlobalLineageRotation();   // walk global workers to the next lineage window each full start
  const startedAt = new Date().toISOString();
  writeFileSync(RUN_START, JSON.stringify({ startedAt }));
  cleanupActiveTaskLeases("fleet-start");
  const s = scale(); const teams = teamList(s); const TOTAL = teams.length || 1;
  const topo = summarizeFleetTopology(s, teams);
  console.log("Launching FLEET: " + TOTAL + " society process(es) across " + Object.keys(s.perBenchmark).length + " benchmarks " + JSON.stringify(s.perBenchmark) + " topology=" + JSON.stringify(topo.byBench));
  console.log("  depth=" + s.depth + " maxDepth=" + s.maxDepth + " effort=high maxTurns=" + s.maxTurns + " gemCeil=" + s.gemCeil + " popGenerations=" + Math.max(2, Number(s.popGenerations || 0)) + " (shared cap ÷ " + TOTAL + ")");
  const pids = [];
	  teams.forEach((t, gid) => {
	    const out = openSync(CTX + "/omega-team-" + t.bench + "-" + t.benchTeamId + ".log", "a");
	    writeSync(out, "\n[fleet-start] " + startedAt + " bench=" + t.bench + " sub-team=" + t.benchTeamId + "/" + t.benchTeams + " global-team=" + gid + "/" + TOTAL + "\n");
	    const activeMatrix = readActiveMatrix();
	    const _sel = lineageSelector(t, gid);
	    logRefusedBindings(out, activeMatrix, _sel, t, gid);
	    let _agent = matchAgentSlot(activeMatrix && activeMatrix.agents, _sel);
	    // IDENTITY = CODE: binding is only valid when the lineage's own runner runs (see spawnTeamProcess).
	    let _globalLineage = bindGlobalWorkerLineage(t, activeMatrix);
	    if (_globalLineage && !(_globalLineage.runnerScript && existsSyncSafe(_globalLineage.runnerScript))) {
	      writeSync(out, "[fleet] global worker gid=" + gid + " lineage " + _globalLineage.agentId + " worktree missing — binding dropped (no identity without its code)\n");
	      _globalLineage = null;
	    }
	    if (_globalLineage) _agent = _globalLineage;
	    const _lineageRoster = lineageRosterForTeam(t, out);
	    const orgScript = _globalLineage ? _globalLineage.runnerScript : runnerScriptForTeam(_sel, _lineageRoster, t);
	    const toolCwd = teamRuntimeCwd(activeMatrix && activeMatrix.matrixId, t, gid);
	    mkdirSync(toolCwd, { recursive: true });
	    writeMatrixLine(out, activeMatrix, orgScript, _agent, _lineageRoster, t);
	    const env = { ...process.env,
	      TEAM_ID: String(gid), NUM_TEAMS: String(TOTAL),
	      OMEGA_MATRIX_ID: (activeMatrix && activeMatrix.matrixId) || "",
	      OMEGA_MATRIX_SOURCE_COMMIT: (activeMatrix && activeMatrix.sourceCommit) || currentSourceLiveCommit() || "",
	      OMEGA_MATRIX_RUNNER_SCRIPT: orgScript,
	      OMEGA_LIVE_REPO: process.env.OMEGA_LIVE_REPO || LIVE_REPO,
	      OMEGA_CORE_ROOT: process.env.OMEGA_CORE_ROOT || CORE_ROOT,
	      OMEGA_CORE_DIST: CORE_DIST,
	      OMEGA_CTX: process.env.OMEGA_CTX || CTX,
	      OMEGA_TOOL_CWD: process.env.OMEGA_TOOL_CWD || toolCwd,
	      OMEGA_CANONICAL_RUNS: process.env.OMEGA_CANONICAL_RUNS || RUNS,
	      OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR || BRAIN,
	      // Research-grounded memory path: durable activation store + surprise salience + dry-run
	      // consolidation. omega-org fail-softs to the legacy insight reader if the backend is unavailable.
	      OMEGA_BRAIN_SQLITE: process.env.OMEGA_BRAIN_SQLITE || "1",
	      OMEGA_BRAIN_SURPRISE: process.env.OMEGA_BRAIN_SURPRISE || "1",
	      OMEGA_BRAIN_CONSOLIDATE: process.env.OMEGA_BRAIN_CONSOLIDATE || "1",
	      OMEGA_GOVERNANCE_FILE: process.env.OMEGA_GOVERNANCE_FILE || (RUNS + "/governance-feedback.md"),
	      OMEGA_ORG_LEDGER: process.env.OMEGA_ORG_LEDGER || (RUNS + "/omega-org.ledger.jsonl"),
	      OMEGA_ORG_AUDIT_LEDGER: process.env.OMEGA_ORG_AUDIT_LEDGER || (RUNS + "/omega-org.audit.jsonl"),
	      OMEGA_ORG_RECALL_LEDGER: process.env.OMEGA_ORG_RECALL_LEDGER || (RUNS + "/omega-org.recall.jsonl"),
	      OMEGA_ORG_MESH_FILE: process.env.OMEGA_ORG_MESH_FILE || (RUNS + "/omega-org.mesh.json"),
	      OMEGA_ORG_BENCHMARK: orgBenchmarkForTeam(t), OMEGA_ORG_SELECTED_BENCHMARKS: teamBenchmarks(t).join(","), OMEGA_BENCH_TEAMS: String(t.benchTeams), OMEGA_BENCH_TEAM_ID: String(t.benchTeamId),
	      OMEGA_MATRIX_SOCIETY_MODE: t.societyMode || "legacy-sharded",
	      OMEGA_FLEET_TEAM_KEY: t.bench + "-" + t.benchTeamId,
	      OMEGA_MATRIX_POPULATION_SLOTS: String(logicalSlots(t)),
	      OMEGA_MATRIX_POPULATION_SLOT_IDS: JSON.stringify(t.populationSlotIds || [t.benchTeamId]),
	      OMEGA_MATRIX_LINEAGE_ROSTER_JSON: JSON.stringify(_lineageRoster || []),
	      OMEGA_ORG_WORKBOARD_WIDTH: process.env.OMEGA_ORG_WORKBOARD_WIDTH || (t.bench === "matrix" ? "" : String(Math.min(24, logicalSlots(t)))),
	      OMEGA_ORG_WORKBOARD_MAX: process.env.OMEGA_ORG_WORKBOARD_MAX || (t.bench === "matrix" ? "" : String(Math.min(24, logicalSlots(t)))),
	      OMEGA_FLEET_RUN_STARTED_AT: startedAt,
	      OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS: process.env.OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS || String(contextWindowTokensForTeam(s, t)),
    OMEGA_ORG_DEBUG: "1", OMEGA_GEM_EFFORT: (process.env.OMEGA_GEM_EFFORT || "high"), OMEGA_ORG_MAXTURNS: String(s.maxTurns),
    OMEGA_ORG_GAIA_MAXTURNS: process.env.OMEGA_ORG_GAIA_MAXTURNS || ((s.matrixVersion === "v2" || s.matrixV2) && teamIncludesBench(t, "gaia") ? "12" : "64"),
      OMEGA_ORG_DEPTH: String(s.depth), OMEGA_ORG_MAXDEPTH: String(s.maxDepth),
      OMEGA_GEM_CEIL: String(s.gemCeil),
    // P34 SOLVE attempt: finance tasks are heavy multi-step SEC analysis (download filings → parse → DCF/LBO math →
    // exact format). Members hit the 2-min wall 140× before converging → 0 fresh solves. Give finance a 10-min wall +
    // 20-min budget so a member can actually finish the analysis. (Testable: does finance fresh-solve start landing?)
	    OMEGA_ORG_BUDGET_MS: (teamIncludesBench(t, "finance") ? "1200000" : String(s.budgetMs)), OMEGA_ORG_LIGHT_BUDGET_MS: (teamIncludesBench(t, "finance") ? "1200000" : String(s.budgetMs)), OMEGA_ORG_PER_SUBTASK_MS: (teamIncludesBench(t, "finance") ? "600000" : String(s.perSubtaskMs)), OMEGA_ORG_LIGHT_WALL_MS: (teamIncludesBench(t, "finance") ? "600000" : String(s.perSubtaskMs)),
	      OMEGA_ORG_ARC_WALL_MS: process.env.OMEGA_ORG_ARC_WALL_MS || (teamIncludesBench(t, "arc") ? String(Math.max(600000, Number(s.perSubtaskMs || 0))) : String(s.perSubtaskMs)),
	      OMEGA_ORG_EXIT_ON_MEMBER_WALL: process.env.OMEGA_ORG_EXIT_ON_MEMBER_WALL || (teamIncludesBench(t, "arc") ? "0" : "1"),
	      OMEGA_ORG_HEAVY_WALL_MS: String(s.heavyWallMs), OMEGA_ORG_HEAVY_BUDGET_MS: String(s.heavyBudgetMs),
	      OMEGA_ORG_HEAVY_NESTED_AGENT_MS: process.env.OMEGA_ORG_HEAVY_NESTED_AGENT_MS || String(s.heavyWallMs),
	      ...heavyRuntimeEnvForTeam(s, t),
	      OMEGA_ORG_ACTIVE_LEASE_MS: process.env.OMEGA_ORG_ACTIVE_LEASE_MS || (teamIncludesAny(t, ["tb2", "swe"]) ? String(s.heavyBudgetMs) : "1200000"),
      OMEGA_ORG_PRESSURE: "1",
      OMEGA_ORG_DECOMPOSE: "1",
      OMEGA_ORG_FRESH_COVERAGE: process.env.OMEGA_ORG_FRESH_COVERAGE || "1",
    OMEGA_ORG_FRESH_COVERAGE_WINDOW_H: process.env.OMEGA_ORG_FRESH_COVERAGE_WINDOW_H || "1",
      OMEGA_ORG_RECALL_PROBE_TASKS: process.env.OMEGA_ORG_RECALL_PROBE_TASKS || "0",
      // ARC solvers often call propose_solution early, then spend minutes in the RSI loop
      // before certify sees the candidate. Early certify lets the execution oracle ledger
      // verified ARC wins immediately without changing the final oracle gate.
    OMEGA_ORG_EARLY_CERTIFY: process.env.OMEGA_ORG_EARLY_CERTIFY || (teamIncludesAny(t, ["arc", "swe", "tb2"]) || ((s.matrixVersion === "v2" || s.matrixV2) && teamIncludesBench(t, "gaia")) ? "1" : "0"),
      OMEGA_ORG_SINGLE_PASS_BENCHES: process.env.OMEGA_ORG_SINGLE_PASS_BENCHES || (teamIncludesBench(t, "arc") ? "arc,gaia,finance" : "gaia,finance"),
      OMEGA_ORG_TRIANGULATE: process.env.OMEGA_ORG_TRIANGULATE || (teamIncludesBench(t, "arc") ? "1" : "0"),
      OMEGA_ORG_TRIANGULATION_AGENT_MS: process.env.OMEGA_ORG_TRIANGULATION_AGENT_MS || (teamIncludesBench(t, "arc") ? "45000" : (teamIncludesAny(t, ["tb2", "swe"]) ? String(s.heavyWallMs) : "90000")),
      OMEGA_ORG_SURVIVAL: "1",
      OMEGA_ORG_DISTILL_FAILURES: "1",
      OMEGA_ORG_PEER_TRACE: "1",
      OMEGA_ORG_TEAM_ROOMS: "1",
      OMEGA_ORG_MENTORSHIP: "1",
      OMEGA_ORG_ARC_TTA: process.env.OMEGA_ORG_ARC_TTA ?? "1",
      OMEGA_ORG_ARC_PREFLIGHT_CODEGEN: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN || "0",
      OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_SEEDS: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_SEEDS || (teamIncludesBench(t, "arc") ? "2" : "1"),
      OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_CONC: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_CONC || (teamIncludesBench(t, "arc") ? "2" : "1"),
      OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_AGENT_MS: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_AGENT_MS || (teamIncludesBench(t, "arc") ? "75000" : "30000"),
      OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_MS: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_MS || (teamIncludesBench(t, "arc") ? "90000" : "30000"),
      OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_ROUNDS: process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_ROUNDS || (teamIncludesBench(t, "arc") ? "1" : "1"),
      OMEGA_ORG_ARC_PREFLIGHT_TTA: process.env.OMEGA_ORG_ARC_PREFLIGHT_TTA || "0",
      OMEGA_ORG_ARC_PREFLIGHT_TTA_MS: process.env.OMEGA_ORG_ARC_PREFLIGHT_TTA_MS || (teamIncludesBench(t, "arc") ? "360000" : "120000"),
      OMEGA_ORG_ARC_TTA_SEEDS: process.env.OMEGA_ORG_ARC_TTA_SEEDS || (teamIncludesBench(t, "arc") ? "3" : "1"),
      OMEGA_ORG_ARC_TTA_AGENT_MS: process.env.OMEGA_ORG_ARC_TTA_AGENT_MS || (teamIncludesBench(t, "arc") ? "45000" : "30000"),
      OMEGA_ARC_TTA_AUG_CONC: process.env.OMEGA_ARC_TTA_AUG_CONC || (teamIncludesBench(t, "arc") ? "2" : "1"),
      OMEGA_ORG_ARC_FORCE_FINALIZE: process.env.OMEGA_ORG_ARC_FORCE_FINALIZE || (teamIncludesBench(t, "arc") ? "1" : "0"),
      // P29: tb2/swe heavy builds (compile-compcert, make-doom-for-mips, compile-* etc.) timed out at the 60s
    // FINALIZE step ("member-finalize:lead timeout") even with a long member wall — the final build+grade needs
    // far more than 1min. Give heavy benches a 6hr finalize so a passing heavy build actually gets graded+saved.
    OMEGA_ORG_FINALIZE_MS: process.env.OMEGA_ORG_FINALIZE_MS || (teamIncludesAny(t, ["tb2", "swe"]) ? "21600000" : (teamIncludesBench(t, "arc") ? "120000" : "60000")),
      OMEGA_ORG_ARC_RUNPY_AUDIT: process.env.OMEGA_ORG_ARC_RUNPY_AUDIT || (teamIncludesBench(t, "arc") ? "1" : "0"),
      OMEGA_ORG_POP_GENERATIONS: String(Math.max(2, Number(s.popGenerations || 0))),
      OMEGA_ORG_SELF_HEAL: s.selfHeal === false ? "0" : "1",
      OMEGA_ORG_SELF_REWRITE: selfRewriteFromEnvironment(process.env),   // the environment's only
      OMEGA_ORG_DIRECT_SELF_REWRITE: process.env.OMEGA_ORG_DIRECT_SELF_REWRITE || "0",
      OMEGA_PY_MEM_MB: "1536",
      // OpenRouter overflow is an explicit opt-in. Live RSI traces showed 402
      // credit faults poisoning benchmark attempts when fleet forced it on.
      OMEGA_OR_MAX_FALLBACKS: String(process.env.OMEGA_OR_MAX_FALLBACKS ?? s.openRouterFallbacks ?? 0),
	      OMEGA_FORGE_SELFHEAL: "1",
	      PYTHONPATH: CTX + "/pyguard" + (process.env.PYTHONPATH ? ":" + process.env.PYTHONPATH : "") };
    if (s.matrixVersion === "v2" || s.matrixV2) {
      env.OMEGA_MATRIX_V2 = "1";
      env.OMEGA_ORG_PERSIST_FLEET = process.env.OMEGA_ORG_PERSIST_FLEET || "1";
      env.OMEGA_ORG_MATRIX_ROLE = t.bench === "matrix" ? "mission" : "benchmark";
    }
    if (s.peerRounds !== undefined) env.OMEGA_ORG_PEER_ROUNDS = String(s.peerRounds);
    if (teamIncludesBench(t, "finance")) {
      env.OMEGA_FINANCE_ALLOW_PROXY = process.env.OMEGA_FINANCE_ALLOW_PROXY || "0";
    }
	    env.OMEGA_MATRIX_AGENT_ID = (_agent && _agent.agentId) || "";
	    if (!applyGlobalLineageEnv(env, _globalLineage, out, gid)
	        && !((isSharedSocietyTeam(t)) && _lineageRoster && _lineageRoster.length > 1)) applyAgentEnv(env, _sel);
	    applyLineageMemory(env, _agent);
	    const child = spawn(process.execPath, [orgScript], { env, cwd: toolCwd, stdio: ["ignore", out, out], detached: true });
	    child.unref(); pids.push(child.pid);
	    console.log("  " + t.bench.padEnd(8) + " process " + t.benchTeamId + "/" + t.benchTeams + " mode=" + (t.societyMode || "legacy") + " populationSlots=" + logicalSlots(t) + " → pid " + child.pid + " runner=" + relative(CORE_ROOT, orgScript));
	  });
  writeFileSync(PIDS, JSON.stringify(pids));
  try { writeFileSync(resolve(CTX, "omega-org.pid"), String(pids[0])); } catch {}
  console.log("FLEET UP: " + TOTAL + " teams. status: node omega-fleet.mjs status");
}

function stop() {
  for (const pid of loadJSON(PIDS, [])) terminateProcessTree(pid);
  killExisting();
  killOrphanBenchmarkWork();
  killOrphanSweProEvaluators({ force: true });
  cleanupActiveTaskLeases("fleet-stop", { clearAll: true });
  writeFileSync(PIDS, "[]");
  console.log("FLEET STOPPED.");
}

// SINGLE SOURCE OF TRUTH: before a full fleet start, make the manifest (which
// resolveActiveRunnerScript reads) agree with the live git ref. Recovery remains
// pinned to its current manifest so it cannot create a mixed-version society.
// Disable full-start reconciliation with OMEGA_FLEET_RECONCILE=0.
function reconcileToLiveRef(label = "fleet") {
  if (process.env.OMEGA_FLEET_RECONCILE === "0") return { ok: true, reconciled: false, disabled: true, reason: "fleet reconciliation disabled" };
  try {
    const r = reconcileActiveMatrixToLiveRef({
      reason: label + ": reconcile manifest to live ref",
      runnerPreflight: runnerSafetyPreflight,
    });
    if (r && r.reconciled) console.log("[fleet] reconciled manifest to live ref " + String(r.to).slice(0, 10) + " (was " + String(r.from || "none").slice(0, 10) + ") -> " + r.runnerScript);
    else if (r && !r.ok) console.log("[fleet] reconcile skipped: " + r.reason);
    return r;
  } catch (e) {
    const reason = "reconcile error (kept existing manifest): " + String((e && e.message) || e).slice(0, 200);
    console.log("[fleet] " + reason);
    return { ok: false, reconciled: false, reason };
  }
}

function recover() {
  // Recovery must preserve the version already running. Reconciling here could
  // leave healthy slots on the old runner while respawning dead slots from a new
  // manifest, which is not one society version. A full fleet start owns source
  // reconciliation and whole-society replacement.
  const safety = activeRunnerSafetyPreflight();
  if (!safety.ok) {
    console.error("REFUSED FLEET RECOVERY: active runner safety preflight failed.");
    process.exitCode = 1;
    return;
  }
  killOrphanBenchmarkWork();
  killOrphanPythonKernels();
  killOrphanSweProEvaluators();
  cleanupActiveTaskLeases("fleet-recover");
  const s = scale();
  const teams = teamList(s);
  const total = teams.length || 1;
  const pids = loadJSON(PIDS, []);
  const startedAt = (() => {
    const marker = loadJSON(RUN_START, {});
    return marker && marker.startedAt ? marker.startedAt : new Date().toISOString();
  })();
  killStaleLiveTeams(teams, pids, startedAt);
  const recovered = [];
  const recoverCompleted = process.env.OMEGA_FLEET_RECOVER_COMPLETED === "1";
  for (let i = 0; i < teams.length; i++) {
    if (!recoverCompleted && teamCompleted(teams[i], startedAt)) continue;
    if (isAlive(pids[i])) continue;
    const pid = spawnTeamProcess(s, teams[i], i, total, startedAt);
    if (!pid) continue;
    pids[i] = pid;
    recovered.push({ gid: i, bench: teams[i].bench, team: teams[i].benchTeamId, pid });
  }
  writeFileSync(PIDS, JSON.stringify(pids.slice(0, teams.length)));
  killUntrackedOrgProcesses(pids.slice(0, teams.length));
  if (recovered.length) {
    try { appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "fleet-recover", recovered }) + "\n"); } catch {}
  }
  console.log("FLEET RECOVERED " + recovered.length + " dead slot(s).");
  for (const r of recovered) console.log("  " + r.bench.padEnd(8) + "#" + r.team + " gid=" + r.gid + " -> pid " + r.pid);
  runFleetPulse().catch((e) => console.log("[fleet-pulse] skipped: " + String(e && e.message || e).slice(0, 200)));
  runInfraWatchdog().catch((e) => console.log("[infra-watchdog] skipped: " + String(e && e.message || e).slice(0, 200)));
}

// ── INFRA WATCHDOG — heal the container infra the fleet grades on (thin driver). ────────────────────
// Decisions live in components/infra-watchdog.mjs (pure, selftested). Closes the 2026-07-03 gap:
// tb2/swe infra-skips (daemon EIO, OOM-killed graders, missing images) had NO self-heal — agents
// escalated "can the docker daemon be restarted?" to a human because no code could do it.
async function runInfraWatchdog() {
  if (process.env.OMEGA_INFRA_WATCHDOG === "0") return;
  const { planInfraWatchdog } = await import("../components/infra-watchdog.mjs");
  const stateFile = CTX + "/infra-watchdog.json";
  const probe = spawnSync("docker", ["version", "--format", "ok"], { timeout: 15000, encoding: "utf8" });
  const daemonHealthy = probe.status === 0;
  let ledgerRows = [];
  try {
    ledgerRows = readFileSync(RUNS + "/omega-org.ledger.jsonl", "utf8").split("\n").filter(Boolean).slice(-2000)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {}
  const plan = planInfraWatchdog({ daemonHealthy, ledgerRows, state: loadJSON(stateFile, {}), now: Date.now(), env: process.env });
  const event = (kind, extra) => { try { appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind, ...extra }) + "\n"); } catch {} };
  for (const a of plan.actions) {
    if (a.kind === "heal-daemon") {
      // colima restart kills every running container — the planner rate-limits this to 1/hour.
      const log = CTX + "/infra-heal.log";
      const child = spawn("/bin/bash", ["-c", "colima restart >> " + JSON.stringify(log) + " 2>&1"], { detached: true, stdio: "ignore" });
      child.unref();
      event("infra-heal-daemon", { reason: a.reason, healPid: child.pid });
      console.log("[infra-watchdog] HEAL: daemon probe failed -> colima restart spawned (pid " + child.pid + ")");
    } else if (a.kind === "prune-exited") {
      // Only omega-labeled EXITED containers — never running work, never unlabeled state.
      const ls = spawnSync("docker", ["ps", "-a", "--filter", "status=exited", "--filter", "label=omega.pid", "-q"], { timeout: 20000, encoding: "utf8" });
      const ids = String(ls.stdout || "").split("\n").map((x) => x.trim()).filter(Boolean);
      if (ids.length) spawnSync("docker", ["rm", ...ids], { timeout: 60000, encoding: "utf8" });
      event("infra-prune-exited", { reason: a.reason, pruned: ids.length, skipCount: a.skipCount });
      console.log("[infra-watchdog] pruned " + ids.length + " exited omega container(s): " + a.reason);
    } else if (a.kind === "advisory") {
      event("infra-watchdog-advisory", { reason: a.reason, skipCount: a.skipCount ?? plan.skipCount });
      console.log("[infra-watchdog] ADVISORY: " + a.reason);
    }
  }
  try { writeFileSync(stateFile, JSON.stringify(plan.state)); } catch {}
}

// ── FLEET PULSE — the periodic self-maintenance heartbeat (thin driver). ─────────────────────────────
// All DECISIONS live in components/fleet-pulse.mjs (pure, selftested): genome generation from measured
// fitness (A8), Wilson-confirmed post-promotion regression → demote-source, autopilot one-shot when the
// daemon is dead, and a keepalive loop so the pulse keeps firing. This driver only loads inputs and
// executes the planned actions; every step fails soft so recover() can never be broken by the pulse.
const PULSE_PID = CTX + "/fleet-pulse.pid";
const AUTOPILOT_PID = CTX + "/matrix-autopilot.pid";

function pidFileAlive(file) {
  try { return isAlive(Number(readFileSync(file, "utf8").trim())); } catch { return false; }
}
// Autonomous promotion switch — durable in scale.json (autopilotPromote:true|"gated")
// so an operator `fleet start` doesn't silently drop it; env OMEGA_AUTOPILOT_PROMOTE=0/1
// still overrides. The policy lives in a component so kill-switch behavior is selftested.
function autopilotPromotionState() {
  try { return autopilotPromotionDecision({ env: process.env, scale: scale() }); }
  catch { return { enabled: false, mode: "observe-only", reason: "policy-error" }; }
}
function fleetPulseEnv() {
  const env = { ...process.env };
  const promotion = autopilotPromotionState();
  if (promotion.enabled) env.OMEGA_AUTOPILOT_PROMOTE = "1";
  // Canary sample size: scale.json fitnessCanarySample (default 3 — one task makes the whole
  // promote/hold verdict hinge on a single coin-flip; 3 is the cheapest sample that lets the
  // McNemar-with-floor rule see a >=1-new-solve, 0-regression pattern instead of noise).
  if (promotion.enabled && !env.OMEGA_FITNESS_CANARY_SAMPLE) {
    let sample = 3;
    try { const c = Number(scale().fitnessCanarySample); if (Number.isFinite(c) && c >= 1) sample = Math.floor(c); } catch {}
    env.OMEGA_FITNESS_CANARY_SAMPLE = String(sample);
  }
  return env;
}
function fleetPulseEnvPrefix(env = process.env, names = ["OMEGA_PROMOTION_BAKE_MS", "OMEGA_FLEET_PULSE_SEC"]) {
  // NOTE: OMEGA_AUTOPILOT_PROMOTE / OMEGA_FITNESS_CANARY_SAMPLE are deliberately NOT baked —
  // promotion state must be re-derived from scale.json on every recover so the durable
  // autopilotPromote kill switch actually kills (a baked env would override it forever).
  return names
    .filter((name) => env[name] != null && String(env[name]) !== "")
    .map((name) => name + "=" + JSON.stringify(String(env[name])))
    .join(" ");
}

async function runFleetPulse() {
  if (process.env.OMEGA_FLEET_PULSE === "0") return;
  const { planFleetPulse } = await import("../components/fleet-pulse.mjs");
  const readJsonl = (file, max) => {
    try {
      return readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-max)
        .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  };
  const genomeFile = BRAIN + "/genome.json";
  const genomeState = loadJSON(genomeFile, { generation: 0, bestScores: {} });
  const plan = planFleetPulse({
    genomeState,
    ledgerRows: readJsonl(RUNS + "/omega-org.ledger.jsonl", Number(process.env.OMEGA_FLEET_PULSE_LEDGER_ROWS || 5000)),
    matrixEvents: readJsonl(BRAIN + "/matrix-events.jsonl", 3000),
    autopilotAlive: pidFileAlive(AUTOPILOT_PID),
    keepaliveAlive: pidFileAlive(PULSE_PID),
  });
  for (const action of plan.actions) {
    try {
      if (action.kind === "write-genome") {
        writeFileSync(genomeFile, JSON.stringify(action.genome, null, 1));
        appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "genome-generation", generation: action.genome.generation, observedScore: action.observedScore, reason: action.reason }) + "\n");
        console.log("[fleet-pulse] genome generation -> " + action.genome.generation + " (" + action.reason + ")");
      } else if (action.kind === "demote-source") {
        const { demoteActiveSource } = await import("./rsi-git-matrix.mjs");
        const demoted = demoteActiveSource({ reason: action.reason });
        appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "source-demotion", ok: demoted.ok, reason: action.reason, proposalId: action.proposalId, evidence: action.evidence, result: { ok: demoted.ok, reason: demoted.reason || null } }) + "\n");
        console.log("[fleet-pulse] REGRESSION CONFIRMED -> demote-source " + (demoted.ok ? "ok" : "FAILED: " + demoted.reason));
        if (demoted.ok) restartBench("matrix");
      } else if (action.kind === "run-autopilot-cycle") {
        const log = CTX + "/matrix-autopilot-oneshot.log";
        // Promotion remains controlled by autopilot-promotion-policy: scale.json can enable
        // gated self-promotion durably, while OMEGA_AUTOPILOT_PROMOTE=0 remains the hard
        // kill switch. Activation still runs the shared fail-closed source canary gate.
        const promotion = autopilotPromotionState();
        const promoteArgs = promotion.enabled ? ["--promote", "--restart"] : [];
        const child = spawn(process.execPath, [RUNS + "/omega-matrix.mjs", "autopilot", ...promoteArgs], {
          detached: true, stdio: ["ignore", openSync(log, "a"), openSync(log, "a")], cwd: LIVE_REPO, env: fleetPulseEnv(),
        });
        try { writeFileSync(AUTOPILOT_PID, String(child.pid)); } catch {}
        child.unref();
        console.log("[fleet-pulse] autopilot one-shot spawned (pid " + child.pid + ", promote=" + (promoteArgs.length ? "on/" + promotion.reason : "off/" + promotion.reason) + ")");
      } else if (action.kind === "start-keepalive") {
        const rawInterval = Number(process.env.OMEGA_FLEET_PULSE_SEC || 600);
        const intervalSec = Math.max(60, Number.isFinite(rawInterval) ? rawInterval : 600);
        // KILL-SWITCH INTEGRITY (2026-07-03 review fix): do NOT bake OMEGA_AUTOPILOT_PROMOTE /
        // OMEGA_FITNESS_CANARY_SAMPLE into the long-lived keepalive loop — a baked "1" would
        // override a later scale.json autopilotPromote:false forever (env wins in
        // autopilotPromotionState). Each recover invocation re-derives promotion state from
        // scale.json; only the pulse cadence is pinned into the loop.
        const prefix = fleetPulseEnvPrefix(process.env, ["OMEGA_FLEET_PULSE_SEC", "OMEGA_PROMOTION_BAKE_MS"]);
        const recover = (prefix ? prefix + " " : "") + "node " + JSON.stringify(RUNS + "/omega-fleet.mjs") + " recover";
        const script = "echo $$ > " + JSON.stringify(PULSE_PID) + "; while :; do sleep " + intervalSec + "; " + recover + " >> " + JSON.stringify(CTX + "/fleet-pulse.log") + " 2>&1; done";
        const child = spawn("/bin/bash", ["-c", script], { detached: true, stdio: "ignore", cwd: LIVE_REPO, env: process.env });
        child.unref();
        console.log("[fleet-pulse] keepalive loop started (every " + intervalSec + "s; promotion state re-read from scale.json each pulse)");
      }
    } catch (e) {
      console.log("[fleet-pulse] action " + action.kind + " failed soft: " + String(e && e.message || e).slice(0, 200));
    }
  }
  if (!plan.actions.length) console.log("[fleet-pulse] healthy: no actions (gen " + (genomeState.generation || 0) + ")");
}

// Thrash-guard state: a small dedicated file recording WHICH team slots (gids) the last
// hot-restart killed. Keying by gid overlap (not benchmark name) closes the 2026-07-03 review
// hole where `restart-bench tb2` / `restart-bench swe` / `restart-bench all` alternated past a
// name-keyed cooldown while killing the SAME global workers; a state file also cannot scroll
// out of a log tail under event churn the way the old matrix-events parse could.
const HOT_RESTART_STATE = () => CTX + "/last-hot-restart.json";
function lastHotRestartState() {
  const j = loadJSON(HOT_RESTART_STATE(), null);
  if (!j) return { history: [] };
  if (Array.isArray(j.history)) {
    return {
      history: j.history.map((h) => ({
        ts: h.ts || "",
        benchmark: h.benchmark || "",
        gids: Array.isArray(h.gids) ? h.gids.map(Number) : [],
      })),
    };
  }
  if (j.ts) {
    return {
      history: [{
        ts: j.ts,
        benchmark: j.benchmark || "",
        gids: Array.isArray(j.gids) ? j.gids.map(Number) : [],
      }],
    };
  }
  return { history: [] };
}
function recordHotRestart(target, gids) {
  try {
    const state = lastHotRestartState();
    const newRecord = { ts: new Date().toISOString(), benchmark: target, gids };
    const history = state.history || [];
    history.push(newRecord);
    const trimmedHistory = history.slice(-100);
    writeFileSync(HOT_RESTART_STATE(), JSON.stringify({ history: trimmedHistory }));
  } catch {}
}

// Graceful drain: SIGTERM the org process alone and give its drain handler time to
// checkpoint in-flight candidates (omega-org.mjs SIGTERM handler), THEN kill the tree.
function drainThenTerminate(pid, drainSec) {
  if (!isAlive(pid)) return { drained: false, waitedSec: 0 };
  try { process.kill(Number(pid), "SIGTERM"); } catch {}
  let waited = 0;
  while (waited < drainSec && isAlive(pid)) {
    try { execSync("sleep 1"); } catch {}
    waited += 1;
  }
  const drained = !isAlive(pid);
  if (!drained) terminateProcessTree(pid);
  return { drained, waitedSec: waited };
}

function restartBench(bench) {
  const target = String(bench || "").trim();
  if (!target) { console.error("usage: node omega-fleet.mjs restart-bench <benchmark> [--force]"); process.exitCode = 2; return; }
  const force = process.argv.includes("--force") || process.env.OMEGA_FLEET_FORCE_RESTART === "1";
  const s = scale();
  const teams = teamList(s);
  const total = teams.length || 1;
  const safety = activeRunnerSafetyPreflight();
  if (!safety.ok) {
    console.error("REFUSED FLEET RESTART: active runner safety preflight failed.");
    process.exitCode = 1;
    return;
  }
  // Which team slots would THIS restart kill? (needed by the guard AND the restart loop)
  const targetGids = teams.map((t, i) => (t.bench === target || (isGlobalTeam(t) && teamIncludesBench(t, target))) ? i : -1).filter((i) => i >= 0);
  // THRASH GUARD (2026-07-02: ten hot-restarts in 77 min killed every attempt before the
  // oracle — a livelock). A repeat hot-restart that would kill ANY team slot killed within
  // the cooldown is refused, regardless of which benchmark NAME was passed; --force overrides.
  if (!force) {
    const cooldownMs = Math.max(0, Number(process.env.OMEGA_FLEET_HOT_RESTART_COOLDOWN_MS || 15 * 60 * 1000));
    const state = lastHotRestartState();
    const activeHistory = state.history.filter((h) => Date.now() - Date.parse(h.ts) < cooldownMs);
    let overlapGids = [];
    let overlapRecord = null;
    for (const h of activeHistory) {
      const currentOverlap = h.gids.filter((g) => targetGids.includes(g));
      if (currentOverlap.length) {
        overlapGids = currentOverlap;
        overlapRecord = h;
        break;
      }
    }
    if (overlapRecord) {
      const leftMin = Math.ceil((cooldownMs - (Date.now() - Date.parse(overlapRecord.ts))) / 60000);
      console.error("REFUSED: team slot(s) [" + overlapGids.join(",") + "] targeted by '" + target + "' were hot-restarted " + Math.round((Date.now() - Date.parse(overlapRecord.ts)) / 60000) + " min ago via '" + (overlapRecord.benchmark || "?") + "' (cooldown " + Math.round(cooldownMs / 60000) + " min, ~" + leftMin + " min left). Restart storms discard in-flight society work before the oracle runs. Use --force if this is a genuine emergency.");
      try { appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "fleet-hot-restart-refused", benchmark: target, reason: "cooldown-gid-overlap", overlapGids, lastRestartAt: overlapRecord.ts }) + "\n"); } catch {}
      process.exitCode = 3;
      return;
    }
  }
  killOrphanBenchmarkWork();
  killOrphanPythonKernels();
  killOrphanSweProEvaluators();
  const pids = loadJSON(PIDS, []);
  const marker = loadJSON(RUN_START, {});
  const startedAt = marker && marker.startedAt ? marker.startedAt : new Date().toISOString();
  // Visibility: name the in-flight work this restart interrupts.
  try {
    const now = Date.now();
    const held = Object.values((loadJSON(ACTIVE_LEASES, {}) || {}).leases || {})
      .filter((rec) => rec && isPidAlive(rec.pid) && Number(rec.expiresAtMs || 0) > now);
    for (const rec of held) console.log("NOTE: interrupting active task " + String(rec.benchmark) + " " + String(rec.task) + " (claimed " + Math.round((now - Number(rec.claimedAtMs || now)) / 60000) + " min ago by pid " + rec.pid + ") — its candidates will be drain-checkpointed.");
  } catch {}
  cleanupActiveTaskLeases("fleet-restart-bench-" + target);
  if (target === "all") bumpGlobalLineageRotation();   // each all-lane restart samples the next lineage window
  const drainSec = Math.max(0, Number(process.env.OMEGA_FLEET_DRAIN_SEC || 45));
  const restarted = [];
  for (const i of targetGids) {
    const t = teams[i];
    const oldPid = Number(pids[i]);
    let drain = { drained: false, waitedSec: 0 };
    if (isAlive(oldPid)) drain = drainThenTerminate(oldPid, drainSec);
    const pid = spawnTeamProcess(s, t, i, total, startedAt, "fleet-hot-restart");
    if (!pid) continue;
    pids[i] = pid;
    restarted.push({ gid: i, bench: t.bench, team: t.benchTeamId, oldPid: Number.isFinite(oldPid) ? oldPid : null, pid, drained: drain.drained, drainWaitSec: drain.waitedSec });
  }
  // RE-READ-MERGE write (2026-07-03 review fix): the drains above take up to 45s per lane —
  // a concurrent recover pulse may have rewritten PIDS meanwhile. Writing our stale full
  // array would drop ITS freshly spawned pids, and the next untracked-org reaper would
  // SIGKILL them. Merge: only the slots THIS restart touched are ours to overwrite.
  const current = loadJSON(PIDS, []);
  for (const r of restarted) current[r.gid] = r.pid;
  writeFileSync(PIDS, JSON.stringify(current.slice(0, teams.length)));
  recordHotRestart(target, restarted.map((r) => r.gid));
  killUntrackedOrgProcesses(current.slice(0, teams.length));
  try { appendFileSync(BRAIN + "/matrix-events.jsonl", JSON.stringify({ ts: new Date().toISOString(), kind: "fleet-hot-restart", benchmark: target, preservedRunStart: startedAt, restarted }) + "\n"); } catch {}
  console.log("FLEET HOT-RESTARTED " + restarted.length + " " + target + " slot(s).");
  for (const r of restarted) console.log("  " + r.bench.padEnd(8) + "#" + r.team + " gid=" + r.gid + " oldPid=" + r.oldPid + " -> pid " + r.pid);
}

function status() {
  const s = scale(); const pids = loadJSON(PIDS, []); const teams = teamList(s); const trackedPids = pids.slice(0, teams.length); const a = trackedPids.filter((pid) => isAlive(pid)); const livePids = new Set(a);
  const matrix = matrixRuntimeSummary();
  const topo = summarizeFleetTopology(s, teams);
  const startMs = (() => {
    try {
      const marker = loadJSON(RUN_START, {});
      if (marker && marker.startedAt && !Number.isNaN(Date.parse(marker.startedAt))) return Date.parse(marker.startedAt);
    } catch {}
    try { return statSync(PIDS).mtimeMs; } catch { return 0; }
  })();
  const currentLinesFor = (t) => {
    const allLines = readFileSync(teamLog(t), "utf8").trim().split("\n").map((x) => x.replace(/\x1b\[[0-9;]*m/g, ""));
    const markerStartedAt = startMs ? new Date(startMs).toISOString() : "";
    const marker = markerStartedAt ? "] " + markerStartedAt + " bench=" + t.bench + " sub-team=" + t.benchTeamId + "/" : "";
    if (marker) {
      for (let i = allLines.length - 1; i >= 0; i--) {
        if (allLines[i].includes(marker)) return allLines.slice(i);
      }
    }
    const firstCurrent = startMs ? allLines.findIndex((x) => {
      if (!x.startsWith("{")) return false;
      try { return Date.parse(JSON.parse(x).timestamp || "") >= startMs; } catch { return false; }
    }) : 0;
    return firstCurrent >= 0 ? allLines.slice(Math.max(0, firstCurrent - 8)) : [];
  };
  const completed = teams.filter((t, i) => !livePids.has(pids[i]) && (() => { try { return currentLinesFor(t).some((x) => /===== STOPPED =====/.test(x)); } catch { return false; } })()).length;
  console.log("HIERARCHY: " + teams.length + " society process(es) across " + Object.keys(s.perBenchmark).length + " benchmarks " + JSON.stringify(s.perBenchmark) + " topology=" + JSON.stringify(topo.byBench) + " · depth=" + s.depth + (startMs ? " · since=" + new Date(startMs).toISOString() : ""));
  console.log("matrix: " + (matrix.activeMatrixId || "live") + " runner=" + (matrix.activeRunnerScript || ORG) + " exists=" + matrix.activeExists);
  console.log("teams alive: " + a.length + "/" + teams.length + (completed ? " (completed partitions: " + completed + ")" : ""));
  console.log("self-rewrite=" + selfRewriteFromEnvironment(process.env) + " (OMEGA_ORG_SELF_REWRITE from the environment only; scale.json selfRewrite is ignored)");
  for (const t of teams) {
    try {
      const lines = currentLinesFor(t);
      let lastIndex = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith("{")) continue;
        if (/^\[omega-org\] ===== PASS /.test(lines[i])) continue;
        if (/^\[omega-org\] task \S+ \(|ORACLE (PASS|FAIL)|✓ SOLVED|CONTEXT-ROT|worker .*captured|^\[omega-org\] sub-team |^\[omega-org\] BENCHMARK /.test(lines[i])) { lastIndex = i; break; }
      }
      let last = lastIndex >= 0 ? lines[lastIndex] : "";
      if (last && /✓ SOLVED/.test(last) && !/\[(RECALL|FRESH)\]/.test(last)) {
        const m = last.match(/task \d+\/(?:∞|\d+) ([^:]+):/);
        const taskId = m && m[1] ? m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
        const prior = lines.slice(Math.max(0, lastIndex - 4), lastIndex).join("\n");
        if (taskId && new RegExp("RECALL hit.*" + taskId).test(prior)) last = last.replace("✓ SOLVED", "[RECALL] ✓ SOLVED");
        else if (taskId && new RegExp("ORACLE PASS.*" + taskId).test(prior)) last = last.replace("✓ SOLVED", "[FRESH] ✓ SOLVED");
      }
      if (!last) {
        const j = [...lines].reverse().find((x) => x.startsWith("{"));
        if (j) {
          try {
            const e = JSON.parse(j);
            last = "active " + (e.kind || "event") + (e.data && e.data.name ? " " + e.data.name : "") + (e.timestamp ? " @" + String(e.timestamp).slice(11, 19) : "");
          } catch {}
        }
      }
      console.log("  " + t.bench.padEnd(8) + "#" + t.benchTeamId + " mode=" + (t.societyMode || "legacy") + " slots=" + logicalSlots(t) + ": " + last.replace(/\[omega-org\] /, "").slice(0, 80));
    } catch { console.log("  " + t.bench.padEnd(8) + "#" + t.benchTeamId + " mode=" + (t.societyMode || "legacy") + " slots=" + logicalSlots(t) + ": (starting)"); }
  }
}

// HONEST SCOREBOARD: distinct FRESH solves at each benchmark's official protocol
// (no memory-seeded re-verifications, no pass@k inflation). The true SOTA number.
async function scoreboard() {
  const { honestScoreboard, renderScoreboard } = await import("../components/honest-scoreboard.mjs");
  const ledger = process.env.OMEGA_ORG_LEDGER || (RUNS + "/omega-org.ledger.jsonl");
  let rows = [];
  try { rows = readFileSync(ledger, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); }
  catch (e) { console.error("no ledger at " + ledger + ": " + String(e && e.message || e)); process.exitCode = 1; return; }
  console.log(renderScoreboard(honestScoreboard(rows)));
}

function preflight(runnerScript = null) {
  const check = runnerSafetyPreflight(runnerScript || resolveActiveRunnerScript(null) || ORG);
  console.log(JSON.stringify(check, null, 2));
  if (!check.ok) process.exitCode = 1;
}

// C3b round 3 polish: no process the fleet starts (a runner, its preflight, autopilot) gets the operator's key passphrase.
// Every spawn env in this file is built from this process's environment, so it is dropped here, before any command runs.
dropOperatorSecrets(process.env);
// P-POLL ruling 51: freeze the built-in prototypes before reading the command (OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
await hardenRsiEntryPoint({ coreDist: CORE_DIST, entry: "omega-fleet" });
const cmd = (process.argv[2] || "status").toLowerCase();
if (cmd === "start") start(); else if (cmd === "stop") stop(); else if (cmd === "recover" || cmd === "maintain") recover(); else if (cmd === "restart-bench") restartBench(process.argv[3]); else if (cmd === "scoreboard" || cmd === "sota") await scoreboard(); else if (cmd === "preflight") preflight(process.argv[3]); else status();
