// End-to-end composition test for the budget-expiry disposition.
//
// The three layers that had to agree, and did not:
//   run-task.mjs  — decides what a wall-clock expiry MEANS,
//   outcome.mjs   — turns the runner verdict into a graded summary,
//   campaign-report.mjs — decides whether an attempt is reportable at all.
//
// Before the fix, an attempt that delivered a final answer and then kept working
// until the clock ran out was reported as "never reached a terminal state": it
// left the numerator AND the denominator, so a correct, oracle-verified answer
// counted as nothing. This test drives the real durable session store the grader
// reads and asserts the whole chain.

import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { durableFinalAssistantAnswer } from "./exact-final-answer.mjs";
import { budgetExpiryDisposition } from "./turn-budget.mjs";
import { outcome } from "./outcome.mjs";
import { isNonTerminal } from "./campaign-report.mjs";

const SESSION_ID = "task-6-01951d4b65b7-session";
// The measured browsecomp-26 final answer (truncated for the fixture).
const DELIVERED_ANSWER =
  "Explanation: Abdisalam Ibrahim was born in Mogadishu, Somalia, on 1 May 1991 (a Taurus)…\n" +
  "Exact Answer: Abdisalam Ibrahim";

function sessionWorkspace({ withAnswer }) {
  const root = mkdtempSync(resolve(tmpdir(), "turn-budget-"));
  const records = resolve(root, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  const transcript = [{ role: "user", content: "…task prompt…" }];
  if (withAnswer) transcript.push({ role: "assistant", content: DELIVERED_ANSWER });
  writeFileSync(
    resolve(records, "durable_run_fixture.json"),
    JSON.stringify({
      id: "durable_run_fixture",
      updatedAt: "2026-07-27T00:45:48.821Z",
      metadata: { chatSessionId: SESSION_ID, transcript },
    }),
  );
  return root;
}

/** The runner verdict run-task.mjs prints, as batch-drive parses it. */
function runnerVerdict(disposition) {
  return {
    ok: disposition.settled,
    typed: true,
    settled: disposition.settled,
    submitEchoed: true,
    why: disposition.why,
    inputMode: "clipboard",
    budgetReason: disposition.budgetReason,
    answerDelivered: disposition.answerDelivered,
  };
}

/** The diagnostics measured on the real browsecomp-26 capture. */
function healthyTimeoutDiag() {
  return {
    answered: false, // the rendered tail was evicted by the post-answer browsing
    stuckWorking: false,
    providerError: false,
    errorSurfaced: null,
    rawJsonLeak: false,
    promptEchoed: true,
    toolCount: 12,
    goldHit: null,
    wantHit: null,
  };
}

test("budget expiry after a delivered answer is graded, not dropped", () => {
  const workspace = sessionWorkspace({ withAnswer: true });
  const answer = durableFinalAssistantAnswer({ workspace, sessionId: SESSION_ID });
  assert.ok(answer.includes("Abdisalam Ibrahim"));

  const disposition = budgetExpiryDisposition({ answer, reason: "budget-exhausted" });
  assert.equal(disposition.settled, true);
  assert.equal(disposition.why, "budget-exhausted-after-answer");

  const task = { family: "browsecomp", category: "research", oracle: { required: true, pass: true } };
  const summary = outcome(
    runnerVerdict(disposition),
    healthyTimeoutDiag(),
    task,
    { ok: true },
    { ok: true },
    { ok: true },
  );
  assert.equal(summary.settled, true);
  assert.equal(summary.uiOk, true);
  assert.equal(summary.taskOk, true);
  assert.equal(summary.reason, "pass");

  const row = { id: "browsecomp-26", family: "browsecomp", campaign: { executed: true, evaluator_ran: true }, summary, oracle: task.oracle };
  assert.equal(isNonTerminal(row), false, "an attempt whose answer the oracle graded must be reportable");
});

test("browsecomp-26 as captured: reportable even with an unrelated tool-card error", () => {
  // HONEST SCOPE NOTE. The real browsecomp-26 capture also carries
  //   errorSurfaced = "Tool browser_type couldn't complete. [TUI-TOOL-001]…"
  // which is a RECOVERED tool card, not an answer-level failure. Whether that
  // vetoes the grade is the grader layer's business. What THIS layer must
  // guarantee, and what is asserted here, is that the attempt is TERMINAL and
  // REPORTABLE — it lands in the denominator with a concrete graded reason
  // instead of vanishing from both sides of the ratio.
  const workspace = sessionWorkspace({ withAnswer: true });
  const disposition = budgetExpiryDisposition({
    answer: durableFinalAssistantAnswer({ workspace, sessionId: SESSION_ID }),
  });
  const task = { family: "browsecomp", category: "research", oracle: { required: true, pass: true } };
  const summary = outcome(
    runnerVerdict(disposition),
    {
      ...healthyTimeoutDiag(),
      errorSurfaced: "│ Tool browser_type couldn't complete. [TUI-TOOL-001] Check the connection… │",
    },
    task,
    { ok: true },
    { ok: true },
    { ok: true },
  );
  assert.equal(summary.settled, true);
  assert.equal(summary.uiOk, true);
  assert.notEqual(summary.reason, "timeout");
  assert.notEqual(summary.reason, "turn-not-settled");
  const row = { id: "browsecomp-26", family: "browsecomp", campaign: { executed: true, evaluator_ran: true }, summary, oracle: task.oracle };
  assert.equal(isNonTerminal(row), false, "graded, not silently dropped");
});

test("budget expiry with no delivered answer is an honest timeout, and a GRADED fail if the oracle ran", () => {
  // CORRECTED 2026-07-27. This test used to assert that the reporter dropped this row
  // (`isNonTerminal === true`). It did — but only because the row lost. The reporter admitted the
  // identical row when `oracle.pass` was true, so "produced nothing" was never actually the test
  // being applied; the verdict was. That asymmetry could only shrink the denominator, so it could
  // only bias published rates upward. Admission is now decided by whether the ORACLE RAN.
  //
  // What this layer must still guarantee, and still does, is unchanged: the disposition is an
  // honest timeout, the turn is unsettled, and the task did not pass.
  const workspace = sessionWorkspace({ withAnswer: false });
  const answer = durableFinalAssistantAnswer({ workspace, sessionId: SESSION_ID });
  assert.equal(answer, "");

  const disposition = budgetExpiryDisposition({ answer, reason: "budget-exhausted" });
  assert.equal(disposition.settled, false);
  assert.equal(disposition.why, "timeout");

  const task = { family: "browsecomp", category: "research", oracle: { required: true, pass: false } };
  const summary = outcome(runnerVerdict(disposition), { ...healthyTimeoutDiag(), toolCount: 19 }, task);
  assert.equal(summary.settled, false);
  assert.equal(summary.taskOk, false);
  assert.equal(summary.reason, "timeout");

  const row = (oracle) => ({ id: "browsecomp-800", family: "browsecomp", campaign: { executed: true, evaluator_ran: true }, summary, oracle });

  // Its browsecomp oracle RAN and returned false against what the agent produced. That is a
  // measured failure and it belongs in the denominator — the conservative direction.
  assert.equal(isNonTerminal(row(task.oracle)), false, "a recorded verdict is a measurement, win or lose");

  // The bug guard: the SAME row with the verdict flipped must be treated identically. Before the
  // fix, only this one was admitted.
  assert.equal(
    isNonTerminal(row({ required: true, pass: true })),
    isNonTerminal(row({ required: true, pass: false })),
    "admission must never depend on which way the oracle voted",
  );

  // And the genuine non-terminal case is preserved: an oracle that declares it did not evaluate
  // is a fail-closed placeholder, not a measurement — for either verdict.
  for (const pass of [true, false]) {
    assert.equal(
      isNonTerminal(row({ required: true, pass, evidence: { evaluated: false, failClosed: true } })),
      true,
      "an oracle that never ran leaves the attempt non-terminal",
    );
  }
});

test("a delivered-but-WRONG answer becomes a graded FAIL, never a silent drop", () => {
  // The fix must not be able to flatter the pass rate: making these attempts
  // reportable ADDS to the denominator, and a wrong answer scores as a fail.
  const workspace = sessionWorkspace({ withAnswer: true });
  const disposition = budgetExpiryDisposition({
    answer: durableFinalAssistantAnswer({ workspace, sessionId: SESSION_ID }),
  });
  const task = { family: "browsecomp", category: "research", oracle: { required: true, pass: false } };
  const summary = outcome(
    runnerVerdict(disposition),
    healthyTimeoutDiag(),
    task,
    { ok: true },
    { ok: true },
    { ok: true },
  );
  assert.equal(summary.settled, true);
  assert.equal(summary.taskOk, false);
  assert.equal(summary.reason, "oracle-fail");
  const row = { id: "x", family: "browsecomp", campaign: { executed: true, evaluator_ran: true }, summary, oracle: task.oracle };
  assert.equal(isNonTerminal(row), false);
});
