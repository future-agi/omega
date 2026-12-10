// python-runtime — shared host Python selection for Omega runtime tools.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

// OMEGA_PYTHON selects a specific interpreter (for example a project venv);
// otherwise the host `python3` on PATH is used.
export function resolveOmegaPython({ env = process.env } = {}) {
  if (env && env.OMEGA_PYTHON) return String(env.OMEGA_PYTHON);
  return "python3";
}

export function hostPythonEnv({ env = process.env, python } = {}) {
  const py = String(python || resolveOmegaPython({ env }));
  const bin = py.includes("/") ? dirname(py) : "";
  const path = bin ? bin + (env.PATH ? ":" + env.PATH : "") : env.PATH;
  return { ...env, OMEGA_PYTHON: py, ...(path ? { PATH: path } : {}) };
}

export function hostPythonPrelude(python) {
  const py = shellQuote(String(python || "python3"));
  return [
    "export OMEGA_PYTHON=" + py,
    'python() { "$OMEGA_PYTHON" "$@"; }',
    'python3() { "$OMEGA_PYTHON" "$@"; }',
    "export -f python python3",
  ].join("\n");
}

export function runPythonRuntimeSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[python-runtime-selftest] FAIL " + name); } };
  ok("env override wins", resolveOmegaPython({ env: { OMEGA_PYTHON: "/py" }, coreRoot: "/core", exists: () => true }) === "/py");
  ok("no OMEGA_PYTHON falls back to python3 even when a venv exists", resolveOmegaPython({ env: {}, coreRoot: "/core", exists: () => true }) === "python3");
  ok("fallback is python3", resolveOmegaPython({ env: {} }) === "python3");
  ok("path prepends python bin", hostPythonEnv({ env: { PATH: "/usr/bin" }, python: "/venv/bin/python" }).PATH === "/venv/bin:/usr/bin");
  ok("prelude defines python3", /python3\(\)/.test(hostPythonPrelude("/venv/bin/python")));
  console.log("[python-runtime-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runPythonRuntimeSelftest() ? 0 : 1;
}
