// matrix-feedback-loop - route feedback into Matrix self-improvement work.
//
// This component is intentionally pure. It does not patch source, solve
// benchmarks, or touch files; callers persist the returned goal/governance.

import { fileURLToPath } from "node:url";
import { hardDeniedSourceFiles } from "./source-path-firewall.mjs";

export const MATRIX_FEEDBACK_LOOP_PROTOCOL = "omega-matrix-feedback-loop/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

export function targetBenchmarkFromFeedback(rec = {}) {
  const raw = cleanText(rec.targetBenchmark || rec.benchmark || rec.area || "matrix", 80).toLowerCase();
  if (/arc/.test(raw)) return "arc";
  if (/tb2|terminal/.test(raw)) return "tb2";
  if (/swe/.test(raw)) return "swe";
  if (/gaia/.test(raw)) return "gaia";
  if (/finance/.test(raw)) return "finance";
  return raw || "matrix";
}

// MISSION-FIRST priority. Owner's standing rule: "first goal is to crack benchmarks." A goal that targets
// a real capability benchmark (moving actual pass@1 — arc/tb2/swe/gaia/finance) OUTRANKS society self-
// maintenance ('matrix' auto-issues). Without this, high-severity self-grooming (270k) permanently starves
// the capability goals, so the matrix never authors a benchmark-tooling patch and the benchmarks plateau —
// which is exactly what the live fleet showed. A capability boost (+25000) makes capability-high (295k) beat
// matrix-high (275k). A genuine matrix-CRITICAL (substrate broken, 295k) can still tie — a dead runner
// blocks capability work too — but routine self-maintenance can no longer crowd out the mission.
const CAPABILITY_BENCHES = new Set(["arc", "tb2", "swe", "gaia", "finance"]);
// MISSION benchmarks get a further edge so they aren't starved by a more-numerous benchmark's capability goals.
// Diagnosis: ARC generates far more plateau/autoissue goals than SWE; tied at the capability tier, ARC always
// sorted to the top and monopolized the matrix — SWE (a stated goal target) never got a source patch authored.
// Default = swe,tb2 (the current mission); override via OMEGA_MISSION_BENCHMARKS. Non-mission capability still
// outranks self-maintenance; mission just outranks non-mission capability.
function missionBenchmarks() {
  const raw = String(process.env.OMEGA_MISSION_BENCHMARKS || "swe,tb2").toLowerCase();
  return new Set(raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean));
}
export function matrixFeedbackPriority(rec = {}) {
  const severity = cleanText(rec.severity || "", 80).toLowerCase();
  const base = severity === "critical" ? 290000 : severity === "high" ? 270000 : 250000;
  const area = targetBenchmarkFromFeedback(rec);
  if (CAPABILITY_BENCHES.has(area)) return base + (missionBenchmarks().has(area) ? 30000 : 25000);
  return base + (area === "matrix" ? 5000 : 0);
}

