// matrix-autopilot - pure planner for the closed Matrix self-improvement loop.
//
// Runtime code supplies logs/ledgers and executes the returned actions. This
// component only decides which issues should become Matrix feedback goals and
// which source-lineage candidates are ready for the promotion gate.

import { fileURLToPath } from "node:url";
import { observeAutonomyTraceIssues } from "./autonomy-trace-observer.mjs";
import { hardDeniedSourceFiles } from "./source-path-firewall.mjs";
import { candidateRowFirewallPaths } from "./source-touched-paths.mjs";
import { planMatrixQuestionResponses } from "./matrix-question-autoresponder.mjs";
import { buildSocietyImprovementFeedbackRecord } from "./society-improvement-organ.mjs";
import { matrixFeedbackActuationPolicy } from "./matrix-feedback-loop.mjs";

export const MATRIX_AUTOPILOT_PROTOCOL = "omega-matrix-autopilot/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanId(value, fallback = "matrix-autopilot") {
  return cleanText(value || fallback, 180)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "-")
    .replace(/^-+|-+$/g, "") || fallback;
}

function stableFeedbackId(issue) {
  const raw = cleanText(issue && issue.id, 160);
  if (!raw) return "";
  return raw.startsWith("matrix-") ? raw : "matrix-" + raw;
}

function knownFeedbackIds(feedbackRows = [], goalsState = {}) {
  const ids = new Set();
  for (const row of Array.isArray(feedbackRows) ? feedbackRows : []) {
    const id = cleanText(row && row.id, 180);
    if (id) ids.add(id);
    for (const key of feedbackSemanticKeys(row)) ids.add(key);
  }
  for (const goal of Array.isArray(goalsState && goalsState.goals) ? goalsState.goals : []) {
    const id = cleanText(goal && goal.id, 180);
    const feedbackId = cleanText(goal && goal.feedbackId, 180);
    if (id) ids.add(id);
    if (feedbackId) ids.add(feedbackId);
    for (const key of feedbackSemanticKeys(goal)) ids.add(key);
  }
  return ids;
}

function feedbackSemanticKeys(row = {}) {
  const keys = [];
  const evidence = row && row.evidence && typeof row.evidence === "object" ? row.evidence : {};
  const detector = cleanText(evidence.detector || "", 120).toLowerCase();
  const benchmark = cleanText(evidence.benchmark || row.targetBenchmark || "", 80).toLowerCase();
  const task = cleanText(evidence.task || row.task || row.taskId || "", 180).replace(/\.json$/i, "");
  if (detector && benchmark && task) keys.push("semantic:" + detector + ":" + benchmark + ":" + task);
  if (detector === "matrix-source-rejection-idle" && evidence.goalId) keys.push("semantic:matrix-source-rejection-idle:" + cleanText(evidence.goalId, 180));
  const text = cleanText([row.issue, row.text, row.action].filter(Boolean).join(" "), 4000);
  const postOracle = text.match(/Post-oracle repair gap on\s+([a-z0-9_-]+):([^:\s]+)/i);
  if (postOracle) keys.push("semantic:post-oracle-repair-gap:" + postOracle[1].toLowerCase() + ":" + postOracle[2].replace(/\.json$/i, ""));
  const sourceStall = text.match(/Source-required Matrix goal\s+([a-z0-9_.:-]+)/i);
  if (sourceStall) keys.push("semantic:matrix-source-actuation-stall:" + sourceStall[1]);
  return [...new Set(keys)];
}

function buildFeedbackAction(issue, opts = {}) {
  const id = stableFeedbackId(issue);
  const classified = buildSocietyImprovementFeedbackRecord(issue, {
    now: opts.now,
    owner: opts.owner || "matrix-autopilot",
    idPrefix: "matrix",
  });
  return {
    kind: "record-feedback",
    id,
    feedback: {
      ...classified,
      id,
      by: cleanText(opts.owner || "matrix-autopilot", 120),
    },
  };
}

function hasSourceRequiredPolicy(row) {
  if (!row || typeof row !== "object") return false;
  if (row.requiresSourceAttempt === true) return true;
  if (row.classification && row.classification.needsSourcePatch === true) return true;
  if (row.classification && row.classification.needsNewOrgan === true) return true;
  if (row.actuationPolicy && row.actuationPolicy.requiresSourceAttempt === true) return true;
  return false;
}

