// Pure policy helpers for Omega's Matrix maintenance lane.
// Keeps benchmark solving free to run long while preventing source-maintenance
// goals from spending unbounded turns on inspection-only tool loops.

import { OMEGA_ORG_EDITABLE_MODULES, OMEGA_ORG_MODULE_DIR, hardDeniedSourceFiles } from "./source-path-firewall.mjs";

function positiveInt(value, fallback, min = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return Math.max(min, fallback);
  return Math.max(min, Math.floor(n));
}

export function isMatrixMissionBenchmark(benchmark) {
  return String(benchmark || "").toLowerCase() === "matrix";
}

export function matrixMissionLaneForRuntime({
  matrixV2 = false,
  benchmark = "",
  matrixRole = "",
} = {}) {
  if (!matrixV2) return false;
  if (isMatrixMissionBenchmark(benchmark)) return true;
  return String(matrixRole || "").toLowerCase() === "mission";
}

export function isMatrixSelfImprovementGoal(goal = {}) {
  const kind = String(goal && goal.kind || "").toLowerCase();
  if (!kind || kind === "benchmark" || kind === "task") return false;
  if (kind === "mission" || kind === "feedback" || kind === "society-mutation") return true;
  return /\b(source|runtime|society|matrix|mutation|maintenance|repair|feedback)\b/.test(kind);
}

export function matrixMissionGoalReservedForMatrixLane(goal = {}) {
  if (!goal) return false;
  const kind = String(goal && goal.kind || "").toLowerCase();
  const id = String(goal && goal.id || "");
  if (kind === "benchmark" || kind === "mission" || kind === "task") return false;
  if (matrixMissionGoalActuationPolicy(goal).requiresSourceAttempt) return true;
  return kind === "feedback" ||
    kind === "society-mutation" ||
    id.startsWith("matrix-feedback-") ||
    id.startsWith("matrix-autoissue-") ||
    id.startsWith("matrix-society-mutation-");
}

export function shouldRunActiveGoalPass({
  goal = null,
  matrixV2 = false,
  matrixMissionLane = false,
  benchmarkWorkQueued = false,
  hasOracleBenchmark = false,
  smoke = false,
  strayChatGoal = false,
} = {}) {
  if (!goal) return false;
  if (smoke && !matrixV2) return false;
  if (String(goal.kind || "").toLowerCase() === "benchmark") return false;
  if (strayChatGoal) return false;
  if (benchmarkWorkQueued && !matrixMissionLane) return false;
  if (!hasOracleBenchmark) return true;
  return !!(matrixV2 && matrixMissionLane && isMatrixSelfImprovementGoal(goal));
}

function oracleBenchmarkAvailable(oracleBenchmarks, benchmark) {
  const b = String(benchmark || "").toLowerCase();
  if (!b) return false;
  if (typeof oracleBenchmarks === "function") return !!oracleBenchmarks(b);
  if (oracleBenchmarks && typeof oracleBenchmarks.has === "function") return oracleBenchmarks.has(b);
  if (Array.isArray(oracleBenchmarks)) return oracleBenchmarks.map((x) => String(x || "").toLowerCase()).includes(b);
  if (oracleBenchmarks && typeof oracleBenchmarks === "object") return !!oracleBenchmarks[b];
  return false;
}

export function selectRunnableActiveGoal(goals = [], {
  matrixV2 = false,
  matrixMissionLane = false,
  benchmarkWorkQueued = false,
  oracleBenchmarks = [],
  smoke = false,
  preferredGoalIds = [],
} = {}) {
  const active = (Array.isArray(goals) ? goals : [])
    .filter((goal) => goal && goal.status === "active")
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));
  const preferred = new Set((Array.isArray(preferredGoalIds) ? preferredGoalIds : [preferredGoalIds])
    .map((id) => cleanFinalizerText(id, 180))
    .filter(Boolean));
  const ordered = preferred.size
    ? [
        ...active.filter((goal) => preferred.has(cleanFinalizerText(goal && goal.id, 180))),
        ...active.filter((goal) => !preferred.has(cleanFinalizerText(goal && goal.id, 180))),
      ]
    : active;
  for (const goal of ordered) {
    const runnable = shouldRunActiveGoalPass({
      goal,
      matrixV2,
      matrixMissionLane,
      benchmarkWorkQueued,
      hasOracleBenchmark: oracleBenchmarkAvailable(oracleBenchmarks, goal.benchmark),
      smoke,
      strayChatGoal: String(goal.kind || "").toLowerCase() === "task" && !matrixV2,
    });
    if (runnable) return goal;
  }
  return null;
}

export function shouldEscalateMatrixNoActuation({ goal = null, task = null } = {}) {
  const kind = String(goal && goal.kind || "").toLowerCase();
  const taskId = String(task && task.id || "");
  const goalId = String(goal && goal.id || "");
  const concreteRepairId = (id) => {
    const value = String(id || "");
    return value.startsWith("matrix-feedback-") ||
      value.startsWith("matrix-autoissue-") ||
      value.startsWith("matrix-society-mutation-");
  };
  if (concreteRepairId(taskId) || concreteRepairId(goalId)) return true;
  const id = taskId || goalId;
  if (id === "matrix-v2-mission" || id.startsWith("matrix-v2-benchmark-")) return false;
  if (kind === "mission" || kind === "benchmark") return false;
  return true;
}

