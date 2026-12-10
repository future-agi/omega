// finance-verdict - the Finance-Agent-v2 grade (C3b step 2a). Moved from finance-adapter.mjs oracle(); the logic is
// unchanged, and so is every reason string except the proxy's FAIL reason, which no longer names the missing figures.
// Only the grading service (rsi/runtime/grading-service.mjs, via oracle-verdicts.mjs) imports this module,
// from the pinned base commit; the runner never loads it.
//
// No reason this module returns names a reference value (a gold figure): the proxy's FAIL reason gives counts only.
//
// ORACLE - official-first, fail-closed. A benchmark pass is credited only when an imported Vals result matches this
// exact task and output. The deterministic numeric matcher is an explicit opt-in triage proxy (allowLocalProxy,
// OMEGA_FINANCE_ALLOW_PROXY=1 in the adapter) and is never labeled official. The gold (unit-bearing figures extracted
// from the rubric at load time) arrives from the grading service's reference store, never from the task object.
import { readFileSync } from "node:fs";
import { answerNumbers } from "./finance-figures.mjs";

export const FINANCE_OFFICIAL_METRIC = "finance-agent-v2-official-vals";
export const FINANCE_PROXY_METRIC = "finance-local-numeric-rubric-proxy";
const OFFICIAL_METRIC = FINANCE_OFFICIAL_METRIC;
const PROXY_METRIC = FINANCE_PROXY_METRIC;

// ── numMatch — bridged VERBATIM from omega-org.mjs (the org's numeric/tolerance idea) ─
const _isF = (s) => { const n = Number(String(s).replace(/[$%,]/g, "")); return String(s).trim() !== "" && !isNaN(n); };
const _nn = (s) => Number(String(s).replace(/[$%,]/g, ""));
const _nstr = (s) => String(s).toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
function gscore(ma, gt) { ma = String(ma).trim(); gt = String(gt).trim(); if (_isF(gt)) return _isF(ma) && _nn(ma) === _nn(gt); if (/[,;]/.test(gt)) { const g = gt.split(/[,;]/).map((x) => x.trim()), m = ma.split(/[,;]/).map((x) => x.trim()); return g.length === m.length && g.every((x, i) => _nstr(m[i]) === _nstr(x)); } return _nstr(ma) === _nstr(gt); }
function numMatch(ma, gold, tolPct = 0.005) { if (_isF(gold) && _isF(ma)) { const g = _nn(gold), m = _nn(ma); return g === 0 ? Math.abs(m) <= tolPct : Math.abs(m - g) / Math.abs(g) <= tolPct; } return gscore(ma, gold); }

