// matrix-escalation-state - pure helpers for Matrix question lifecycle.
//
// Runtime code owns file IO. This component decides whether a question is
// already open so Matrix cannot grow an unbounded duplicate escalation queue.

import { fileURLToPath } from "node:url";

export const MATRIX_ESCALATION_STATE_PROTOCOL = "omega-matrix-escalation-state/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function normalizeQuestion(value) {
  return cleanText(value, 2000).toLowerCase();
}

export function answeredMatrixQuestionIds(rows = []) {
  return new Set((Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.kind === "answer" && row.id)
    .map((row) => cleanText(row.id, 180))
    .filter(Boolean));
}

export function findOpenMatrixQuestion(rows = [], {
  goalId = "",
  question = "",
  now = new Date().toISOString(),
  maxAgeMs = 6 * 60 * 60 * 1000,
} = {}) {
  const q = normalizeQuestion(question);
  const gid = cleanText(goalId, 180);
  if (!q) return { ok: false, reason: "question is required" };
  const list = Array.isArray(rows) ? rows : [];
  const answered = answeredMatrixQuestionIds(list);
  const nowMs = Date.parse(now);
  const cutoff = Number.isFinite(nowMs) && Number(maxAgeMs) > 0 ? nowMs - Number(maxAgeMs) : null;
  for (const row of list.slice().reverse()) {
    if (!row || row.kind === "answer") continue;
    const id = cleanText(row.id, 180);
    if (!id || answered.has(id)) continue;
    if (gid && cleanText(row.goalId, 180) !== gid) continue;
    if (normalizeQuestion(row.question) !== q) continue;
    const tsMs = Date.parse(row.ts || "");
    if (cutoff != null && Number.isFinite(tsMs) && tsMs < cutoff) continue;
    return { ok: true, question: row, reason: "matching open Matrix question exists" };
  }
  return { ok: false, reason: "no matching open Matrix question" };
}

export function runMatrixEscalationStateSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[matrix-escalation-state-selftest] FAIL " + name); } };
  const rows = [
    { ts: "2026-01-01T00:00:00.000Z", kind: "question", id: "q-old", goalId: "g1", question: "Need decision?" },
    { ts: "2026-01-01T00:01:00.000Z", kind: "answer", id: "q-old", answer: "done" },
    { ts: "2026-01-01T00:02:00.000Z", kind: "question", id: "q-open", goalId: "g1", question: "Need   decision?" },
    { ts: "2026-01-01T00:03:00.000Z", kind: "question", id: "q-other", goalId: "g2", question: "Need decision?" },
  ];
  ok("answered ids recorded", answeredMatrixQuestionIds(rows).has("q-old"));
  ok("finds matching open question", findOpenMatrixQuestion(rows, { goalId: "g1", question: "Need decision?", now: "2026-01-01T00:04:00.000Z" }).question.id === "q-open");
  ok("ignores answered question", findOpenMatrixQuestion(rows, { goalId: "g1", question: "Need decision?", now: "2026-01-01T00:04:00.000Z" }).question.id !== "q-old");
  ok("keeps goal scope", findOpenMatrixQuestion(rows, { goalId: "g2", question: "Need decision?", now: "2026-01-01T00:04:00.000Z" }).question.id === "q-other");
  ok("honors age cutoff", findOpenMatrixQuestion(rows, { goalId: "g1", question: "Need decision?", now: "2026-01-02T00:00:00.000Z", maxAgeMs: 1000 }).ok === false);
  console.log("[matrix-escalation-state-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runMatrixEscalationStateSelftest() ? 0 : 1;
}
