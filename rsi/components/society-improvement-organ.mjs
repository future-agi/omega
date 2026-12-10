// society-improvement-organ - society-owned self-improvement planner.
//
// Matrix should be a thin kernel: schedule, persist, gate, promote, demote.
// This organ owns the intelligence step that turns society traces into concrete
// improvement work for organs, tools, memory, roles, or runtime source.

import { fileURLToPath } from "node:url";
import { observeAutonomyTraceIssues } from "./autonomy-trace-observer.mjs";
import { buildMatrixFeedbackGoal, matrixFeedbackActuationPolicy, renderMatrixFeedbackGovernance } from "./matrix-feedback-loop.mjs";

export const SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL = "omega-society-improvement-organ/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanId(value, fallback = "improvement") {
  return cleanText(value || fallback, 160)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "-")
    .replace(/^-+|-+$/g, "") || fallback;
}

function mentionsTb2(text) {
  return /(^|[^a-z0-9])tb2([^a-z0-9]|$)|terminal-bench|terminal bench/.test(String(text || ""));
}

function mentionsSwe(text) {
  return /(^|[^a-z0-9])swe([^a-z0-9]|$)|swe-bench|swebench/.test(String(text || ""));
}

export function societyImprovementOwnership(issue = {}, classification = {}) {
  const area = cleanText(issue.area || classification.area || "autonomy-loop", 160).toLowerCase();
  const issueText = cleanText(issue.issue, 3000).toLowerCase();
  const actionText = cleanText(issue.action, 3000).toLowerCase();
  const evidence = issue && issue.evidence && typeof issue.evidence === "object" ? issue.evidence : {};
  const detector = cleanText(evidence.detector || "", 120).toLowerCase();
  const primary = [area, issueText, detector].filter(Boolean).join(" ");
  const combined = [primary, actionText].filter(Boolean).join(" ");
  const capabilityWork = /(^|[^a-z0-9])(arc|tb2|swe|gaia|finance)([^a-z0-9]|$)|candidate-readiness|oracle-readiness|post-oracle|autonomy-throughput|terminal-submit-loop|dummy-candidate|task-cell|producer-proof|producer-smoke|artifact-handoff|verifier|work-container/.test(primary);
  const matrixGovernanceWork = /matrix-source|source-lineage|source-rejection|source-actuation|matrix-mission|matrix mission|no-actuation|inspection-only|promotion|promote|canary|fallback|restart|fleet-stability|governance|autopilot|source proposal/.test(combined);
  const matrixIssue = matrixGovernanceWork && !capabilityWork;
  return {
    executionOwner: matrixIssue ? "matrix-governance" : "society-cell-genome",
    governanceOwner: "matrix",
    improvementOwner: matrixIssue ? "matrix-governance" : "society-organs",
    sourceLineageOwner: matrixIssue ? "matrix-governance-repair-cell" : "society-repair-cell",
    lineageScope: matrixIssue ? "matrix-governance" : "society-genome",
    matrixIssueBudgetClass: matrixIssue ? "matrix-governance" : "society-improvement",
    matrixIssue,
  };
}

