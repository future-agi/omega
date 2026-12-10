// OSWorld-Verified deterministic evaluator wrapper.
//
// Mirrors the OFFICIAL grading semantics of DesktopEnv.evaluate() in the pinned
// xlang-ai/OSWorld checkout (desktop_env/desktop_env.py) bit-for-bit:
//   1. run evaluator.postconfig setup steps;
//   2. func == "infeasible": pass iff the agent's last action is FAIL;
//   3. otherwise a FAIL last action scores 0;
//   4. single metric: score = metric(result_getter(state), expected_getter?, **options);
//   5. metric list: conj "and" short-circuits on 0 and averages, conj "or"
//      short-circuits on 1 and takes the max; a missing result state
//      (FileNotFoundError in the official code) scores 0.
//
// State acquisition is injected through a provider because the official getters
// read a live GUI-desktop VM (HTTP controller on the VM, accessibility tree,
// exported files). Until that interface is wired into the harness, the provider
// seam is exercised by syntheticStateProvider (tests/smoke) while the metric
// arithmetic itself can still be the OFFICIAL Python metric functions via
// officialMetricBridge. Nothing here fabricates a pass: the wrapper only
// reduces scores the official way over whatever states the provider returns.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const OSWORLD_STATE_CHECK_KIND = "osworld-state-check/v1";
export const OSWORLD_RESULT_NOT_FOUND = "OSWORLD_RESULT_NOT_FOUND";
export const OSWORLD_METRICS_PYTHON_ENV = "TUI_SIM_OSWORLD_METRICS_PYTHON";

const here = resolve(fileURLToPath(import.meta.url), "..");
const DEFAULT_OSWORLD_ROOT = resolve(here, "..", "..", "..", "..", "research", "repos", "osworld");
const BRIDGE_SENTINEL = "OSWORLD_METRIC_RESULT:";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new TypeError(`value is not JSON-compatible: ${String(value)}`);
}

function asList(value) {
  return Array.isArray(value) ? value : [value];
}

/**
 * Normalize an official OSWorld evaluator config into aligned metric slots,
 * enforcing the same shape invariants the official DesktopEnv constructor
 * asserts (list funcs require equally long result/expected/options lists).
 */
export function normalizeOsworldEvaluatorConfig(evaluator) {
  if (!isRecord(evaluator)) throw new Error("OSWorld evaluator config must be an object");
  const funcRaw = evaluator.func;
  if (funcRaw === undefined || funcRaw === null) throw new Error("OSWorld evaluator config has no func");
  const isList = Array.isArray(funcRaw);
  const funcs = asList(funcRaw).map((name) => {
    const text = String(name ?? "").trim();
    if (text.length === 0) throw new Error("OSWorld evaluator func names must be non-empty");
    return text;
  });
  const infeasible = !isList && funcs[0] === "infeasible";
  const conj = String(evaluator.conj ?? "and");
  if (conj !== "and" && conj !== "or") throw new Error(`unsupported OSWorld evaluator conj: ${conj}`);

  const resultConfigs = evaluator.result === undefined
    ? funcs.map(() => null)
    : asList(evaluator.result).map((entry) => (isRecord(entry) ? entry : null));
  const hasExpected = evaluator.expected !== undefined;
  const expectedConfigs = hasExpected
    ? asList(evaluator.expected).map((entry) => (isRecord(entry) ? entry : null))
    : funcs.map(() => null);
  const optionsList = evaluator.options === undefined
    ? funcs.map(() => ({}))
    : asList(evaluator.options).map((entry) => (isRecord(entry) ? entry : {}));

  if (isList) {
    if (resultConfigs.length !== funcs.length || (hasExpected && expectedConfigs.length !== funcs.length)
      || (evaluator.options !== undefined && optionsList.length !== funcs.length)) {
      throw new Error("OSWorld evaluator func/result/expected/options lists must have equal length");
    }
  }
  const pad = (list) => (list.length === funcs.length ? list : funcs.map((_, index) => list[index] ?? null));
  return {
    infeasible,
    funcs,
    conj,
    resultConfigs: pad(resultConfigs),
    expectedConfigs: pad(expectedConfigs),
    optionsList: pad(optionsList).map((entry) => entry ?? {}),
    postconfig: Array.isArray(evaluator.postconfig) ? evaluator.postconfig : [],
    hasExpected,
  };
}

function lastActionIsFail(actionHistory) {
  if (!Array.isArray(actionHistory) || actionHistory.length === 0) return false;
  const last = actionHistory[actionHistory.length - 1];
  return last === "FAIL" || (isRecord(last) && last.action_type === "FAIL");
}

