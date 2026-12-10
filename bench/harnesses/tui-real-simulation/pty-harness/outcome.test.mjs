import assert from "node:assert/strict";
import test from "node:test";
import { outcome } from "./outcome.mjs";

const answered = {
  answered: true,
  providerError: false,
  errorSurfaced: null,
  stuckWorking: false,
  rawJsonLeak: false,
};

test("reports a concrete failed-turn marker before stuck-working", () => {
  const verdict = {
    why: "done",
    turns: [
      { typed: true, settled: true, submitEchoed: true },
      {
        typed: false,
        settled: false,
        submitEchoed: false,
        why: "prompt-submitted-truncated",
      },
    ],
  };

  const result = outcome(verdict, {
    ...answered,
    promptEchoed: true,
    stuckWorking: true,
  });

  assert.equal(result.typed, false);
  assert.equal(result.reason, "prompt-submitted-truncated");
});

test("reports a concrete single-task verdict before stuck-working", () => {
  const result = outcome({
    typed: true,
    settled: false,
    submitEchoed: false,
    why: "prompt-submit-echo-missing",
  }, {
    ...answered,
    promptEchoed: true,
    stuckWorking: true,
  });

  assert.equal(result.reason, "prompt-submit-echo-missing");
});

test("reports an unnamed typing failure before stuck-working", () => {
  const result = outcome({
    typed: false,
    settled: false,
    submitEchoed: false,
  }, {
    ...answered,
    promptEchoed: true,
    stuckWorking: true,
  });

  assert.equal(result.reason, "prompt-not-typed");
});

test("does not promote a successful verdict label to a failure reason", () => {
  const result = outcome({
    typed: true,
    settled: true,
    submitEchoed: true,
    why: "turn-settled",
  }, answered);

  assert.equal(result.reason, "pass");
  assert.equal(result.taskOk, true);
});

test("retains stuck-working when there is no concrete send-turn failure", () => {
  const result = outcome({
    typed: true,
    settled: true,
    submitEchoed: true,
    why: "turn-settled",
  }, {
    ...answered,
    promptEchoed: true,
    stuckWorking: true,
  });

  assert.equal(result.reason, "stuck-working");
});

test("requires healthy exact terminal evidence when the harness provides it", () => {
  const failed = outcome({
    typed: true,
    settled: true,
    submitEchoed: true,
  }, answered, undefined, {
    ok: false,
    health: { normalBufferRestored: false },
  });

  assert.equal(failed.terminalScreenOk, false);
  assert.equal(failed.uiOk, false);
  assert.equal(failed.taskOk, false);
  assert.equal(failed.reason, "terminal-screen-unhealthy");

  const passed = outcome({
    typed: true,
    settled: true,
    submitEchoed: true,
  }, answered, undefined, { ok: true });
  assert.equal(passed.terminalScreenOk, true);
  assert.equal(passed.taskOk, true);
  assert.equal(passed.reason, "pass");
});

test("requires a valid PTY input-action journal when the harness provides one", () => {
  const failed = outcome({
    typed: true,
    settled: true,
    submitEchoed: true,
  }, answered, undefined, { ok: true }, { ok: false });
  assert.equal(failed.terminalScreenOk, true);
  assert.equal(failed.inputActionsOk, false);
  assert.equal(failed.uiOk, false);
  assert.equal(failed.reason, "pty-action-evidence-unhealthy");

  const passed = outcome({
    typed: true,
    settled: true,
    submitEchoed: true,
  }, answered, undefined, { ok: true }, { ok: true });
  assert.equal(passed.inputActionsOk, true);
  assert.equal(passed.taskOk, true);
});

test("requires a reconstructable exact xterm timeline when the harness provides one", () => {
  const failed = outcome({
    typed: true,
    settled: true,
    submitEchoed: true,
  }, answered, undefined, { ok: true }, { ok: true }, { ok: false });
  assert.equal(failed.terminalTimelineOk, false);
  assert.equal(failed.uiOk, false);
  assert.equal(failed.reason, "terminal-timeline-unhealthy");

  const passed = outcome({
    typed: true,
    settled: true,
    submitEchoed: true,
  }, answered, undefined, { ok: true }, { ok: true }, { ok: true });
  assert.equal(passed.terminalTimelineOk, true);
  assert.equal(passed.taskOk, true);
});