// ── OFFICIAL VALS IMPORT — only this path can create official Finance credit ─────────
const _foldWs = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
const _normKey = (s) => _foldWs(s).toLowerCase();
function _casePick(obj, key) {
  if (!obj || typeof obj !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  const lk = key.toLowerCase();
  for (const k of Object.keys(obj)) if (String(k).toLowerCase() === lk) return obj[k];
  return undefined;
}
function pick(obj, paths) {
  for (const p of paths) {
    let cur = obj;
    let ok = true;
    for (const part of String(p).split(".")) {
      cur = _casePick(cur, part);
      if (cur === undefined || cur === null) { ok = false; break; }
    }
    if (ok) return cur;
  }
  return undefined;
}
function flattenOfficialPayload(value, parent = {}) {
  if (Array.isArray(value)) return value.flatMap((v) => flattenOfficialPayload(v, parent));
  if (!value || typeof value !== "object") return [];

  const inherited = {};
  for (const k of ["run_id", "runId", "url", "run_url", "test_suite_id", "testSuiteId", "model", "timestamp", "completed_at"]) {
    const v = pick(value, [k]);
    if (v !== undefined && v !== null && typeof v !== "object") inherited[k] = v;
  }
  const nextParent = { ...parent, ...inherited };
  for (const key of ["test_results", "testResults", "results", "rows", "data", "tests"]) {
    const arr = pick(value, [key]);
    if (Array.isArray(arr)) return arr.flatMap((v) => flattenOfficialPayload(v, nextParent));
  }

  const entries = Object.entries(value);
  const objectMap = entries.length > 0 && entries.every(([, v]) => v && typeof v === "object" && !Array.isArray(v));
  const idMap = objectMap && entries.every(([k]) => /^(finance-\d+|\d+)$/.test(String(k)));
  if (idMap) return entries.flatMap(([k, v]) => flattenOfficialPayload({ task: k, ...v }, nextParent));
  return [{ ...nextParent, ...value }];
}
function loadOfficialRows(officialResultsFile) {
  let raw = "";
  try { raw = readFileSync(officialResultsFile, "utf8").trim(); } catch { return []; }
  if (!raw) return [];
  try { return flattenOfficialPayload(JSON.parse(raw)); } catch {}
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { rows.push(...flattenOfficialPayload(JSON.parse(t))); } catch {}
  }
  return rows;
}
function taskMatchesOfficialRecord(task, rec) {
  const id = pick(rec, ["task", "task_id", "taskId", "id", "question_id", "questionId"]);
  if (id != null) {
    const ids = new Set([String(task.id), String(task.id).replace(/^finance-/, "")]);
    if (ids.has(String(id))) return true;
  }
  const q = pick(rec, ["question", "Question", "input_under_test", "inputUnderTest", "input", "test_input", "testInput"]);
  return q != null && _normKey(q) === _normKey(task.question);
}
function recordOutput(rec) {
  const out = pick(rec, ["llm_output", "llmOutput", "model_output", "modelOutput", "output", "prediction", "final_answer", "finalAnswer", "answer"]);
  if (out == null || typeof out === "object") return null;
  const s = _foldWs(out);
  return s ? s : null;
}
function parseBool(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v >= 1 : null;
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (["true", "pass", "passed", "ok", "correct", "resolved", "success", "successful", "yes"].includes(s)) return true;
  if (["false", "fail", "failed", "wrong", "incorrect", "unresolved", "error", "no"].includes(s)) return false;
  return null;
}
function parseOfficialNum(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim().replace(/%$/, ""));
    if (Number.isFinite(n)) return n;
  }
  return null;
}
function officialDecision(rec) {
  const b = parseBool(pick(rec, ["passed", "pass", "ok", "resolved", "all_pass", "allPass", "success", "successful", "correct"]));
  if (b !== null) return { known: true, ok: b, score: parseOfficialNum(pick(rec, ["score", "primary_score", "primaryScore", "test_score", "testScore"])) };

  const checks = pick(rec, ["checks", "check_results", "checkResults", "criteria_results", "criteriaResults", "eval_results", "evalResults"]);
  if (Array.isArray(checks) && checks.length) {
    const bools = checks.map((c) => parseBool(pick(c, ["passed", "pass", "ok", "correct", "success"]))).filter((x) => x !== null);
    if (bools.length === checks.length) return { known: true, ok: bools.every(Boolean), score: bools.filter(Boolean).length / bools.length };
    const nums = checks.map((c) => parseOfficialNum(pick(c, ["score", "value"]))).filter((x) => x !== null);
    if (nums.length === checks.length) return { known: true, ok: nums.every((n) => n >= 1), score: nums.reduce((a, b) => a + b, 0) / nums.length };
  }

  const s = parseOfficialNum(pick(rec, ["score", "primary_score", "primaryScore", "test_score", "testScore"]));
  if (s !== null) return { known: true, ok: s >= 1, score: s };
  return { known: false };
}
function officialValsVerdict(task, answered, { officialResultsFile, trustOfficialWithoutOutput }) {
  const records = loadOfficialRows(officialResultsFile).filter((r) => taskMatchesOfficialRecord(task, r));
  if (!records.length) return { found: false };

  for (const rec of records) {
    const officialOut = recordOutput(rec);
    if (!officialOut) continue;
    const cand = answered.find((c) => _foldWs(c.answer) === officialOut);
    if (!cand) continue;
    const d = officialDecision(rec);
    if (!d.known) return { found: true, record: rec, candidate: cand, undecidable: true, outputMatched: true };
    return { found: true, record: rec, candidate: cand, decision: d, outputMatched: true };
  }

  if (trustOfficialWithoutOutput) {
    const rec = records[records.length - 1];
    const d = officialDecision(rec);
    if (!d.known) return { found: true, record: rec, candidate: answered[answered.length - 1], undecidable: true, noOutput: true };
    return { found: true, record: rec, candidate: answered[answered.length - 1], decision: d, noOutput: true };
  }
  return { found: true, outputMismatch: true };
}
function officialMeta(rec) {
  return {
    officialAligned: true,
    officialMetric: OFFICIAL_METRIC,
    valsRunId: pick(rec, ["run_id", "runId"]),
    valsRunUrl: pick(rec, ["run_url", "runUrl", "url"]),
    valsSuiteId: pick(rec, ["test_suite_id", "testSuiteId"]),
  };
}