function resultNotFound(error) {
  return error?.code === OSWORLD_RESULT_NOT_FOUND || /FileNotFoundError/u.test(String(error?.message ?? ""));
}

function metricScore(value, funcName) {
  const score = Number(value);
  if (!Number.isFinite(score) || score < 0 || score > 1) {
    throw new Error(`OSWorld metric ${funcName} returned a non-[0,1] score: ${String(value)}`);
  }
  return score;
}

function failedEvaluation(error, evidence = {}) {
  return {
    kind: OSWORLD_STATE_CHECK_KIND,
    required: true,
    pass: false,
    error,
    evidence: { referenceValuesRedacted: true, ...evidence },
  };
}

/**
 * Run the official OSWorld state-check reduction for one task.
 *
 * `provider` supplies the environment-facing halves:
 *   - runPostconfig(steps)  (required when the task ships postconfig steps)
 *   - getResult(getterConfig, index) -> state
 *       throw {code: OSWORLD_RESULT_NOT_FOUND} for the official
 *       FileNotFoundError semantics (scores 0 instead of erroring)
 *   - getExpected(getterConfig, index) -> reference state
 *   - runMetric(funcName, resultState, expectedState|undefined, options) -> 0..1
 *
 * Evidence redacts reference values: expected states never appear, only a
 * sha256 over their canonical form plus per-metric scores.
 */
export function evaluateOsworldStateCheck({ task, evaluator, actionHistory = [], provider } = {}) {
  const evaluatorConfig = evaluator ?? task?.osworld?.evaluator;
  let normalized;
  try {
    normalized = normalizeOsworldEvaluatorConfig(evaluatorConfig);
  } catch (error) {
    return failedEvaluation(error instanceof Error ? error.message : String(error));
  }
  if (!isRecord(provider) && !normalized.infeasible) {
    return failedEvaluation("OSWorld state-check requires a state provider (GUI-desktop VM interface not wired)");
  }
  const baseEvidence = {
    referenceValuesRedacted: true,
    funcs: normalized.funcs,
    conj: normalized.conj,
    infeasible: normalized.infeasible,
    provider: provider?.kind ?? null,
    officialSemantics: "DesktopEnv.evaluate() (desktop_env/desktop_env.py) at the pinned OSWorld commit",
  };
  const finish = (score, extra = {}) => ({
    kind: OSWORLD_STATE_CHECK_KIND,
    required: true,
    // Official per-task success is full reward; fractional partial credit is
    // surfaced as `score` but does not pass.
    pass: score >= 1,
    score,
    evidence: { ...baseEvidence, ...extra },
    source: "official OSWorld-Verified per-task evaluator config (state getters + metric funcs)",
  });

  try {
    let postconfigExecuted = false;
    if (normalized.postconfig.length > 0) {
      if (typeof provider?.runPostconfig !== "function") {
        return failedEvaluation("task ships evaluator.postconfig steps but the provider has no runPostconfig", baseEvidence);
      }
      provider.runPostconfig(normalized.postconfig);
      postconfigExecuted = true;
    }

    if (normalized.infeasible) {
      const score = lastActionIsFail(actionHistory) ? 1 : 0;
      return finish(score, { postconfigExecuted, decidedBy: "official infeasible rule: pass iff last action is FAIL" });
    }
    if (lastActionIsFail(actionHistory)) {
      return finish(0, { postconfigExecuted, decidedBy: "official rule: FAIL answer on a feasible task scores 0" });
    }

    const expectedDigests = normalized.expectedConfigs.map((entry) =>
      entry === null ? null : sha256Hex(canonicalJson(entry)));
    const scores = [];
    for (let index = 0; index < normalized.funcs.length; index++) {
      const funcName = normalized.funcs[index];
      let resultState;
      try {
        resultState = provider.getResult(normalized.resultConfigs[index], index);
      } catch (error) {
        if (!resultNotFound(error)) throw error;
        // Official semantics: FileNotFoundError returns 0 under "and"; the
        // "or" branch of the official code has no usable state either, so the
        // metric slot scores 0 and reduction continues.
        if (normalized.conj === "and") {
          return finish(0, { postconfigExecuted, metricScores: scores, missingResultAt: index });
        }
        scores.push(0);
        continue;
      }
      let expectedState;
      if (normalized.hasExpected && normalized.expectedConfigs[index] !== null) {
        expectedState = provider.getExpected(normalized.expectedConfigs[index], index);
      }
      const score = metricScore(
        provider.runMetric(funcName, resultState, expectedState, normalized.optionsList[index]),
        funcName,
      );
      if (normalized.conj === "and" && score === 0) {
        return finish(0, { postconfigExecuted, metricScores: [...scores, score], expectedDigests });
      }
      if (normalized.conj === "or" && score === 1) {
        return finish(1, { postconfigExecuted, metricScores: [...scores, score], expectedDigests });
      }
      scores.push(score);
    }
    const total = normalized.conj === "and"
      ? scores.reduce((sum, value) => sum + value, 0) / scores.length
      : Math.max(...scores);
    return finish(total, { postconfigExecuted, metricScores: scores, expectedDigests });
  } catch (error) {
    return failedEvaluation(error instanceof Error ? error.message : String(error), baseEvidence);
  }
}

