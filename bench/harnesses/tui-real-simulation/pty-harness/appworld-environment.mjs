// AppWorld task adapter + official deterministic state-check grader.
//
// AppWorld is a dockerizable app simulator (9 apps, ~457 APIs). An agent drives
// it by executing Python that calls the AppWorld APIs; the task is graded by the
// official `world.evaluate()` — a deterministic TestTracker that checks the
// simulated database state and the returned answer against the task's
// ground-truth unit tests (ground_truth/evaluation.py). There is NO LLM judge:
// pass iff TestTracker.success (all required tests pass).
//
// FEASIBILITY (classified runnable:false by the corpus builder, honestly):
// grading is deterministic and the evaluation tests ship locally, but running a
// real attempt needs (a) the AppWorld interactive code-execution interface
// (`appworld serve` + an execute/answer client loop) wired into the PTY harness
// so the agent can drive the simulator — which does not exist yet — and (b) the
// encrypted solution/compiled_solution code that the shared data snapshot strips
// (`appworld install`), without which even a gold self-check cannot run. This
// module ships the adapter, the provisioning plan, and a faithful reducer of the
// official TestTracker report, so the integration pass can light it up once the
// interactive runtime lands.
//
// One concern: AppWorld task material + provisioning plan + official-report
// reduction for the "appworld" family. Corpus building lives in
// diverse-agentic-corpus.mjs.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const APPWORLD_FAMILY = "appworld";
export const APPWORLD_STATE_CHECK_KIND = "appworld-state-check/v1";
export const APPWORLD_ENVIRONMENT_KIND = "appworld-task-environment/v1";
export const APPWORLD_ROOT_ENV = "TUI_SIM_APPWORLD_ROOT";
export const APPWORLD_PYTHON_ENV = "TUI_SIM_APPWORLD_PYTHON";

export const APPWORLD_UNMET_REQUIREMENT =
  "AppWorld interactive code-execution interface (appworld serve + execute/answer client loop) is not wired into the PTY harness, and the shared data snapshot strips the encrypted ground-truth solution code (appworld install); the deterministic state-check grader is present but has no driven world to evaluate.";

export const APPWORLD_SOURCE = Object.freeze({
  repository: "https://github.com/StonyBrookNLP/appworld.git",
  package: "appworld (PyPI)",
  grading: "official world.evaluate() TestTracker.success — deterministic DB-state + answer unit tests, no LLM judge",
});

const TASK_ID_PATTERN = /^[a-f0-9]{7}_[0-9]+$/u;

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function defaultCacheRoot(env) {
  return resolve(cleanText(env.TUI_SIM_CORPUS_CACHE) ?? resolve(homedir(), ".cache", "omega", "tui-real-simulation"));
}

/** AppWorld data root (contains data/tasks, data/datasets, base_dbs, ...). */
export function defaultAppWorldRoot(env = process.env) {
  return cleanText(env[APPWORLD_ROOT_ENV]) ?? resolve(defaultCacheRoot(env), "appworld");
}

export function defaultAppWorldPython(env = process.env) {
  return cleanText(env[APPWORLD_PYTHON_ENV]) ?? resolve(defaultAppWorldRoot(env), "venv", "bin", "python");
}

export function isAppWorldTask(task) {
  return String(task?.family ?? "") === APPWORLD_FAMILY && task !== null && typeof task === "object";
}

export function appworldPaths(root = defaultAppWorldRoot()) {
  const base = resolve(root);
  return {
    root: base,
    dataDir: resolve(base, "data"),
    tasksDir: resolve(base, "data", "tasks"),
    datasetsDir: resolve(base, "data", "datasets"),
  };
}

/**
 * Read the model-visible material for one AppWorld task from its specs.json.
 * ground_truth/ (evaluation tests, private data, answers) is deliberately not
 * read into any model-visible field — only its presence is checked.
 */
export function readAppWorldTaskMaterial(taskDir) {
  const dir = resolve(taskDir);
  const taskId = dir.split("/").at(-1) ?? "";
  if (!TASK_ID_PATTERN.test(taskId)) throw new Error(`invalid AppWorld task id: ${taskId}`);
  const specsPath = resolve(dir, "specs.json");
  if (!existsSync(specsPath)) throw new Error(`AppWorld task is missing specs.json: ${dir}`);
  const specs = JSON.parse(readFileSync(specsPath, "utf8"));
  const instruction = cleanText(specs?.instruction);
  if (instruction === undefined) throw new Error(`AppWorld task ${taskId} has no instruction`);
  const hasGroundTruth = existsSync(resolve(dir, "ground_truth", "evaluation.py"));
  const hasSolution = existsSync(resolve(dir, "ground_truth", "solution.py"));
  const specsSha256 = sha256Hex(readFileSync(specsPath));
  return {
    taskId,
    taskDir: dir,
    instruction,
    supervisor: cleanText(specs?.supervisor?.first_name) !== undefined
      ? `${specs.supervisor.first_name} ${specs.supervisor.last_name ?? ""}`.trim()
      : null,
    hasGroundTruth,
    hasSolution,
    specsSha256,
  };
}

