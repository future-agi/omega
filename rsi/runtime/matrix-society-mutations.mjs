// matrix-society-mutations - Matrix command adapter for society-genome mutation work.
//
// Runtime orchestration lives here so omega-matrix can stay a thin controller.
// Pure scoring/planning remains in rsi/components/*.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderSocietyMutationGoal, selectSocietyMutations, summarizeSocietyMutationQueue } from "../components/society-mutation-queue.mjs";
import { buildSocietyMutationActuationPlan, promotionEvidenceFromSocietyMutationRows, renderSocietyMutationActuationPrompt, scoreSocietyMutationEvaluation } from "../components/society-mutation-actuator.mjs";
import { SOCIETY_MUTATION_EVALUATOR_PROTOCOL, runPairedSocietyMutationEvaluation } from "../components/society-mutation-evaluator.mjs";

function readJsonl(file) {
  const rows = [];
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch {}
    }
  } catch {}
  return rows;
}

function sourceProposalRunnerOk(row) {
  return !!(row && row.runnerScript && existsSync(row.runnerScript));
}

function sourceProposalReady(row) {
  return !!(row && row.decision === "candidate-ready" && row.applyOk === true && row.syntaxOk === true && row.commitOk === true && row.childCommit && sourceProposalRunnerOk(row));
}

function sourceProposalMentionsMutation(row, mutationId) {
  if (!row || !mutationId) return false;
  return [
    row.rationale,
    row.task,
    row.verificationPlan,
    row.rollbackPlan,
    row.expectedMetricDelta,
  ].some((value) => String(value || "").includes(mutationId));
}

function sourceProposalTouchesHint(row, record) {
  const files = new Set((row && row.touchedFiles || []).map((x) => String(x || "").trim()).filter(Boolean));
  const hints = new Set((record && record.actuation && record.actuation.filesHint || []).map((x) => String(x || "").trim()).filter(Boolean));
  if (!hints.size) return true;
  for (const f of files) if (hints.has(f)) return true;
  return false;
}

