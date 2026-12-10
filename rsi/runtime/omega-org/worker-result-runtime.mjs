export function createWorkerResultRuntime(dependencies, state) {
  const {
    BRAIN,
    CTX,
    MATRIX_V2,
    TEAM_ID,
    appendFileSync,
    isLikelyTb2ScriptArtifact,
    readFileSync,
    resolve,
    tb2CandidateSemanticWeak,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("worker result runtime state is required");

function compactJsonText(v, maxChars = 1800) {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, maxChars);
  } catch { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, maxChars); }
}
function renderToolResultsForFinalizer(runOutput, maxChars = 9000) {
  try {
    const results = Array.isArray(runOutput && runOutput.toolResults) ? runOutput.toolResults : [];
    if (!results.length) return "";
    const rows = results.slice(-16).map((r, i) => {
      const idx = results.length - Math.min(results.length, 16) + i + 1;
      const payload = r && (r.content ?? r.output ?? r.result ?? r.data ?? r.error ?? r);
      const body = r && r.ok === false
        ? compactJsonText(payload, 1600)
        : compactJsonText(payload, 2200);
      return "#" + idx + " tool=" + String((r && r.name) || "?") + " ok=" + String(!!(r && r.ok)) + "\n" + body;
    }).filter(Boolean);
    if (!rows.length) return "";
    return ("TOOL RESULTS FROM THIS MEMBER RUN (plain text summary for final answering; do not call tools again):\n" + rows.join("\n\n")).slice(-maxChars);
  } catch { return ""; }
}
function toolNameOfResult(result) {
  return String(
    (result && result.name) ||
    (result && result.toolName) ||
    (result && result.tool) ||
    (result && result.toolCall && result.toolCall.name) ||
    (result && result.data && result.data.name) ||
    (result && result.data && result.data.toolCall && result.data.toolCall.name) ||
    ""
  ).trim();
}
function runOutputToolNames(runOutput) {
  try {
    const results = Array.isArray(runOutput && runOutput.toolResults) ? runOutput.toolResults : [];
    return results.map(toolNameOfResult).filter(Boolean);
  } catch { return []; }
}
function runOutputUsedTool(runOutput, toolName) {
  const target = String(toolName || "").trim();
  return !!(target && runOutputToolNames(runOutput).some((name) => name === target));
}
function candidateAuthorRole(candidate) {
  return state.normalizeRoleId(candidate && (candidate.by || candidate.role || candidate.author || candidate.member));
}
function roleCandidateCountSince(role, startIndex, candidates = state.CANDIDATES) {
  const r = state.normalizeRoleId(role);
  const from = Math.max(0, Math.floor(Number(startIndex) || 0));
  if (!r) return 0;
  return (Array.isArray(candidates) ? candidates : [])
    .slice(from)
    .filter((c) => candidateAuthorRole(c) === r)
    .length;
}
function auditToolResultSummary(task, assignee, subtaskId, block) {
  if (!block || process.env.OMEGA_ORG_TOOL_RESULT_AUDIT === "0") return;
  try {
    appendFileSync(BRAIN + "/tool-result-summaries.jsonl", JSON.stringify({
      ts: new Date().toISOString(),
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: TEAM_ID,
      assignee,
      subtaskId,
      chars: String(block).length,
      summary: String(block).slice(0, Number(process.env.OMEGA_ORG_TOOL_RESULT_AUDIT_CHARS || 12000)),
    }) + "\n");
  } catch {}
}
function shouldForceFinalizeSubtask(benchmark, subtaskId, objective) {
  const b = String(benchmark || "").toLowerCase();
  if (!MATRIX_V2 || !["gaia", "finance"].includes(b)) return true;
  if (process.env.OMEGA_ORG_FORCE_FINALIZE_EXPLORE === "1") return true;
  const s = (String(subtaskId || "") + " " + String(objective || "")).toLowerCase();
  return /\b(review|verify|final|submit)\b/.test(s) || /subtask-(4|5)\b/.test(s);
}
function toolResultsHaveAnswerSignal(benchmark, task, block) {
  const b = String(benchmark || "").toLowerCase();
  if (!MATRIX_V2 || !["gaia", "finance"].includes(b)) return true;
  if (process.env.OMEGA_ORG_FINALIZE_WITHOUT_SIGNAL === "1") return true;
  const s = String(block || "");
  if (!s.trim()) return false;
  if (/FINAL ANSWER\s*:/i.test(s)) return true;
  if (/\banswer\s*(?:is|=|:)\s*[^\s,;][^\n]{0,160}/i.test(s)) return true;
  const q = String((task && (task.question || task.problem)) || "").toLowerCase();
  if (/\bpubchem\s+cid\b|\bcid\b/.test(q) && /\b(?:pubchem\s*)?cid(?:s)?\b[^0-9]{0,80}\d{2,12}/i.test(s) && /\b(answer|final|selected|heaviest|winner|result)\b/i.test(s)) return true;
  return false;
}
function hasGradableCandidateFor(benchmark, candidates = state.CANDIDATES) {
  if (benchmark === "arc") return candidates.some((c) => c && /def\s+solve/.test(String(c.code || "")));
  if (benchmark === "swe") return candidates.some((c) => c && c.patch != null && String(c.patch).trim());
  if (benchmark === "tb2") return candidates.some((c) => c && (
    (c.answer != null && isLikelyTb2ScriptArtifact(c.answer)) ||
    (c.patch != null && String(c.patch).trim()) ||
    ((c.workContainer || c.tb2WorkContainer) && !tb2CandidateSemanticWeak(c))
  ));
  return candidates.some((c) => c && c.answer != null && String(c.answer).trim());
}
function ownTeamLogTailForTask(task, maxChars = 5000) {
  try {
    const b = process.env.OMEGA_ORG_BENCHMARK || (task && task.benchmark);
    const id = process.env.OMEGA_BENCH_TEAM_ID;
    if (!b || id == null || !task) return "";
    const raw = readFileSync(resolve(CTX, "omega-team-" + b + "-" + id + ".log"), "utf8");
    const marker = "[omega-org] task " + task.id + " (" + task.benchmark + ")";
    const start = raw.lastIndexOf(marker);
    // P21 CONTAMINATION FIX: if THIS task's marker isn't in the team log, return "" — NEVER fall back to the
    // log tail, which contains a PRIOR task's "FINAL ANSWER" and gets regurgitated for this task (proven:
    // task 7556cbdb's "banana taffy" leaked onto ca94a79c). Only ever return THIS task's own trace.
    if (start < 0) return "";
    const slice = raw.slice(start);
    const lines = slice.split(/\r?\n/).filter((l) => l && !l.startsWith("{"))
      .filter((l) => !/^\[(fleet-start|fleet-recover)\]/.test(l))
      .filter((l) => !/^\[omega-org\] (LIVE|adapter|SHARED|de-orphaned|brain-memory|CONTINUOUS|benchmarks|BENCHMARK TEAM|sub-team|initial fleet queue|===== PASS)/.test(l))
      // belt-and-suspenders: strip any leaked FINAL ANSWER / prior-task answer lines so they can't be regurgitated
      .filter((l) => !/FINAL ANSWER\s*:/i.test(l) && !/MATRIX-V2 .*member=/.test(l));
    return lines.join("\n").slice(-maxChars);
  } catch { return ""; }
}
  return { auditToolResultSummary, hasGradableCandidateFor, ownTeamLogTailForTask, renderToolResultsForFinalizer, roleCandidateCountSince, runOutputToolNames, runOutputUsedTool, shouldForceFinalizeSubtask, toolResultsHaveAnswerSignal };
}
