export function createProducerProofRuntime(dependencies, state) {
  const {
    TEAM_ID,
    _tb2CurrentWorkContainer,
    appendOrgAudit,
    buildSweAutoSmokeProofCommand,
    buildTb2AutoSmokeProofCommands,
    currentProducerProofTool,
    currentTaskCellAborted,
    demoteSweCandidateAfterProducerProofFailure,
    envFlag,
    executeToolDef,
    hasProducerVerifiedCandidateFor,
    planTaskCellMeshMessages,
    producerProofObligationDecision,
    producerProofOutcomeDecision,
    producerProofRuntimePlan,
    promoteSweProducerProofEvidence,
    runCandidateArtifactRepairBeforeOracle,
    sendTaskCellMeshMessages,
    setCellCommitteeRuntimePhase,
    summarizeProducerProofToolResult,
    tb2ProofRoleWorkContainerCandidate,
    tb2WorkContainerArtifactProof,
    tb2WorkContainerExists,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("producer proof state is required");

function tb2ProducerProofSemanticWeak(outcome = null) {
  if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "tb2")) return false;
  const text = [
    outcome && outcome.reason,
    outcome && outcome.note,
    outcome && outcome.finding,
  ].filter(Boolean).join(" ");
  return /tb2-work-container-semantic-proof-weak|semantic-proof-weak/i.test(text);
}

async function repairSemanticWeakTb2ProducerProof(source = "semantic-weak-repair", { outcome = null, roleOutcomes = [], pipeline = [] } = {}) {
  if (!tb2ProducerProofSemanticWeak(outcome)) return { ok: false, skipped: true, reason: "not-semantic-weak-tb2-proof" };
  if (!envFlag(process.env, "OMEGA_ORG_PRODUCER_PROOF_REPAIR", true)) return { ok: false, skipped: true, reason: "producer-proof-repair-disabled" };
  if (/post-.*repair|semantic-weak-repair/i.test(String(source || ""))) return { ok: false, skipped: true, reason: "semantic-weak-repair-already-attempted" };
  const task = state.CURRENT_TASK;
  const before = state.CANDIDATES.length;
  const outcomes = Array.isArray(roleOutcomes) ? roleOutcomes : [];
  setCellCommitteeRuntimePhase("repairing", {
    roleCount: Array.isArray(pipeline) ? pipeline.length : 0,
    candidateBefore: before,
    reason: "semantic-weak-producer-proof",
  });
  const repair = await runCandidateArtifactRepairBeforeOracle(source + "-semantic-weak-repair", { roleOutcomes: outcomes });
  const added = state.CANDIDATES.length > before;
  try {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "producer-proof-repair-handoff",
      protocol: "omega-producer-proof-repair-handoff/v0",
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: TEAM_ID,
      source,
      trigger: "semantic-weak-producer-proof",
      outcome: outcome ? {
        reason: outcome.reason,
        note: outcome.note,
        finding: outcome.finding,
        needsRetry: !!outcome.needsRetry,
      } : null,
      repair: repair ? {
        ok: !!repair.ok,
        skipped: !!repair.skipped,
        queued: !!repair.queued,
        duplicate: !!repair.duplicate,
        reason: repair.reason,
        planReason: repair.plan && repair.plan.reason,
        semanticWeakCount: repair.plan && repair.plan.semanticWeakCount,
        hasSemanticWeakProofFailure: !!(repair.plan && repair.plan.hasSemanticWeakProofFailure),
        repairInputCount: repair.plan && repair.plan.repairInputCount,
      } : null,
      candidateCountBefore: before,
      candidateCountAfter: state.CANDIDATES.length,
      repairAddedCandidate: added,
    });
  } catch {}
  return {
    ok: !!(repair && repair.ok),
    skipped: !!(repair && repair.skipped),
    queued: !!(repair && repair.queued),
    duplicate: !!(repair && repair.duplicate),
    reason: repair && repair.reason,
    plan: repair && repair.plan,
    repairAddedCandidate: added,
  };
}