export function classifySocietyImprovementIssue(issue = {}) {
  const area = cleanText(issue.area || "autonomy-loop", 120).toLowerCase();
  const text = cleanText(issue.issue + " " + issue.action, 2000).toLowerCase();
  const combinedText = area + " " + text;
  const targetOrgans = [];
  const actions = [];
  const addOrgan = (...ids) => {
    for (const id of ids) if (id && !targetOrgans.includes(id)) targetOrgans.push(id);
  };
  const addAction = (...ids) => {
    for (const id of ids) if (id && !actions.includes(id)) actions.push(id);
  };
  const candidateReadinessGap = /candidate-readiness|oracle-readiness|producer-side execution proof|pre-oracle candidate|timeout-derived|repair-from-timeout|unverified-heavy/.test(combinedText);
  const postOracleRepairGap = /post-oracle-repair|post oracle repair|oracle-failure-repair|execution oracle rejected|verifier output|real execution oracle rejected|same-task repair/.test(combinedText);

  if (candidateReadinessGap) {
    addOrgan("candidate-oracle-readiness", "candidate-submission-quality", "task-cell-evidence-quality", "delegate-discipline", "task-cell-scheduler", "artifact-finalizer", "task-profile", "acceptance-gate");
    if (mentionsTb2(combinedText)) addOrgan("tb2-adapter");
    if (mentionsSwe(combinedText)) addOrgan("swe-adapter");
    addAction("repair-existing-organ", "runtime-policy-update", "source-patch-if-runtime-gap");
  }
  if (postOracleRepairGap) {
    addOrgan("autonomy-trace-observer", "society-improvement-organ", "matrix-feedback-loop", "candidate-artifact-repair", "producer-proof-obligation", "producer-smoke-proof", "task-cell-evidence-quality", "delegate-discipline", "task-cell-scheduler", "task-profile", "acceptance-gate");
    if (mentionsTb2(combinedText)) addOrgan("tb2-adapter");
    if (mentionsSwe(combinedText)) addOrgan("swe-adapter");
    addAction("create-feedback-goal", "repair-existing-organ", "runtime-policy-update", "source-patch-if-runtime-gap");
  }
  if (/autonomy-throughput|throughput stall|terminal-submit-loop|proof-budget-before-submit|post-proof-submit-required|dummy-candidate-churn|no_tests_found|no-tests-found|no ledger|ledgerable result/.test(combinedText)) {
    addOrgan(
      "autonomy-trace-observer",
      "society-improvement-organ",
      "matrix-feedback-loop",
      "task-cell-scheduler",
      "delegate-discipline",
      "candidate-submission-quality",
      "candidate-patch-nonvacuity",
      "candidate-oracle-readiness",
      "producer-proof-obligation",
      "task-cell-evidence-quality",
      "task-profile",
      "acceptance-gate"
    );
    if (mentionsSwe(combinedText)) addOrgan("swe-tool-backed-artifact", "swe-tool-backed-repair", "swe-adapter");
    if (mentionsTb2(combinedText)) addOrgan("tb2-adapter", "producer-smoke-proof");
    addAction("create-feedback-goal", "repair-existing-organ", "runtime-policy-update", "source-patch-if-runtime-gap");
  }
  if (!candidateReadinessGap && /artifact|candidate|handoff|gradeable/.test(area + " " + text)) {
    addOrgan("delegate-discipline", "artifact-finalizer", "task-profile", "acceptance-gate");
    addAction("repair-existing-organ", "memory-policy-update", "source-patch-if-runtime-gap");
  }
  if (!candidateReadinessGap && /provider|llm|stream|timeout|model|response/.test(area + " " + text)) {
    addOrgan("runtime-timebox", "context-pruning", "basic-tools");
    addAction("repair-existing-organ", "runtime-policy-update", "source-patch-if-wrapper-gap");
  }
  if (/memory|recall|context/.test(area + " " + text)) {
    addOrgan("brain-memory", "context-pruning", "lineage-memory");
    addAction("memory-policy-update", "repair-existing-organ");
  }
  if (!candidateReadinessGap && /tool|forge/.test(area + " " + text)) {
    addOrgan("tool-lifecycle", "tool-forge-exposure-policy", "tool-compounding", "organ-forge", "repair-organ");
    addAction("improve-tool", "forge-new-tool-or-organ");
  }
  if (/witness|health|wired|component/.test(area + " " + text)) {
    addOrgan("self-witness", "self-heal", "repair-organ", "prune-organ");
    addAction("repair-existing-organ", "prune-or-synthesize-organ");
  }
  if (!candidateReadinessGap && /society-improvement|no-actuation|inspection-only|matrix mission/.test(area + " " + text)) {
    addOrgan("autonomy-trace-observer", "society-improvement-organ", "matrix-feedback-loop", "society-mutation-queue");
    addAction("create-feedback-goal", "repair-existing-organ", "source-patch-if-loop-gap");
  }
  if (!candidateReadinessGap && /matrix-source-actuation|source patch|source-patch|source proposal|source-lineage|source-required|gate|syntax|rejected|promotable child|actuation bridge/.test(area + " " + text)) {
    addOrgan(
      "autonomy-trace-observer",
      "society-improvement-organ",
      "matrix-feedback-loop",
      "matrix-mission-policy",
      "source-diff-builder",
      "source-patch-preflight",
      "source-edit-contract-context",
      "source-rejection-repair-planner",
      "safe-modify",
      "matrix-evolution"
    );
    addAction("create-feedback-goal", "repair-existing-organ", "source-patch-if-loop-gap", "source-patch-if-runtime-gap", "promote-only-after-gate");
  }
  if (!candidateReadinessGap && /runtime|source|lineage|promotion|rollback|self-improvement/.test(area + " " + text)) {
    addOrgan("safe-modify", "society-mutation-actuator", "society-mutation-evaluator", "matrix-evolution");
    addAction("source-patch-if-runtime-gap", "promote-only-after-gate");
  }

  if (!targetOrgans.length) addOrgan("society-improvement-organ", "brain-memory", "reasoning-frontier");
  if (!actions.length) addAction("classify-root-cause", "repair-existing-organ", "source-patch-if-reusable-gap");

  const needsSourcePatch = actions.some((a) => /source-patch|runtime|wrapper/.test(a));
  const needsNewOrgan = actions.some((a) => /forge|synthesize/.test(a));
  const needsMemory = actions.some((a) => /memory/.test(a));

  return {
    protocol: SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL,
    issueId: cleanText(issue.id, 180),
    area: cleanId(area, "autonomy-loop"),
    targetOrgans,
    actions,
    needsSourcePatch,
    needsNewOrgan,
    needsMemory,
  };
}

