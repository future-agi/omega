import { GAIA_SCORER_KIND } from "./gaia-evaluator.mjs";

const DYNAMIC_FOLLOWUP_FAILURE = "dynamic-prompt-failed";
/**
 * The origin served an anti-bot / CAPTCHA wall instead of the page.
 *
 * A distinct reason precisely so it is never confused with a capability result: it is neither a pass
 * nor evidence that the model browses badly. Nothing in this harness or in the product solves,
 * evades, or works around such a challenge — the wall is detected and named, and that is all.
 */
const ENVIRONMENT_BLOCKED = "environment-blocked";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Recorded when a passing required oracle overruled the rendered-text error heuristic. */
const ERROR_SURFACED_WAIVED = "error-surfaced-waived-by-oracle";
/** Recorded when a passing required oracle overruled the harness's own wall clock. */
const BUDGET_EXPIRY_WAIVED = "budget-expiry-waived-by-oracle";

/**
 * Turn verdicts that are statements about the HARNESS CLOCK, not about the agent.
 *
 * `timeout` and `budget-exhausted-*` mean one thing only: our wall clock ran out. They say nothing
 * about whether the benchmark's own contract was satisfied — and on a task whose REQUIRED oracle is
 * an official grader that RAN and PASSED, the benchmark has already answered that question. See
 * `budgetExpiryWaived` for why this list contains nothing else.
 */
const BUDGET_EXPIRY_WHYS = new Set([
  "timeout",
  "budget-exhausted",
  "budget-exhausted-after-answer",
]);

function isBudgetExpiryWhy(why) {
  return typeof why === "string" && BUDGET_EXPIRY_WHYS.has(why);
}

/**
 * A dynamic-followup (user-simulator) transport failure emits a pseudo-turn
 * with typed/settled=false. When the task's REQUIRED domain oracle already
 * passed, that pseudo-turn is a diagnostic about the simulated user, not about
 * the agent: the oracle is the ground truth for task success (mirrors the
 * codingEvidenceOk oracle-pass precedent). Strip those pseudo-turns from the
 * graded verdict and keep the marker as a warning on the summary.
 */
function stripDynamicFollowupFailures(verdict) {
  const turns = Array.isArray(verdict?.turns)
    ? verdict.turns.filter((turn) => turn?.why !== DYNAMIC_FOLLOWUP_FAILURE)
    : verdict?.turns;
  const stripped = { ...verdict, ...(turns !== undefined ? { turns } : {}) };
  if (stripped.why === DYNAMIC_FOLLOWUP_FAILURE) delete stripped.why;
  return stripped;
}

function hasDynamicFollowupFailure(verdict) {
  if (verdict?.why === DYNAMIC_FOLLOWUP_FAILURE) return true;
  return Array.isArray(verdict?.turns) && verdict.turns.some((turn) => turn?.why === DYNAMIC_FOLLOWUP_FAILURE);
}

/**
 * Re-settle turns that ended ONLY because the harness ran out of wall clock, on a task whose
 * REQUIRED oracle ran and passed.
 *
 * `settled` answers "did the agent's turn reach a terminal state in OUR terminal". A budget expiry
 * answers "did OUR clock run out". Those are different facts, and when the benchmark's own official
 * grader has already executed against the produced artifact and passed, the second fact cannot
 * overturn the first — the identical rule this file already applies to `answered` (a rendered-tail
 * heuristic), `errorSurfaced` (a rendered-text regex) and `codingEvidenceOk` (an edit+test heuristic).
 *
 * Measured cost of its absence on corpus-10k: `swebench-django-16657` produced a 2 824-byte patch,
 * the official SWE-bench hidden tests ran it and PASSED (29 tests, status 0, `hiddenPatchApplied`),
 * and the attempt was recorded `timeout` — a fail. `swebench-django-12556` and `browsecomp-26` the
 * same, the last of those having also delivered a correct final answer before it kept verifying it.
 *
 * DELIBERATELY NARROW. Only a `why` that is purely a clock statement is re-settled, and only when the
 * turn is otherwise healthy — a prompt that never typed, a submit that never echoed, and every
 * non-clock `why` (`no-meaningful-progress`, `prompt-never-echoed`, `dynamic-prompt-failed`,
 * `provider-error`, `isolation-not-activated`, every setup failure) are untouched and still fail. The
 * anti-fabrication gates are untouched too. The one independently recorded exception lives below:
 * GAIA's deterministic answer oracle remains canonical while Omega grounding evidence stays a
 * separate diagnostic. The waiver is recorded on `warnings` with the original `why`, so it can
 * never silently become a pass.
 */