async function runProducerProofAutoSmokeForCurrentCandidates(source = "pre-oracle", { pipeline = [], roleOutcomes = [] } = {}) {
  const task = state.CURRENT_TASK;
  const benchmark = task && task.benchmark;
  if (!task || !(benchmark === "tb2" || benchmark === "swe")) return { ok: false, skipped: true, reason: "unsupported-benchmark" };
  if (process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE === "0") return { ok: false, skipped: true, reason: "auto-smoke-disabled" };
  if (hasProducerVerifiedCandidateFor(benchmark, task.id)) return { ok: true, skipped: true, reason: "producer-proof-already-present" };
  const decision = producerProofObligationDecision({
    benchmark,
    taskId: task.id,
    candidates: state.CANDIDATES,
    pipeline,
    verifiedCandidateQueued: false,
    won: state.WON_THIS_TASK,
    env: process.env,
  });
  try {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "producer-proof-obligation",
      benchmark,
      task: task.id,
      team: TEAM_ID,
      phase: source + "-decision",
      decision: {
        protocol: decision && decision.protocol,
        enabled: decision && decision.enabled,
        heavy: decision && decision.heavy,
        needsProofDelegate: !!(decision && decision.needsProofDelegate),
        reason: decision && decision.reason,
        role: decision && decision.role,
        requiredTool: decision && decision.requiredTool,
        summary: decision && decision.summary,
      },
      candidates: state.CANDIDATES.length,
    });
  } catch {}
  if (!decision || !decision.needsProofDelegate) return { ok: false, skipped: true, reason: decision && decision.reason || "no-proof-needed" };
  const proofToolName = benchmark === "tb2" ? "run_task_smoke" : "run_command";
  const proofTool = currentProducerProofTool(proofToolName);
  const proofBudget = producerProofRuntimePlan({ benchmark, env: process.env });
  const attempts = [];
  let lastResult = null;
  let lastError = "";
  let autoBatch = null;
  let autoPlans = [];
  let autoPlan = null;
  let evidencePromoted = false;
  let proofRoleContainer = "";
  let proofRoleProof = null;
  let proofRoleCandidate = null;
  if (benchmark === "tb2") {
    const proofCandidates = [...state.CANDIDATES];
    const proofRole = decision && decision.role || "test_runner";
    proofRoleContainer = _tb2CurrentWorkContainer(proofRole);
    proofRoleProof = proofRoleContainer ? tb2WorkContainerArtifactProof(proofRoleContainer) : null;
    proofRoleCandidate = tb2ProofRoleWorkContainerCandidate({
      role: proofRole,
      workContainer: proofRoleContainer,
      proof: proofRoleProof,
      note: source + ":live-proof-role-container",
    });
    if (proofRoleCandidate && !proofCandidates.some((c) => String(c && (c.workContainer || c.tb2WorkContainer) || "") === proofRoleContainer)) {
      proofCandidates.push(proofRoleCandidate);
    }
    autoBatch = buildTb2AutoSmokeProofCommands(proofCandidates, {
      limit: Number(process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE_PLANS || 4),
      workContainerArtifactProof: (candidate, context = {}) => {
        const wc = String((context && context.container) || (candidate && (candidate.workContainer || candidate.tb2WorkContainer)) || "").trim();
        if (wc && !tb2WorkContainerExists(wc)) return null;
        return wc ? tb2WorkContainerArtifactProof(wc) : null;
      },
    });
    autoPlans = autoBatch && autoBatch.ok && Array.isArray(autoBatch.plans) ? autoBatch.plans : [];
    if (autoPlans.length && proofTool) {
      for (let i = 0; i < autoPlans.length && !currentTaskCellAborted(); i++) {
        const plan = autoPlans[i];
        autoPlan = plan;
        let attemptError = "";
        try {
          console.log("[omega-org] PRODUCER-PROOF " + source + " " + benchmark + " " + task.id + " plan=" + (i + 1) + "/" + autoPlans.length + " candidate=" + plan.candidateIndex + " reason=" + plan.reason + ".");
          lastResult = await executeToolDef(proofTool, {
            command: plan.command,
            timeoutMs: Math.max(30000, Number(process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE_MS || proofBudget.wallMs || 180000)),
            submit: true,
            workContainer: plan.workContainer || "",
            workContainerArtifactProof: plan.workContainerArtifactProof,
          });
        } catch (e) {
          lastResult = null;
          attemptError = String(e && e.message ? e.message : e).slice(0, 240);
        }
        lastError = attemptError;
        attempts.push({
          plan: i + 1,
          candidateIndex: plan && plan.candidateIndex,
          by: plan && plan.by,
          workContainer: plan && plan.workContainer,
          reason: plan && plan.reason,
          ok: !!(lastResult && lastResult.ok),
          exitCode: lastResult && lastResult.exitCode,
          candidateQueued: !!(lastResult && lastResult.candidateQueued),
          tb2Verified: !!(lastResult && lastResult.tb2Verified),
          strong: !!(lastResult && lastResult.strong),
          strength: String(lastResult && lastResult.strength || "").slice(0, 80),
          error: attemptError,
          summary: summarizeProducerProofToolResult({ benchmark, phase: source, result: lastResult, error: attemptError }),
        });
        if (hasProducerVerifiedCandidateFor(benchmark, task.id)) break;
      }
    } else if (!proofTool) {
      lastError = proofToolName + " tool unavailable";
    } else {
      lastError = autoBatch && autoBatch.reason || "no auto-smoke plan";
    }
  } else if (benchmark === "swe") {
    autoPlan = buildSweAutoSmokeProofCommand(state.CANDIDATES, {
      patchPathStatus: (candidate) => state.currentSwePatchPathStatus(candidate),
    });
    autoBatch = autoPlan ? { ok: !!autoPlan.ok, totalPlans: autoPlan.ok ? 1 : 0, usedPlans: autoPlan.ok ? 1 : 0, reason: autoPlan.reason } : null;
    let attemptError = "";
    if (autoPlan && autoPlan.ok && proofTool && !currentTaskCellAborted()) {
      try {
        console.log("[omega-org] PRODUCER-PROOF " + source + " " + benchmark + " " + task.id + " candidate=" + autoPlan.candidateIndex + " reason=" + autoPlan.reason + ".");
        lastResult = await executeToolDef(proofTool, {
          command: autoPlan.command,
          patch: autoPlan.patch,
          timeoutMs: Math.max(30000, Number(process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE_MS || proofBudget.wallMs || 180000)),
        });
      } catch (e) {
        lastResult = null;
        attemptError = String(e && e.message ? e.message : e).slice(0, 240);
      }
    } else if (!proofTool) {
      attemptError = proofToolName + " tool unavailable";
    } else {
      attemptError = autoPlan && autoPlan.reason === "swe-patch-path-grounding-failed"
        ? "producer proof path grounding failed: " + JSON.stringify((autoPlan.rejected || []).slice(0, 3)).slice(0, 700)
        : (autoPlan && autoPlan.reason || "no auto-swe plan");
    }
    lastError = attemptError;
    evidencePromoted = promoteSweProducerProofEvidence({
      taskId: task.id,
      autoPlan,
      result: lastResult,
      phase: source,
    });
    const candidateDemoted = demoteSweCandidateAfterProducerProofFailure({
      autoPlan,
      result: lastResult,
      source,
    });
    attempts.push({
      plan: 1,
      candidateIndex: autoPlan && autoPlan.candidateIndex,
      by: autoPlan && autoPlan.by,
      reason: autoPlan && autoPlan.reason,
      ok: !!(lastResult && (lastResult.verified || lastResult.sweVerified || lastResult.ok)),
      exitCode: lastResult && lastResult.exitCode,
      candidateQueued: !!(lastResult && lastResult.candidateQueued),
      sweVerified: !!(lastResult && lastResult.sweVerified),
      verified: !!(lastResult && lastResult.verified),
      patchApplied: !!(lastResult && lastResult.patchApplied),
      error: attemptError,
      candidateDemoted,
      summary: summarizeProducerProofToolResult({ benchmark, phase: source, result: lastResult, error: attemptError }),
    });
  }
  const verified = hasProducerVerifiedCandidateFor(benchmark, task.id);
  const runOk = benchmark === "swe"
    ? !!(lastResult && (lastResult.verified || lastResult.sweVerified || lastResult.ok))
    : !!(lastResult && lastResult.ok);
  const outcome = producerProofOutcomeDecision({
    decision,
    run: {
      ok: runOk,
      artifactQueued: lastResult && lastResult.candidateQueued,
      finding: summarizeProducerProofToolResult({ benchmark, phase: source, result: lastResult, error: lastError }),
      reason: lastError,
    },
    verifiedCandidateQueued: verified,
    candidateCount: state.CANDIDATES.length,
  });
  if (Array.isArray(roleOutcomes)) roleOutcomes.push(outcome);
  let mesh = null;
  try {
    const meshPlan = planTaskCellMeshMessages({ benchmark, taskId: task.id, pipeline, phase: "outcome", roleOutcomes: [outcome], env: process.env });
    mesh = sendTaskCellMeshMessages(meshPlan, { kind: "cell-mesh-outcome", task });
  } catch {}
  appendOrgAudit({
    ts: new Date().toISOString(),
    kind: "producer-proof-obligation",
    benchmark,
    task: task.id,
    team: TEAM_ID,
    phase: source,
    role: decision.role,
    requiredTool: decision.requiredTool,
    autoPlan: autoPlan ? { ...autoPlan, patch: undefined, patchChars: String(autoPlan.patch || "").length } : null,
    autoBatch: autoBatch ? { ok: !!autoBatch.ok, totalPlans: autoBatch.totalPlans, usedPlans: autoPlans.length || autoBatch.usedPlans || 0, reason: autoBatch.reason } : null,
    liveProofRoleContainer: benchmark === "tb2" ? {
      role: decision && decision.role,
      container: typeof proofRoleContainer === "string" ? proofRoleContainer : "",
      proofOk: !!(proofRoleProof && proofRoleProof.ok),
      proofReason: proofRoleProof && proofRoleProof.reason,
      included: !!proofRoleCandidate,
    } : null,
    autoAttempts: attempts,
    autoResult: lastResult ? {
      ok: !!lastResult.ok,
      verified: !!lastResult.verified,
      exitCode: lastResult.exitCode,
      timedOut: !!lastResult.timedOut,
      patchApplied: lastResult.patchApplied,
      candidateQueued: !!lastResult.candidateQueued,
      candidateCount: lastResult.candidateCount,
      tb2Verified: !!lastResult.tb2Verified,
      sweVerified: !!lastResult.sweVerified,
      strong: !!lastResult.strong,
      strength: String(lastResult.strength || "").slice(0, 80),
      reason: String(lastResult.reason || lastResult.next || "").slice(0, 180),
      stderr: String(lastResult.stderr || "").slice(-1200),
      stdout: String(lastResult.stdout || "").slice(-1200),
      summary: summarizeProducerProofToolResult({ benchmark, phase: source, result: lastResult, error: lastError }),
    } : null,
    candidateDemoted: benchmark === "swe" ? attempts.some((a) => a && a.candidateDemoted) : false,
    evidencePromoted,
    error: lastError,
    outcome,
    mesh,
    verifiedCandidateQueued: verified,
    candidates: state.CANDIDATES.length,
  });
  console.log("[omega-org] PRODUCER-PROOF " + source + " result " + benchmark + " " + task.id + " ok=" + outcome.ok + " verified=" + verified + " candidates=" + state.CANDIDATES.length + (lastError ? " error=" + lastError : "") + ".");
  if (benchmark === "tb2" && outcome.needsRetry && tb2ProducerProofSemanticWeak(outcome) && !currentTaskCellAborted()) {
    const repair = await repairSemanticWeakTb2ProducerProof(source, { outcome, roleOutcomes, pipeline });
    if (repair && repair.repairAddedCandidate && !hasProducerVerifiedCandidateFor(benchmark, task.id) && !currentTaskCellAborted()) {
      return await runProducerProofAutoSmokeForCurrentCandidates(source + "-post-semantic-weak-repair", { pipeline, roleOutcomes });
    }
  }
  return outcome;
}
  return { repairSemanticWeakTb2ProducerProof, runProducerProofAutoSmokeForCurrentCandidates, tb2ProducerProofSemanticWeak };
}