export function matrixMissionMaxTurns({ maxTurns = 1000, env = process.env, goal = null } = {}) {
  // Standing Matrix mission work keeps the full member budget. Source-required feedback goals are different:
  // they already carry file hints and an actuation policy, so a long inspection loop delays the existing
  // actuation finalizer. Cap only those goals; the finalizer then forces propose_source_patch/ask_matrix.
  const globalCap = Math.min(
    positiveInt(maxTurns, 1000, 1),
    positiveInt(env && env.OMEGA_ORG_MATRIX_MAXTURNS, positiveInt(maxTurns, 1000, 1), 4)
  );
  if (!matrixMissionGoalActuationPolicy(goal || {}).requiresSourceAttempt) return globalCap;
  const sourceCap = positiveInt(env && env.OMEGA_ORG_MATRIX_SOURCE_MAXTURNS, 24, 4);
  return Math.min(globalCap, sourceCap);
}

export function matrixMissionSocietyLimits({ env = process.env, smoke = false } = {}) {
  if (smoke) return { maxRounds: 2, maxMessages: 16, maxPeerRounds: 0 };
  // Generous, non-throttling defaults (was 3 rounds / 48 messages — far too few for a member to actually build and
  // verify a tooling patch). Let the society run until it converges or plateaus, like the benchmark-solving path.
  return {
    maxRounds: positiveInt(env && env.OMEGA_ORG_MATRIX_MAXROUNDS, 100, 1),
    maxMessages: positiveInt(env && env.OMEGA_ORG_MATRIX_MAXMSG, 2000, 8),
    maxPeerRounds: positiveInt(env && env.OMEGA_ORG_MATRIX_PEER_ROUNDS, 0, 0),
  };
}

function cleanPolicyArray(values, max = 160) {
  return (Array.isArray(values) ? values : [])
    .map((value) => cleanFinalizerText(value, max))
    .filter(Boolean);
}

// Organ -> files a source patch for that organ edits. Only files a proposal may touch are listed: the runner
// rsi/runtime/omega-org.mjs and its rsi/runtime/omega-org/ modules, autonomy-trace-observer, matrix-evolution,
// source-diff-builder and source-patch-preflight are hard-denied by the source-path firewall, so those organs map to
// no file (C3, 2026-10-22). withoutDeniedFileHints() also drops denied paths that a stored goal policy carries.
export const ORGAN_FILE_HINTS = Object.freeze({
  "brain-memory": ["rsi/components/brain-memory.mjs"],
  "context-pruning": ["rsi/components/context-pruning.mjs"],
  "lineage-memory": ["rsi/components/lineage-memory.mjs"],
  "tool-lifecycle": ["rsi/components/tool-lifecycle.mjs"],
  "tool-forge-exposure-policy": ["rsi/components/tool-forge-exposure-policy.mjs"],
  "tool-compounding": ["rsi/components/tool-compounding.mjs"],
  "organ-forge": ["rsi/components/organ-forge.mjs", "rsi/components/organ-catalog.mjs"],
  "repair-organ": ["rsi/components/repair-organ.mjs"],
  "society-improvement-organ": ["rsi/components/society-improvement-organ.mjs"],
  "matrix-feedback-loop": ["rsi/components/matrix-feedback-loop.mjs"],
  "matrix-mission-policy": ["rsi/components/matrix-mission-policy.mjs"],
  "safe-modify": ["rsi/components/safe-modify.mjs"],
  "source-edit-contract-context": ["rsi/components/source-edit-contract-context.mjs"],
  "source-rejection-repair-planner": ["rsi/components/source-rejection-repair-planner.mjs"],
});

/** File hints with every path the source-path firewall hard-denies removed (order kept). */
export function withoutDeniedFileHints(files = []) {
  const list = [...new Set((Array.isArray(files) ? files : []).filter(Boolean))];
  const denied = new Set(hardDeniedSourceFiles(list));
  return list.filter((file) => !denied.has(file));
}

function fallbackFileHintsForOrgans(targetOrgans = []) {
  const hints = [];
  for (const organ of targetOrgans) {
    const key = cleanFinalizerText(organ, 120).toLowerCase();
    for (const file of ORGAN_FILE_HINTS[key] || []) hints.push(file);
  }
  return [...new Set(hints)];
}