export function buildSocietyImprovementFeedbackRecord(issue = {}, opts = {}) {
  const classification = classifySocietyImprovementIssue(issue);
  const ownership = societyImprovementOwnership(issue, classification);
  const now = opts.now || new Date().toISOString();
  const id = cleanId(opts.idPrefix || "matrix-feedback") + "-" + cleanId(issue.id || classification.area);
  const organText = classification.targetOrgans.join(", ");
  const actionText = classification.actions.join(", ");
  const baseAction = cleanText(issue.action, 2200);
  const requiresSourceAttempt = classification.needsSourcePatch || classification.needsNewOrgan;
  const rawPolicy = {
    protocol: SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL,
    owner: "society-improvement-organ",
    ...ownership,
    targetOrgans: classification.targetOrgans,
    allowedActions: classification.actions,
    requiresSourceAttempt,
    requiredTools: requiresSourceAttempt ? ["propose_source_patch"] : [],
    allowedTerminalTools: requiresSourceAttempt
      ? ["ask_matrix"]
      : ["matrix_close_feedback", "matrix_verdict", "ask_matrix"],
    closeRule: requiresSourceAttempt
      ? "Do not close as no-code/resolved until a source-patch proposal has been attempted for this goal, or ask_matrix records the exact external blocker."
      : "Close with matrix_close_feedback or matrix_verdict when evidence shows no reusable source/runtime change is needed.",
  };
  const rec = {
    protocol: SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL,
    ts: now,
    id,
    issueId: cleanText(issue.id, 180),
    severity: cleanText(issue.severity || "normal", 60),
    area: cleanText(issue.area || classification.area, 100),
    issue: cleanText(issue.issue, 3000),
    action: [
      "Execution owner: " + ownership.executionOwner + "; source lineage owner: " + ownership.sourceLineageOwner + "; lineage scope: " + ownership.lineageScope + ".",
      "Society organ classification: target organs/components = " + organText + "; allowed improvement actions = " + actionText + ".",
      baseAction,
      "This work belongs to society organs. Matrix should only persist the goal, run gates, promote/demote versions, and keep rollback alive.",
      "If the fix needs code, implement it through propose_source_patch in reusable components; if it needs a new organ/tool/memory policy, create that as modular source plus tests instead of hardcoding a benchmark answer.",
    ].filter(Boolean).join(" "),
    by: cleanText(opts.owner || "society-improvement-organ", 120),
    ...ownership,
    classification,
    actuationPolicy: rawPolicy,
    evidence: issue.evidence || {},
  };
  rec.actuationPolicy = { ...rawPolicy, ...matrixFeedbackActuationPolicy(rec), protocol: SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL };
  return rec;
}