test("a contractual JSON envelope answer is not a raw-json-leak failure", () => {
  const verdict = { typed: true, settled: true, submitEchoed: true };
  const envelopeDiag = { ...answered, rawJsonLeak: true };
  const verifiedTask = {
    id: "webarena-verified-64-r2",
    family: "webarena",
    eval: [{ evaluator: "AgentResponseEvaluator" }],
    oracle: { kind: "webarena-verified-official-evaluation/v1", required: true, pass: true },
  };
  const passed = outcome(verdict, envelopeDiag, verifiedTask);
  assert.equal(passed.uiOk, true);
  assert.equal(passed.taskOk, true);
  assert.equal(passed.reason, "pass");

  // A failing verified oracle still reads oracle-fail, not raw-json-leak.
  const failedOracle = outcome(verdict, envelopeDiag, {
    ...verifiedTask,
    oracle: { kind: "webarena-verified-official-evaluation/v1", required: true, pass: false },
  });
  assert.equal(failedOracle.reason, "oracle-fail");

  // Non-envelope tasks keep the raw-json-leak gate.
  const plain = outcome(verdict, envelopeDiag, { id: "webarena-64", family: "webarena" });
  assert.equal(plain.uiOk, false);
  assert.equal(plain.reason, "raw-json-leak");
});

test("a passed required oracle outranks a trailing dynamic-followup transport failure", () => {
  // Real shape from run-convo.mjs: the task's turns all passed, then the
  // user-simulator transport timed out and recordDynamicFailure appended a
  // pseudo-turn with typed/settled=false.
  const verdict = {
    ok: false,
    why: "done",
    turns: [
      { turn: 0, typed: true, settled: true, submitEchoed: true },
      { turn: 1, typed: true, settled: true, submitEchoed: true },
      {
        turn: 2,
        typed: false,
        settled: false,
        submitEchoed: false,
        why: "dynamic-prompt-failed",
        error: "dynamic prompt command failed: fetch failed (ETIMEDOUT)",
      },
    ],
  };
  const task = {
    id: "tau2-telecom-42",
    family: "tau2-telecom",
    oracle: { kind: "tau2-official-evaluation/v1", required: true, pass: true, reward: 1 },
  };

  const result = outcome(verdict, answered, task);
  assert.equal(result.typed, true);
  assert.equal(result.settled, true);
  assert.equal(result.taskOk, true);
  assert.equal(result.reason, "pass");
  // The marker stays visible as a diagnostic warning.
  assert.deepEqual(result.warnings, ["dynamic-prompt-failed"]);
});

test("a dynamic-followup failure still vetoes when the required oracle did not pass", () => {
  const verdict = {
    ok: false,
    why: "done",
    turns: [
      { turn: 0, typed: true, settled: true, submitEchoed: true },
      { turn: 1, typed: false, settled: false, submitEchoed: false, why: "dynamic-prompt-failed" },
    ],
  };
  const failedOracle = outcome(verdict, answered, {
    id: "tau2-telecom-43",
    family: "tau2-telecom",
    oracle: { kind: "tau2-official-evaluation/v1", required: true, pass: false },
  });
  assert.equal(failedOracle.taskOk, false);
  assert.equal(failedOracle.reason, "dynamic-prompt-failed");
  assert.equal(failedOracle.warnings, undefined);

  // No oracle at all: the pseudo-turn keeps its veto too.
  const noOracle = outcome(verdict, answered, { id: "tau2-telecom-44", family: "tau2-telecom" });
  assert.equal(noOracle.taskOk, false);
  assert.equal(noOracle.reason, "dynamic-prompt-failed");
});

// ── Regression: an official grader that RAN and PASSED outranks a rendered-text heuristic ───────
// `errorSurfaced` is a regex over terminal text; the required oracle executes the benchmark's own
// hidden checks. On the live campaign the missing waiver here was the ONLY clause turning eleven
// officially-correct runs across five families into task failures.
const surfacedError = {
  ...answered,
  answered: false,
  errorSurfaced: "The turn couldn't complete. [TUI-TURN-001] AdversarialVerificationExhaustedError",
};
const settledVerdict = { ok: true, why: "turn-settled", typed: true, settled: true, submitEchoed: true };

test("a passing required oracle waives errorSurfaced and records it as a warning", () => {
  const result = outcome(settledVerdict, surfacedError, {
    id: "bigcodebench-BigCodeBench-469",
    family: "bigcodebench",
    category: "coding",
    oracle: { kind: "bigcodebench-official/v1", required: true, pass: true },
  });

  assert.equal(result.taskOk, true);
  assert.equal(result.reason, "pass");
  assert.deepEqual(result.warnings, ["error-surfaced-waived-by-oracle"]);
  assert.equal(result.waivedErrorSurfaced, surfacedError.errorSurfaced);
});