export function matrixMissionGoalActuationPolicy(goal = {}) {
  const policy = goal && goal.actuationPolicy && typeof goal.actuationPolicy === "object" ? goal.actuationPolicy : {};
  const executionOwner = cleanFinalizerText(policy.executionOwner || goal && goal.executionOwner || "society-cell-genome", 120);
  const matrixIssueBudgetClass = cleanFinalizerText(policy.matrixIssueBudgetClass || goal && goal.matrixIssueBudgetClass || (executionOwner === "matrix-governance" ? "matrix-governance" : "society-improvement"), 120);
  const targetOrgans = cleanPolicyArray((policy.targetOrgans || goal && goal.targetOrgans) || [], 120);
  const allowedActions = cleanPolicyArray((policy.allowedActions || goal && goal.allowedActions) || [], 160);
  const fileHints = withoutDeniedFileHints([
    ...cleanPolicyArray(policy.fileHints || [], 220),
    ...fallbackFileHintsForOrgans(targetOrgans),
  ]);
  const text = cleanFinalizerText([
    goal && goal.text,
    goal && goal.action,
    goal && goal.issue,
    policy && policy.closeRule,
    cleanPolicyArray(policy && policy.allowedActions).join(" "),
  ].join(" "), 6000).toLowerCase();
  const requiresSourceAttempt = policy.requiresSourceAttempt === true ||
    goal && goal.requiresSourceAttempt === true ||
    /\brequires? a propose_source_patch attempt\b/.test(text) ||
    /\bsource-patch-if-(?:loop|runtime|wrapper|reusable)-gap\b/.test(text) ||
    /\bforge-new-(?:tool|organ)\b/.test(text);
  const allowedTerminalTools = requiresSourceAttempt
    ? ["ask_matrix"]
    : (cleanPolicyArray(policy.allowedTerminalTools, 80).length
      ? cleanPolicyArray(policy.allowedTerminalTools, 80)
      : ["matrix_close_feedback", "matrix_verdict", "ask_matrix"]);
  return {
    requiresSourceAttempt,
    requiredTools: requiresSourceAttempt ? ["propose_source_patch"] : cleanPolicyArray(policy.requiredTools, 80),
    allowedTerminalTools,
    closeRule: cleanFinalizerText(policy.closeRule, 500),
    executionOwner,
    governanceOwner: cleanFinalizerText(policy.governanceOwner || goal && goal.governanceOwner || "matrix", 120),
    improvementOwner: cleanFinalizerText(policy.improvementOwner || goal && goal.improvementOwner || (matrixIssueBudgetClass === "matrix-governance" ? "matrix-governance" : "society-organs"), 120),
    sourceLineageOwner: cleanFinalizerText(policy.sourceLineageOwner || goal && goal.sourceLineageOwner || (matrixIssueBudgetClass === "matrix-governance" ? "matrix-governance-repair-cell" : "society-repair-cell"), 120),
    lineageScope: cleanFinalizerText(policy.lineageScope || goal && goal.lineageScope || (matrixIssueBudgetClass === "matrix-governance" ? "matrix-governance" : "society-genome"), 120),
    matrixIssueBudgetClass,
    matrixIssue: policy.matrixIssue === true || goal && goal.matrixIssue === true || matrixIssueBudgetClass === "matrix-governance",
    targetOrgans,
    allowedActions,
    fileHints,
  };
}

export function matrixMissionToolNamesForGoal({ goal = {}, sourcePatchToolEnabled = true } = {}) {
  const policy = matrixMissionGoalActuationPolicy(goal);
  const names = [];
  if (sourcePatchToolEnabled) names.push("propose_source_patch");
  for (const name of policy.allowedTerminalTools) {
    if (name === "propose_source_patch") {
      if (sourcePatchToolEnabled) names.push(name);
    } else {
      names.push(name);
    }
  }
  if (!names.includes("ask_matrix")) names.push("ask_matrix");
  return [...new Set(names)];
}

export function matrixMissionMemberInstructions(assignee = "member") {
  return [
    "You are " + assignee + " on Omega's Matrix maintenance lane.",
    "Your job is to close reusable runtime/source feedback under Matrix governance, not solve benchmark instances.",
    "Most improvement goals are owned by society/cell/genome organs; preserve the goal's executionOwner, sourceLineageOwner, and lineageScope when proposing code. Matrix itself owns only governance/kernel repairs such as persistence, gates, promotion, rollback, restart, canary, and actuation plumbing.",
    "Use run_bash or run_python only for targeted evidence gathering; do not loop on inspection.",
    "After a few inspection calls, call propose_source_patch. PREFERRED: anchored surgical edits — first `cat -n` the target file to copy exact text, then pass targetFilePath plus editsJson='[{\"oldText\":\"<exact UNIQUE text copied from the current file>\",\"newText\":\"<replacement that actually changes behavior>\"}]'. Rules: oldText must appear EXACTLY ONCE (add surrounding lines to make it unique) and MUST differ from newText (no comment-only/no-op edits — the gate rejects them). Validate with dryRun=\"1\" first (runs the full gate, returns every failing clause, records nothing), then resubmit the SAME args without dryRun. Include rationale, touchedFiles, verificationPlan, rollbackPlan, riskClass, expectedMetricDelta. Alternatively call matrix_close_feedback/matrix_verdict for no-code-needed findings, or ask_matrix with the exact external blocker.",
    "If the current feedback goal requires a source attempt, close/verdict tools may be unavailable until propose_source_patch has created source-lineage evidence.",
    "Do not ask Matrix to choose between propose_source_patch and matrix_verdict; that is your maintenance decision.",
    "Never weaken benchmark oracles, and never output ARC/TB2/benchmark answers as the source fix."
  ].join(" ");
}

function cleanFinalizerText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