export function planSocietyImprovementWork(input = {}, opts = {}) {
  const now = opts.now || new Date().toISOString();
  const owner = opts.owner || "society-improvement-organ";
  const issues = observeAutonomyTraceIssues(input, opts.observer || {});
  const records = issues.map((issue) => buildSocietyImprovementFeedbackRecord(issue, {
    now,
    owner,
    idPrefix: opts.idPrefix || "matrix-feedback",
  }));
  const goals = records.map((rec) => buildMatrixFeedbackGoal(rec, {
    now,
    owner,
    evidenceFiles: opts.evidenceFiles || {},
  }));
  const governance = records.map((rec) => renderMatrixFeedbackGovernance(rec, {
    now,
    evidenceFiles: opts.evidenceFiles || {},
  }));
  return {
    protocol: SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL,
    ts: now,
    owner,
    issues,
    records,
    goals,
    governance,
    summary: {
      issues: issues.length,
      sourcePatchCandidates: records.filter((r) => r.classification && r.classification.needsSourcePatch).length,
      newOrganCandidates: records.filter((r) => r.classification && r.classification.needsNewOrgan).length,
      memoryCandidates: records.filter((r) => r.classification && r.classification.needsMemory).length,
    },
  };
}

export function runSocietyImprovementOrganSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[society-improvement-organ] FAIL " + name); } };
  const plan = planSocietyImprovementWork({
    task: { benchmark: "matrix", id: "matrix-v2-mission" },
    auditRows: [
      { kind: "matrix-mission-no-actuation", benchmark: "matrix", task: "matrix-v2-mission", suppressedQuestion: true, toolNames: ["run_bash"] },
      { kind: "matrix-mission-no-actuation", benchmark: "matrix", task: "matrix-v2-mission", suppressedQuestion: true, toolNames: ["run_bash"] },
    ],
  }, {
    now: "2026-01-01T00:00:00.000Z",
    owner: "test-organ",
  });
  ok("creates issue from repeated no-actuation", plan.issues.some((i) => /inspection-only/.test(i.issue)));
  ok("routes through matrix feedback goal", plan.goals.length === 1 && plan.goals[0].benchmark === "matrix" && plan.goals[0].kind === "feedback");
  ok("keeps society ownership in action", /Society organ classification/.test(plan.records[0].action) && /Matrix should only persist/.test(plan.records[0].action));
  ok("targets improvement organs", plan.records[0].classification.targetOrgans.includes("society-improvement-organ"));
  ok("requires source attempt for loop-gap feedback", plan.records[0].actuationPolicy.requiresSourceAttempt === true && plan.records[0].actuationPolicy.allowedTerminalTools.includes("ask_matrix"));
  const sourceGatePlan = planSocietyImprovementWork({
    task: { benchmark: "matrix", id: "matrix-feedback-x" },
    sourceRows: [
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-1", decision: "rejected", syntaxOk: false },
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-2", decision: "rejected", syntaxOk: false },
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-3", decision: "rejected", syntaxOk: false },
    ],
    signals: [{ kind: "matrix-mission-idle", benchmark: "matrix", task: "matrix-feedback-x" }],
  }, { now: "2026-01-01T00:00:00.000Z", owner: "test-organ" });
  ok("creates issue from rejected source proposals while idle", sourceGatePlan.issues.some((i) => /repeated source patch proposals/.test(i.issue)));
  ok("source gate issue targets Matrix feedback loop", sourceGatePlan.records[0].classification.targetOrgans.includes("matrix-feedback-loop") && sourceGatePlan.records[0].actuationPolicy.requiresSourceAttempt === true);
  const artifact = buildSocietyImprovementFeedbackRecord({ id: "i1", area: "artifact-handoff", issue: "no gradeable artifact", action: "repair handoff" });
  ok("classifies artifact handoff", artifact.classification.targetOrgans.includes("delegate-discipline") && artifact.classification.targetOrgans.includes("artifact-finalizer"));
  const readinessPlan = planSocietyImprovementWork({
    auditRows: [{
      kind: "candidate-oracle-readiness",
      protocol: "omega-candidate-oracle-readiness/v0",
      benchmark: "tb2",
      task: "filter-js-from-html",
      action: "warn",
      status: "repair-from-timeout-artifacts",
      reason: "selected-repair-derived-from-unverified-timeout-artifacts",
      selected: { verified: 0, repairDerived: 1 },
      all: { verified: 0, timeoutDerived: 8 },
    }],
  }, { now: "2026-01-01T00:00:00.000Z", owner: "test-organ" });
  ok("creates issue from candidate readiness warning", readinessPlan.issues.some((i) => /Pre-oracle candidate readiness gap/.test(i.issue)));
  ok("readiness issue targets artifact quality organs", readinessPlan.records[0].classification.targetOrgans.includes("candidate-oracle-readiness") && readinessPlan.records[0].classification.targetOrgans.includes("candidate-submission-quality") && readinessPlan.records[0].classification.targetOrgans.includes("task-cell-evidence-quality"));
  ok("readiness issue requires source attempt", readinessPlan.records[0].actuationPolicy.requiresSourceAttempt === true && readinessPlan.records[0].actuationPolicy.requiredTools.includes("propose_source_patch"));
  const postOraclePlan = planSocietyImprovementWork({
    ledgerRows: [{
      benchmark: "tb2",
      task: "filter-js-from-html",
      oracle: "fail",
      solved: false,
      candidates: 9,
      membersWorked: 9,
      meshDelivered: 271,
      verifierImmediate: true,
      reason: "pass@1 FAIL: executed-reality FAIL (reward=0, work-container); FAILED test_filter_blocks_xss",
    }],
  }, { now: "2026-01-01T00:00:00.000Z", owner: "test-organ" });
  ok("creates issue from post-oracle repair gap", postOraclePlan.issues.some((i) => /Post-oracle repair gap/.test(i.issue)));
  ok("post-oracle issue targets repair loop organs", postOraclePlan.records[0].classification.targetOrgans.includes("candidate-artifact-repair") && postOraclePlan.records[0].classification.targetOrgans.includes("matrix-feedback-loop"));
  ok("post-oracle issue targets producer proof organs", postOraclePlan.records[0].classification.targetOrgans.includes("producer-proof-obligation") && postOraclePlan.records[0].classification.targetOrgans.includes("producer-smoke-proof"));
  ok("post-oracle TB2 issue does not match swe inside answer", postOraclePlan.records[0].classification.targetOrgans.includes("tb2-adapter") && !postOraclePlan.records[0].classification.targetOrgans.includes("swe-adapter"));
  ok("post-oracle issue requires source attempt", postOraclePlan.records[0].actuationPolicy.requiresSourceAttempt === true && postOraclePlan.records[0].actuationPolicy.requiredTools.includes("propose_source_patch"));
  const throughputPlan = planSocietyImprovementWork({
    auditRows: [
      { kind: "swe-tool-backed-artifact-progress", benchmark: "swe", task: "instance_ansible", result: { ok: false, blocked: true, error: "proof-budget-before-submit" }, progress: { counts: { proof: 4, patchBuilder: 2 } } },
      { kind: "swe-tool-backed-artifact-progress", benchmark: "swe", task: "instance_ansible", result: { ok: false, blocked: true, error: "proof-budget-before-submit" }, progress: { counts: { proof: 4, patchBuilder: 2 } } },
      { kind: "candidate-admission-rejected", benchmark: "swe", task: "instance_ansible", reason: "dummy/comment-only SWE patch" },
      { kind: "candidate-admission-rejected", benchmark: "swe", task: "instance_ansible", reason: "dummy/comment-only SWE patch" },
      { kind: "swe-tool-backed-artifact-finalizer", benchmark: "swe", task: "instance_ansible", outcome: { reason: "no-clean-swe-patch" } },
      { kind: "swe-tool-backed-artifact-finalizer", benchmark: "swe", task: "instance_ansible", outcome: { reason: "queued-but-unverified" } },
    ],
  }, { now: "2026-01-01T00:00:00.000Z", owner: "test-organ", observer: { minAutonomyStallRejected: 2, minAutonomyStallToolProgress: 2 } });
  ok("autonomy throughput stall becomes feedback", throughputPlan.issues.some((i) => /Autonomy throughput stall/.test(i.issue)));
  ok("throughput stall targets SWE artifact organs", throughputPlan.records[0].classification.targetOrgans.includes("swe-tool-backed-artifact") && throughputPlan.records[0].classification.targetOrgans.includes("candidate-patch-nonvacuity"));
  ok("throughput stall requires source attempt", throughputPlan.records[0].actuationPolicy.requiresSourceAttempt === true && throughputPlan.records[0].actuationPolicy.requiredTools.includes("propose_source_patch"));
  ok("throughput stall feedback carries file hints", throughputPlan.records[0].actuationPolicy.fileHints.includes("rsi/components/swe-tool-backed-artifact.mjs") && throughputPlan.records[0].actuationPolicy.fileHints.includes("rsi/components/candidate-patch-nonvacuity.mjs"));
  ok("throughput stall is society genome owned", throughputPlan.records[0].executionOwner === "society-cell-genome" && throughputPlan.records[0].sourceLineageOwner === "society-repair-cell" && throughputPlan.records[0].matrixIssueBudgetClass === "society-improvement");
  const sourceStallPlan = planSocietyImprovementWork({
    auditRows: [{
      kind: "matrix-source-actuation-idle",
      benchmark: "matrix",
      task: "matrix-autoissue-x",
      goalId: "matrix-autoissue-x",
      sourceProposalRows: 0,
    }],
  }, { now: "2026-01-01T00:00:00.000Z", owner: "test-organ" });
  ok("matrix source-actuation stall becomes feedback", sourceStallPlan.issues.some((i) => /autonomous RSI is stalled/.test(i.issue)));
  ok("matrix source-actuation stall targets source-edit bridge", sourceStallPlan.records[0].classification.targetOrgans.includes("matrix-mission-policy") && sourceStallPlan.records[0].classification.targetOrgans.includes("source-diff-builder"));
  ok("matrix source-actuation stall requires source attempt", sourceStallPlan.records[0].actuationPolicy.requiresSourceAttempt === true && sourceStallPlan.records[0].actuationPolicy.requiredTools.includes("propose_source_patch"));
  ok("matrix source-actuation stall is governance owned", sourceStallPlan.records[0].executionOwner === "matrix-governance" && sourceStallPlan.records[0].sourceLineageOwner === "matrix-governance-repair-cell" && sourceStallPlan.records[0].matrixIssueBudgetClass === "matrix-governance");
  console.log("[society-improvement-organ-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSocietyImprovementOrganSelftest() ? 0 : 1;
}
