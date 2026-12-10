// arc-candidate-escrow — retain ARC solvers produced in run_python until the oracle can grade them.
//
// The runtime owns candidate queueing and execution. This component is deliberately pure:
// it tracks per-task/member run_python attempts and returns the best retained `def solve`
// candidate without knowing about files, logs, models, or the oracle.
import { fileURLToPath } from "node:url";

export const ARC_CANDIDATE_ESCROW_PROTOCOL = "omega-arc-candidate-escrow/v0";

export function arcRunPythonKey(task, memberName) {
  return String((task && task.benchmark) || "?") + ":" + String((task && task.id) || "?") + "::" + String(memberName || "member");
}

export function rememberArcRunPython(store, task, memberName, code, trainPass, { now = () => Date.now() } = {}) {
  if (!(store instanceof Map) || !task || task.benchmark !== "arc") return null;
  const key = arcRunPythonKey(task, memberName);
  const prev = store.get(key) || { runs: 0, solveSeen: 0, lastCode: "", lastTrainPass: false, lastAt: 0 };
  const src = String(code || "").trim();
  const next = { ...prev, runs: Number(prev.runs || 0) + 1, lastAt: Number(now()) || Date.now() };
  if (src) {
    next.solveSeen = Number(prev.solveSeen || 0) + 1;
    next.lastCode = src;
    next.lastTrainPass = !!trainPass;
  }
  store.set(key, next);
  return next;
}

export function bestArcRunPythonSolve(store, task, memberName) {
  if (!(store instanceof Map) || !task || task.benchmark !== "arc") return null;
  const exact = store.get(arcRunPythonKey(task, memberName));
  if (exact && exact.lastCode) return { ...exact, code: exact.lastCode, memberName: String(memberName || "member") };

  const prefix = String(task.benchmark || "?") + ":" + String(task.id || "?") + "::";
  let best = null;
  for (const [key, value] of store.entries()) {
    if (!String(key).startsWith(prefix) || !value || !value.lastCode) continue;
    const candidate = { ...value, code: value.lastCode, memberName: String(key).slice(prefix.length) };
    if (!best || Number(candidate.lastAt || 0) >= Number(best.lastAt || 0)) best = candidate;
  }
  return best && best.code ? best : null;
}

export function runArcCandidateEscrowSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[arc-candidate-escrow-selftest] FAIL " + name); } };
  const task = { benchmark: "arc", id: "abc" };
  const other = { benchmark: "arc", id: "xyz" };
  const store = new Map();
  let t = 100;
  ok("non-arc ignored", rememberArcRunPython(store, { benchmark: "gaia", id: "g" }, "lead", "def solve(grid): return grid", false, { now: () => t++ }) === null);
  ok("analysis-only records run", rememberArcRunPython(store, task, "analyst", "", false, { now: () => t++ }).runs === 1);
  ok("solver records code", rememberArcRunPython(store, task, "engineer", "def solve(grid):\n    return grid", false, { now: () => t++ }).solveSeen === 1);
  rememberArcRunPython(store, task, "reviewer", "def solve(grid):\n    return [[0]]", true, { now: () => t++ });
  rememberArcRunPython(store, other, "lead", "def solve(grid):\n    return [[9]]", true, { now: () => t++ });
  ok("exact member wins", bestArcRunPythonSolve(store, task, "engineer").memberName === "engineer");
  ok("fallback picks latest same task", bestArcRunPythonSolve(store, task, "lead").memberName === "reviewer");
  ok("does not cross tasks", bestArcRunPythonSolve(store, other, "missing").code.includes("[[9]]"));
  console.log("[arc-candidate-escrow-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runArcCandidateEscrowSelftest() ? 0 : 1;
}