// Organ -> the file a source patch for that organ edits. Only files a proposal may touch are listed: an organ whose
// file the source-path firewall hard-denies (acceptance-gate, autonomy-trace-observer, candidate-oracle-readiness,
// matrix-evolution, producer-smoke-proof, source-diff-builder, source-patch-preflight, swe-adapter, tb2-adapter, and
// the runner omega-org.mjs with its rsi/runtime/omega-org/ modules) maps to no hint, because a proposal touching it is
// refused at proposal, autopilot selection and the promote gate (C3, 2026-10-22). Such an organ can still be named
// in targetOrgans as the diagnosis; changing it is operator work. withoutDeniedHints() also drops denied paths from
// fileHints a stored policy already carries.
export const MATRIX_FEEDBACK_ORGAN_FILE_HINTS = Object.freeze({
  "artifact-finalizer": "rsi/components/artifact-finalizer.mjs",
  "brain-memory": "rsi/components/brain-memory.mjs",
  "candidate-artifact-repair": "rsi/components/candidate-artifact-repair.mjs",
  "candidate-patch-nonvacuity": "rsi/components/candidate-patch-nonvacuity.mjs",
  "candidate-submission-quality": "rsi/components/candidate-submission-quality.mjs",
  "cell-staffing-policy": "rsi/components/cell-staffing-policy.mjs",
  "context-pruning": "rsi/components/context-pruning.mjs",
  "delegate-discipline": "rsi/components/delegate-discipline.mjs",
  "matrix-feedback-loop": "rsi/components/matrix-feedback-loop.mjs",
  "matrix-mission-policy": "rsi/components/matrix-mission-policy.mjs",
  "organ-forge": "rsi/components/organ-forge.mjs",
  "producer-proof-obligation": "rsi/components/producer-proof-obligation.mjs",
  "repair-organ": "rsi/components/repair-organ.mjs",
  "safe-modify": "rsi/components/safe-modify.mjs",
  "society-improvement-organ": "rsi/components/society-improvement-organ.mjs",
  "source-edit-contract-context": "rsi/components/source-edit-contract-context.mjs",
  "source-rejection-repair-planner": "rsi/components/source-rejection-repair-planner.mjs",
  "swe-tool-backed-artifact": "rsi/components/swe-tool-backed-artifact.mjs",
  "swe-tool-backed-repair": "rsi/components/swe-tool-backed-repair.mjs",
  "task-cell-evidence-quality": "rsi/components/task-cell-evidence-quality.mjs",
  "task-cell-scheduler": "rsi/components/task-cell-scheduler.mjs",
  "task-profile": "rsi/components/task-profile.mjs",
  "tool-lifecycle": "rsi/components/tool-lifecycle.mjs",
});

/** File hints with every path the source-path firewall hard-denies removed (order kept, duplicates dropped). */
export function withoutDeniedHints(files = []) {
  const list = [...new Set((Array.isArray(files) ? files : []).map((x) => cleanText(x, 220)).filter(Boolean))];
  const denied = new Set(hardDeniedSourceFiles(list));
  return list.filter((file) => !denied.has(file));
}

function matrixFeedbackFileHints(targetOrgans = [], actions = []) {
  const hints = [];
  const add = (file) => { if (file && !hints.includes(file)) hints.push(file); };
  for (const organ of targetOrgans) add(MATRIX_FEEDBACK_ORGAN_FILE_HINTS[cleanText(organ, 120)]);
  const actionText = actions.map((x) => cleanText(x, 160)).join(" ").toLowerCase();
  if (/source-patch-if-loop-gap|create-feedback-goal/.test(actionText)) {
    add("rsi/components/matrix-mission-policy.mjs");
    add("rsi/components/matrix-feedback-loop.mjs");
    add("rsi/components/society-improvement-organ.mjs");
  }
  // A runtime gap (source-patch-if-runtime-gap, runtime-policy-update) used to add the runner rsi/runtime/omega-org.mjs,
  // which the firewall has hard-denied since 2026-07-03; it now adds no runner file, and the target organs carry it.
  return withoutDeniedHints(hints);
}

function policyClean(value, fallback, max = 120) {
  return cleanText(value || fallback, max);
}

function defaultFeedbackBudgetClass(rec = {}, executionOwner = "") {
  if (executionOwner === "matrix-governance") return "matrix-governance";
  const primary = cleanText([rec.area, rec.issue].filter(Boolean).join(" "), 4000).toLowerCase();
  const text = cleanText([primary, rec.action].filter(Boolean).join(" "), 4000).toLowerCase();
  if (/matrix-source|source-lineage|source-rejection|source-actuation|matrix-mission|matrix mission|no-actuation|inspection-only|promotion|promote|canary|fallback|restart|fleet-stability|governance|autopilot|source proposal/.test(text) &&
    !/candidate-readiness|post-oracle|autonomy-throughput|terminal-submit-loop|dummy-candidate|task-cell|producer-proof|artifact-handoff|(^|[^a-z0-9])(arc|tb2|swe|gaia|finance)([^a-z0-9]|$)/.test(primary)) {
    return "matrix-governance";
  }
  return "society-improvement";
}