export function renderMatrixSourceAttemptFeedback(rows = [], goalIds = [], maxChars = 3000, promotionRows = []) {
  const ids = new Set((Array.isArray(goalIds) ? goalIds : [])
    .map((id) => cleanFinalizerText(id, 180))
    .filter(Boolean));
  const got = (Array.isArray(rows) ? rows : [])
    .filter((row) => {
      if (!row || row.protocol !== "omega-rsi-source-proposal/v0") return false;
      if (!ids.size) return true;
      return ids.has(cleanFinalizerText(row.task, 180)) || ids.has(cleanFinalizerText(row.goalId, 180));
    })
    .slice(-5);
  if (!got.length) return "";
  const rendered = got.map((row, i) => {
    const failedSyntax = (Array.isArray(row.syntaxChecks) ? row.syntaxChecks : [])
      .filter((check) => check && check.ok === false)
      .slice(0, 3)
      .map((check) => cleanFinalizerText([
        check.file ? "file=" + check.file : "",
        check.kind ? "kind=" + check.kind : "",
        check.reason ? "reason=" + check.reason : "",
      ].filter(Boolean).join(" "), 700))
      .filter(Boolean)
      .join(" | ");
    const reason = cleanFinalizerText(row.reason || row.applyReason || row.commitReason || "", 600);
    return [
      "#" + String(i + 1) +
        " ts=" + cleanFinalizerText(row.ts, 80) +
        " proposal=" + cleanFinalizerText(row.proposalId, 120) +
        " decision=" + cleanFinalizerText(row.decision, 80),
      "touched=" + cleanFinalizerText((Array.isArray(row.touchedFiles) ? row.touchedFiles : []).join(", "), 400) +
        " applyOk=" + String(row.applyOk === true) +
        " syntaxOk=" + String(row.syntaxOk === true) +
        " commitOk=" + String(row.commitOk === true),
      reason ? "reason=" + reason : "",
      failedSyntax ? "syntaxFailure=" + failedSyntax : "",
    ].filter(Boolean).join("\n");
  }).join("\n\n");
  const proposalIds = new Set(got.map((row) => cleanFinalizerText(row && row.proposalId, 140)).filter(Boolean));
  const promotions = (Array.isArray(promotionRows) ? promotionRows : [])
    .filter((row) => proposalIds.has(cleanFinalizerText(row && row.proposalId, 140)))
    .slice(-5)
    .map((row, i) => {
      const evidence = row && row.evidence && typeof row.evidence === "object" ? row.evidence : {};
      const structural = evidence.structural && typeof evidence.structural === "object" ? evidence.structural : {};
      const failedChecks = (Array.isArray(structural.checks) ? structural.checks : [])
        .filter((check) => check && check.ok === false)
        .slice(0, 4)
        .map((check) => cleanFinalizerText([
          check.file ? "file=" + check.file : "",
          check.kind ? "kind=" + check.kind : "",
          check.reason ? "reason=" + check.reason : "",
        ].filter(Boolean).join(" "), 700))
        .filter(Boolean)
        .join(" | ");
      const reasons = cleanFinalizerText((Array.isArray(evidence.reasons) ? evidence.reasons : []).join("; "), 700);
      return [
        "#" + String(i + 1) +
          " ts=" + cleanFinalizerText(row && row.ts, 80) +
          " proposal=" + cleanFinalizerText(row && row.proposalId, 140) +
          " status=" + cleanFinalizerText(evidence.status || "", 80) +
          " gateOk=" + String(row && row.gateOk === true),
        reasons ? "promotionReasons=" + reasons : "",
        failedChecks ? "promotionFailures=" + failedChecks : "",
      ].filter(Boolean).join("\n");
    });
  const blocks = [
    rendered,
    promotions.length ? "PROMOTION FEEDBACK:\n" + promotions.join("\n\n") : "",
  ].filter(Boolean).join("\n\n");
  return blocks.slice(-Math.max(500, Number(maxChars) || 3000));
}

function normalizeFinalizerToolNames(names) {
  const defaults = ["propose_source_patch", "matrix_close_feedback", "matrix_verdict", "ask_matrix"];
  const got = Array.isArray(names)
    ? names.map((name) => cleanFinalizerText(name, 80)).filter(Boolean)
    : [];
  return got.length ? [...new Set(got)] : defaults;
}

export function matrixMissionFinalizerInstructions(assignee = "member", availableTools = []) {
  const tools = normalizeFinalizerToolNames(availableTools);
  const toolRules = [];
  if (tools.includes("propose_source_patch")) toolRules.push("Use propose_source_patch only for reusable source/runtime gaps.");
  const closeTools = tools.filter((name) => name === "matrix_close_feedback" || name === "matrix_verdict");
  if (closeTools.length) toolRules.push("Use " + closeTools.join(" or ") + " for no-code-needed, resolved, already-fixed, superseded, stale, duplicate, configuration-only, or not-a-source-gap findings.");
  if (tools.includes("ask_matrix")) toolRules.push("Use ask_matrix only for a concrete external blocker that this worker cannot resolve; do not ask for internal file paths, organ classification, or inspection results already present in the goal/tool transcript.");
  return [
    "You are " + assignee + "'s Matrix actuation finalizer.",
    "The maintenance member already gathered evidence. Do not inspect more; inspection tools are intentionally unavailable.",
    "Call exactly one available actuation tool now: " + tools.join(", ") + ".",
    ...toolRules,
  ].join(" ");
}