export function resolveAppWorldTaskDir(task, env = process.env) {
  const taskId = cleanText(task?.appworld?.taskId ?? task?.oracle?.taskId);
  if (taskId === undefined || !TASK_ID_PATTERN.test(taskId)) {
    throw new Error("AppWorld task requires appworld.taskId");
  }
  const dir = resolve(appworldPaths(defaultAppWorldRoot(env)).tasksDir, taskId);
  if (!existsSync(dir)) throw new Error(`AppWorld task directory does not exist: ${dir}`);
  return dir;
}

/**
 * True only if the full runnable interface exists: package interpreter, task
 * material, AND a locally runnable grading path (ground-truth solution present).
 * The shared snapshot strips solution code, so this returns false today — the
 * precise reason lives in the record classification.
 */
export function appworldTaskIsRunnable(task, env = process.env) {
  if (!isAppWorldTask(task)) return true;
  if (task?.classification?.runnable === false) return false;
  try {
    const dir = resolveAppWorldTaskDir(task, env);
    const python = defaultAppWorldPython(env);
    return existsSync(python)
      && existsSync(resolve(dir, "ground_truth", "evaluation.py"))
      && existsSync(resolve(dir, "ground_truth", "solution.py"));
  } catch {
    return false;
  }
}

/**
 * Build the provisioning plan for an AppWorld task. Always returns a plan with a
 * status: "planned" when material + interpreter are present, "blocked" with the
 * precise unmet requirement otherwise. Mirrors the shape of the other family
 * provisioners without pretending an attempt can run.
 */
export function makeAppWorldEnvironmentPlan(task, options = {}) {
  if (!isAppWorldTask(task)) return null;
  const env = options.env ?? process.env;
  let material;
  try {
    material = readAppWorldTaskMaterial(resolveAppWorldTaskDir(task, env));
  } catch (error) {
    return {
      kind: APPWORLD_ENVIRONMENT_KIND,
      status: "blocked",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const python = defaultAppWorldPython(env);
  const interpreterPresent = existsSync(python);
  const runnable = interpreterPresent && material.hasGroundTruth && material.hasSolution
    && options.interactiveInterfaceAvailable === true;
  return {
    kind: APPWORLD_ENVIRONMENT_KIND,
    status: runnable ? "planned" : "blocked",
    taskId: material.taskId,
    taskDir: material.taskDir,
    python,
    interpreterPresent,
    hasGroundTruth: material.hasGroundTruth,
    hasSolution: material.hasSolution,
    specsSha256: material.specsSha256,
    reason: runnable ? null : APPWORLD_UNMET_REQUIREMENT,
  };
}

/**
 * Reduce the official AppWorld TestTracker report (world.evaluate().to_dict())
 * to the harness oracle result. This is the faithful, deterministic pass rule:
 * pass iff the official report's `success` is true. No reference answers are
 * echoed. Used once a driven world produces a report.
 */
export function parseAppWorldReport(report) {
  if (report === null || typeof report !== "object") {
    return { ok: false, reason: "AppWorld report is not an object" };
  }
  if (typeof report.success !== "boolean") {
    return { ok: false, reason: "AppWorld report has no boolean success field" };
  }
  return {
    ok: true,
    success: report.success,
    passCount: Number.isInteger(report.pass_count) ? report.pass_count : null,
    failCount: Number.isInteger(report.fail_count) ? report.fail_count : null,
    numTests: Number.isInteger(report.num_tests) ? report.num_tests : null,
  };
}

/**
 * Deterministic oracle for one AppWorld record given an official TestTracker
 * report produced by a driven world (options.report). Without a report — the
 * state today, because the interactive interface is unwired — returns a
 * fail-closed result carrying the precise unmet requirement, never a fake pass.
 *
 * Returns undefined for non-AppWorld tasks so it can sit in the batch-drive
 * oracle chain.
 */
export function evaluateAppWorldTask(task, context = {}, options = {}) {
  if (!isAppWorldTask(task)) return undefined;
  const report = options.report ?? context?.report;
  if (report === undefined) {
    return {
      kind: APPWORLD_STATE_CHECK_KIND,
      required: true,
      pass: false,
      error: APPWORLD_UNMET_REQUIREMENT,
      evidence: { evaluated: false, failClosed: true, referenceValuesRedacted: true },
      source: `AppWorld official world.evaluate() state check for ${String(task?.id ?? "unknown")}`,
    };
  }
  const parsed = parseAppWorldReport(report);
  if (!parsed.ok) {
    return {
      kind: APPWORLD_STATE_CHECK_KIND,
      required: true,
      pass: false,
      error: parsed.reason,
      evidence: { evaluated: false, failClosed: true, referenceValuesRedacted: true },
    };
  }
  return {
    kind: APPWORLD_STATE_CHECK_KIND,
    required: true,
    pass: parsed.success === true,
    evidence: {
      evaluated: true,
      success: parsed.success,
      passCount: parsed.passCount,
      failCount: parsed.failCount,
      numTests: parsed.numTests,
      referenceValuesRedacted: true,
      source: APPWORLD_SOURCE,
    },
    source: `AppWorld official world.evaluate() TestTracker for ${String(task?.id ?? "unknown")}`,
  };
}
