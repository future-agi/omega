// task-cell-capacity - logical inner-cell sizing for same-society task batches.
//
// The batch tree's top-level cells are gradeable tasks. This component makes
// the intended inner society capacity explicit: each gradeable task may have N
// local role/support cells, while the runtime still certifies one oracle-isolated
// artifact per task.

import { fileURLToPath } from "node:url";
import { isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";

export const TASK_CELL_CAPACITY_PROTOCOL = "omega-task-cell-capacity/v0";

const HARD_MAX_INNER_CELLS = 64;
const DEFAULT_HEAVY_INNER_CELLS = 8;
const DEFAULT_ARC_INNER_CELLS = 6;
const DEFAULT_LIGHT_INNER_CELLS = 4;

function cleanText(value, max = 200) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envInt(env, key, fallback, min = 1, max = HARD_MAX_INNER_CELLS) {
  const n = Math.floor(Number(envValue(env, key)));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function benchEnvKey(benchmark, suffix) {
  const b = cleanText(benchmark, 80).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return b ? "OMEGA_ORG_TASK_CELL_" + b + "_" + suffix : "";
}

function taskBenchmark(task) {
  return cleanText(task && task.benchmark, 80).toLowerCase();
}

function taskId(task) {
  return cleanText((task && (task.id || task.taskId || task.name || task._file)) || "task", 160).replace(/\.json$/i, "");
}

export function taskCapacityKey(task) {
  const bench = taskBenchmark(task) || "unknown";
  return bench + ":" + taskId(task);
}

function pressureForTask(task, priorResults = []) {
  const key = taskCapacityKey(task);
  const bench = taskBenchmark(task);
  let pressure = 0;
  for (const row of (Array.isArray(priorResults) ? priorResults : []).slice(-16)) {
    const rowKey = cleanText(row && row.key, 240);
    if (rowKey && rowKey !== key && !rowKey.startsWith(bench + ":")) continue;
    const oracle = cleanText(row && row.oracle, 40).toLowerCase();
    if (oracle === "fail" || oracle === "skip" || oracle === "unknown") pressure += 1;
    if (Number(row && row.candidates) === 0) pressure += 1;
  }
  return Math.min(4, pressure);
}

export function perTaskCellWidth({ benchmark = "", env = process.env, pressure = 0 } = {}) {
  const bench = cleanText(benchmark, 80).toLowerCase();
  const heavy = isHeavyRuntimeBenchmark(bench);
  const fallback = heavy ? DEFAULT_HEAVY_INNER_CELLS : (bench === "arc" ? DEFAULT_ARC_INNER_CELLS : DEFAULT_LIGHT_INNER_CELLS);
  const max = envInt(env, "OMEGA_ORG_TASK_CELL_INNER_MAX", HARD_MAX_INNER_CELLS, 1, HARD_MAX_INNER_CELLS);
  const specific = benchEnvKey(bench, "INNER_CELLS");
  const base = specific
    ? envInt(env, specific, envInt(env, "OMEGA_ORG_TASK_CELL_INNER_CELLS", fallback, 1, max), 1, max)
    : envInt(env, "OMEGA_ORG_TASK_CELL_INNER_CELLS", fallback, 1, max);
  if (!envFlag(env, "OMEGA_ORG_TASK_CELL_ELASTIC_GROW", true)) return Math.min(base, max);
  const growth = Math.max(0, Math.floor(Number(pressure) || 0));
  return Math.min(max, base + growth);
}

export function planTaskCellCapacity({
  tasks = [],
  currentTask = null,
  populationSlots = 1,
  lineageCount = 0,
  priorResults = [],
  env = process.env,
} = {}) {
  const active = (Array.isArray(tasks) ? tasks : []).filter(Boolean);
  const perTaskCellsByKey = {};
  let logicalCells = 0;
  let minPerTaskCells = Number.POSITIVE_INFINITY;
  let maxPerTaskCells = 0;
  for (const task of active) {
    const pressure = pressureForTask(task, priorResults);
    const count = perTaskCellWidth({ benchmark: taskBenchmark(task), env, pressure });
    const key = taskCapacityKey(task);
    perTaskCellsByKey[key] = count;
    logicalCells += count;
    minPerTaskCells = Math.min(minPerTaskCells, count);
    maxPerTaskCells = Math.max(maxPerTaskCells, count);
  }
  if (!active.length && currentTask) {
    const count = perTaskCellWidth({ benchmark: taskBenchmark(currentTask), env, pressure: pressureForTask(currentTask, priorResults) });
    perTaskCellsByKey[taskCapacityKey(currentTask)] = count;
    logicalCells = count;
    minPerTaskCells = count;
    maxPerTaskCells = count;
  }
  const activeTaskCells = active.length || (currentTask ? 1 : 0);
  return {
    protocol: TASK_CELL_CAPACITY_PROTOCOL,
    activeTaskCells,
    logicalCells,
    perTaskCellsByKey,
    minPerTaskCells: Number.isFinite(minPerTaskCells) ? minPerTaskCells : 0,
    maxPerTaskCells,
    populationSlots: Math.max(1, Number(populationSlots) || 1),
    lineageCount: Math.max(0, Number(lineageCount) || 0),
    growthEnabled: envFlag(env, "OMEGA_ORG_TASK_CELL_ELASTIC_GROW", true),
    reason: "each gradeable task cell owns inner role/support cells; certification remains pass@1 per task",
  };
}

export function renderTaskCellCapacityPrompt(plan = {}) {
  if (!plan || plan.protocol !== TASK_CELL_CAPACITY_PROTOCOL || !plan.activeTaskCells) return "";
  return "\n\nTASK CELL CAPACITY (" + TASK_CELL_CAPACITY_PROTOCOL + "):\n" +
    "Active gradeable task cells: " + plan.activeTaskCells + ". Inner cells per task: " +
    plan.minPerTaskCells + (plan.maxPerTaskCells !== plan.minPerTaskCells ? "-" + plan.maxPerTaskCells : "") +
    ". Logical society cells this epoch: " + plan.logicalCells + ". More inner cells may emerge under pressure when they produce evidence, tools, memory, or verification.";
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass += 1; else { fail += 1; console.error("[task-cell-capacity-selftest] FAIL " + name); } };
  ok("swe defaults to eight inner cells", perTaskCellWidth({ benchmark: "swe", env: {} }) === 8);
  ok("tb2 defaults to eight inner cells", perTaskCellWidth({ benchmark: "tb2", env: {} }) === 8);
  ok("override can grow per task", perTaskCellWidth({ benchmark: "tb2", env: { OMEGA_ORG_TASK_CELL_TB2_INNER_CELLS: "12" } }) === 12);
  const plan = planTaskCellCapacity({
    tasks: [{ benchmark: "tb2", id: "a" }, { benchmark: "swe", id: "b" }],
    populationSlots: 16,
    lineageCount: 9,
    env: {},
  });
  ok("two heavy tasks produce sixteen logical cells", plan.activeTaskCells === 2 && plan.logicalCells === 16 && plan.minPerTaskCells === 8);
  const pressured = planTaskCellCapacity({
    tasks: [{ benchmark: "swe", id: "b" }],
    priorResults: [{ key: "swe:b", oracle: "fail", candidates: 0 }],
    env: {},
  });
  ok("pressure can add inner cells", pressured.logicalCells > 8);
  ok("prompt exposes logical cells", renderTaskCellCapacityPrompt(plan).includes("Logical society cells"));
  console.log("[task-cell-capacity-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