test("errorSurfaced keeps its veto without a passing required oracle", () => {
  const failedOracle = outcome(settledVerdict, surfacedError, {
    id: "bigcodebench-BigCodeBench-470",
    family: "bigcodebench",
    category: "coding",
    oracle: { kind: "bigcodebench-official/v1", required: true, pass: false },
  });
  assert.equal(failedOracle.taskOk, false);
  assert.equal(failedOracle.reason, "error-surfaced");
  assert.equal(failedOracle.warnings, undefined);

  const noOracle = outcome(settledVerdict, surfacedError, {
    id: "gaia-1",
    family: "gaia",
  });
  assert.equal(noOracle.taskOk, false);
  assert.equal(noOracle.reason, "error-surfaced");
  assert.equal(noOracle.warnings, undefined);

  // An oracle that exists but is NOT required cannot waive either.
  const optionalOracle = outcome(settledVerdict, surfacedError, {
    id: "gaia-2",
    family: "gaia",
    oracle: { kind: "gaia-string-match/v1", required: false, pass: true },
  });
  assert.equal(optionalOracle.taskOk, false);
  assert.equal(optionalOracle.reason, "error-surfaced");
});

test("a passing oracle never waives a provider error", () => {
  const result = outcome(settledVerdict, {
    ...surfacedError,
    providerError: true,
    errorSurfaced: "Message failed: provider rejected the request",
  }, {
    id: "bigcodebench-BigCodeBench-471",
    family: "bigcodebench",
    category: "coding",
    oracle: { kind: "bigcodebench-official/v1", required: true, pass: true },
  });

  assert.equal(result.taskOk, false);
  assert.equal(result.reason, "provider-error");
});

// ---------------------------------------------------------------------------
// B2-turn-survival · D5/D11 — a required oracle that RAN and PASSED is not
// overturned by the harness's own wall clock.
//
// Real cases, corpus-10k campaign (runs/.private/result.json):
//   swebench-django__django-16657  patch 2 824 B, official hidden tests PASS
//                                  (29 tests, status 0) → recorded `timeout`
//   swebench-django__django-12556  same shape
//   browsecomp-26                  correct answer delivered, oracle PASS,
//                                  agent kept verifying → recorded `timeout`

const budgetExpiredVerdict = {
  ok: false,
  typed: true,
  settled: false,
  submitEchoed: true,
  why: "timeout",
};

const noAnswerRendered = {
  answered: false,
  providerError: false,
  errorSurfaced: null,
  stuckWorking: false,
  rawJsonLeak: false,
  promptEchoed: true,
  toolCount: 23,
  hasCodeMutation: true,
  hasTestAction: true,
};

test("a passing required oracle waives a wall-clock expiry and stays auditable", () => {
  const result = outcome(budgetExpiredVerdict, noAnswerRendered, {
    id: "swebench-django__django-16657",
    family: "swe-bench",
    category: "coding",
    oracle: { kind: "swebench-hidden-tests/v1", required: true, pass: true },
  });

  assert.equal(result.settled, true);
  assert.equal(result.uiOk, true);
  assert.equal(result.taskOk, true);
  assert.equal(result.reason, "pass");
  // The waiver is REPORTED, never silent.
  assert.deepEqual(result.warnings, ["budget-expiry-waived-by-oracle"]);
  assert.equal(result.waivedBudgetExpiry, "timeout");
});

test("the wall-clock waiver applies to a per-turn expiry too", () => {
  const result = outcome({
    ok: false,
    why: "done",
    turns: [
      { typed: true, settled: true, submitEchoed: true },
      { typed: true, settled: false, submitEchoed: true, why: "budget-exhausted" },
    ],
  }, noAnswerRendered, {
    id: "browsecomp-26",
    family: "browsecomp",
    category: "research",
    oracle: { kind: "browsecomp-exact-match/v1", required: true, pass: true },
  });

  assert.equal(result.taskOk, true);
  assert.equal(result.reason, "pass");
  assert.equal(result.waivedBudgetExpiry, "budget-exhausted");
});

test("a wall-clock expiry with no passing required oracle still fails", () => {
  const failing = outcome(budgetExpiredVerdict, noAnswerRendered, {
    id: "swebench-pytest-dev__pytest-9709",
    family: "swe-bench",
    category: "coding",
    oracle: { kind: "swebench-hidden-tests/v1", required: true, pass: false },
  });
  assert.equal(failing.taskOk, false);
  assert.equal(failing.reason, "timeout");
  assert.equal(failing.warnings, undefined);

  const noOracle = outcome(budgetExpiredVerdict, noAnswerRendered, {
    id: "webarena-212",
    family: "webarena",
    category: "browser",
  });
  assert.equal(noOracle.taskOk, false);
  assert.equal(noOracle.reason, "timeout");
});