function hasAllFileHints(row, requiredHints = []) {
  const required = (Array.isArray(requiredHints) ? requiredHints : []).map((x) => cleanText(x, 220)).filter(Boolean);
  if (!required.length) return true;
  const policy = row && row.actuationPolicy && typeof row.actuationPolicy === "object" ? row.actuationPolicy : {};
  const hints = new Set((Array.isArray(policy.fileHints) ? policy.fileHints : []).map((x) => cleanText(x, 220)).filter(Boolean));
  return required.every((hint) => hints.has(hint));
}

function feedbackNeedsPolicyRefresh(action, feedbackRows = [], goalsState = {}) {
  const feedback = action && action.feedback || {};
  const id = cleanText(action && action.id, 180);
  const requiresSourceAttempt = hasSourceRequiredPolicy(feedback);
  if (!id || !requiresSourceAttempt) return false;
  const matches = [];
  for (const row of Array.isArray(feedbackRows) ? feedbackRows : []) {
    if (cleanText(row && row.id, 180) === id) matches.push(row);
  }
  for (const goal of Array.isArray(goalsState && goalsState.goals) ? goalsState.goals : []) {
    if (cleanText(goal && goal.id, 180) === id || cleanText(goal && goal.feedbackId, 180) === id) matches.push(goal);
  }
  if (!matches.length) return false;
  if (!matches.some(hasSourceRequiredPolicy)) return true;
  const nextHints = matrixFeedbackActuationPolicy(feedback).fileHints || [];
  return !matches.some((row) => hasSourceRequiredPolicy(row) && hasAllFileHints(row, nextHints));
}

function feedbackBudgetClass(action = {}) {
  const feedback = action && action.feedback && typeof action.feedback === "object" ? action.feedback : {};
  const policy = feedback && feedback.actuationPolicy && typeof feedback.actuationPolicy === "object" ? feedback.actuationPolicy : {};
  const raw = cleanText(policy.matrixIssueBudgetClass || feedback.matrixIssueBudgetClass || "", 120).toLowerCase();
  if (raw === "matrix-governance") return "matrix-governance";
  if (policy.executionOwner === "matrix-governance" || feedback.executionOwner === "matrix-governance") return "matrix-governance";
  return "society-improvement";
}

function dynamicMatrixGovernanceFeedbackLimit(maxNewFeedback, opts = {}) {
  const max = Math.max(0, Number(maxNewFeedback) | 0);
  if (!max) return 0;
  const raw = opts.maxMatrixGovernanceFeedback ?? process.env.OMEGA_AUTOPILOT_MAX_MATRIX_GOVERNANCE_FEEDBACK;
  if (raw != null && String(raw).trim() !== "") return Math.min(max, Math.max(0, Number(raw) | 0));
  return Math.min(max, Math.max(1, Math.floor(max * 0.15)));
}

function sourceProposalStructurallyReady(row, opts = {}) {
  const decision = cleanText(row && row.decision, 80);
  const allowAmendments = opts.allowAmendments === true;
  const decisionOk = decision === "candidate-ready" || (allowAmendments && decision === "amendment-ready");
  const activeSourceCommit = cleanText(opts.activeSourceCommit, 80);
  const sourceBaseCommit = cleanText(row && row.sourceBaseCommit, 80);
  if (activeSourceCommit && sourceBaseCommit && activeSourceCommit !== sourceBaseCommit) return false;
  return !!(
    row &&
    row.proposalId &&
    decisionOk &&
    row.applyOk === true &&
    row.syntaxOk === true &&
    row.commitOk === true &&
    row.childCommit &&
    row.runnerScript
  );
}

