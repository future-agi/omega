export function createCandidateMemoryRuntime(dependencies, state) {
  const {
    ARC_RUNPY_SEEN,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("candidate memory runtime state is required");

function candidateIsMemorySeeded(c) {
  if (!c) return false;
  if (c.memorySeeded === true || c.fromVerifiedMemory === true) return true;
  const hay = (String(c.note || "") + " " + String(c.by || "")).toLowerCase();
  return /(?:memory[-_ ]seed|verified[-_ ]memory|verified-memory-recall|fresh-coverage-memory)/.test(hay);
}
function roundHasMemorySeededCandidate() {
  return state.CANDIDATES.some(candidateIsMemorySeeded);
}
function arcRunpyKey(task, memberName) {
  return String(task && task.benchmark || "?") + ":" + String(task && task.id || "?") + "::" + String(memberName || "member");
}
function rememberArcRunPy(memberName, code, trainPass) {
  if (!state.CURRENT_TASK || state.CURRENT_TASK.benchmark !== "arc") return null;
  const key = arcRunpyKey(state.CURRENT_TASK, memberName);
  const prev = ARC_RUNPY_SEEN.get(key) || { runs: 0, solveSeen: 0, lastCode: "", lastTrainPass: false, lastAt: 0 };
  const next = { ...prev, runs: prev.runs + 1, lastAt: Date.now() };
  const src = String(code || "").trim();
  if (src) {
    next.solveSeen = prev.solveSeen + 1;
    next.lastCode = src;
    next.lastTrainPass = !!trainPass;
  }
  ARC_RUNPY_SEEN.set(key, next);
  return next;
}
function lastArcRunPySolve(task, memberName) {
  try {
    const rec = ARC_RUNPY_SEEN.get(arcRunpyKey(task, memberName));
    if (rec && rec.lastCode) return { ...rec, code: rec.lastCode, memberName: String(memberName || "member") };
    const prefix = String(task && task.benchmark || "?") + ":" + String(task && task.id || "?") + "::";
    let best = null;
    for (const [k, v] of ARC_RUNPY_SEEN.entries()) {
      if (!String(k).startsWith(prefix) || !v || !v.lastCode) continue;
      if (!best || Number(v.lastAt || 0) > Number(best.lastAt || 0)) best = { ...v, code: v.lastCode, memberName: String(k).slice(prefix.length) };
    }
    return best && best.code ? best : null;
  } catch { return null; }
}
function markArcRunPyTrainPass(memberName, trainPass) {
  try {
    if (!state.CURRENT_TASK || state.CURRENT_TASK.benchmark !== "arc") return null;
    const key = arcRunpyKey(state.CURRENT_TASK, memberName);
    const rec = ARC_RUNPY_SEEN.get(key);
    if (!rec) return null;
    const next = { ...rec, lastTrainPass: !!trainPass, lastAt: Date.now() };
    ARC_RUNPY_SEEN.set(key, next);
    return next;
  } catch { return null; }
}
function isInfraProviderError(s) {
  return /fetch failed|RESOURCE_EXHAUSTED|INVALID_ARGUMENT|quota|credit|rate.?limit|too many|overloaded|unavailable|\b(400|402|429|500|502|503|504)\b/i.test(String(s || ""));
}
  return { arcRunpyKey, isInfraProviderError, lastArcRunPySolve, markArcRunPyTrainPass, rememberArcRunPy, roundHasMemorySeededCandidate };
}