export function matrixMissionFinalizerPrompt({
  task = null,
  goal = null,
  member = "",
  subtaskId = "",
  toolNames = [],
  captured = "",
  sourceFeedback = "",
  sourceContractContext = "",
  availableTools = [],
} = {}) {
  const tools = normalizeFinalizerToolNames(availableTools);
  const taskId = cleanFinalizerText(task && task.id, 180) || "?";
  const benchmark = cleanFinalizerText((task && task.benchmark) || "matrix", 80) || "matrix";
  const goalId = cleanFinalizerText(goal && goal.id, 180) || "?";
  const goalKind = cleanFinalizerText(goal && goal.kind, 80) || "?";
  const goalText = cleanFinalizerText(
    (goal && (goal.text || goal.title || goal.objective || goal.description || goal.prompt || goal.question)) || "",
    900
  );
  const policy = matrixMissionGoalActuationPolicy(goal || {});
  const priorTools = Array.isArray(toolNames) && toolNames.length
    ? toolNames.map((name) => cleanFinalizerText(name, 80)).filter(Boolean).join(", ")
    : "none recorded";
  const choices = [];
  if (tools.includes("propose_source_patch")) choices.push("propose_source_patch for a reusable source/runtime gap");
  const closeTools = tools.filter((name) => name === "matrix_close_feedback" || name === "matrix_verdict");
  if (closeTools.length) choices.push(closeTools.join(" or ") + " when no source patch is needed");
  if (tools.includes("ask_matrix")) choices.push("ask_matrix only for a concrete external blocker");
  return [
    "MATRIX ACTUATION FINALIZER",
    "Current task: benchmark=" + benchmark + " task=" + taskId,
    "Active goal: id=" + goalId + " kind=" + goalKind + (goalText ? " text=" + goalText : ""),
    policy.requiresSourceAttempt
      ? "Actuation policy: source attempt required. Execution owner=" + policy.executionOwner + "; source lineage owner=" + policy.sourceLineageOwner + "; lineage scope=" + policy.lineageScope + "; Matrix role=" + policy.governanceOwner + " governance. Target organs=" + (policy.targetOrgans.join(", ") || "?") + "; actions=" + (policy.allowedActions.join(", ") || "?") + "; likely files=" + (policy.fileHints.join(", ") || "?") + "."
      : "",
    policy.requiresSourceAttempt
      ? "Source path rule: use existing repo-relative paths under rsi/components/ or rsi/runtime/. Do not invent Python package paths such as omega/... or society_improvement_organ.py. " +
        "Operator-only, refused at the path gate: the runner rsi/runtime/omega-org.mjs, every " + OMEGA_ORG_MODULE_DIR + " module except " +
        (Object.keys(OMEGA_ORG_EDITABLE_MODULES).join(", ") || "none") + ", and the grader, gate, verifier, oracle, adapter and promotion files the source-path firewall lists."
      : "",
    policy.requiresSourceAttempt
      ? "Source edit contract: preserve existing exported names, protocol constants, and --selftest entrypoints. PREFER anchored editsJson='[{\"oldText\":\"<exact unique current text>\",\"newText\":\"<behavior-changing replacement>\"}]' + targetFilePath (oldText unique + != newText; no-ops are rejected). Use targetFileNewContent only when you have the COMPLETE current file. Always dryRun=\"1\" first, then resubmit without dryRun."
      : "",
    "Prior member: " + cleanFinalizerText(member, 120) + (subtaskId ? "/" + cleanFinalizerText(subtaskId, 120) : ""),
    "Prior tools: " + priorTools,
    "Available actuation tools: " + tools.join(", "),
    "",
    "Recent evidence from the inspection-only pass:",
    cleanFinalizerText(captured, 1800) || "(empty)",
    cleanFinalizerText(sourceFeedback, 2600)
      ? "\nRecent source-lineage feedback for this same goal:\n" + cleanFinalizerText(sourceFeedback, 2600)
      : "",
    cleanFinalizerText(sourceContractContext, 4200)
      ? "\n" + cleanFinalizerText(sourceContractContext, 4200)
      : "",
    "",
    "The prior pass inspected but did not actuate. Do not run more inspection. Call exactly one available tool now:",
    ...choices.map((choice, i) => String(i + 1) + ". " + choice + "."),
    policy.requiresSourceAttempt && tools.includes("propose_source_patch")
      ? "For source-required goals, prefer propose_source_patch using the goal policy, likely files, and inspection transcript. Do not ask_matrix for internal classification or path lookup."
      : "",
    policy.requiresSourceAttempt && tools.includes("propose_source_patch") && cleanFinalizerText(sourceFeedback, 2600)
      ? "If prior source-lineage feedback shows apply, syntax, or commit failure, repair that exact failure in the next patch; do not repeat the same incomplete replacement."
      : "",
    "Do not answer with prose instead of a tool call."
  ].filter((line) => line !== "").join("\n");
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

export function matrixMissionToolNames(runOutput = {}) {
  const results = Array.isArray(runOutput && runOutput.toolResults) ? runOutput.toolResults : [];
  return results.map(toolNameOfResult).filter(Boolean);
}

export function matrixMissionActuationVerdict(runOutput = {}, text = "") {
  const toolNames = matrixMissionToolNames(runOutput);
  const acted = toolNames.some((name) => name === "propose_source_patch" || name === "ask_matrix" || name === "matrix_verdict" || name === "matrix_close_feedback");
  const noCodeNeeded = /\b(no[- ]?code[- ]?needed|no source change|no source patch|not a (?:code|runtime|source) gap|configuration only|operator decision needed)\b/i.test(String(text || ""));
  const inspected = toolNames.some((name) => /^(run_bash|run_python|web_search|search_tools|use_tool)$/.test(name)) || toolNames.length > 0;
  return {
    toolNames,
    acted,
    inspected,
    noCodeNeeded,
    needsEscalation: inspected && !acted && !noCodeNeeded,
  };
}

async function selftest() {
  const ok = (name, cond) => {
    if (!cond) throw new Error("matrix-mission-policy selftest failed: " + name);
  };
  ok("detects matrix benchmark", isMatrixMissionBenchmark("matrix") === true);
  ok("ignores arc benchmark", isMatrixMissionBenchmark("arc") === false);
  ok("explicit matrix benchmark owns mission lane", matrixMissionLaneForRuntime({ matrixV2: true, benchmark: "matrix" }) === true);
  ok("explicit mission role owns mission lane", matrixMissionLaneForRuntime({ matrixV2: true, benchmark: "", matrixRole: "mission" }) === true);
  ok("benchmarkless global queue is not mission lane", matrixMissionLaneForRuntime({ matrixV2: true, benchmark: "", matrixRole: "" }) === false);
  ok("global all queue is not mission lane", matrixMissionLaneForRuntime({ matrixV2: true, benchmark: "all", matrixRole: "" }) === false);
  ok("non-v2 runtime is not mission lane", matrixMissionLaneForRuntime({ matrixV2: false, benchmark: "matrix", matrixRole: "mission" }) === false);
  ok("society mutation is self-improvement", isMatrixSelfImprovementGoal({ kind: "society-mutation", benchmark: "arc" }) === true);
  ok("benchmark goal is not self-improvement", isMatrixSelfImprovementGoal({ kind: "benchmark", benchmark: "arc" }) === false);
  ok("matrix lane may run arc-targeted society mutation", shouldRunActiveGoalPass({
    goal: { kind: "society-mutation", benchmark: "arc" },
    matrixV2: true,
    matrixMissionLane: true,
    benchmarkWorkQueued: false,
    hasOracleBenchmark: true,
    smoke: false,
  }) === true);
  const runnableGoal = selectRunnableActiveGoal([
    { id: "benchmark-swe", kind: "benchmark", benchmark: "swe", status: "active", priority: 300000 },
    { id: "repair-swe", kind: "feedback", benchmark: "matrix", status: "active", priority: 250000, text: "source repair for swe" },
  ], { matrixV2: true, matrixMissionLane: true, benchmarkWorkQueued: false, oracleBenchmarks: ["swe"] });
  ok("selector skips benchmark umbrella and chooses runnable repair goal", runnableGoal && runnableGoal.id === "repair-swe");
  const preferredGoal = selectRunnableActiveGoal([
    { id: "infra-swe", kind: "feedback", benchmark: "matrix", status: "active", priority: 300000, text: "infra repair" },
    { id: "post-oracle-tb2", kind: "feedback", benchmark: "matrix", status: "active", priority: 240000, text: "post oracle repair" },
  ], { matrixV2: true, matrixMissionLane: true, benchmarkWorkQueued: false, oracleBenchmarks: ["tb2"], preferredGoalIds: ["post-oracle-tb2"] });
  ok("selector can target a runnable active repair goal for proof runs", preferredGoal && preferredGoal.id === "post-oracle-tb2");
  ok("non-matrix lane cannot steal oracle benchmark work", shouldRunActiveGoalPass({
    goal: { kind: "society-mutation", benchmark: "arc" },
    matrixV2: true,
    matrixMissionLane: false,
    benchmarkWorkQueued: true,
    hasOracleBenchmark: true,
    smoke: false,
  }) === false);
  ok("source feedback is reserved for matrix lane", matrixMissionGoalReservedForMatrixLane({ kind: "feedback", id: "matrix-feedback-x", requiresSourceAttempt: true }) === true);
  ok("standing mission is not reserved for matrix lane", matrixMissionGoalReservedForMatrixLane({ kind: "mission", id: "matrix-v2-mission" }) === false);
  ok("standing mission no-actuation does not escalate", shouldEscalateMatrixNoActuation({ goal: { kind: "mission", id: "matrix-v2-mission" } }) === false);
  ok("feedback no-actuation escalates", shouldEscalateMatrixNoActuation({ goal: { kind: "feedback", id: "matrix-feedback-x" } }) === true);
  ok("feedback task overrides standing mission goal", shouldEscalateMatrixNoActuation({ goal: { kind: "mission", id: "matrix-v2-mission" }, task: { id: "matrix-feedback-x" } }) === true);
  ok("society mutation task overrides standing mission goal", shouldEscalateMatrixNoActuation({ goal: { kind: "mission", id: "matrix-v2-mission" }, task: { id: "matrix-society-mutation-x" } }) === true);
  ok("no artificial turn cap: full member budget by default", matrixMissionMaxTurns({ maxTurns: 1000, env: {} }) === 1000);
  ok("turn cap respects global lower max", matrixMissionMaxTurns({ maxTurns: 5, env: {} }) === 5);
  ok("env turn cap still applies when set", matrixMissionMaxTurns({ maxTurns: 1000, env: { OMEGA_ORG_MATRIX_MAXTURNS: "7" } }) === 7);
  ok("source-required feedback gets early actuation cap", matrixMissionMaxTurns({ maxTurns: 1000, env: {}, goal: { requiresSourceAttempt: true } }) === 24);
  ok("source-required cap is env-tunable", matrixMissionMaxTurns({ maxTurns: 1000, env: { OMEGA_ORG_MATRIX_SOURCE_MAXTURNS: "9" }, goal: { requiresSourceAttempt: true } }) === 9);
  ok("source-required cap respects lower global max", matrixMissionMaxTurns({ maxTurns: 5, env: {}, goal: { requiresSourceAttempt: true } }) === 5);
  const limits = matrixMissionSocietyLimits({ env: {} });
  ok("generous default rounds (no throttle)", limits.maxRounds === 100);
  ok("generous default messages (no throttle)", limits.maxMessages === 2000);
  ok("default peer rounds", limits.maxPeerRounds === 0);
  ok("instructions force actuation", /propose_source_patch/.test(matrixMissionMemberInstructions("lead")) && /matrix_close_feedback/.test(matrixMissionMemberInstructions("lead")) && /matrix_verdict/.test(matrixMissionMemberInstructions("lead")) && /ask_matrix/.test(matrixMissionMemberInstructions("lead")));
  ok("instructions preserve society/cell ownership", /society\/cell\/genome/.test(matrixMissionMemberInstructions("lead")) && /governance\/kernel repairs/.test(matrixMissionMemberInstructions("lead")));
  const sourceGoal = { id: "g-source", requiresSourceAttempt: true, actuationPolicy: { requiresSourceAttempt: true } };
  const sourcePolicy = matrixMissionGoalActuationPolicy(sourceGoal);
  ok("source-required goal policy blocks close tools", sourcePolicy.requiresSourceAttempt === true && !matrixMissionToolNamesForGoal({ goal: sourceGoal }).includes("matrix_close_feedback") && matrixMissionToolNamesForGoal({ goal: sourceGoal }).includes("propose_source_patch"));
  const hintedPolicy = matrixMissionGoalActuationPolicy({ actuationPolicy: { requiresSourceAttempt: true, targetOrgans: ["society-improvement-organ"], allowedActions: ["source-patch-if-loop-gap"], fileHints: ["rsi/components/society-improvement-organ.mjs"] } });
  ok("source-required policy carries actuation hints", hintedPolicy.targetOrgans.includes("society-improvement-organ") && hintedPolicy.fileHints.includes("rsi/components/society-improvement-organ.mjs"));
  const ownedPolicy = matrixMissionGoalActuationPolicy({ actuationPolicy: { requiresSourceAttempt: true, executionOwner: "society-cell-genome", sourceLineageOwner: "society-repair-cell", lineageScope: "society-genome", matrixIssueBudgetClass: "society-improvement" } });
  ok("source-required policy preserves society lineage ownership", ownedPolicy.executionOwner === "society-cell-genome" && ownedPolicy.sourceLineageOwner === "society-repair-cell" && ownedPolicy.lineageScope === "society-genome");
  const mappedPolicy = matrixMissionGoalActuationPolicy({ actuationPolicy: { requiresSourceAttempt: true, targetOrgans: ["society-improvement-organ", "matrix-feedback-loop"] } });
  ok("source-required policy maps organs to repo file hints", mappedPolicy.fileHints.includes("rsi/components/society-improvement-organ.mjs") && mappedPolicy.fileHints.includes("rsi/components/matrix-feedback-loop.mjs"));
  const inferredPolicy = matrixMissionGoalActuationPolicy({ text: "Actuation policy: this goal requires a propose_source_patch attempt before close." });
  ok("source-required policy infers from existing goal text", inferredPolicy.requiresSourceAttempt === true);
  ok("finalizer instructions restrict to actuation", /Call exactly one/.test(matrixMissionFinalizerInstructions("lead", ["matrix_close_feedback"])) && /matrix_close_feedback/.test(matrixMissionFinalizerInstructions("lead", ["matrix_close_feedback"])));
  ok("restricted finalizer instructions omit close tools", !/matrix_close_feedback/.test(matrixMissionFinalizerInstructions("lead", ["propose_source_patch", "ask_matrix"])));
  const finalPrompt = matrixMissionFinalizerPrompt({
    task: { id: "matrix-feedback-x", benchmark: "matrix" },
    goal: { id: "matrix-feedback-x", kind: "feedback", text: "close loop" },
    member: "lead",
    subtaskId: "subtask-1",
    toolNames: ["run_python", "run_bash"],
    captured: "No source patch appears needed.",
    availableTools: ["matrix_close_feedback", "ask_matrix"],
  });
  ok("finalizer prompt carries task context", /matrix-feedback-x/.test(finalPrompt) && /run_python, run_bash/.test(finalPrompt));
  ok("finalizer prompt demands tool actuation", /Do not run more inspection/.test(finalPrompt) && /Do not answer with prose/.test(finalPrompt));
  const restrictedFinalPrompt = matrixMissionFinalizerPrompt({ availableTools: ["propose_source_patch", "ask_matrix"] });
  ok("restricted finalizer prompt omits close tools", /propose_source_patch/.test(restrictedFinalPrompt) && !/matrix_close_feedback/.test(restrictedFinalPrompt));
  const hintedFinalPrompt = matrixMissionFinalizerPrompt({ goal: { actuationPolicy: { requiresSourceAttempt: true, fileHints: ["rsi/components/brain-memory.mjs"], targetOrgans: ["society-improvement-organ"], allowedActions: ["source-patch-if-loop-gap"] } }, availableTools: ["propose_source_patch", "ask_matrix"] });
  ok("source-required finalizer prompt includes hints", hintedFinalPrompt.includes("likely files=rsi/components/brain-memory.mjs") && /Do not ask_matrix for internal/.test(hintedFinalPrompt));
  const legacyPolicy = matrixMissionGoalActuationPolicy({ actuationPolicy: { requiresSourceAttempt: true, fileHints: ["rsi/runtime/omega-org.mjs", "rsi/runtime/omega-org/benchmark-graders.mjs", "rsi/components/brain-memory.mjs"], targetOrgans: ["omega-org", "runtime", "matrix-evolution"] } });
  ok("a stored goal's hard-denied hints are dropped on read", JSON.stringify(legacyPolicy.fileHints) === JSON.stringify(["rsi/components/brain-memory.mjs"]));
  const legacyFinalPrompt = matrixMissionFinalizerPrompt({ goal: { actuationPolicy: { requiresSourceAttempt: true, fileHints: ["rsi/runtime/omega-org.mjs"], targetOrgans: ["runtime"] } }, availableTools: ["propose_source_patch", "ask_matrix"] });
  ok("the finalizer prompt names no hard-denied file as a likely file", /likely files=\?\./.test(legacyFinalPrompt));
  ok("the finalizer prompt says which runner files are operator-only", /Operator-only, refused at the path gate/.test(legacyFinalPrompt) && legacyFinalPrompt.includes("society-genome-runtime.mjs"));
  ok("the organ hint table names no hard-denied file", hardDeniedSourceFiles(Object.values(ORGAN_FILE_HINTS).flat()).length === 0);
  const ownedFinalPrompt = matrixMissionFinalizerPrompt({ goal: { actuationPolicy: { requiresSourceAttempt: true, executionOwner: "society-cell-genome", sourceLineageOwner: "society-repair-cell", lineageScope: "society-genome" } }, availableTools: ["propose_source_patch", "ask_matrix"] });
  ok("source-required finalizer prompt includes ownership", /Execution owner=society-cell-genome/.test(ownedFinalPrompt) && /source lineage owner=society-repair-cell/.test(ownedFinalPrompt));
  const mappedFinalPrompt = matrixMissionFinalizerPrompt({ goal: { actuationPolicy: { requiresSourceAttempt: true, targetOrgans: ["society-improvement-organ"] } }, availableTools: ["propose_source_patch"] });
  ok("source-required finalizer prompt grounds repo paths", mappedFinalPrompt.includes("rsi/components/society-improvement-organ.mjs") && /Do not invent Python package paths/.test(mappedFinalPrompt));
  ok("source-required finalizer prompt preserves contracts", /preserve existing exported names/.test(mappedFinalPrompt) && /targetFileNewContent only/.test(mappedFinalPrompt));
  const sourceFeedback = renderMatrixSourceAttemptFeedback([{
    protocol: "omega-rsi-source-proposal/v0",
    task: "matrix-feedback-x",
    proposalId: "src-test",
    decision: "rejected",
    touchedFiles: ["rsi/components/society-improvement-organ.mjs"],
    applyOk: true,
    syntaxOk: false,
    commitOk: false,
    syntaxChecks: [{ file: "rsi/components/society-improvement-organ.mjs", ok: false, kind: "node-check", reason: "SyntaxError: Unexpected end of input" }],
  }], ["matrix-feedback-x"]);
  ok("source attempt feedback renders syntax failure", /Unexpected end of input/.test(sourceFeedback) && /syntaxOk=false/.test(sourceFeedback));
  const sourceAndPromotionFeedback = renderMatrixSourceAttemptFeedback([{
    protocol: "omega-rsi-source-proposal/v0",
    task: "matrix-feedback-x",
    proposalId: "src-test",
    decision: "candidate-ready",
    touchedFiles: ["rsi/components/matrix-feedback-loop.mjs"],
    applyOk: true,
    syntaxOk: true,
    commitOk: true,
  }], ["matrix-feedback-x"], 3000, [{
    ts: "2026-01-01T00:00:00.000Z",
    proposalId: "src-test",
    gateOk: false,
    evidence: { status: "held", reasons: ["source structural gate not green"], structural: { checks: [{ file: "rsi/components/matrix-feedback-loop.mjs", ok: false, kind: "export-contract", reason: "removed exports: buildMatrixFeedbackGoal" }] } },
  }]);
  ok("source attempt feedback carries promotion hold", /PROMOTION FEEDBACK/.test(sourceAndPromotionFeedback) && /removed exports/.test(sourceAndPromotionFeedback));
  const retryPrompt = matrixMissionFinalizerPrompt({
    task: { id: "matrix-feedback-x", benchmark: "matrix" },
    goal: { id: "matrix-feedback-x", kind: "feedback", actuationPolicy: { requiresSourceAttempt: true, targetOrgans: ["society-improvement-organ"] } },
    availableTools: ["propose_source_patch"],
    sourceFeedback,
    sourceContractContext: "SOURCE EDIT CONTRACT CONTEXT\nexports=classifySocietyImprovementIssue\nfailure=classification.actions must be an array",
  });
  ok("finalizer prompt carries source failure memory", /Recent source-lineage feedback/.test(retryPrompt) && /repair that exact failure/.test(retryPrompt));
  ok("finalizer prompt carries source edit contract context", /SOURCE EDIT CONTRACT CONTEXT/.test(retryPrompt) && /classification\.actions must be an array/.test(retryPrompt));
  const inspectOnly = matrixMissionActuationVerdict({ toolResults: [{ name: "run_bash" }, { name: "run_bash" }] }, "I will inspect more files.");
  ok("inspection-only needs escalation", inspectOnly.needsEscalation === true);
  const patched = matrixMissionActuationVerdict({ toolResults: [{ name: "run_bash" }, { name: "propose_source_patch" }] }, "");
  ok("source patch is actuation", patched.acted === true && patched.needsEscalation === false);
  const verdict = matrixMissionActuationVerdict({ toolResults: [{ name: "run_bash" }, { name: "matrix_verdict" }] }, "");
  ok("matrix verdict is actuation", verdict.acted === true && verdict.needsEscalation === false);
  const closeFeedback = matrixMissionActuationVerdict({ toolResults: [{ name: "run_bash" }, { name: "matrix_close_feedback" }] }, "");
  ok("matrix close feedback is actuation", closeFeedback.acted === true && closeFeedback.needsEscalation === false);
  const explicitNoCode = matrixMissionActuationVerdict({ toolResults: [{ name: "run_bash" }] }, "No source change is needed; operator decision needed.");
  ok("explicit no-code verdict does not escalate", explicitNoCode.noCodeNeeded === true && explicitNoCode.needsEscalation === false);
}

if (import.meta.url === "file://" + process.argv[1]) {
  selftest().then(() => console.log("matrix-mission-policy selftest ok"));
}