function sourcePromotionTerminal(events = [], proposalId = "") {
  const id = cleanText(proposalId, 180);
  if (!id) return false;
  return (Array.isArray(events) ? events : []).some((event) => {
    if (!event || cleanText(event.proposalId, 180) !== id) return false;
    if (event.kind === "source-promotion-held") return true;
    // A fitness-canary that did NOT promote is a TERMINAL verdict for this candidate: re-canarying the same
    // commit would just re-run the same (heavy) held-out trial and reach the same result — pure churn (and on
    // a RAM-tight host, a repeated OOM risk). The candidate stays in lineage; a genuinely better attempt comes
    // as a NEW proposalId (its own canary). Only promote:false is terminal — a canary error is transient/retryable.
    if (event.kind === "fitness-canary" && event.promote === false) return true;
    if (event.kind !== "source-promotion") return false;
    if (event.activated === true) return true;
    if (event.gateOk === false) return true;
    return false;
  });
}

function latestSourceRows(rows = []) {
  const latest = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = cleanText(row && row.proposalId, 180);
    if (!id) continue;
    latest.set(id, row);
  }
  return [...latest.values()];
}

function lastPromotionMs(matrixEvents = []) {
  let last = 0;
  for (const e of Array.isArray(matrixEvents) ? matrixEvents : []) {
    if (!e || e.kind !== "source-promotion" || e.activated !== true) continue;
    const t = Date.parse(String(e.ts || ""));
    if (Number.isFinite(t) && t > last) last = t;
  }
  return last;
}

function selectReadySourcePromotions(sourceRows = [], matrixEvents = [], opts = {}) {
  const none = { ready: [], refusals: [] };
  const limit = Math.max(0, Number(opts.maxSourcePromotions ?? 1) | 0);
  if (!limit) return none;
  // BAKE WINDOW (anti-flapping): after an activated promotion + fleet restart,
  // hold further promotions for a dwell period so the loop can't churn-restart
  // the fleet (each promotion restarts all lanes, discarding in-flight work).
  const bakeMs = Math.max(0, Number(opts.promotionBakeMs ?? 0));
  if (bakeMs > 0) {
    const nowMs = Date.parse(String(opts.now || "")) || 0;
    const last = lastPromotionMs(matrixEvents);
    if (nowMs && last && nowMs - last < bakeMs) return none;
  }
  const ready = [];
  const refusals = [];
  for (const row of latestSourceRows(sourceRows)) {
    if (!sourceProposalStructurallyReady(row, opts)) continue;
    if (sourcePromotionTerminal(matrixEvents, row.proposalId)) continue;
    // FIREWALL at selection time (2026-07-03): proposals authored BEFORE a firewall
    // tightening carry stale candidate-ready decisions — re-check against the CURRENT
    // deny list so grandfathered oracle/selection self-edits never even reach a canary
    // (each wasted canary serializes the loop for hours).
    // C3b: the paths judged are the row's recorded paths plus git's view of its candidate commit
    // (opts.candidateCommitTouchedPaths, a git reader the runtime supplies; without it, the view recorded at
    // submission). A row with no git view of its commit is not selected: its paths are unknown.
    const paths = candidateRowFirewallPaths(row, { commitTouchedPaths: opts.candidateCommitTouchedPaths });
    if (!paths.ok) {
      refusals.push({ proposalId: cleanText(row.proposalId, 180), reason: cleanText(paths.reason, 600) });
      continue;
    }
    const deniedFiles = hardDeniedSourceFiles(paths.paths);
    if (deniedFiles.length) {
      refusals.push({ proposalId: cleanText(row.proposalId, 180), deniedFiles: deniedFiles.slice(0, 20), pathSource: paths.decidedOn });
      continue;
    }
    // The pure planner keeps its compatibility contract without a callback.
    // Every production controller supplies this protected, store-backed gate.
    if (opts.sourceProposalGovernanceRefusal !== undefined) {
      let governance;
      try { governance = opts.sourceProposalGovernanceRefusal(row, { stage: "selection" }); }
      catch { governance = { reason: "controller proposer provenance unavailable" }; }
      if (governance) {
        refusals.push({ proposalId: cleanText(row.proposalId, 180), reason: cleanText(governance.reason, 600) });
        continue;
      }
    }
    ready.push({
      kind: "promote-source",
      proposalId: cleanText(row.proposalId, 180),
      decision: cleanText(row.decision, 80),
      childCommit: cleanText(row.childCommit, 80),
      branch: cleanText(row.branch, 300),
      runnerScript: cleanText(row.runnerScript, 500),
      rationale: cleanText(row.rationale, 1000),
      pathSource: paths.decidedOn,
    });
  }
  // OLDEST-FIRST (2026-07-03): proposalIds are timestamp-prefixed, so newest-first meant the
  // most recent (least-baked) proposal always jumped the queue — live case: a harmful oracle
  // rewrite would have been attempted before a benign, earlier-vetted tweak. FIFO preserves
  // proposal age ordering; the gate still judges each on its own evidence.
  ready.sort((a, b) => cleanText(a.proposalId).localeCompare(cleanText(b.proposalId)));
  return { ready: ready.slice(0, limit), refusals: refusals.slice(0, 50) };
}

