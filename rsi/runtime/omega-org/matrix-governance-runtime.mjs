export function createMatrixGovernanceRuntime(dependencies, state) {
  const {
    BRAIN,
    CTX,
    GOALS_FILE,
    GOV,
    MATRIX_EVENTS_FILE,
    MATRIX_FEEDBACK_FILE,
    MATRIX_V2,
    ORG_AUDIT_LEDGER,
    ORG_LEDGER,
    SOURCE_LINEAGE_LEDGER,
    appendFileSync,
    appendOrgAudit,
    appendToolForgeWitness,
    compactMatrixGoals,
    isMatrixGoalTerminalStatus,
    loadJSON,
    loadJSONL,
    matrixMissionGoalActuationPolicy,
    planSocietyImprovementWork,
    readFileSync,
    resolve,
    sourceLiveCommitForActuation,
    statSync,
    withBrainFileLock,
    writeJSONAtomic,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("matrix governance runtime state is required");

function mutateGoalsState(mutator) {
  return withBrainFileLock("goals", () => {
    const state = loadJSON(GOALS_FILE, { goals: [] });
    const result = mutator(state);
    if (result && result.state) {
      const compacted = compactMatrixGoals(result.state, {
        maxOpen: Math.max(1, Number(process.env.OMEGA_GOALS_MAX_OPEN || 128)),
        maxTerminal: Math.max(1, Number(process.env.OMEGA_GOALS_MAX_TERMINAL || 512)),
      });
      writeJSONAtomic(GOALS_FILE, compacted.state);
      return { ...result, state: compacted.state, compaction: compacted };
    }
    return result;
  });
}
function upsertGoalsState(goals = []) {
  const upserts = (Array.isArray(goals) ? goals : []).filter((goal) => goal && goal.id);
  if (!upserts.length) return { ok: true, state: loadJSON(GOALS_FILE, { goals: [] }) };
  return mutateGoalsState((state) => {
    const ids = new Set(upserts.map((goal) => String(goal.id)));
    const existing = (Array.isArray(state.goals) ? state.goals : []).filter((goal) => goal && !ids.has(String(goal.id)));
    return { ok: true, state: { ...state, goals: [...upserts, ...existing] } };
  });
}
const SOURCE_PROMOTION_LEDGER = process.env.OMEGA_SOURCE_PROMOTION_LEDGER || resolve(CTX, "rsi-git/ledgers/promotion-decisions.jsonl");
const governance = () => { try { return readFileSync(GOV, "utf8").trim().slice(-1800); } catch { return ""; } };
// FOUNDATIONAL KNOWLEDGE — the society's constitution + research + inspiration (aim, build principles, why it works,
// /nature/science inspiration). Threaded into every member's prompt so the whole society builds well-informed.
const knowledge = () => { try { return readFileSync(BRAIN + "/knowledge.md", "utf8").trim(); } catch { return ""; } };
// ── GOAL QUEUE (the chat injects goals here; the society works the highest-priority active one) ──
const activeGoals = () => { try { const g = JSON.parse(readFileSync(GOALS_FILE, "utf8")); return (g.goals || []).filter((x) => x.status === "active").sort((a, b) => (b.priority || 0) - (a.priority || 0)); } catch { return []; } };
const activeGoal = () => activeGoals()[0] || null;
const matrixPreferredGoalIds = () => String(process.env.OMEGA_MATRIX_ACTIVE_GOAL_ID || process.env.OMEGA_MATRIX_TARGET_GOAL_ID || "")
  .split(",")
  .map((id) => String(id || "").trim())
  .filter(Boolean);
function matrixSourceAttemptExistsForGoalIds(goalIds = []) {
  return matrixSourceRowsForGoalIds(goalIds).length > 0;
}
function matrixSourceRowsForGoalIds(goalIds = []) {
  const ids = new Set((Array.isArray(goalIds) ? goalIds : []).map((id) => String(id || "").trim()).filter(Boolean));
  if (!ids.size) return [];
  return loadJSONL(SOURCE_LINEAGE_LEDGER, Math.max(1000, Number(process.env.OMEGA_MATRIX_SOURCE_ATTEMPT_ROWS || 5000)))
    .filter((row) => row && row.protocol === "omega-rsi-source-proposal/v0" && ids.has(String(row.task || "").trim()));
}
function latestPromotionRowsByProposalId() {
  const out = new Map();
  for (const row of loadJSONL(SOURCE_PROMOTION_LEDGER, Math.max(1000, Number(process.env.OMEGA_MATRIX_PROMOTION_FEEDBACK_ROWS || 5000)))) {
    const id = String(row && row.proposalId || "").trim();
    if (id) out.set(id, row);
  }
  return out;
}
function matrixSourceRowIsFresh(row, liveCommit) {
  const base = String(row && row.sourceBaseCommit || "").trim();
  return !!base && !!liveCommit && base === liveCommit;
}
function matrixSourceFreshnessReason(row, liveCommit) {
  const base = String(row && row.sourceBaseCommit || "").trim();
  if (!base) return "latest source proposal has no source base commit";
  if (!liveCommit) return "could not read current rsi/source/live commit";
  if (base !== liveCommit) return "latest source proposal is stale: base " + base.slice(0, 10) + " != live " + liveCommit.slice(0, 10);
  return "";
}
function matrixSourceRowIsActuationReady(row, promotions = new Map(), liveCommit = "") {
  const decision = String(row && row.decision || "");
  if (decision !== "candidate-ready" && decision !== "amendment-ready") return false;
  if (row.applyOk !== true || row.syntaxOk !== true || row.commitOk !== true || !row.childCommit) return false;
  if (!matrixSourceRowIsFresh(row, liveCommit)) return false;
  const promotion = promotions.get(String(row.proposalId || "").trim());
  if (promotion && promotion.gateOk === false) return false;
  return true;
}
function matrixSourceActuationHoldReason(row, promotion, hasRows = false, liveCommit = "") {
  return (promotion && promotion.evidence && Array.isArray(promotion.evidence.reasons) && promotion.evidence.reasons.join("; ")) ||
    (row && (row.reason || row.applyReason || row.commitReason)) ||
    (row && matrixSourceFreshnessReason(row, liveCommit)) ||
    (!hasRows ? "no source-lineage proposal for this goal" : "latest source proposal is rejected or held");
}
function matrixSourceActuationReadyForGoalIds(goalIds = []) {
  const ids = [...new Set((Array.isArray(goalIds) ? goalIds : []).map((id) => String(id || "").trim()).filter(Boolean))];
  const rows = matrixSourceRowsForGoalIds(goalIds);
  const promotions = latestPromotionRowsByProposalId();
  const liveCommit = sourceLiveCommitForActuation();
  const latestByGoal = new Map();
  for (const row of rows) {
    const task = String(row && row.task || "").trim();
    if (task) latestByGoal.set(task, row);
  }
  const blocked = ids.filter((id) => !matrixSourceRowIsActuationReady(latestByGoal.get(id), promotions, liveCommit));
  const ready = ids.length > 0 && blocked.length === 0;
  const last = rows[rows.length - 1] || null;
  const lastPromotion = last ? promotions.get(String(last.proposalId || "").trim()) : null;
  const blockedRow = blocked.map((id) => latestByGoal.get(id)).find(Boolean) || null;
  const blockedPromotion = blockedRow ? promotions.get(String(blockedRow.proposalId || "").trim()) : null;
  const reason = ready
    ? ""
    : matrixSourceActuationHoldReason(blockedRow, blockedPromotion, rows.length > 0, liveCommit);
  return { ready, hasSourceAttempt: rows.length > 0, rows, last, lastPromotion, blocked, reason: String(reason || "").slice(0, 600) };
}
function matrixSourceActuationCloseBlock(goalIds = []) {
  const ids = [...new Set((Array.isArray(goalIds) ? goalIds : []).map((id) => String(id || "").trim()).filter(Boolean))];
  if (!ids.length) return { blocked: [], hasSourceAttempt: false };
  const goalState = loadJSON(GOALS_FILE, { goals: [] });
  const goalById = new Map((Array.isArray(goalState.goals) ? goalState.goals : []).filter(Boolean).map((g) => [String(g.id || "").trim(), g]));
  const sourceRequired = ids.filter((id) => {
    const goal = goalById.get(id);
    return goal && matrixMissionGoalActuationPolicy(goal).requiresSourceAttempt;
  });
  if (!sourceRequired.length) return { blocked: [], hasSourceAttempt: false };
  const status = matrixSourceActuationReadyForGoalIds(sourceRequired);
  return {
    blocked: status.ready ? [] : sourceRequired,
    hasSourceAttempt: status.hasSourceAttempt,
    hasSourceActuationReady: status.ready,
    reason: status.reason,
  };
}
const goalStamp = (goal) => {
  let govMtime = 0;
  try { govMtime = Math.floor(statSync(GOV).mtimeMs); } catch {}
  return [goal && goal.id, goal && goal.updatedAt, goal && goal.priority, govMtime].join("|");
};

function matrixSocietyImprovementEvidenceFiles() {
  return {
    feedback: MATRIX_FEEDBACK_FILE,
    events: MATRIX_EVENTS_FILE,
    goals: GOALS_FILE,
    orgAudit: ORG_AUDIT_LEDGER,
    orgLedger: ORG_LEDGER,
    sourceLedger: SOURCE_LINEAGE_LEDGER,
  };
}

function persistSocietyImprovementOrganFindings({
  task = null,
  goal = null,
  reason = "",
  member = "",
  subtaskId = "",
  toolNames = [],
  signals = [],
  sourceRows = null,
  ledgerRows = null,
  force = false,
  includeNoActuationSignal = true,
} = {}) {
  if ((!MATRIX_V2 && !force) || process.env.OMEGA_SOCIETY_IMPROVEMENT_ORGAN === "0") return { ok: true, disabled: true, createdGoals: 0, issues: 0 };
  const now = new Date().toISOString();
  const currentTask = task || { benchmark: "matrix", id: goal && goal.id || "matrix-v2-mission" };
  const signal = includeNoActuationSignal ? {
    kind: "matrix-mission-no-actuation",
    benchmark: currentTask && currentTask.benchmark || "matrix",
    task: currentTask && (currentTask.id || currentTask.taskId) || (goal && goal.id) || "matrix-v2-mission",
    goalId: goal && goal.id || "",
    suppressedQuestion: true,
    member,
    subtaskId,
    reason: String(reason || "").slice(0, 300),
    toolNames: Array.isArray(toolNames) ? toolNames.slice(-20) : [],
  } : null;
  const signalTask = currentTask && (currentTask.id || currentTask.taskId) || (goal && goal.id) || "matrix-v2-mission";
  const extraSignals = Array.isArray(signals) ? signals.filter(Boolean) : [];
  const plan = planSocietyImprovementWork({
    task: currentTask,
    auditRows: loadJSONL(ORG_AUDIT_LEDGER, Math.max(200, Number(process.env.OMEGA_SOCIETY_IMPROVEMENT_AUDIT_ROWS || 1200))),
    traceRows: loadJSONL(ORG_LEDGER, Math.max(200, Number(process.env.OMEGA_SOCIETY_IMPROVEMENT_LEDGER_ROWS || 1200))),
    matrixEvents: loadJSONL(MATRIX_EVENTS_FILE, Math.max(100, Number(process.env.OMEGA_SOCIETY_IMPROVEMENT_EVENT_ROWS || 600))),
    sourceRows: Array.isArray(sourceRows)
      ? sourceRows
      : loadJSONL(SOURCE_LINEAGE_LEDGER, Math.max(1000, Number(process.env.OMEGA_SOCIETY_IMPROVEMENT_SOURCE_ROWS || 5000))),
    ledgerRows: Array.isArray(ledgerRows) ? ledgerRows.filter(Boolean) : [],
    signals: signal ? [signal, ...extraSignals] : extraSignals,
    context: {
      activeGoal: goal,
      candidates: Array.isArray(state.CANDIDATES) ? state.CANDIDATES.length : 0,
    },
  }, {
    now,
    owner: "society-improvement-organ",
    evidenceFiles: matrixSocietyImprovementEvidenceFiles(),
    observer: {
      maxMatrixNoActuation: Math.max(1, Number(process.env.OMEGA_SOCIETY_IMPROVEMENT_NO_ACTUATION_THRESHOLD || 2)),
      maxRejectedSourceProposals: Math.max(2, Number(process.env.OMEGA_SOCIETY_IMPROVEMENT_SOURCE_REJECT_THRESHOLD || 3)),
    },
  });
  const records = Array.isArray(plan.records) ? plan.records : [];
  if (!records.length) {
    appendOrgAudit({ ts: now, kind: "society-improvement-organ", task: signalTask, goalId: goal && goal.id || "", issues: 0, createdGoals: 0, reason: "no-issue" });
    return { ok: true, createdGoals: 0, issues: 0 };
  }
  const state = loadJSON(GOALS_FILE, { goals: [] });
  const goals = Array.isArray(state.goals) ? state.goals : [];
  const feedbackRows = loadJSONL(MATRIX_FEEDBACK_FILE, 5000);
  const knownIds = new Set([
    ...goals.map((g) => g && g.id).filter(Boolean),
    ...feedbackRows.map((r) => r && r.id).filter(Boolean),
  ]);
  const knownIssueIds = new Set(feedbackRows.map((r) => r && r.issueId).filter(Boolean));
  const newGoals = [];
  const goalById = new Map(goals.filter(Boolean).map((g) => [String(g.id || "").trim(), g]));
  const updatedGoalUpserts = [];
  let updatedGoals = goals;
  let created = 0;
  let reactivated = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const feedbackGoal = plan.goals && plan.goals[i];
    if (!rec || !feedbackGoal) continue;
    const duplicate = knownIds.has(rec.id) || knownIds.has(feedbackGoal.id) || (rec.issueId && knownIssueIds.has(rec.issueId));
    if (duplicate) {
      const existingGoal = goalById.get(String(feedbackGoal.id || "").trim()) || goalById.get(String(rec.id || "").trim());
      // PRIORITY REFRESH: an ACTIVE goal that is re-observed adopts the current computed priority when it is
      // higher. Without this, a capability goal created under an old priority policy stays frozen (e.g. a SWE
      // capability goal stuck at 270000 below society-maintenance) and never gets picked, so the matrix keeps
      // grooming itself. This propagates the mission-first priority to existing goals on the next cycle.
      if (existingGoal && !isMatrixGoalTerminalStatus(existingGoal.status || "") &&
          Number(feedbackGoal.priority) > (Number(existingGoal.priority) || 0)) {
        const bumped = { ...existingGoal, priority: Number(feedbackGoal.priority), updatedAt: now, repriorotizedBy: "mission-first-refresh" };
        updatedGoals = updatedGoals.map((gg) => (String(gg && gg.id || "") === String(bumped.id) ? bumped : gg));
        goalById.set(bumped.id, bumped);
        updatedGoalUpserts.push(bumped);
        appendFileSync(MATRIX_EVENTS_FILE, JSON.stringify({ ts: now, kind: "goal-priority-refresh", id: bumped.id, from: Number(existingGoal.priority) || 0, to: Number(feedbackGoal.priority), targetBenchmark: feedbackGoal.targetBenchmark }) + "\n");
      }
      const sourceRequired = matrixMissionGoalActuationPolicy(feedbackGoal).requiresSourceAttempt ||
        matrixMissionGoalActuationPolicy(existingGoal || {}).requiresSourceAttempt;
      const terminal = existingGoal && isMatrixGoalTerminalStatus(existingGoal.status || "");
      const hasSourceAttempt = existingGoal && matrixSourceAttemptExistsForGoalIds([existingGoal.id]);
      if (sourceRequired && terminal && !hasSourceAttempt) {
        const revivedGoal = {
          ...existingGoal,
          ...feedbackGoal,
          id: existingGoal.id,
          status: "active",
          priority: Math.max(Number(existingGoal.priority) || 0, Number(feedbackGoal.priority) || 0, 280000),
          updatedAt: now,
          reactivatedAt: now,
          reactivatedBy: "society-improvement-organ",
          reactivationReason: "source-required feedback was terminal without source-lineage proposal evidence",
        };
        updatedGoals = [revivedGoal, ...updatedGoals.filter((g) => String(g && g.id || "") !== String(revivedGoal.id))];
        goalById.set(revivedGoal.id, revivedGoal);
        updatedGoalUpserts.push(revivedGoal);
        appendFileSync(MATRIX_EVENTS_FILE, JSON.stringify({
          ts: now,
          kind: "society-improvement-feedback-reactivated",
          id: revivedGoal.id,
          issueId: rec.issueId,
          reason: revivedGoal.reactivationReason,
          requiresSourceAttempt: true,
        }) + "\n");
        try {
          const gov = plan.governance && plan.governance[i];
          if (gov) appendFileSync(GOV, "\n\n" + String(gov).trim().slice(0, 2400) + "\n");
        } catch {}
        reactivated++;
      }
      continue;
    }
    appendFileSync(MATRIX_FEEDBACK_FILE, JSON.stringify(rec) + "\n");
    appendFileSync(MATRIX_EVENTS_FILE, JSON.stringify({
      ts: now,
      kind: "society-improvement-feedback",
      id: rec.id,
      issueId: rec.issueId,
      severity: rec.severity,
      area: rec.area,
      targetOrgans: rec.classification && rec.classification.targetOrgans || [],
      actions: rec.classification && rec.classification.actions || [],
    }) + "\n");
    try {
      const gov = plan.governance && plan.governance[i];
      if (gov) appendFileSync(GOV, "\n\n" + String(gov).trim().slice(0, 2400) + "\n");
    } catch {}
    newGoals.push(feedbackGoal);
    knownIds.add(rec.id);
    knownIssueIds.add(rec.issueId);
    created++;
  }
  if (newGoals.length || updatedGoalUpserts.length) upsertGoalsState([...newGoals, ...updatedGoalUpserts]);
	  appendOrgAudit({
	    ts: now,
	    kind: "society-improvement-organ",
	    task: signalTask,
    goalId: goal && goal.id || "",
    issues: records.length,
    createdGoals: created,
    reactivatedGoals: reactivated,
	    ids: records.map((r) => r.id).slice(0, 12),
	  });
	  appendToolForgeWitness({
	    ts: now,
	    benchmark: currentTask && currentTask.benchmark || "matrix",
	    task: currentTask,
	    source: "omega-org.society-improvement-routing",
	    feedback: { records },
	  });
	  return { ok: true, createdGoals: created, reactivatedGoals: reactivated, issues: records.length, summary: plan.summary };
	}

function matrixIdleSourceActuationKey(goal = {}) {
  const goalId = String(goal && goal.id || "").trim();
  if (!goalId) return "";
  const sourceRequired = matrixMissionGoalActuationPolicy(goal).requiresSourceAttempt;
  const threshold = Math.max(2, Number(process.env.OMEGA_SOCIETY_IMPROVEMENT_SOURCE_REJECT_THRESHOLD || 3));
  const rows = matrixSourceRowsForGoalIds([goalId]);
  if (sourceRequired && rows.length === 0) {
    return [
      goalId,
      "no-source-attempt",
      String(goal && goal.updatedAt || ""),
      String(goal && goal.reactivatedAt || ""),
    ].join("|");
  }
  const rejectedRows = rows.filter((row) => {
    const decision = String(row && row.decision || "").toLowerCase();
    return decision === "rejected" || row.applyOk === false || row.syntaxOk === false || row.commitOk === false;
  });
  const readyRows = rows.filter((row) => {
    const decision = String(row && row.decision || "").toLowerCase();
    return (decision === "candidate-ready" || decision === "amendment-ready") &&
      row.applyOk === true &&
      row.syntaxOk === true &&
      row.commitOk === true &&
      !!row.childCommit;
  });
  if (rejectedRows.length < threshold || readyRows.length) return "";
  const last = rejectedRows[rejectedRows.length - 1] || {};
  return [
    goalId,
    rejectedRows.length,
    String(last.proposalId || ""),
    String(last.decision || ""),
    String(last.syntaxOk === true),
    String(last.commitOk === true),
  ].join("|");
}

function persistMatrixIdleSourceActuationFindings(goal = {}) {
  const goalId = String(goal && goal.id || "").trim();
  if (!goalId) return { ok: true, skipped: true, reason: "no-goal-id" };
  const rows = matrixSourceRowsForGoalIds([goalId]);
  const sourceRequired = matrixMissionGoalActuationPolicy(goal).requiresSourceAttempt;
  if (!rows.length && !sourceRequired) return { ok: true, skipped: true, reason: "no-source-rows" };
  return persistSocietyImprovementOrganFindings({
    task: { benchmark: "matrix", id: goalId },
    goal,
    reason: rows.length ? "matrix-lane-idle-after-source-attempt" : "matrix-lane-idle-without-source-attempt",
    member: "matrix-idle-monitor",
    subtaskId: "idle-loop",
    toolNames: [],
    sourceRows: rows,
    signals: [{
      kind: "matrix-source-actuation-idle",
      benchmark: "matrix",
      task: goalId,
      goalId,
      sourceProposalRows: rows.length,
      requiresSourceAttempt: sourceRequired,
    }],
  });
}
  return { SOURCE_PROMOTION_LEDGER, activeGoal, activeGoals, goalStamp, governance, knowledge, matrixIdleSourceActuationKey, matrixPreferredGoalIds, matrixSourceActuationCloseBlock, matrixSourceActuationReadyForGoalIds, mutateGoalsState, persistMatrixIdleSourceActuationFindings, persistSocietyImprovementOrganFindings };
}
