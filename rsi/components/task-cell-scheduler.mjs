// task-cell-scheduler - bounded cooperative role waves for one task cell.
//
// The committee planner decides which members a task needs. This scheduler
// decides how execution yields between them so one hard role cannot monopolize
// the task before the rest of the cell has worked. Pure policy only: the
// runtime owns model calls, tools, mesh, memory, containers, and oracle grades.
import { fileURLToPath } from "node:url";
import {
  HEAVY_RUNTIME_MIN_MS,
  HEAVY_RUNTIME_MIN_TURNS,
  heavyRuntimeMs,
  heavyRuntimeTurns,
  isHeavyRuntimeBenchmark,
} from "./heavy-runtime-policy.mjs";

export const TASK_CELL_SCHEDULER_PROTOCOL = "omega-task-cell-scheduler/v0";
export const TASK_CELL_EXECUTION_WAVES_PROTOCOL = "omega-task-cell-execution-waves/v0";

const DEFAULT_LIGHT_ROLE_WALL_MS = 120000;
const DEFAULT_ARC_ROLE_WALL_MS = 90000;
const DEFAULT_LIGHT_ROLE_TURNS = 24;
const DEFAULT_ARC_ROLE_TURNS = 24;
const DEFAULT_HEAVY_ROLE_WALL_MS = HEAVY_RUNTIME_MIN_MS;
const DEFAULT_HEAVY_ROLE_TURNS = HEAVY_RUNTIME_MIN_TURNS;