export function matrixFeedbackActuationPolicy(rec = {}) {
  const policy = rec && rec.actuationPolicy && typeof rec.actuationPolicy === "object" ? rec.actuationPolicy : {};
  const classification = rec && rec.classification && typeof rec.classification === "object" ? rec.classification : {};
  const actions = Array.isArray(policy.allowedActions)
    ? policy.allowedActions
    : (Array.isArray(classification.actions) ? classification.actions : []);
  const targetOrgans = Array.isArray(policy.targetOrgans)
    ? policy.targetOrgans
    : (Array.isArray(classification.targetOrgans) ? classification.targetOrgans : []);
  const requiresSourceAttempt = policy.requiresSourceAttempt === true ||
    classification.needsSourcePatch === true ||
    classification.needsNewOrgan === true ||
    actions.some((action) => /source-patch|forge-new-tool|forge-new-organ|synthesize/.test(cleanText(action, 200).toLowerCase()));
  const cleanOrgans = targetOrgans.map((x) => cleanText(x, 120)).filter(Boolean);
  const cleanActions = actions.map((x) => cleanText(x, 160)).filter(Boolean);
  const fileHints = Array.isArray(policy.fileHints) && policy.fileHints.length
    ? withoutDeniedHints(policy.fileHints)
    : matrixFeedbackFileHints(cleanOrgans, cleanActions);
  let executionOwner = policyClean(policy.executionOwner || rec.executionOwner, "society-cell-genome", 120);
  const governanceOwner = policyClean(policy.governanceOwner || rec.governanceOwner, "matrix", 120);
  const matrixIssueBudgetClass = policyClean(policy.matrixIssueBudgetClass || rec.matrixIssueBudgetClass, defaultFeedbackBudgetClass(rec, executionOwner), 120);
  if (!(policy.executionOwner || rec.executionOwner) && matrixIssueBudgetClass === "matrix-governance") executionOwner = "matrix-governance";
  const sourceLineageOwner = policyClean(
    policy.sourceLineageOwner || rec.sourceLineageOwner,
    matrixIssueBudgetClass === "matrix-governance" ? "matrix-governance-repair-cell" : "society-repair-cell",
    120
  );
  const lineageScope = policyClean(
    policy.lineageScope || rec.lineageScope,
    matrixIssueBudgetClass === "matrix-governance" ? "matrix-governance" : "society-genome",
    120
  );
  return {
    owner: cleanText(policy.owner || rec.by || "matrix-feedback", 120),
    executionOwner,
    governanceOwner,
    improvementOwner: policyClean(policy.improvementOwner || rec.improvementOwner, matrixIssueBudgetClass === "matrix-governance" ? "matrix-governance" : "society-organs", 120),
    sourceLineageOwner,
    lineageScope,
    matrixIssueBudgetClass,
    matrixIssue: policy.matrixIssue === true || rec.matrixIssue === true || matrixIssueBudgetClass === "matrix-governance",
    targetOrgans: cleanOrgans,
    allowedActions: cleanActions,
    fileHints,
    requiresSourceAttempt,
    requiredTools: requiresSourceAttempt ? ["propose_source_patch"] : [],
    allowedTerminalTools: requiresSourceAttempt
      ? ["ask_matrix"]
      : ["matrix_close_feedback", "matrix_verdict", "ask_matrix"],
    closeRule: cleanText(policy.closeRule, 500) || (requiresSourceAttempt
      ? "Do not close as no-code/resolved until a source-patch proposal has been attempted for this goal, or ask_matrix records the exact external blocker."
      : "Close with matrix_close_feedback or matrix_verdict when evidence shows no reusable source/runtime change is needed."),
  };
}