export function createSocietyMutationRuntime({
  paths,
  optionValue,
  numericOption,
  flag,
  trailingText,
  loadJson,
  writeJsonAtomic,
  appendJsonl,
  appendGovernance,
  updateMatrixState,
  nowIso,
  env = process.env,
  log = console.log,
  error = console.error,
  setExitCode = (code) => { process.exitCode = code; },
} = {}) {
  const queueFile = paths && paths.queueFile;
  const actuationFile = paths && paths.actuationFile;
  const sourceLineageLedger = paths && paths.sourceLineageLedger;
  const goalsFile = paths && paths.goalsFile;
  const matrixEventsFile = paths && paths.matrixEventsFile;
  const ctxDir = paths && paths.ctxDir;
  const mutationParentRunner = paths && paths.mutationParentRunner;
  const defaultArcDir = paths && paths.defaultArcDir;

  function societyMutationRows() {
    return readJsonl(queueFile).filter((r) => r && r.protocol === "omega-society-mutation/v0");
  }

  function sourceProposalRow(proposalId) {
    const id = String(proposalId || "").trim();
    if (!id) return null;
    return readJsonl(sourceLineageLedger).reverse().find((r) => r && r.proposalId === id) || null;
  }

  function promotionEvidenceForSource({ sourceProposalId = "", mutationId = "" } = {}) {
    return promotionEvidenceFromSocietyMutationRows(societyMutationRows(), { sourceProposalId, mutationId });
  }

  function cmdMutations() {
    const rows = societyMutationRows();
    const summary = summarizeSocietyMutationQueue(rows);
    const id = optionValue("--id");
    const status = flag("--all") ? "" : (optionValue("--status") || "queued");
    const limit = Math.max(1, Number(optionValue("--limit") || 20) | 0);
    const selected = selectSocietyMutations(rows, { id, status, limit });
    if (flag("--json")) {
      log(JSON.stringify({ queue: queueFile, summary, selected }, null, 2));
      return;
    }
    log("society mutation queue=" + queueFile);
    log("total=" + summary.total + " events=" + summary.totalEvents + " queued=" + summary.queued + " enacted=" + summary.enacted + " promotable=" + summary.promotable + " rejected=" + summary.rejected + " byStatus=" + JSON.stringify(summary.byStatus) + " byOperator=" + JSON.stringify(summary.byOperator));
    if (!selected.length) {
      log(id ? "no mutation found for id=" + id : "no mutations for status=" + (status || "any"));
      return;
    }
    for (const row of selected) {
      const p = row.proposal || {};
      log(row.id + " status=" + (row.status || "?") + " op=" + (p.operator || "?") + " target=" + (p.target || "?") + " task=" + (row.taskKey || "?") + " outcome=" + (row.outcome || "?"));
      log("  " + String(p.reason || "").replace(/\s+/g, " ").slice(0, 360));
    }
  }

  function cmdEnactMutation() {
    const id = optionValue("--id") || trailingText(3);
    if (!id) {
      error("usage: node omega-matrix.mjs enact-mutation --id socmut-...");
      setExitCode(2);
      return;
    }
    const rows = societyMutationRows();
    const record = selectSocietyMutations(rows, { id, status: "", limit: 1 })[0];
    if (!record) {
      error("no queued society mutation found for id=" + id);
      setExitCode(1);
      return;
    }
    if (record.status && record.status !== "queued" && !flag("--force")) {
      error("mutation " + id + " status is " + record.status + "; pass --force to enqueue another actuation goal");
      setExitCode(2);
      return;
    }
    const now = nowIso();
    const actuationPlan = buildSocietyMutationActuationPlan({
      record,
      evalTasks: (optionValue("--eval-tasks") || "").split(",").map((x) => x.trim()).filter(Boolean),
      sourceProposalId: optionValue("--source-proposal-id"),
      minDelta: Number(optionValue("--min-delta") || 0.0025),
    });
    const text = renderSocietyMutationGoal(record) + " " + renderSocietyMutationActuationPrompt(record, actuationPlan);
    const state = loadJson(goalsFile, { goals: [] });
    const goal = {
      id: "matrix-society-mutation-" + id,
      kind: "society-mutation",
      benchmark: record.benchmark || "matrix",
      status: "active",
      priority: Number(optionValue("--priority") || 245000),
      text,
      mutation: record,
      actuationPlan,
      selectedBenchmarks: record.benchmark ? [record.benchmark] : [],
      createdAt: now,
      updatedAt: now,
      owner: "matrix-society-genome",
    };
    const existing = Array.isArray(state.goals) ? state.goals.filter((g) => g && g.id !== goal.id) : [];
    writeJsonAtomic(goalsFile, { goals: [goal, ...existing] });
    const statusRow = { ...record, ts: now, status: "enacted", enactedAt: now, goalId: goal.id, actuationPlan };
    appendJsonl(queueFile, statusRow);
    appendJsonl(actuationFile, { ts: now, kind: "society-mutation-actuation-plan", mutationId: id, goalId: goal.id, actuationPlan });
    appendGovernance([
      "## [SOCIETY GENOME MUTATION " + now + "]",
      "Queued mutation enacted as Matrix goal: " + id,
      "Goal id: " + goal.id,
      "Operator: " + String(record.proposal && record.proposal.operator || "?") + " | Target: " + String(record.proposal && record.proposal.target || "?"),
      "Required action: inspect existing modules first, author reusable source/component changes through propose_source_patch, then run the paired parent-vs-child actuation plan before promotion.",
    ].join("\n"));
    appendJsonl(matrixEventsFile, { ts: now, kind: "society-mutation-enacted", mutationId: id, goalId: goal.id, operator: record.proposal && record.proposal.operator, target: record.proposal && record.proposal.target });
    updateMatrixState({ lastSocietyMutationAt: now, lastSocietyMutationId: id, lastGoalId: goal.id, mode: "matrix-v2" });
    log(JSON.stringify({ ok: true, mutationId: id, goal }, null, 2));
  }

  function cmdEvaluateMutation() {
    const id = optionValue("--id") || trailingText(3);
    if (!id) {
      error("usage: node omega-matrix.mjs evaluate-mutation --id socmut-... --source-proposal-id src-... [--run-paired | --parent-score 0.1 --child-score 0.2 --syntax-ok --smoke-ok --no-regression]");
      setExitCode(2);
      return;
    }
    const rows = societyMutationRows();
    const record = selectSocietyMutations(rows, { id, status: "", limit: 1 })[0];
    if (!record) {
      error("no society mutation found for id=" + id);
      setExitCode(1);
      return;
    }
    const plan = record.actuationPlan || buildSocietyMutationActuationPlan({
      record,
      evalTasks: (optionValue("--eval-tasks") || "").split(",").map((x) => x.trim()).filter(Boolean),
      sourceProposalId: optionValue("--source-proposal-id"),
      minDelta: Number(optionValue("--min-delta") || 0.0025),
    });
    const requestedSourceProposalId = optionValue("--source-proposal-id") || (plan && plan.sourceProposalId) || "";
    const sourceProposal = sourceProposalRow(requestedSourceProposalId);
    const sourceMentionsMutation = sourceProposalMentionsMutation(sourceProposal, id);
    const sourceTouchesHint = sourceProposalTouchesHint(sourceProposal, record);
    const sourceReady = sourceProposalReady(sourceProposal) && sourceMentionsMutation && sourceTouchesHint;
    const runPaired = flag("--run-paired") || (!optionValue("--parent-score") && !optionValue("--child-score"));
    let paired = null;
    let pairedError = "";
    if (runPaired && sourceReady) {
      try {
        paired = runPairedSocietyMutationEvaluation({
          plan,
          parentRunnerScript: mutationParentRunner,
          childRunnerScript: sourceProposal.runnerScript,
          sourceProposal,
          evalRoot: optionValue("--eval-root") || resolve(ctxDir, "society-mutation-evals", id + "-" + Date.now()),
          env,
          timeoutMs: Number(optionValue("--timeout-ms") || 180000),
          arcDir: env.OMEGA_ARC_DIR || defaultArcDir,
        });
      } catch (e) {
        pairedError = String(e && e.message || e).slice(0, 1000);
        paired = {
          protocol: SOCIETY_MUTATION_EVALUATOR_PROTOCOL,
          ts: nowIso(),
          mutationId: id,
          actuationPlanId: plan && plan.id || null,
          sourceProposalId: requestedSourceProposalId,
          childCommit: sourceProposal && sourceProposal.childCommit || null,
          error: pairedError,
          parentScore: null,
          childScore: null,
          syntaxOk: sourceProposal && sourceProposal.syntaxOk === true,
          coverageOk: false,
          parentCoverageOk: false,
          childCoverageOk: false,
          smokeOk: false,
          parentOk: false,
          noRegression: false,
        };
      }
    }
    const evaluation = scoreSocietyMutationEvaluation({
      plan,
      parentScore: paired ? paired.parentScore : numericOption("--parent-score"),
      childScore: paired ? paired.childScore : numericOption("--child-score"),
      syntaxOk: paired ? paired.syntaxOk : flag("--syntax-ok"),
      smokeOk: paired ? paired.smokeOk : flag("--smoke-ok"),
      noRegression: paired ? paired.noRegression : flag("--no-regression"),
      sourceProposalId: sourceReady ? requestedSourceProposalId : "",
      notes: optionValue("--notes") || (pairedError ? "paired evaluation failed: " + pairedError : (requestedSourceProposalId && !sourceReady ? "source proposal is missing, not candidate-ready, runner is missing, does not touch expected files, or does not reference mutation " + id + ": " + requestedSourceProposalId : "")),
    });
    const sourceProposalEvidence = requestedSourceProposalId ? {
      proposalId: requestedSourceProposalId,
      exists: !!sourceProposal,
      candidateReady: sourceReady,
      sourceProposalReady: sourceProposalReady(sourceProposal),
      runnerOk: sourceProposalRunnerOk(sourceProposal),
      runnerScript: sourceProposal && sourceProposal.runnerScript || null,
      mentionsMutation: sourceMentionsMutation,
      touchesExpectedFiles: sourceTouchesHint,
      touchedFiles: sourceProposal && sourceProposal.touchedFiles || [],
      filesHint: record && record.actuation && record.actuation.filesHint || [],
      decision: sourceProposal && sourceProposal.decision || null,
      childCommit: sourceProposal && sourceProposal.childCommit || null,
      ledger: sourceLineageLedger,
    } : { proposalId: "", exists: false, candidateReady: false, decision: null, childCommit: null, ledger: sourceLineageLedger };
    const statusRow = {
      ...record,
      ts: evaluation.ts,
      status: evaluation.status,
      evaluatedAt: evaluation.ts,
      actuationPlan: plan,
      evaluation,
      pairedEvaluation: paired,
      sourceProposalEvidence,
    };
    appendJsonl(queueFile, statusRow);
    appendJsonl(actuationFile, { ts: evaluation.ts, kind: "society-mutation-evaluation", mutationId: id, actuationPlanId: plan && plan.id, evaluation, pairedEvaluation: paired, sourceProposalEvidence });
    appendJsonl(matrixEventsFile, { ts: evaluation.ts, kind: "society-mutation-evaluation", mutationId: id, status: evaluation.status, gateOk: evaluation.gateOk, delta: evaluation.delta, sourceProposalId: requestedSourceProposalId || null, sourceProposalReady: sourceReady, paired: !!paired });
    updateMatrixState({ lastSocietyMutationAt: evaluation.ts, lastSocietyMutationId: id, lastSocietyMutationEvaluation: evaluation.status, mode: "matrix-v2" });
    log(JSON.stringify({ ok: true, mutationId: id, status: evaluation.status, evaluation, pairedEvaluation: paired, sourceProposalEvidence }, null, 2));
  }

  return {
    societyMutationRows,
    sourceProposalRow,
    promotionEvidenceForSource,
    cmdMutations,
    cmdEnactMutation,
    cmdEvaluateMutation,
  };
}