function cleanId(value) {
  return String(value == null ? "" : value).trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envInt(env, key, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Math.floor(Number(envValue(env, key)));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function benchKey(prefix, benchmark, suffix) {
  const b = cleanId(benchmark).toUpperCase();
  return b ? prefix + "_" + b + "_" + suffix : "";
}

function benchInt(env, benchmark, suffix, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const specific = benchKey("OMEGA_ORG_CELL_ROLE", benchmark, suffix);
  return envInt(env, specific, envInt(env, "OMEGA_ORG_CELL_ROLE_" + suffix, fallback, min, max), min, max);
}

function benchWaveInt(env, benchmark, suffix, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const specific = benchKey("OMEGA_ORG_CELL_WAVE", benchmark, suffix);
  return envInt(env, specific, envInt(env, "OMEGA_ORG_CELL_WAVE_" + suffix, fallback, min, max), min, max);
}

function roleIdOf(step, index) {
  if (typeof step === "string") return cleanId(step);
  return cleanId(step && (step.roleId || step.id || step.name)) || "role_" + String(index + 1);
}

function defaultWallMs(benchmark) {
  const bench = cleanId(benchmark);
  if (isHeavyRuntimeBenchmark(bench)) return DEFAULT_HEAVY_ROLE_WALL_MS;
  if (bench === "arc") return DEFAULT_ARC_ROLE_WALL_MS;
  return DEFAULT_LIGHT_ROLE_WALL_MS;
}

function defaultTurns(benchmark) {
  const bench = cleanId(benchmark);
  if (isHeavyRuntimeBenchmark(bench)) return DEFAULT_HEAVY_ROLE_TURNS;
  if (bench === "arc") return DEFAULT_ARC_ROLE_TURNS;
  return DEFAULT_LIGHT_ROLE_TURNS;
}

function roleWallMs(env, benchmark) {
  const raw = benchInt(env, benchmark, "WALL_MS", defaultWallMs(benchmark), 10000, 24 * 60 * 60 * 1000);
  if (!isHeavyRuntimeBenchmark(benchmark)) return raw;
  return heavyRuntimeMs(raw, { benchmark, env, fallback: defaultWallMs(benchmark), min: 10000 });
}

function roleTurns(env, benchmark) {
  const raw = benchInt(env, benchmark, "TURNS", defaultTurns(benchmark), 1, 10000);
  if (!isHeavyRuntimeBenchmark(benchmark)) return raw;
  return heavyRuntimeTurns(raw, { benchmark, env, fallback: defaultTurns(benchmark), min: 1 });
}

export function planTaskCellSchedule({
  benchmark = "",
  taskId = "",
  pipeline = [],
  env = process.env,
} = {}) {
  const bench = cleanId(benchmark);
  const enabled = envFlag(env, "OMEGA_ORG_CELL_SCHEDULER", true);
  const steps = Array.isArray(pipeline) ? pipeline.filter(Boolean) : [];
  if (!enabled || !steps.length) {
    return {
      protocol: TASK_CELL_SCHEDULER_PROTOCOL,
      enabled,
      benchmark: bench,
      taskId: String(taskId || ""),
      mode: enabled ? "empty-pipeline" : "disabled",
      slices: [],
      reason: enabled ? "no committee pipeline to schedule" : "disabled by OMEGA_ORG_CELL_SCHEDULER",
    };
  }

  const wallMs = roleWallMs(env, bench);
  const maxTurns = roleTurns(env, bench);
  const slices = steps.map((step, index) => ({
    ordinal: index + 1,
    roleId: roleIdOf(step, index),
    wallMs,
    maxTurns,
    mode: "bounded-role-slice",
    reason: "yield after role slice so the next committee member works the same task cell",
  }));
  return {
    protocol: TASK_CELL_SCHEDULER_PROTOCOL,
    enabled: true,
    benchmark: bench,
    taskId: String(taskId || ""),
    mode: "bounded-role-wave",
    roles: slices.length,
    defaultRoleWallMs: wallMs,
    defaultRoleMaxTurns: maxTurns,
    slices,
    reason: "one society task cell runs a bounded wave across planned roles before certification",
  };
}

function normalizeSlice(step, index) {
  const roleId = roleIdOf(step, index);
  return {
    ordinal: Math.max(1, Number(step && step.ordinal) || index + 1),
    roleId,
    wallMs: Math.max(1, Number(step && step.wallMs) || 0),
    maxTurns: Math.max(1, Number(step && step.maxTurns) || 0),
    mode: String((step && step.mode) || "bounded-role-slice"),
  };
}

export function planTaskCellExecutionWaves({
  benchmark = "",
  taskId = "",
  schedule = null,
  pipeline = [],
  innerCellCount = 1,
  env = process.env,
} = {}) {
  const bench = cleanId(benchmark);
  const enabled = envFlag(env, "OMEGA_ORG_CELL_WAVES", true);
  const scheduled = Array.isArray(schedule && schedule.slices) ? schedule.slices.filter(Boolean) : [];
  const source = scheduled.length ? scheduled : (Array.isArray(pipeline) ? pipeline.filter(Boolean) : []);
  const roles = source.map(normalizeSlice).filter((s) => s.roleId);
  if (!enabled || !roles.length) {
    return {
      protocol: TASK_CELL_EXECUTION_WAVES_PROTOCOL,
      enabled,
      benchmark: bench,
      taskId: String(taskId || ""),
      mode: enabled ? "empty-roles" : "disabled",
      concurrency: 0,
      innerCellCount: Math.max(1, Math.floor(Number(innerCellCount) || 1)),
      waves: [],
      reason: enabled ? "no scheduled roles to execute" : "disabled by OMEGA_ORG_CELL_WAVES",
    };
  }
  const logicalInnerCells = Math.max(1, Math.floor(Number(innerCellCount) || 1));
  const defaultConcurrency = Math.max(1, Math.min(roles.length, logicalInnerCells));
  const concurrency = Math.max(1, Math.min(
    roles.length,
    benchWaveInt(env, bench, "CONCURRENCY", defaultConcurrency, 1, 64)
  ));
  const waves = [];
  for (let i = 0; i < roles.length; i += concurrency) {
    const chunk = roles.slice(i, i + concurrency);
    waves.push({
      ordinal: waves.length + 1,
      roles: chunk,
      roleIds: chunk.map((s) => s.roleId),
      concurrency: chunk.length,
      mode: "same-task-concurrent-wave",
      reason: "these members work the same gradeable task cell before the next certification decision",
    });
  }
  return {
    protocol: TASK_CELL_EXECUTION_WAVES_PROTOCOL,
    enabled: true,
    benchmark: bench,
    taskId: String(taskId || ""),
    mode: concurrency > 1 ? "same-task-concurrent-waves" : "same-task-serial-waves",
    innerCellCount: logicalInnerCells,
    concurrency,
    roles: roles.length,
    waves,
    reason: "materialize logical inner cells as bounded same-task member waves",
  };
}

export function renderTaskCellSchedulePrompt(plan) {
  if (!plan || !plan.enabled || !Array.isArray(plan.slices) || !plan.slices.length) return "";
  const lines = plan.slices.map((s) =>
    String(s.ordinal || 0) + ". " + String(s.roleId || "role") + " gets up to " + String(s.maxTurns || 0) + " turns / " + String(s.wallMs || 0) + "ms, then yields."
  );
  return [
    "TASK CELL SCHEDULER (" + TASK_CELL_SCHEDULER_PROTOCOL + ")",
    "Run this task as a cooperative bounded role wave. Each member should leave concrete state in shared tools/memory/container before yielding; later roles continue from that state.",
    "Mode: " + String(plan.mode || "bounded-role-wave") + ".",
    "Role slices:\n" + lines.join("\n"),
  ].join("\n");
}

export function runTaskCellSchedulerSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[task-cell-scheduler-selftest] FAIL " + name);
    }
  };
  const pipeline = ["problem_framer", "environment_operator", "toolsmith", "patch_surgeon", "test_runner", "reviewer", "memory_curator", "code_localizer"];
  const tb2 = planTaskCellSchedule({ benchmark: "tb2", taskId: "hard", pipeline, env: {} });
  ok("tb2 schedules every committee role", tb2.enabled && tb2.slices.length === pipeline.length);
  ok("tb2 default role slices use heavy runtime floors", tb2.slices.every((s) => s.wallMs === DEFAULT_HEAVY_ROLE_WALL_MS && s.maxTurns === DEFAULT_HEAVY_ROLE_TURNS));
  const override = planTaskCellSchedule({
    benchmark: "tb2",
    pipeline,
    env: { OMEGA_ORG_CELL_ROLE_TB2_WALL_MS: "30000", OMEGA_ORG_CELL_ROLE_TB2_TURNS: "8" },
  });
  ok("heavy benchmark env overrides remain floor-protected", override.slices[0].wallMs === DEFAULT_HEAVY_ROLE_WALL_MS && override.slices[0].maxTurns === DEFAULT_HEAVY_ROLE_TURNS);
  const smallOverride = planTaskCellSchedule({
    benchmark: "tb2",
    pipeline,
    env: { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1", OMEGA_ORG_CELL_ROLE_TB2_WALL_MS: "30000", OMEGA_ORG_CELL_ROLE_TB2_TURNS: "8" },
  });
  ok("explicit small-heavy opt-in keeps proof runs bounded", smallOverride.slices[0].wallMs === 900000 && smallOverride.slices[0].maxTurns === 256);
  const hardProbe = planTaskCellSchedule({
    benchmark: "tb2",
    pipeline,
    env: { OMEGA_ORG_HARD_PROBE: "1", OMEGA_ORG_CELL_ROLE_TB2_WALL_MS: "30000", OMEGA_ORG_CELL_ROLE_TB2_TURNS: "8" },
  });
  ok("hard probe mode preserves explicit bounded role slices", hardProbe.slices[0].wallMs === 30000 && hardProbe.slices[0].maxTurns === 8);
  ok("disabled schedule is fail-closed", planTaskCellSchedule({ benchmark: "swe", pipeline, env: { OMEGA_ORG_CELL_SCHEDULER: "0" } }).enabled === false);
  ok("render exposes bounded role wave", /TASK CELL SCHEDULER/.test(renderTaskCellSchedulePrompt(tb2)) && /bounded role wave/i.test(renderTaskCellSchedulePrompt(tb2)));
  const wide = planTaskCellExecutionWaves({
    benchmark: "tb2",
    taskId: "hard",
    schedule: planTaskCellSchedule({ benchmark: "tb2", taskId: "hard", pipeline: [...pipeline, "reviewer"], env: {} }),
    innerCellCount: 8,
    env: {},
  });
  ok("same-task execution wave materializes eight inner cells", wide.enabled && wide.waves[0].roles.length === 8 && wide.waves[1].roles.length === 1);
  const capped = planTaskCellExecutionWaves({
    benchmark: "tb2",
    schedule: tb2,
    innerCellCount: 8,
    env: { OMEGA_ORG_CELL_WAVE_TB2_CONCURRENCY: "3" },
  });
  ok("wave concurrency is benchmark-overridable", capped.concurrency === 3 && capped.waves.length === 3);
  console.log("[task-cell-scheduler-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runTaskCellSchedulerSelftest() ? 0 : 1;
}