// The grade: latest answer vs this task's gold. Require ALL gold figures to be covered (set-consume, order-free, 0.5%
// numMatch). Honest skip when a task has no unit-bearing gold. Never a fake pass, never a false fail.
//   task      { id, question } (visible fields only; used to match an imported official record)
//   options   { gold, officialResultsFile, allowLocalProxy, trustOfficialWithoutOutput }
export function financeVerdict(task, candidates, { gold: referenceGold = null, officialResultsFile = "", allowLocalProxy = false, trustOfficialWithoutOutput = false } = {}) {
  const answered = [...(candidates || [])].filter((c) => c && c.answer != null && String(c.answer).trim());
  const a = answered[answered.length - 1];
  if (!a) return { ok: false, reason: "no answer proposed yet (propose_solution with `answer`)" };

  const official = officialValsVerdict(task, answered, { officialResultsFile, trustOfficialWithoutOutput });
  if (official.found && official.decision) {
    const d = official.decision;
    return {
      ok: d.ok,
      reason: "FINANCE official Vals result import: " + (d.ok ? "PASS" : "FAIL") + (d.score != null ? " score=" + d.score : "") + (official.noOutput ? " (trusted record without output)" : ""),
      by: official.candidate && official.candidate.by,
      answer: String(official.candidate && official.candidate.answer || "").slice(0, 120),
      officialScore: d.score,
      ...officialMeta(official.record),
    };
  }
  if (official.found && official.undecidable) {
    return { ok: false, skipped: true, reason: "FINANCE official Vals record found for this task/output but no pass/fail or per-check score was importable", by: a.by, officialAligned: false, officialMetric: "finance-official-import-undecidable" };
  }
  if (official.found && official.outputMismatch) {
    return { ok: false, skipped: true, reason: "FINANCE official Vals record exists for this task, but none of this run's candidate answers exactly match the imported llm_output; withholding credit", by: a.by, officialAligned: false, officialMetric: "finance-official-output-mismatch" };
  }

  if (!allowLocalProxy) {
    return {
      ok: false,
      skipped: true,
      reason: "FINANCE official Vals result unavailable: import a Vals JSON/JSONL run to " + officialResultsFile + " (or set OMEGA_FINANCE_VALS_RESULTS). Local numeric proxy is disabled for benchmark credit.",
      by: a.by,
      officialAligned: false,
      officialMetric: "finance-official-unavailable",
    };
  }

  const gold = Array.isArray(referenceGold) ? referenceGold : [];
  if (gold.length === 0) {
    return { ok: false, reason: "FINANCE: no extractable unit-bearing gold; official Vals v2 uses LLM-jury rubric grading, so this local numeric proxy withholds the task", skipped: true, officialAligned: false, officialMetric: "finance-official-unavailable" };
  }
  const ans = answerNumbers(a.answer);
  const used = new Array(ans.length).fill(false);
  const missing = [];
  for (const g of gold) {
    let hit = -1;
    for (let i = 0; i < ans.length; i++) {
      if (used[i]) continue;
      if (numMatch(ans[i], g)) { hit = i; break; }
    }
    if (hit >= 0) used[hit] = true;
    else missing.push(g);
  }
  if (missing.length === 0) {
    return { ok: true, reason: `FINANCE local numeric-rubric proxy: all ${gold.length} figures matched (<=0.5%); not Vals v2 LLM-jury primary metric`, by: a.by, answer: String(a.answer).slice(0, 120), officialAligned: false, officialMetric: PROXY_METRIC };
  }
  // REDACTED: the reason names how many ground-truth figures are missing, never which. It reaches every member
  // as the oracle lesson, so a figure named here would be a reference value handed back across attempts.
  return { ok: false, reason: `FINANCE local numeric-rubric proxy: ${missing.length}/${gold.length} ground-truth figures missing from answer (values withheld)`, by: a.by, officialAligned: false, officialMetric: PROXY_METRIC };
}