test("the wall-clock waiver never covers a non-clock failure", () => {
  // `dynamic-prompt-failed` is excluded here only because it has its OWN
  // oracle waiver (covered above); every other non-clock `why` must fail.
  for (const why of [
    "no-meaningful-progress",
    "prompt-never-echoed",
    "isolation-not-activated",
    "runner-setup-failed",
    "stuck-working",
    "provider-error",
  ]) {
    const result = outcome({ ok: false, typed: true, settled: false, submitEchoed: true, why }, noAnswerRendered, {
      id: `case-${why}`,
      family: "swe-bench",
      category: "coding",
      oracle: { kind: "swebench-hidden-tests/v1", required: true, pass: true },
    });
    assert.equal(result.taskOk, false, `${why} must not be waived`);
    assert.equal(result.reason, why);
  }
});

test("the wall-clock waiver never covers a prompt that never typed or echoed", () => {
  const notTyped = outcome({ ok: false, typed: false, settled: false, submitEchoed: true, why: "timeout" }, noAnswerRendered, {
    id: "swebench-x",
    family: "swe-bench",
    category: "coding",
    oracle: { kind: "swebench-hidden-tests/v1", required: true, pass: true },
  });
  assert.equal(notTyped.taskOk, false);
  assert.equal(notTyped.reason, "timeout");

  const notEchoed = outcome({ ok: false, typed: true, settled: false, submitEchoed: false, why: "timeout" }, noAnswerRendered, {
    id: "swebench-y",
    family: "swe-bench",
    category: "coding",
    oracle: { kind: "swebench-hidden-tests/v1", required: true, pass: true },
  });
  assert.equal(notEchoed.taskOk, false);
  assert.equal(notEchoed.reason, "timeout");
});

test("the wall-clock waiver never waives the capability-evidence gate", () => {
  const result = outcome(budgetExpiredVerdict, noAnswerRendered, {
    id: "browsecomp-800",
    family: "browsecomp",
    category: "research",
    oracle: { kind: "browsecomp-exact-match/v1", required: true, pass: true },
  }, undefined, undefined, undefined, {
    kind: "omega-capability-evidence/v1",
    capability: "live-web-access",
    required: true,
    ok: false,
  });

  assert.equal(result.taskOk, false);
  assert.equal(result.reason, "capability-evidence-missing:live-web-access");
});

test("the wall-clock waiver never waives a provider error", () => {
  const result = outcome(budgetExpiredVerdict, {
    ...noAnswerRendered,
    providerError: true,
    errorSurfaced: "Message failed: provider rejected the request",
  }, {
    id: "swebench-z",
    family: "swe-bench",
    category: "coding",
    oracle: { kind: "swebench-hidden-tests/v1", required: true, pass: true },
  });

  assert.equal(result.taskOk, false);
  assert.equal(result.reason, "provider-error");
});

// ---------------------------------------------------------------------------
// Anti-bot walls: an environment fact, never a capability score.
//
// MEASURED on corpus-10k: `webvoyager-google-search-7` met a reCAPTCHA "unusual traffic" page and
// `webvoyager-cambridge-dictionary-21` / `-6` met Cloudflare's "Performing security verification".
// All three agents reported the wall accurately and none could reach the content. All three were
// recorded `oracle-fail` — indistinguishable, in every downstream count, from an agent that read the
// page and got the answer wrong.
//
// Nothing here solves, evades, or works around a challenge. These attempts stay failures; they are
// only NAMED, so a capability denominator can exclude what the web refused to serve.
// ---------------------------------------------------------------------------

const settledTurn = { typed: true, settled: true, submitEchoed: true };
const antiBotDiag = {
  answered: true,
  providerError: false,
  errorSurfaced: null,
  stuckWorking: false,
  rawJsonLeak: false,
  promptEchoed: true,
  environmentBlocked: {
    kind: "anti-bot-challenge",
    vendors: ["recaptcha"],
    observations: 2,
    evidence: ["Browser: open · blocked by anti-bot check · recaptcha"],
  },
};
const failedOracleTask = { family: "webvoyager", oracle: { required: true, pass: false } };

test("an anti-bot wall is classified as environment-blocked, not as an oracle failure", () => {
  const result = outcome(settledTurn, antiBotDiag, failedOracleTask);

  assert.equal(result.reason, "environment-blocked");
  assert.deepEqual(result.environmentBlocked.vendors, ["recaptcha"]);
  assert.equal(result.environmentBlocked.observations, 2);
});

