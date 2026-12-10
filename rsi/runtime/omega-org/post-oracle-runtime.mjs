export function createPostOracleRuntime(dependencies, state) {
  const {
    ORACLES,
    POST_ORACLE_REPAIR_FILE,
    SOL_DIR,
    TEAM_ID,
    appendBenchmarkLedger,
    appendFileSync,
    appendOrgAudit,
    appendTeamRoomNote,
    buildPostOracleRepairPlan,
    hasGradableCandidateFor,
    lastArcRunPySolve,
    loadJSONL,
    normalizeRoleId,
    persistSocietyImprovementOrganFindings,
    postOracleRepairAuditRow,
    queueAdapterCandidate,
    renderPostOracleRepairPrompt,
    roundHasMemorySeededCandidate,
    updateSharedConsciousness,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("post-oracle runtime state is required");

function compactWinArtifactForMemory(kind, artifact, maxChars = 900) {
  const text = String(artifact || "").replace(/\r/g, "").trim();
  if (!text) return "";
  const label = kind === "code" ? "solverCode" : (kind === "patch" ? "patch" : "answer");
  return "; " + label + "=" + text.slice(0, maxChars).replace(/\s+/g, " ");
}
function appendImmediateOracleVerdictLedger(task, res, { early = false } = {}) {
  try {
    if (!task || !res || state.ORACLE_VERDICT_LEDGERED_THIS_TASK || state.EARLY_LEDGERED_THIS_TASK || state.TASK_ABORT_LEDGER_IN_PROGRESS) return false;
    const oracle = res.ok ? "pass" : (res.skipped ? "skip" : "fail");
    const meshStats = state.meshBus.stats();
    const memorySeeded = roundHasMemorySeededCandidate();
    const row = {
      ts: new Date().toISOString(),
      benchmark: task.benchmark,
      team: process.env.TEAM_ID || "0",
      task: task.id,
      recalled: false,
      fresh: !memorySeeded,
      memorySeeded,
      generation: state.CURRENT_GENERATION,
      solved: !!res.ok,
      heldOutProven: !!res.ok,
      entropy: null,
      membersWorked: state.WORKED_ASSIGNEES.size,
      subSocieties: 0,
      grew: 0,
      meshDelivered: meshStats.delivered,
      candidates: state.CANDIDATES.length,
      oracle,
      forged: state.FORGED_THIS_ROUND.slice(),
      verifierImmediate: true,
      early: !!early,
      by: res.by || null,
      reason: String(res.reason || "").slice(0, 240),
      officialAligned: res.officialAligned !== false,
      officialMetric: res.officialMetric || null,
      ...(state.LAST_TRIANGULATION ? { independenceScore: state.LAST_TRIANGULATION.independenceScore != null ? state.LAST_TRIANGULATION.independenceScore : null, triangulation: { accepted: !!state.LAST_TRIANGULATION.accepted, conflict: state.LAST_TRIANGULATION.conflict != null ? state.LAST_TRIANGULATION.conflict : null, reason: String(state.LAST_TRIANGULATION.reason || "").slice(0, 200) } } : {}),
    };
    if (!appendBenchmarkLedger(row)) return false;
    state.ORACLE_VERDICT_LEDGERED_THIS_TASK = true;
    state.LAST_ORACLE_VERDICT_ROW = row;
    return true;
  } catch { return false; }
}
function currentCommitteeRoleIds() {
  try {
    return state.CURRENT_CELL_COMMITTEE && Array.isArray(state.CURRENT_CELL_COMMITTEE.pipeline)
      ? state.CURRENT_CELL_COMMITTEE.pipeline.map((p) => normalizeRoleId(p && (p.roleId || p.id || p.name))).filter(Boolean)
      : [];
  } catch { return []; }
}
function appendPostOracleRepairContract(task, res, oracleRow = null) {
  try {
    if (process.env.OMEGA_POST_ORACLE_REPAIR_PLAN === "0") return null;
    if (!task || !res || res.ok || res.skipped) return null;
    const plan = buildPostOracleRepairPlan({
      benchmark: task.benchmark,
      taskId: task.id,
      reason: res.reason,
      oracleRow,
      roles: currentCommitteeRoleIds(),
      membersWorked: state.WORKED_ASSIGNEES.size,
      meshDelivered: state.meshBus.stats().delivered,
      candidateCount: state.CANDIDATES.length,
      verifierImmediate: oracleRow && oracleRow.verifierImmediate,
    });
    if (!plan || !plan.hasPlan) return null;
    const audit = postOracleRepairAuditRow(plan, {
      ts: new Date().toISOString(),
      team: TEAM_ID,
      benchmark: task.benchmark,
      task: task.id,
    });
    appendFileSync(POST_ORACLE_REPAIR_FILE, JSON.stringify({ ...audit, plan }) + "\n");
    appendOrgAudit(audit);
    return plan;
  } catch (e) {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "post-oracle-repair-plan-error",
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: TEAM_ID,
      reason: String(e && e.message ? e.message : e).slice(0, 240),
    });
    return null;
  }
}
function latestPostOracleRepairPrompt(task) {
  try {
    if (process.env.OMEGA_POST_ORACLE_REPAIR_PLAN === "0") return "";
    if (!task) return "";
    const rows = loadJSONL(POST_ORACLE_REPAIR_FILE, Math.max(20, Number(process.env.OMEGA_POST_ORACLE_REPAIR_ROWS || 200)));
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const plan = row && row.plan;
      if (!plan || !plan.hasPlan) continue;
      if (String(plan.benchmark || row.benchmark || "") !== String(task.benchmark || "")) continue;
      if (String(plan.taskId || row.task || "") !== String(task.id || "")) continue;
      return renderPostOracleRepairPrompt(plan, { maxChars: Number(process.env.OMEGA_POST_ORACLE_REPAIR_PROMPT_CHARS || 3200) });
    }
  } catch {}
  return "";
}
function persistPostOracleRepairFeedback(task, res) {
  try {
    if (process.env.OMEGA_POST_ORACLE_REPAIR_FEEDBACK === "0") return null;
    if (!task || !res || res.ok || res.skipped) return null;
    const row = state.LAST_ORACLE_VERDICT_ROW;
    if (!row || row.oracle !== "fail") return null;
    const repairPlan = appendPostOracleRepairContract(task, res, row);
    const out = persistSocietyImprovementOrganFindings({
      task,
      reason: "post-oracle failure: " + String(res.reason || "").slice(0, 260),
      member: "verifyNode",
      subtaskId: "post-oracle-repair",
      includeNoActuationSignal: false,
      force: true,
      ledgerRows: [row],
      signals: [{
        kind: "post-oracle-repair-trigger",
        benchmark: task.benchmark,
        task: task.id,
        reason: String(res.reason || "").slice(0, 500),
        candidates: Array.isArray(state.CANDIDATES) ? state.CANDIDATES.length : 0,
        membersWorked: state.WORKED_ASSIGNEES.size,
        meshDelivered: state.meshBus.stats().delivered,
        repairPlanId: repairPlan && repairPlan.planId || "",
        failureClasses: repairPlan && repairPlan.failureClasses || [],
      }],
    });
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "post-oracle-repair-feedback",
      benchmark: task.benchmark,
      task: task.id,
      team: TEAM_ID,
      createdGoals: out && out.createdGoals || 0,
      reactivatedGoals: out && out.reactivatedGoals || 0,
      issues: out && out.issues || 0,
      disabled: !!(out && out.disabled),
      repairPlanId: repairPlan && repairPlan.planId || "",
      failureClasses: repairPlan && repairPlan.failureClasses || [],
    });
    return out;
  } catch (e) {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "post-oracle-repair-feedback-error",
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: TEAM_ID,
      reason: String(e && e.message ? e.message : e).slice(0, 240),
    });
    return null;
  }
}
function appendEarlyPassLedger(task, res) {
  try {
    if (!task || !res || !res.ok || state.EARLY_LEDGERED_THIS_TASK || state.ORACLE_VERDICT_LEDGERED_THIS_TASK || state.TASK_ABORT_LEDGER_IN_PROGRESS) return;
    const meshStats = state.meshBus.stats();
    const memorySeeded = roundHasMemorySeededCandidate();
    const row = {
      ts: new Date().toISOString(),
      benchmark: task.benchmark,
      team: process.env.TEAM_ID || "0",
      task: task.id,
      recalled: false,
      fresh: !memorySeeded,
      memorySeeded,
      generation: state.CURRENT_GENERATION,
      solved: true,
      heldOutProven: true,
      entropy: null,
      membersWorked: state.WORKED_ASSIGNEES.size,
      subSocieties: 0,
      grew: 0,
      meshDelivered: meshStats.delivered,
      candidates: state.CANDIDATES.length,
      oracle: "pass",
      forged: state.FORGED_THIS_ROUND.slice(),
      early: true,
      by: res.by || null,
      reason: String(res.reason || "").slice(0, 240),
      officialAligned: res.officialAligned !== false,
      officialMetric: res.officialMetric || null,
    };
    if (!appendBenchmarkLedger(row)) return;
    state.EARLY_LEDGERED_THIS_TASK = true;
    state.ORACLE_VERDICT_LEDGERED_THIS_TASK = true;
    updateSharedConsciousness({ phase: "early-pass", lastTask: { benchmark: task.benchmark, id: task.id, oracle: "pass", recalled: false } });
    appendTeamRoomNote(task, { recalled: false, heldOutProven: true, entropy: null, membersWorked: state.WORKED_ASSIGNEES.size, subSocieties: 0, meshStats, candidates: state.CANDIDATES.length, forged: state.FORGED_THIS_ROUND.slice(), oracle: res }, "pass");
  } catch {}
}

