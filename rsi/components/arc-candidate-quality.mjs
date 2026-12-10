// arc-candidate-quality — execution-backed ARC candidate readiness checks.
//
// This component stays small: it does not know about society roles, ledgers, or
// oracle gold. It only answers whether a submitted solver reproduces every
// visible train output, using an injected sandbox runner.
import { fileURLToPath } from "node:url";

export function arcTrainPassCacheKey(task, candidate) {
  return String((task && task.id) || "?") + "::" + String((candidate && candidate.code) || "");
}

export function arcTrainOutputsPass(task, outputs) {
  const train = Array.isArray(task && task.train) ? task.train : [];
  return !!(train.length && Array.isArray(outputs) && train.every((p, i) => outputs[i] != null && JSON.stringify(outputs[i]) === JSON.stringify(p.output)));
}

export async function hasArcTrainPassingCandidate({
  task,
  candidates = [],
  runProgram,
  cache = null,
} = {}) {
  if (!task || task.benchmark !== "arc" || !Array.isArray(task.train) || !task.train.length) return false;
  if (!Array.isArray(candidates) || !candidates.length || typeof runProgram !== "function") return false;
  const trainInputs = task.train.map((p) => p.input);
  for (const cand of candidates) {
    const code = String((cand && cand.code) || "");
    if (!/def\s+solve\s*\(/.test(code)) continue;
    const key = arcTrainPassCacheKey(task, cand);
    if (cache && cache.has(key)) {
      if (cache.get(key)) return true;
      continue;
    }
    let ok = false;
    try {
      ok = arcTrainOutputsPass(task, await runProgram(code, trainInputs));
    } catch {
      ok = false;
    }
    if (cache) cache.set(key, ok);
    if (ok) return true;
  }
  return false;
}

export function runArcCandidateQualitySelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[arc-candidate-quality-selftest] FAIL " + name); } };
  const task = { benchmark: "arc", id: "t", train: [{ input: [[1]], output: [[2]] }] };
  ok("outputs pass", arcTrainOutputsPass(task, [[[2]]]) === true);
  ok("outputs fail", arcTrainOutputsPass(task, [[[1]]]) === false);
  const cache = new Map();
  const good = hasArcTrainPassingCandidate({
    task,
    candidates: [{ code: "def solve(grid):\n    return [[2]]" }],
    runProgram: async () => [[[2]]],
    cache,
  });
  const bad = hasArcTrainPassingCandidate({
    task,
    candidates: [{ code: "def solve(grid):\n    return grid" }],
    runProgram: async () => [[[1]]],
    cache,
  });
  return Promise.all([good, bad]).then(([goodOk, badOk]) => {
    ok("detects train pass", goodOk === true);
    ok("rejects train fail", badOk === false);
    ok("cache populated", cache.size === 2);
    console.log("[arc-candidate-quality-selftest] " + pass + " pass / " + fail + " fail");
    return fail === 0;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = (await runArcCandidateQualitySelftest()) ? 0 : 1;
}