/**
 * Official expected-getter behaviour for `{"type": "rule", "rules": {...}}`:
 * getters/misc.py get_rule returns the rules object as-is.
 */
export function officialRuleExpected(getterConfig) {
  if (!isRecord(getterConfig) || !isRecord(getterConfig.rules)) {
    throw new Error("rule getter config must carry a rules object");
  }
  return getterConfig.rules;
}

export function resolveOsworldRepoRoot(env = process.env) {
  const override = String(env.TUI_SIM_OSWORLD_ROOT ?? "").trim();
  return resolve(override.length > 0 ? override : DEFAULT_OSWORLD_ROOT);
}

export function defaultOsworldMetricsPython(env = process.env) {
  const override = String(env[OSWORLD_METRICS_PYTHON_ENV] ?? "").trim();
  if (override.length > 0) return override;
  return resolve(
    env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"),
    "omega", "tui-real-simulation", "osworld-metrics-venv", "bin", "python",
  );
}

/**
 * Locate which official metrics module defines a metric function by scanning
 * desktop_env/evaluators/metrics/*.py in the pinned checkout.
 */
export function resolveOfficialMetricModule(repoRoot, funcName) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(String(funcName))) {
    throw new Error(`invalid OSWorld metric function name: ${String(funcName)}`);
  }
  const metricsDir = resolve(repoRoot, "desktop_env", "evaluators", "metrics");
  const pattern = new RegExp(`^def ${funcName}\\(`, "mu");
  for (const name of readdirSync(metricsDir).sort()) {
    if (!name.endsWith(".py") || name === "__init__.py" || name === "utils.py") continue;
    if (pattern.test(readFileSync(resolve(metricsDir, name), "utf8"))) return resolve(metricsDir, name);
  }
  throw new Error(`no official OSWorld metrics module defines ${funcName}`);
}

// Loads utils.py + the single module hosting the requested metric by file path
// with stub parent packages, so the heavyweight metrics/__init__.py dependency
// tree is not required. The function code that runs IS the pinned official
// source, unmodified.
const BRIDGE_SCRIPT = `
import importlib.util, json, sys, types

payload = json.loads(sys.stdin.read())
repo = payload["repoRoot"]
for name in ("desktop_env", "desktop_env.evaluators", "desktop_env.evaluators.metrics"):
    if name not in sys.modules:
        module = types.ModuleType(name)
        module.__path__ = []
        sys.modules[name] = module

def load(mod_name, path):
    spec = importlib.util.spec_from_file_location(mod_name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    return module

load("desktop_env.evaluators.metrics.utils", repo + "/desktop_env/evaluators/metrics/utils.py")
module = load("desktop_env.evaluators.metrics.target", payload["moduleFile"])
func = getattr(module, payload["func"])
args = [payload["result"]]
if payload["hasExpected"]:
    args.append(payload["expected"])
score = func(*args, **payload.get("options") or {})
print("${BRIDGE_SENTINEL}" + json.dumps({"score": float(score)}))
`;

/**
 * runMetric implementation that executes the OFFICIAL Python metric function
 * from the pinned OSWorld checkout. Requires a python with that module's
 * dependencies (see INTEGRATION-osworld-verified.md; the smoke venv covers
 * general.py). This is the grader arithmetic only — result states still come
 * from the provider, which needs the GUI VM for real runs.
 */