async function appendMemberWallExitLedger({ task, assignee, subtaskId, reason, abortKind = "member-wall-exit", abortLabel = "member wall", noCandidateSkipped = true } = {}) {
  if (!task || !task.benchmark || !task.id) return null;
  const benchmark = task.benchmark;
  if (state.EARLY_LEDGERED_THIS_TASK || state.ORACLE_VERDICT_LEDGERED_THIS_TASK) {
    const oracle = state.LAST_VERIFY && state.LAST_VERIFY.ok ? "pass" : (state.LAST_VERIFY && state.LAST_VERIFY.skipped ? "skip" : "terminal");
    appendOrgAudit({ ts: new Date().toISOString(), kind: String(abortKind || "member-wall-exit") + "-ledger-suppressed", benchmark, task: task.id, team: process.env.TEAM_ID || "0", oracle, candidates: state.CANDIDATES.length, reason: "terminal benchmark ledger already written before " + String(abortLabel || "wall"), member: assignee, subtaskId });
    return { ok: !!(state.LAST_VERIFY && state.LAST_VERIFY.ok), suppressed: true, oracle };
  }
  try {
    if (benchmark === "arc" && !hasGradableCandidateFor(benchmark)) {
      const last = lastArcRunPySolve(task, assignee);
      if (last && last.code) {
        const q = queueAdapterCandidate({ by: String(assignee || "member") + ":last-runpy:member-wall", code: last.code, note: "member-wall-last-runpy" });
        if (q && q.accepted) {
          const n = q.candidateCount || state.CANDIDATES.length;
          try { writeFileSync(SOL_DIR + "/cand_" + n + ".py", last.code); } catch {}
          console.log("[omega-org] MEMBER-WALL LEDGER salvaged last-runpy candidate (" + task.id + ") by " + assignee + " count=" + n + " codeChars=" + last.code.length + " trainPass=" + !!last.lastTrainPass + ".");
        }
      }
    }
  } catch {}

  let res = null;
  if (hasGradableCandidateFor(benchmark) && ORACLES[benchmark]) {
    try {
      res = await state.verifyNode();
    } catch (e) {
      res = { ok: false, skipped: true, reason: "rotation member-wall ledger verify error (NOT a solve fail): " + String(e && e.message ? e.message : e).slice(0, 180) };
      state.LAST_VERIFY = res;
      console.log("[omega-org] ORACLE SKIP (" + benchmark + " " + task.id + "): " + res.reason);
    }
  }
  if (!res) {
    const prefix = noCandidateSkipped
      ? "rotation " + String(abortLabel || "wall") + " before normal ledger (NOT a solve fail): "
      : "no gradable candidate after " + String(abortLabel || "wall") + ": ";
    res = { ok: false, skipped: !!noCandidateSkipped, reason: prefix + String(reason || "").slice(0, 180) };
    state.LAST_VERIFY = res;
    console.log("[omega-org] ORACLE " + (res.skipped ? "SKIP" : "FAIL") + " (" + benchmark + " " + task.id + "): " + res.reason);
  }

  const meshStats = state.meshBus.stats();
  const oracle = res.ok ? "pass" : (res.skipped ? "skip" : "fail");
  const memorySeeded = roundHasMemorySeededCandidate();
  const row = {
    ts: new Date().toISOString(),
    benchmark,
    team: process.env.TEAM_ID || "0",
    task: task.id,
    recalled: false,
    fresh: !memorySeeded,
    memorySeeded,
    generation: state.CURRENT_GENERATION,
    solved: !!res.ok,
    heldOutProven: !!res.ok,
    entropy: null,
    membersWorked: Math.max(1, state.WORKED_ASSIGNEES.size),
    subSocieties: 0,
    grew: 0,
    meshDelivered: meshStats.delivered,
    candidates: state.CANDIDATES.length,
    oracle,
    forged: state.FORGED_THIS_ROUND.slice(),
    officialAligned: res.officialAligned !== false,
    officialMetric: res.officialMetric || null,
    aborted: true,
    abortKind: String(abortKind || "member-wall-exit"),
    abortMember: assignee || null,
    abortSubtaskId: subtaskId || null,
    reason: String(res.reason || reason || "").slice(0, 240),
  };
  if (!state.EARLY_LEDGERED_THIS_TASK && !state.ORACLE_VERDICT_LEDGERED_THIS_TASK && appendBenchmarkLedger(row)) state.ORACLE_VERDICT_LEDGERED_THIS_TASK = true;
  updateSharedConsciousness({ phase: String(abortKind || "member-wall-exit"), lastTask: { benchmark, id: task.id, oracle } });
  appendOrgAudit({ ts: new Date().toISOString(), kind: String(abortKind || "member-wall-exit") + "-ledger", benchmark, task: task.id, team: process.env.TEAM_ID || "0", oracle, candidates: state.CANDIDATES.length, reason: row.reason, member: assignee, subtaskId });
  return row;
}
  return { appendEarlyPassLedger, appendImmediateOracleVerdictLedger, appendMemberWallExitLedger, compactWinArtifactForMemory, latestPostOracleRepairPrompt, persistPostOracleRepairFeedback };
}
