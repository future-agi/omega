// matrix-question-autoresponder - pure policy for Matrix questions that should
// not require an operator. It does not answer benchmark/domain questions; it only
// closes internal control-loop questions where the next step is deterministic.

import { fileURLToPath } from "node:url";

export const MATRIX_QUESTION_AUTORESPONDER_PROTOCOL = "omega-matrix-question-autoresponder/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function answeredQuestionIds(rows = []) {
  return new Set((Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.kind === "answer" && row.id)
    .map((row) => cleanText(row.id, 180))
    .filter(Boolean));
}

export function openMatrixQuestions(rows = []) {
  const answered = answeredQuestionIds(rows);
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.id && row.kind !== "answer" && !answered.has(cleanText(row.id, 180)));
}

export function classifyMatrixQuestion(question = {}) {
  const text = [question.question, question.options, question.context].map((x) => cleanText(x, 3000)).join(" ");
  const goalId = cleanText(question.goalId, 180);
  if (
    /inspection-only pass/i.test(text) &&
    /propose_source_patch/i.test(text) &&
    /(matrix_verdict|no[- ]?code[- ]?needed|source patch)/i.test(text)
  ) {
    return {
      kind: "matrix-no-actuation-policy",
      confidence: 1,
      answer: [
        "No external operator decision is required for this Matrix maintenance policy question.",
        "Resume the held Matrix goal and make the next pass close through one of the existing actuation tools:",
        "call propose_source_patch for a reusable runtime/source gap, or call matrix_close_feedback/matrix_verdict for no-code-needed/resolved/superseded with evidence.",
        "Do not ask this same patch-vs-verdict question again; ask_matrix is only for missing external input, credentials, safety gates, or ambiguous acceptance criteria.",
      ].join(" "),
      goalId,
    };
  }
  return { kind: "", confidence: 0, answer: "", goalId };
}

export function planMatrixQuestionResponses({
  escalationRows = [],
  now = new Date().toISOString(),
} = {}, opts = {}) {
  const limit = Math.max(0, Number(opts.maxQuestionResponses ?? 3) | 0);
  if (!limit) return [];
  const actions = [];
  for (const question of openMatrixQuestions(escalationRows).slice().reverse()) {
    const verdict = classifyMatrixQuestion(question);
    if (!verdict.kind || verdict.confidence < 1 || !verdict.answer) continue;
    actions.push({
      kind: "answer-question",
      id: cleanText(question.id, 180),
      questionId: cleanText(question.id, 180),
      goalId: verdict.goalId,
      answer: verdict.answer,
      reason: verdict.kind,
      ts: now,
    });
    if (actions.length >= limit) break;
  }
  return actions;
}

export function runMatrixQuestionAutoresponderSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[matrix-question-autoresponder-selftest] FAIL " + name); } };
  const rows = [
    { kind: "question", id: "q1", goalId: "g1", question: "Matrix maintenance member ended an inspection-only pass without propose_source_patch, matrix_close_feedback, matrix_verdict, or ask_matrix. Should Matrix promote a source patch, close the feedback as no-code/resolved, or ask a concrete external blocker?" },
    { kind: "question", id: "q2", goalId: "g2", question: "What is the task password?" },
    { kind: "answer", id: "q2", answer: "not applicable" },
  ];
  const actions = planMatrixQuestionResponses({ escalationRows: rows, now: "2026-01-01T00:00:00.000Z" });
  ok("answers no-actuation policy question", actions.length === 1 && actions[0].id === "q1");
  ok("does not answer arbitrary benchmark question", !actions.some((a) => a.id === "q2"));
  console.log("[matrix-question-autoresponder-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runMatrixQuestionAutoresponderSelftest() ? 0 : 1;
}