export function officialMetricBridge({ repoRoot, python, spawn = spawnSync, timeout = 120_000, env = process.env } = {}) {
  const root = resolve(repoRoot ?? resolveOsworldRepoRoot(env));
  const pythonBin = python ?? defaultOsworldMetricsPython(env);
  const runMetric = (funcName, resultState, expectedState, options = {}) => {
    const moduleFile = resolveOfficialMetricModule(root, funcName);
    const run = spawn(pythonBin, ["-c", BRIDGE_SCRIPT], {
      encoding: "utf8",
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      input: JSON.stringify({
        repoRoot: root,
        moduleFile,
        func: funcName,
        result: resultState ?? null,
        hasExpected: expectedState !== undefined,
        expected: expectedState ?? null,
        options,
      }),
    });
    if (run.error !== undefined) throw new Error(`official metric bridge failed to spawn: ${run.error.message}`);
    if (run.status !== 0) {
      throw new Error(`official metric bridge exited ${run.status}: ${String(run.stderr ?? "").slice(-2000)}`);
    }
    const line = String(run.stdout ?? "")
      .split(/\r?\n/u)
      .reverse()
      .find((candidate) => candidate.startsWith(BRIDGE_SENTINEL));
    if (line === undefined) throw new Error("official metric bridge produced no result sentinel");
    return JSON.parse(line.slice(BRIDGE_SENTINEL.length)).score;
  };
  return { kind: "osworld-official-metric-bridge/v1", available: existsSync(pythonBin), pythonBin, repoRoot: root, runMetric };
}

/**
 * Synthetic state provider for wrapper tests and the grader-path smoke ONLY.
 * Result states come from a fixture map keyed by getter type (never from a
 * real desktop); expected states use the official rule-getter behaviour or a
 * fixture map. It is labelled synthetic in evidence so a synthetic-graded
 * result can never masquerade as an end-to-end agent run.
 */
export function syntheticStateProvider({ results = {}, expected = {}, metricRunner, onPostconfig } = {}) {
  if (typeof metricRunner !== "function") {
    throw new Error("syntheticStateProvider requires a metricRunner (use officialMetricBridge().runMetric)");
  }
  return {
    kind: "osworld-synthetic-state-provider/v1",
    runPostconfig(steps) {
      if (typeof onPostconfig === "function") onPostconfig(steps);
    },
    getResult(getterConfig, index) {
      const type = String(getterConfig?.type ?? "");
      const key = Object.hasOwn(results, `${type}#${index}`) ? `${type}#${index}` : type;
      if (!Object.hasOwn(results, key)) {
        const error = new Error(`synthetic state has no result for getter ${type}`);
        error.code = OSWORLD_RESULT_NOT_FOUND;
        throw error;
      }
      return results[key];
    },
    getExpected(getterConfig, index) {
      const type = String(getterConfig?.type ?? "");
      if (type === "rule") return officialRuleExpected(getterConfig);
      const key = Object.hasOwn(expected, `${type}#${index}`) ? `${type}#${index}` : type;
      if (!Object.hasOwn(expected, key)) throw new Error(`synthetic state has no expected fixture for getter ${type}`);
      return expected[key];
    },
    runMetric(funcName, resultState, expectedState, options) {
      return metricRunner(funcName, resultState, expectedState, options);
    },
  };
}

// CLI: grader-path smoke against a real pinned task config with synthetic
// states. This proves the wrapper + official metric arithmetic; it is NOT an
// end-to-end agent run (the GUI-desktop interface is not wired).
const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] !== "--smoke") {
    console.error("usage: node osworld-verified-evaluator.mjs --smoke [taskFile]");
    process.exit(2);
  }
  const repoRoot = resolveOsworldRepoRoot();
  const taskFile = args[1] ?? resolve(
    repoRoot, "evaluation_examples", "examples", "chrome", "030eeff7-b492-4218-b312-701ec99ee0cc.json",
  );
  const official = JSON.parse(readFileSync(taskFile, "utf8"));
  const bridge = officialMetricBridge({ repoRoot });
  if (!bridge.available) {
    console.error(`[osworld-verified] official metric bridge python missing at ${bridge.pythonBin}`);
    process.exit(1);
  }
  const evaluatorConfig = official.evaluator;
  const getterType = evaluatorConfig?.result?.type;
  const run = (results, label) => {
    const outcome = evaluateOsworldStateCheck({
      evaluator: evaluatorConfig,
      actionHistory: ["DONE"],
      provider: syntheticStateProvider({ results, metricRunner: bridge.runMetric }),
    });
    console.log(`[osworld-verified smoke — grader path, NOT an agent run] ${label}: pass=${outcome.pass} score=${outcome.score ?? "n/a"}${outcome.error ? ` error=${outcome.error}` : ""}`);
    return outcome;
  };
  const expectedRules = evaluatorConfig?.expected?.type === "rule" ? evaluatorConfig.expected.rules : undefined;
  const good = run({ [getterType]: expectedRules?.expected ?? "true" }, "known-good synthetic state");
  const bad = run({ [getterType]: "__osworld_smoke_wrong_value__" }, "known-bad synthetic state");
  process.exitCode = good.pass === true && bad.pass === false ? 0 : 1;
}