export function planMatrixAutopilotCycle({
  auditRows = [],
  traceRows = [],
  matrixEvents = [],
  llmRows = [],
  signals = [],
  goalsState = {},
  feedbackRows = [],
  sourceRows = [],
  escalationRows = [],
  ledgerRows = [],
  now = new Date().toISOString(),
  context = {},
} = {}, opts = {}) {
  const issues = observeAutonomyTraceIssues({
    auditRows,
    traceRows,
    matrixEvents,
    llmRows,
    ledgerRows,   // capability-plateau detector reads the honest benchmark ledger
    sourceRows,   // source-rejection-loop detector reads source-lineage gate results
    signals,
    context,
  }, opts.observer || {});
  const known = knownFeedbackIds(feedbackRows, goalsState);
  const maxNewFeedback = Math.max(0, Number(opts.maxNewFeedback ?? 8) | 0);
  const maxMatrixGovernanceFeedback = dynamicMatrixGovernanceFeedbackLimit(maxNewFeedback, opts);
  let matrixGovernanceFeedback = 0;
  let societyImprovementFeedback = 0;
  const feedbackActions = [];
  if (maxNewFeedback > 0) {
    for (const issue of issues) {
      const id = stableFeedbackId(issue);
      if (!id) continue;
      const action = buildFeedbackAction(issue, { ...opts, now });
      const semanticKnown = feedbackSemanticKeys(action.feedback).some((key) => known.has(key));
      if ((known.has(id) || semanticKnown) && !feedbackNeedsPolicyRefresh(action, feedbackRows, goalsState)) continue;
      const budgetClass = feedbackBudgetClass(action);
      if (budgetClass === "matrix-governance" && matrixGovernanceFeedback >= maxMatrixGovernanceFeedback) continue;
      feedbackActions.push(action);
      if (budgetClass === "matrix-governance") matrixGovernanceFeedback++;
      else societyImprovementFeedback++;
      known.add(id);
      for (const key of feedbackSemanticKeys(action.feedback)) known.add(key);
      if (feedbackActions.length >= maxNewFeedback) break;
    }
  }

  const { ready: sourcePromotionActions, refusals: sourceFirewallRefusals } = selectReadySourcePromotions(sourceRows, matrixEvents, {
    ...opts,
    activeSourceCommit: context && context.activeSourceCommit,
  });
  const questionResponseActions = planMatrixQuestionResponses({ escalationRows, now }, opts);
  return {
    protocol: MATRIX_AUTOPILOT_PROTOCOL,
    ts: now,
    issuesDetected: issues.length,
    newFeedback: feedbackActions.length,
    societyImprovementFeedback,
    matrixGovernanceFeedback,
    feedbackBudget: { maxNewFeedback, maxMatrixGovernanceFeedback },
    readySourcePromotions: sourcePromotionActions.length,
    sourceFirewallRefusals,
    questionResponses: questionResponseActions.length,
    actions: [...questionResponseActions, ...feedbackActions, ...sourcePromotionActions],
  };
}