function settleBudgetExpiry(verdict) {
  const settle = (node) => {
    if (node === null || typeof node !== "object") return node;
    if (!isBudgetExpiryWhy(node.why)) return node;
    if (node.typed === false || node.submitEchoed === false) return node;
    return { ...node, settled: true, why: BUDGET_EXPIRY_WAIVED };
  };
  const turns = Array.isArray(verdict?.turns) ? verdict.turns.map(settle) : verdict?.turns;
  const settled = settle(verdict);
  return { ...(settled ?? {}), ...(turns !== undefined ? { turns } : {}) };
}

function hasBudgetExpiry(verdict) {
  if (isBudgetExpiryWhy(verdict?.why) && verdict?.settled !== true) return true;
  return Array.isArray(verdict?.turns)
    && verdict.turns.some((turn) => isBudgetExpiryWhy(turn?.why) && turn?.settled !== true);
}

function aggregateTurns(verdict, predicate) {
  return Array.isArray(verdict?.turns) && verdict.turns.length > 0
    ? verdict.turns.every(predicate)
    : undefined;
}

function diagnosticSubmissionObserved(diag) {
  return diag?.promptEchoed === true || Number(diag?.toolCount ?? 0) > 0;
}

export function typedAndSettled(verdict, diag = undefined) {
  const submissionObserved = diagnosticSubmissionObserved(diag);
  return {
    typed: verdict?.typed ?? aggregateTurns(verdict, (turn) => turn.typed === true) ?? (submissionObserved ? true : undefined),
    settled: verdict?.settled ?? aggregateTurns(verdict, (turn) => turn.settled === true) ??
      (submissionObserved && diag?.stuckWorking === true ? false : undefined),
    submitEchoed: verdict?.submitEchoed ?? aggregateTurns(verdict, (turn) => turn.submitEchoed !== false) ??
      (submissionObserved ? true : undefined),
  };
}

function isCodingTask(task) {
  return task?.category === "coding" || /(?:swe|terminal|coding|code)/i.test(String(task?.family ?? ""));
}

function isWebArenaTask(task) {
  return task?.family === "webarena" || /webarena/i.test(String(task?.id ?? ""));
}

function isTau2Task(task) {
  return task?.family === "tau2-telecom" || /^tau2-telecom-/i.test(String(task?.id ?? ""));
}

function requiresOracle(task) {
  return task?.oracle?.required === true || task?.tau2?.requiresTau2Mutation === true;
}

// WebArena-Verified AgentResponseEvaluator tasks contractually require the
// final answer to be one raw JSON object, so a JSON-shaped answer is correct
// behavior there, not a tool-output leak.
function expectsJsonEnvelopeAnswer(task) {
  if (!isWebArenaTask(task)) return false;
  if (task?.oracle?.kind === "webarena-verified-official-evaluation/v1") return true;
  const evaluation = Array.isArray(task?.eval) ? task.eval : task?.webarena?.sourceTask?.eval;
  return Array.isArray(evaluation) && evaluation.some((entry) => entry?.evaluator === "AgentResponseEvaluator");
}

function webArenaEnvironmentUnavailable(diag, task) {
  if (!isWebArenaTask(task)) return false;
  const text = [
    diag?.errorSurfaced,
    diag?.answerPreview,
    ...(Array.isArray(diag?.compactCards) ? diag.compactCards : []),
  ].filter(Boolean).join("\n");
  return /shopping[_-]?admin|magento|admin paths?|product admin|out of stock/i.test(text) && (
    /default [“"]?It works![”"]?|returned 404|curl exit 22|ERR_NAME_NOT_RESOLVED|not listening|no listener|unreachable|did not resolve|could not access|cannot access|not reachable/i.test(text)
  );
}