export function renderMatrixFeedbackGoalText(rec = {}, opts = {}) {
  const issue = cleanText(rec.issue, 3000);
  const action = cleanText(rec.action, 3000) || "Diagnose the issue and propose a reusable source patch only if a runtime, architecture, routing, memory, lineage, or tool wiring gap is present.";
  const target = targetBenchmarkFromFeedback(rec);
  const actuationPolicy = matrixFeedbackActuationPolicy(rec);
  const evidence = opts.evidenceFiles || {};
  const evidenceText = Object.entries(evidence)
    .filter(([, v]) => v)
    .map(([k, v]) => k + "=" + v)
    .join("; ");
  const governanceLine = "Execution owner: " + actuationPolicy.executionOwner + "; source lineage owner: " + actuationPolicy.sourceLineageOwner + "; lineage scope: " + actuationPolicy.lineageScope + "; Matrix role: governance/kernel only (persist, gate, canary, promote/demote, rollback/restart).";
  return [
    actuationPolicy.matrixIssueBudgetClass === "matrix-governance"
      ? "Close Matrix governance feedback for target area " + target + "."
      : "Close society/cell/genome improvement feedback under Matrix governance for target area " + target + ".",
    governanceLine,
    "Issue: " + issue,
    "Required action: " + action,
    "Inspect the relevant logs, traces, goals, source-lineage ledger, memory, tools, and current RSI source before changing anything.",
    "If this is a reusable system gap, call propose_source_patch with a unified diff, rationale, touched files, verification plan, rollback plan, and expected metric delta.",
    actuationPolicy.requiresSourceAttempt ? "Actuation policy: this goal requires a propose_source_patch attempt before matrix_close_feedback or matrix_verdict may close it. If source actuation is externally blocked, call ask_matrix with the exact blocker." : "",
    "Route source improvement through child git/source lineage. Do not hand-solve ARC/TB2/benchmark tasks, do not weaken oracles, and do not output benchmark answers.",
    evidenceText ? "Evidence files: " + evidenceText : "",
  ].filter(Boolean).join(" ");
}

export function buildMatrixFeedbackGoal(rec = {}, opts = {}) {
  const now = opts.now || new Date().toISOString();
  const targetBenchmark = targetBenchmarkFromFeedback(rec);
  const actuationPolicy = matrixFeedbackActuationPolicy(rec);
  return {
    protocol: MATRIX_FEEDBACK_LOOP_PROTOCOL,
    id: cleanText(rec.id || "matrix-feedback-" + now.replace(/[^0-9]/g, "").slice(0, 14), 120),
    kind: "feedback",
    benchmark: "matrix",
    targetBenchmark,
    status: "active",
    priority: Number.isFinite(Number(rec.priority)) ? Number(rec.priority) : matrixFeedbackPriority(rec),
    severity: cleanText(rec.severity || "normal", 60),
    text: renderMatrixFeedbackGoalText(rec, opts),
    issue: cleanText(rec.issue, 3000),
    action: cleanText(rec.action, 3000),
    createdAt: now,
    updatedAt: now,
    owner: cleanText(opts.owner || rec.owner || "matrix-feedback", 120),
    executionOwner: actuationPolicy.executionOwner,
    governanceOwner: actuationPolicy.governanceOwner,
    improvementOwner: actuationPolicy.improvementOwner,
    sourceLineageOwner: actuationPolicy.sourceLineageOwner,
    lineageScope: actuationPolicy.lineageScope,
    matrixIssueBudgetClass: actuationPolicy.matrixIssueBudgetClass,
    matrixIssue: actuationPolicy.matrixIssue,
    feedbackId: cleanText(rec.id || "", 160),
    selectedBenchmarks: targetBenchmark === "matrix" ? [] : [targetBenchmark],
    targetOrgans: actuationPolicy.targetOrgans,
    allowedActions: actuationPolicy.allowedActions,
    actuationPolicy,
    requiresSourceAttempt: actuationPolicy.requiresSourceAttempt,
  };
}

export function renderMatrixFeedbackGovernance(rec = {}, opts = {}) {
  const now = opts.now || new Date().toISOString();
  const target = targetBenchmarkFromFeedback(rec);
  const actuationPolicy = matrixFeedbackActuationPolicy(rec);
  return [
    "## [MATRIX FEEDBACK " + now + "]",
    "Target area: " + target + " routed to benchmark=matrix for architecture/source work.",
    "Execution owner: " + actuationPolicy.executionOwner + "; source lineage owner: " + actuationPolicy.sourceLineageOwner + "; Matrix role: governance/kernel.",
    "Issue: " + cleanText(rec.issue, 2000),
    "Action: " + cleanText(rec.action, 2000),
    "Use child source lineage for reusable fixes. Do not solve benchmark instances directly from this feedback.",
  ].join("\n");
}

export function runMatrixFeedbackLoopSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[matrix-feedback-loop] FAIL " + name); } };
  const rec = { id: "fb1", severity: "critical", area: "arc", issue: "ARC feedback is being treated as benchmark work.", action: "Fix routing." };
  const goal = buildMatrixFeedbackGoal(rec, { now: "2026-01-01T00:00:00.000Z", owner: "test" });
  ok("routes feedback through matrix", goal.benchmark === "matrix");
  ok("preserves target benchmark", goal.targetBenchmark === "arc");
  ok("high priority for critical", goal.priority >= 290000);
  ok("requires source patch path", /propose_source_patch/.test(goal.text) && /child git\/source lineage/.test(goal.text));
  ok("rejects benchmark answers", /Do not hand-solve/.test(goal.text) && /do not output benchmark answers/.test(goal.text));
  const rec2 = { id: "fb2", area: "matrix", issue: "loop gap", classification: { needsSourcePatch: true, actions: ["source-patch-if-loop-gap"], targetOrgans: ["society-improvement-organ"] } };
  const goal2 = buildMatrixFeedbackGoal(rec2, { now: "2026-01-01T00:00:00.000Z" });
  ok("source-required policy is preserved", goal2.requiresSourceAttempt === true && goal2.actuationPolicy.allowedTerminalTools.includes("ask_matrix") && /requires a propose_source_patch attempt/.test(goal2.text));
  ok("source-required policy carries file hints", goal2.actuationPolicy.fileHints.includes("rsi/components/society-improvement-organ.mjs") && goal2.actuationPolicy.fileHints.includes("rsi/components/matrix-feedback-loop.mjs"));
  ok("source-required policy never hints the hard-denied runner", !goal2.actuationPolicy.fileHints.includes("rsi/runtime/omega-org.mjs") && hardDeniedSourceFiles(goal2.actuationPolicy.fileHints).length === 0);
  ok("source-required policy defaults to society ownership", goal2.executionOwner === "society-cell-genome" && /Matrix role: governance\/kernel only/.test(goal2.text));
  const rec3 = {
    id: "fb3",
    area: "candidate-readiness-tb2",
    issue: "pre-oracle candidate lacks producer-side execution proof",
    classification: {
      needsSourcePatch: true,
      actions: ["source-patch-if-runtime-gap"],
      targetOrgans: ["candidate-oracle-readiness", "candidate-submission-quality", "task-cell-evidence-quality", "task-profile", "acceptance-gate", "tb2-adapter"],
    },
  };
  const goal3 = buildMatrixFeedbackGoal(rec3, { now: "2026-01-01T00:00:00.000Z" });
  ok("candidate readiness file hints stay componentized", goal3.actuationPolicy.fileHints.includes("rsi/components/candidate-submission-quality.mjs") && goal3.actuationPolicy.fileHints.includes("rsi/components/task-profile.mjs"));
  ok("candidate readiness hints drop the operator-only gate, readiness and adapter files", hardDeniedSourceFiles(goal3.actuationPolicy.fileHints).length === 0 && !goal3.actuationPolicy.fileHints.includes("rsi/components/acceptance-gate.mjs") && !goal3.actuationPolicy.fileHints.includes("rsi/runtime/tb2-adapter.mjs") && goal3.actuationPolicy.targetOrgans.includes("acceptance-gate"));
  const rec4 = {
    id: "fb4",
    area: "post-oracle-repair-tb2",
    issue: "real execution oracle rejected a gradeable candidate",
    classification: {
      needsSourcePatch: true,
      actions: ["create-feedback-goal", "source-patch-if-runtime-gap"],
      targetOrgans: ["autonomy-trace-observer", "society-improvement-organ", "matrix-feedback-loop", "candidate-artifact-repair", "producer-proof-obligation", "producer-smoke-proof", "tb2-adapter"],
    },
  };
  const goal4 = buildMatrixFeedbackGoal(rec4, { now: "2026-01-01T00:00:00.000Z" });
  ok("post-oracle repair file hints stay componentized", goal4.actuationPolicy.fileHints.includes("rsi/components/society-improvement-organ.mjs") && goal4.actuationPolicy.fileHints.includes("rsi/components/candidate-artifact-repair.mjs") && goal4.actuationPolicy.fileHints.includes("rsi/components/producer-proof-obligation.mjs"));
  ok("post-oracle repair hints drop the operator-only sensor, proof and adapter files", hardDeniedSourceFiles(goal4.actuationPolicy.fileHints).length === 0 && !goal4.actuationPolicy.fileHints.includes("rsi/components/producer-smoke-proof.mjs"));
  const rec5 = {
    id: "fb5",
    area: "matrix-source-actuation",
    issue: "source-required goal has no source-lineage proposal",
    classification: {
      needsSourcePatch: true,
      actions: ["source-patch-if-loop-gap"],
      targetOrgans: ["matrix-mission-policy", "source-diff-builder", "source-patch-preflight", "source-edit-contract-context", "source-rejection-repair-planner"],
    },
  };
  const goal5 = buildMatrixFeedbackGoal(rec5, { now: "2026-01-01T00:00:00.000Z" });
  ok("source-actuation stall file hints point at the editable source bridge", goal5.actuationPolicy.fileHints.includes("rsi/components/matrix-mission-policy.mjs") && goal5.actuationPolicy.fileHints.includes("rsi/components/source-edit-contract-context.mjs") && goal5.actuationPolicy.fileHints.includes("rsi/components/source-rejection-repair-planner.mjs") && hardDeniedSourceFiles(goal5.actuationPolicy.fileHints).length === 0);
  ok("source-actuation stall is matrix governance budget", goal5.matrixIssueBudgetClass === "matrix-governance" && goal5.executionOwner === "matrix-governance");
  const rec6 = {
    id: "fb6",
    area: "autonomy-throughput-swe",
    issue: "Autonomy throughput stall on swe terminal-submit-loop",
    classification: {
      needsSourcePatch: true,
      actions: ["create-feedback-goal", "source-patch-if-runtime-gap"],
      targetOrgans: ["swe-tool-backed-artifact", "swe-tool-backed-repair", "candidate-patch-nonvacuity", "candidate-submission-quality", "task-cell-scheduler", "swe-adapter"],
    },
  };
  const goal6 = buildMatrixFeedbackGoal(rec6, { now: "2026-01-01T00:00:00.000Z" });
  ok("throughput stall file hints point at SWE artifact conversion components", goal6.actuationPolicy.fileHints.includes("rsi/components/swe-tool-backed-artifact.mjs") && goal6.actuationPolicy.fileHints.includes("rsi/components/swe-tool-backed-repair.mjs") && goal6.actuationPolicy.fileHints.includes("rsi/components/candidate-patch-nonvacuity.mjs") && !goal6.actuationPolicy.fileHints.includes("rsi/runtime/swe-adapter.mjs"));
  const legacy = matrixFeedbackActuationPolicy({ actuationPolicy: { requiresSourceAttempt: true, fileHints: ["rsi/runtime/omega-org.mjs", "rsi/runtime/omega-org/benchmark-graders.mjs", "rsi/components/brain-memory.mjs"] } });
  ok("a stored policy's denied hints are dropped on read", JSON.stringify(legacy.fileHints) === JSON.stringify(["rsi/components/brain-memory.mjs"]));
  ok("the organ hint table names no hard-denied file", hardDeniedSourceFiles(Object.values(MATRIX_FEEDBACK_ORGAN_FILE_HINTS)).length === 0);
  ok("throughput stall remains society owned", goal6.matrixIssueBudgetClass === "society-improvement" && goal6.executionOwner === "society-cell-genome" && /society\/cell\/genome improvement/.test(goal6.text));
  console.log("[matrix-feedback-loop-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runMatrixFeedbackLoopSelftest() ? 0 : 1;
}