export function runMatrixAutopilotSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass++;
    else {
      fail++;
      console.error("[matrix-autopilot-selftest] FAIL " + name);
    }
  };

  const issuePlan = planMatrixAutopilotCycle({
    auditRows: [{ kind: "member-wall-exit", benchmark: "arc", task: "a", reason: "wall" }],
    feedbackRows: [],
    goalsState: { goals: [] },
  }, { now: "2026-01-01T00:00:00.000Z" });
  ok("records runtime issue as feedback", issuePlan.actions.some((a) => a.kind === "record-feedback" && /matrix-autoissue-/.test(a.id)));
  const autoFeedback = issuePlan.actions.find((a) => a.kind === "record-feedback");
  ok("auto feedback is society-classified", autoFeedback && autoFeedback.feedback && autoFeedback.feedback.classification && autoFeedback.feedback.actuationPolicy);

  const dedupPlan = planMatrixAutopilotCycle({
    auditRows: [{ kind: "member-wall-exit", benchmark: "arc", task: "a", reason: "wall" }],
    feedbackRows: [{ id: issuePlan.actions.find((a) => a.kind === "record-feedback").id }],
    goalsState: { goals: [] },
  });
  ok("refreshes policy-eroded source feedback", dedupPlan.newFeedback === 1);

  const classifiedDedupPlan = planMatrixAutopilotCycle({
    auditRows: [{ kind: "member-wall-exit", benchmark: "arc", task: "a", reason: "wall" }],
    feedbackRows: [{ id: autoFeedback.id, actuationPolicy: { requiresSourceAttempt: true, fileHints: matrixFeedbackActuationPolicy(autoFeedback.feedback).fileHints } }],
    goalsState: { goals: [] },
  });
  ok("dedupes existing classified feedback", classifiedDedupPlan.newFeedback === 0);

  const staleHintPlan = planMatrixAutopilotCycle({
    auditRows: [{
      kind: "candidate-oracle-readiness",
      protocol: "omega-candidate-oracle-readiness/v0",
      benchmark: "tb2",
      task: "filter-js-from-html",
      action: "warn",
      status: "repair-from-timeout-artifacts",
      selected: { verified: 0, repairDerived: 1 },
      all: { verified: 0, timeoutDerived: 8 },
    }],
    feedbackRows: [{ id: "matrix-autoissue-754ff0442dea6f0b", actuationPolicy: { requiresSourceAttempt: true, fileHints: ["rsi/components/candidate-oracle-readiness.mjs"] } }],
    goalsState: { goals: [] },
  }, { now: "2026-01-01T00:00:00.000Z" });
  ok("refreshes source feedback when file hints are incomplete", staleHintPlan.newFeedback === 1 && staleHintPlan.actions.some((a) => a.id === "matrix-autoissue-754ff0442dea6f0b"));

  const readinessPlan = planMatrixAutopilotCycle({
    auditRows: [{
      kind: "candidate-oracle-readiness",
      protocol: "omega-candidate-oracle-readiness/v0",
      benchmark: "tb2",
      task: "filter-js-from-html",
      action: "warn",
      status: "repair-from-timeout-artifacts",
      selected: { verified: 0, repairDerived: 1 },
      all: { verified: 0, timeoutDerived: 8 },
    }],
    feedbackRows: [],
    goalsState: { goals: [] },
  }, { now: "2026-01-01T00:00:00.000Z" });
  const readinessFeedback = readinessPlan.actions.find((a) => a.kind === "record-feedback" && /candidate-readiness/.test(a.feedback && a.feedback.area || ""));
  ok("records candidate readiness warning as feedback", !!readinessFeedback);
  ok("candidate readiness feedback requires source attempt", readinessFeedback && readinessFeedback.feedback.actuationPolicy.requiresSourceAttempt === true && readinessFeedback.feedback.classification.targetOrgans.includes("candidate-oracle-readiness"));

  const sourceStallPlan = planMatrixAutopilotCycle({
    auditRows: [{
      kind: "matrix-source-actuation-idle",
      benchmark: "matrix",
      task: "matrix-autoissue-x",
      goalId: "matrix-autoissue-x",
      sourceProposalRows: 0,
    }],
    feedbackRows: [],
    goalsState: { goals: [] },
  }, { now: "2026-01-01T00:00:00.000Z" });
  const sourceStallFeedback = sourceStallPlan.actions.find((a) => a.kind === "record-feedback" && /matrix-source-actuation/.test(a.feedback && a.feedback.area || ""));
  ok("records source-required no-proposal stall as feedback", !!sourceStallFeedback);
  ok("source stall feedback requires source attempt", sourceStallFeedback && sourceStallFeedback.feedback.actuationPolicy.requiresSourceAttempt === true && sourceStallFeedback.feedback.classification.targetOrgans.includes("matrix-mission-policy"));
  ok("source stall feedback is matrix-governance budget", sourceStallFeedback && sourceStallFeedback.feedback.matrixIssueBudgetClass === "matrix-governance" && sourceStallFeedback.feedback.executionOwner === "matrix-governance");

  const zeroFeedbackPlan = planMatrixAutopilotCycle({
    auditRows: [{ kind: "matrix-source-actuation-idle", benchmark: "matrix", task: "matrix-autoissue-zero", goalId: "matrix-autoissue-zero", sourceProposalRows: 0 }],
    feedbackRows: [],
    goalsState: { goals: [] },
  }, { now: "2026-01-01T00:00:00.000Z", maxNewFeedback: 0, maxSourcePromotions: 0 });
  ok("maxNewFeedback zero records no feedback", zeroFeedbackPlan.newFeedback === 0 && !zeroFeedbackPlan.actions.some((a) => a.kind === "record-feedback"));

  const budgetPlan = planMatrixAutopilotCycle({
    auditRows: [
      { kind: "matrix-source-actuation-idle", benchmark: "matrix", task: "matrix-autoissue-a", goalId: "matrix-autoissue-a", sourceProposalRows: 0 },
      { kind: "matrix-source-actuation-idle", benchmark: "matrix", task: "matrix-autoissue-b", goalId: "matrix-autoissue-b", sourceProposalRows: 0 },
      {
        kind: "candidate-oracle-readiness",
        protocol: "omega-candidate-oracle-readiness/v0",
        benchmark: "tb2",
        task: "filter-js-from-html",
        action: "warn",
        status: "repair-from-timeout-artifacts",
        selected: { verified: 0, repairDerived: 1 },
        all: { verified: 0, timeoutDerived: 8 },
      },
    ],
    feedbackRows: [],
    goalsState: { goals: [] },
  }, { now: "2026-01-01T00:00:00.000Z", maxNewFeedback: 4, maxMatrixGovernanceFeedback: 1, maxSourcePromotions: 0 });
  ok("dynamic feedback budget caps matrix governance issues", budgetPlan.matrixGovernanceFeedback === 1 && budgetPlan.societyImprovementFeedback === 1 && budgetPlan.newFeedback === 2);

  const semanticDedupePlan = planMatrixAutopilotCycle({
    ledgerRows: [{
      benchmark: "tb2",
      task: "filter-js-from-html",
      oracle: "fail",
      solved: false,
      candidates: 9,
      membersWorked: 9,
      meshDelivered: 1,
      reason: "FAILED ../tests/test_outputs.py::test_filter_blocks_xss",
    }],
    feedbackRows: [{
      id: "matrix-autoissue-old",
      issue: "Post-oracle repair gap on tb2:filter-js-from-html: old signature id",
      evidence: { detector: "post-oracle-repair-gap", benchmark: "tb2", task: "filter-js-from-html" },
      actuationPolicy: { requiresSourceAttempt: true, fileHints: matrixFeedbackActuationPolicy({ classification: { needsSourcePatch: true, targetOrgans: ["candidate-artifact-repair", "tb2-adapter"], actions: ["source-patch-if-runtime-gap"] } }).fileHints },
    }],
    goalsState: { goals: [] },
  }, { now: "2026-01-01T00:00:00.000Z" });
  ok("semantic dedupe suppresses changed post-oracle issue ids", semanticDedupePlan.newFeedback === 0);

  const sourceRejectionFeedbackPlan = planMatrixAutopilotCycle({
    auditRows: [{ kind: "matrix-source-required-finalizer-no-actuation", benchmark: "matrix", task: "matrix-feedback-source", goalId: "matrix-feedback-source", finalizer: { sourceAttemptAfterFinalizer: true, sourceActuationReadyAfterFinalizer: false } }],
    sourceRows: [
      { protocol: "omega-rsi-source-proposal/v0", task: "matrix-feedback-source", proposalId: "src-r1", decision: "rejected", syntaxOk: false },
      { protocol: "omega-rsi-source-proposal/v0", task: "matrix-feedback-source", proposalId: "src-r2", decision: "rejected", syntaxOk: false },
      { protocol: "omega-rsi-source-proposal/v0", task: "matrix-feedback-source", proposalId: "src-r3", decision: "rejected", syntaxOk: false },
    ],
    feedbackRows: [],
    goalsState: { goals: [] },
  }, { now: "2026-01-01T00:00:00.000Z", maxSourcePromotions: 0 });
  ok("autopilot passes source rows into rejection-loop feedback", sourceRejectionFeedbackPlan.actions.some((a) => a.kind === "record-feedback" && a.feedback && a.feedback.area === "matrix-source-actuation-loop"));

  const sourceRow = {
    proposalId: "src-a",
    decision: "candidate-ready",
    applyOk: true,
    syntaxOk: true,
    commitOk: true,
    childCommit: "abc",
    runnerScript: "/tmp/omega-org.mjs",
    touchedFiles: ["rsi/components/population.mjs"],
    // git's view of the candidate commit as recorded at submission (C3b); selection needs a git view of the commit
    touchedPathEvidence: { candidate: { source: "candidate-commit", ok: true, commit: "abc", paths: ["rsi/components/population.mjs"] } },
  };
  const sourcePlan = planMatrixAutopilotCycle({ sourceRows: [sourceRow], matrixEvents: [] });
  ok("selects ready source proposal", sourcePlan.actions.some((a) => a.kind === "promote-source" && a.proposalId === "src-a"));

  const heldPlan = planMatrixAutopilotCycle({
    sourceRows: [sourceRow],
    matrixEvents: [{ kind: "source-promotion", proposalId: "src-a", gateOk: false }],
  });
  ok("does not retry terminal held promotion", heldPlan.readySourcePromotions === 0);

  // a fitness-canary that HELD the candidate is terminal — must not re-canary the same commit every cycle
  const canaryHeldPlan = planMatrixAutopilotCycle({
    sourceRows: [sourceRow],
    matrixEvents: [{ kind: "fitness-canary", proposalId: "src-a", verdict: "hold", promote: false }],
  });
  ok("does not re-canary a canary-held candidate (anti-thrash)", canaryHeldPlan.readySourcePromotions === 0);
  // but a canary ERROR is transient — the candidate stays eligible (retryable)
  const canaryErrPlan = planMatrixAutopilotCycle({
    sourceRows: [sourceRow],
    matrixEvents: [{ kind: "fitness-canary-error", proposalId: "src-a" }],
  });
  ok("a canary ERROR is retryable (candidate stays ready)", canaryErrPlan.readySourcePromotions === 1);

  const questionPlan = planMatrixAutopilotCycle({
    escalationRows: [{
      kind: "question",
      id: "q1",
      goalId: "g1",
      question: "Matrix maintenance member ended an inspection-only pass without propose_source_patch, matrix_verdict, or ask_matrix. Should Matrix promote a source patch that enforces a post-pass actuation verdict, or record a no-code-needed verdict?",
    }],
  });
  ok("answers internal no-actuation questions", questionPlan.actions.some((a) => a.kind === "answer-question" && a.id === "q1"));

  const defaultAmendPlan = planMatrixAutopilotCycle({
    sourceRows: [{ ...sourceRow, proposalId: "src-b", decision: "amendment-ready" }],
    matrixEvents: [],
  });
  ok("amendment-ready is not selected by default", defaultAmendPlan.readySourcePromotions === 0);
  const amendPlan = planMatrixAutopilotCycle({
    sourceRows: [{ ...sourceRow, proposalId: "src-b", decision: "amendment-ready" }],
    matrixEvents: [],
  }, { allowAmendments: true });
  ok("supports amendment-ready only when explicitly enabled", amendPlan.readySourcePromotions === 1);

  const stalePlan = planMatrixAutopilotCycle({
    sourceRows: [{ ...sourceRow, proposalId: "src-stale", sourceBaseCommit: "old" }],
    matrixEvents: [],
    context: { activeSourceCommit: "new" },
  });
  ok("skips proposals from stale source bases", stalePlan.readySourcePromotions === 0);

  console.log("[matrix-autopilot-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runMatrixAutopilotSelftest() ? 0 : 1;
}