function hasExplicitOracle(diag) {
  return diag.goldHit != null || diag.wantHit != null;
}

function verdictHasWhy(verdict, why) {
  if (verdict?.why === why) return true;
  return Array.isArray(verdict?.turns) && verdict.turns.some((turn) => turn?.why === why);
}

function concreteVerdictFailure(verdict) {
  const failedTurn = Array.isArray(verdict?.turns)
    ? verdict.turns.find((turn) => (
      typeof turn?.why === "string" &&
      turn.why.length > 0 &&
      (turn.typed === false || turn.submitEchoed === false || turn.settled === false)
    ))
    : undefined;
  if (failedTurn !== undefined) return failedTurn.why;

  if (
    typeof verdict?.why === "string" &&
    verdict.why.length > 0 &&
    (verdict.typed === false || verdict.submitEchoed === false || verdict.settled === false)
  ) {
    return verdict.why;
  }
  return undefined;
}

export function outcome(
  rawVerdict,
  diag,
  task = undefined,
  exactScreen = undefined,
  inputActions = undefined,
  exactTimeline = undefined,
  capabilityEvidence = undefined,
) {
  const oracleRequiredAndPassed = task?.oracle?.required === true && task?.oracle?.pass === true;
  const dynamicFollowupFailed = hasDynamicFollowupFailure(rawVerdict);
  const dynamicFollowupWaived = oracleRequiredAndPassed && dynamicFollowupFailed;
  const followupVerdict = dynamicFollowupWaived ? stripDynamicFollowupFailures(rawVerdict) : rawVerdict;
  const budgetExpiryWaived = oracleRequiredAndPassed && hasBudgetExpiry(followupVerdict);
  const verdict = budgetExpiryWaived ? settleBudgetExpiry(followupVerdict) : followupVerdict;
  const { typed, settled, submitEchoed } = typedAndSettled(verdict, diag);
  const terminalScreenOk = exactScreen === undefined ? undefined : exactScreen?.ok === true;
  const inputActionsOk = inputActions === undefined ? undefined : inputActions?.ok === true;
  const terminalTimelineOk = exactTimeline === undefined ? undefined : exactTimeline?.ok === true;
  const jsonEnvelopeAnswer = expectsJsonEnvelopeAnswer(task);
  const uiOk = typed === true && submitEchoed !== false && settled === true && diag.stuckWorking !== true &&
    (diag.rawJsonLeak !== true || jsonEnvelopeAnswer) && terminalScreenOk !== false && inputActionsOk !== false &&
    terminalTimelineOk !== false;
  // `answered` reads the rendered tail; when a long post-answer continuation
  // evicts the answer, grading already fell back to the durable transcript. A
  // passed required oracle proves an answer was delivered and correct — the
  // visibility heuristic must never veto it (same precedent as codingEvidenceOk).
  const answeredOk = diag.answered === true || oracleRequiredAndPassed;
  // `errorSurfaced` is a REGEX OVER RENDERED TEXT. The required domain oracle is an official grader
  // executing the benchmark's own hidden checks against the produced artifact. When that grader RAN
  // and PASSED, a text heuristic may not overturn it — the same rule already applied one line above
  // (`answeredOk`) and a few lines below (`codingEvidenceOk`), and its absence here was the single
  // clause turning eleven officially-correct runs into task failures.
  //
  // The waiver never HIDES the defect: it is reported on `warnings` with the exact line that was
  // overruled, so a surface failure stays auditable instead of silently becoming a pass. It also
  // does not extend to `providerError` — a run that could not reach the model is a different, harder
  // failure with its own gate, and that one stays fail-closed.
  const errorSurfacedWaived = diag.errorSurfaced != null && oracleRequiredAndPassed;
  const errorSurfacedOk = diag.errorSurfaced == null || errorSurfacedWaived;
  const contentOk = answeredOk && diag.providerError !== true && errorSurfacedOk;
  const oracleOk = diag.goldHit !== false && diag.wantHit !== false;
  const codingTask = isCodingTask(task);
  // A passing domain oracle (e.g. hidden benchmark tests) IS the ground truth for
  // task success; the edit+test-action heuristic exists only for tasks with no
  // oracle and must never veto an official pass.
  const codingEvidenceOk = !codingTask || task?.oracle?.pass === true ||
    hasExplicitOracle(diag) || (diag.hasCodeMutation === true && diag.hasTestAction === true);
  const domainOracleOk = !requiresOracle(task) || task?.oracle?.pass === true;
  // Capability evidence remains an independent observable. For most capability
  // benchmarks it is also an anti-fabrication task gate. GAIA is narrower: its
  // deterministic answer scorer defines canonical correctness, while missing
  // Omega grounding evidence remains false and visible but cannot overturn a
  // passing required GAIA oracle. This includes attachment tasks: the current
  // evidence is conservatively reconstructed from rendered TUI cards and cannot
  // prove semantic inspection across GAIA's heterogeneous file formats. Keep it
  // diagnostic until the harness records raw tool-call arguments and results.
  // Absent evidence (gate not run) is `undefined` and never fabricates either a
  // pass or a fail.
  const capabilityEvidenceOk = capabilityEvidence === undefined
    ? undefined
    : capabilityEvidence?.required !== true || capabilityEvidence?.ok === true;
  const capabilityEvidenceDiagnosticOnly = capabilityEvidenceOk === false &&
    String(task?.family ?? "") === "gaia" &&
    task?.oracle?.kind === GAIA_SCORER_KIND &&
    oracleRequiredAndPassed;
  const taskOk = uiOk && contentOk && oracleOk && codingEvidenceOk && domainOracleOk &&
    (capabilityEvidenceOk !== false || capabilityEvidenceDiagnosticOnly);
  const verdictFailure = concreteVerdictFailure(verdict);
  const warnings = [
    ...(dynamicFollowupWaived ? [DYNAMIC_FOLLOWUP_FAILURE] : []),
    ...(errorSurfacedWaived ? [ERROR_SURFACED_WAIVED] : []),
    ...(budgetExpiryWaived ? [BUDGET_EXPIRY_WAIVED] : []),
    ...(capabilityEvidenceDiagnosticOnly
      ? [`capability-evidence-missing:${capabilityEvidence?.capability ?? "unknown"}`]
      : []),
  ];
  // An origin that served an anti-bot wall instead of the page is a fact about the ENVIRONMENT. It is
  // recorded only when the run did NOT otherwise succeed: a run whose required oracle passed despite
  // meeting a wall on some other origin succeeded, and nothing about it needs excusing.
  //
  // WHAT IT CLAIMS, exactly: "the web refused us at least once during an attempt that did not
  // succeed". It does NOT claim the wall caused the failure, and it must not be read that way — an
  // agent can meet a wall, route around it, and still get the answer wrong. Measured instance:
  // `webvoyager-google-search-7` was walled by Google, reached Apple's own documentation instead, and
  // answered from there; the answer did not match the 2024 golden reference. The honest reading is
  // "this attempt ran in a degraded environment and failed", not "the CAPTCHA is why it failed".
  //
  // It never makes a run a pass. `taskOk` above is untouched, deliberately — an unanswered question is
  // not an answered one, whatever the reason, and a classification that could flip a fail to a pass
  // would be an incentive to detect walls generously. This only separates the population, so that a
  // capability score can report a denominator the web actually let us attempt.
  const environmentBlocked = !oracleRequiredAndPassed && isRecord(diag?.environmentBlocked)
    ? diag.environmentBlocked
    : undefined;
  let reason = "pass";
  if (verdictFailure !== undefined) reason = verdictFailure;
  else if (verdictHasWhy(verdict, "no-meaningful-progress")) reason = "no-meaningful-progress";
  else if (typed !== true) reason = "prompt-not-typed";
  else if (submitEchoed === false) reason = "prompt-submit-mismatch";
  else if (diag.stuckWorking === true && diagnosticSubmissionObserved(diag)) reason = "stuck-working";
  else if (settled !== true) reason = "turn-not-settled";
  else if (terminalScreenOk === false) reason = "terminal-screen-unhealthy";
  else if (inputActionsOk === false) reason = "pty-action-evidence-unhealthy";
  else if (terminalTimelineOk === false) reason = "terminal-timeline-unhealthy";
  else if (diag.providerError === true) reason = "provider-error";
  else if (webArenaEnvironmentUnavailable(diag, task)) reason = "benchmark-environment-unavailable";
  // Placed above `error-surfaced` and `oracle-fail` deliberately: both of those are the SYMPTOM when
  // an origin serves a wall. An agent that hits a CAPTCHA correctly reports that it could not verify
  // the answer, and that honest report trips the rendered-text error heuristic and then fails the
  // oracle. Reporting either of those as the reason describes our own regex, or the golden answer,
  // rather than the thing that actually happened. See `environmentBlocked` for why it is never a pass.
  else if (environmentBlocked !== undefined) reason = ENVIRONMENT_BLOCKED;
  else if (diag.errorSurfaced != null && !errorSurfacedWaived) reason = "error-surfaced";
  else if (requiresOracle(task) && task?.oracle?.pass !== true) reason = task?.oracle === undefined ? "oracle-missing" : "oracle-fail";
  else if (capabilityEvidenceOk === false && !capabilityEvidenceDiagnosticOnly) {
    reason = `capability-evidence-missing:${capabilityEvidence?.capability ?? "unknown"}`;
  }
  else if (diag.answered !== true && !oracleRequiredAndPassed) reason = "no-visible-answer";
  else if (diag.rawJsonLeak === true && !jsonEnvelopeAnswer) reason = "raw-json-leak";
  else if (diag.stuckWorking === true) reason = "stuck-working";
  else if (diag.goldHit === false) reason = "gold-miss";
  else if (diag.wantHit === false) reason = "want-miss";
  else if (codingTask && task?.oracle?.pass !== true && !hasExplicitOracle(diag) && diag.hasCodeMutation !== true) reason = "coding-no-edit";
  else if (codingTask && task?.oracle?.pass !== true && !hasExplicitOracle(diag) && diag.hasTestAction !== true) reason = "coding-no-test";
  return {
    typed,
    settled,
    submitEchoed,
    ...(terminalScreenOk !== undefined ? { terminalScreenOk } : {}),
    ...(inputActionsOk !== undefined ? { inputActionsOk } : {}),
    ...(terminalTimelineOk !== undefined ? { terminalTimelineOk } : {}),
    ...(capabilityEvidenceOk !== undefined ? { capabilityEvidenceOk } : {}),
    ...(capabilityEvidenceDiagnosticOnly ? { capabilityEvidenceDiagnosticOnly: true } : {}),
    uiOk,
    taskOk,
    reason,
    // Diagnostic warnings: a surface/transport defect that the passing required oracle overruled.
    // Kept visible and non-vetoing — never dropped, so a waived defect stays auditable.
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(errorSurfacedWaived ? { waivedErrorSurfaced: diag.errorSurfaced } : {}),
    ...(budgetExpiryWaived ? { waivedBudgetExpiry: budgetExpiryWhy(followupVerdict) } : {}),
    // Explicit in the record, not merely implied by `reason`: a consumer aggregating capability must
    // be able to exclude these attempts without string-matching, and an auditor must be able to see
    // the vendor and the exact cards the classification rests on.
    ...(environmentBlocked !== undefined ? { environmentBlocked } : {}),
  };
}

/** The original clock `why` that the passing oracle overruled — kept so the waiver stays auditable. */
function budgetExpiryWhy(verdict) {
  if (isBudgetExpiryWhy(verdict?.why) && verdict?.settled !== true) return verdict.why;
  const turn = Array.isArray(verdict?.turns)
    ? verdict.turns.find((entry) => isBudgetExpiryWhy(entry?.why) && entry?.settled !== true)
    : undefined;
  return turn?.why;
}