test("an anti-bot wall never turns a failed attempt into a pass", () => {
  const result = outcome(settledTurn, antiBotDiag, failedOracleTask);

  // The whole point of the classification is that it is a THIRD state. If it could flip taskOk,
  // detecting walls generously would raise the score, and the incentive would be inverted.
  assert.equal(result.taskOk, false);
});

test("an anti-bot wall takes precedence over the rendered-text error the wall itself caused", () => {
  const result = outcome(settledTurn, {
    ...antiBotDiag,
    // The agent's honest "I could not access the site" report is what trips this heuristic.
    errorSurfaced: "could not access the live search results",
  }, failedOracleTask);

  assert.equal(result.reason, "environment-blocked");
});

test("a run whose required oracle passed is never labelled environment-blocked", () => {
  const result = outcome(settledTurn, antiBotDiag, {
    family: "webvoyager",
    oracle: { required: true, pass: true },
  });

  assert.equal(result.reason, "pass");
  assert.equal(result.taskOk, true);
  assert.equal(result.environmentBlocked, undefined);
});

test("a provider failure still outranks an anti-bot wall", () => {
  // Not reaching the model at all is a different and harder failure with its own gate; a wall met on
  // some origin must never mask it.
  const result = outcome(settledTurn, { ...antiBotDiag, providerError: true }, failedOracleTask);

  assert.equal(result.reason, "provider-error");
});

test("without an observed wall the ordinary oracle failure is still reported", () => {
  const result = outcome(settledTurn, {
    answered: true,
    providerError: false,
    errorSurfaced: null,
    stuckWorking: false,
    rawJsonLeak: false,
    promptEchoed: true,
  }, failedOracleTask);

  assert.equal(result.reason, "oracle-fail");
  assert.equal(result.environmentBlocked, undefined);
});

// ---------------------------------------------------------------------------
// The anti-fabrication floor, asserted from both directions.
//
// The browser evidence gate exists because browser tasks were passing without loading a page. Every
// relaxation in this file — the errorSurfaced waiver, the wall-clock waiver, the released aggregate
// demand in browser-completion-guard.ts — must leave that floor exactly where it was. A "fix" that
// let an unread answer through would be the same defect class the fixes are for, one layer down.
// ---------------------------------------------------------------------------

test("an answer with no completed page read still fails, even with a passing required oracle", () => {
  const result = outcome(
    { ok: true, why: "turn-settled", typed: true, settled: true, submitEchoed: true },
    {
      answered: true, providerError: false, errorSurfaced: null,
      stuckWorking: false, rawJsonLeak: false, promptEchoed: true,
    },
    { id: "webvoyager-x", family: "webvoyager", oracle: { required: true, pass: true } },
    undefined, undefined, undefined,
    // The gate RAN and found no completed navigation: the answer was not obtained from the web.
    { kind: "omega-capability-evidence/v1", capability: "browser-navigation", required: true, ok: false },
  );

  // A passing oracle does not buy an answer that was never read off a page.
  assert.equal(result.taskOk, false);
  assert.equal(result.capabilityEvidenceOk, false);
});

test("an answer backed by a completed page read is not suppressed", () => {
  const result = outcome(
    { ok: true, why: "turn-settled", typed: true, settled: true, submitEchoed: true },
    {
      answered: true, providerError: false, errorSurfaced: null,
      stuckWorking: false, rawJsonLeak: false, promptEchoed: true,
    },
    { id: "webvoyager-x", family: "webvoyager", oracle: { required: true, pass: true } },
    undefined, undefined, undefined,
    { kind: "omega-capability-evidence/v1", capability: "browser-navigation", required: true, ok: true },
  );

  assert.equal(result.taskOk, true);
  assert.equal(result.reason, "pass");
});

test("the anti-fabrication gate is not waivable by any of this file's waivers", () => {
  // Wall-clock expiry + a passing oracle is the most permissive combination the file allows.
  const result = outcome(
    { ok: false, why: "timeout", typed: true, settled: false, submitEchoed: true },
    {
      answered: true, providerError: false, errorSurfaced: "could not access the live site",
      stuckWorking: false, rawJsonLeak: false, promptEchoed: true,
    },
    { id: "browsecomp-x", family: "browsecomp", oracle: { required: true, pass: true } },
    undefined, undefined, undefined,
    { kind: "omega-capability-evidence/v1", capability: "live-web-access", required: true, ok: false },
  );

  assert.equal(result.taskOk, false);
  assert.match(result.reason, /^capability-evidence-missing/);
});
