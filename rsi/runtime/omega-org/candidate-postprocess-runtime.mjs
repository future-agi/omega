export function createCandidatePostprocessRuntime(dependencies, state) {
  const {
    MATRIX_V2,
    TEAM_ID,
    _withTimeout,
    appendOrgAudit,
    candidatePostprocessDecision,
    candidateProducerProofBackoffDecision,
    candidateProducerProofPostprocessDecision,
    candidateTriangulationDispatchDecision,
    isHeavyRuntimeBenchmark,
    resolve,
    rotationRuntimeFailurePolicy,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("candidate postprocess state is required");

function deferTaskDispose(fn) { if (typeof fn === "function") state.TASK_DISPOSERS.push(fn); }
async function drainTaskDisposers() {
  const ds = state.TASK_DISPOSERS.splice(0);
  for (const d of ds.reverse()) { try { await d(); } catch {} }
}

function currentCandidatePostprocessCommitteeContext() {
  const rt = state.CURRENT_CELL_COMMITTEE_RUNTIME;
  if (!rt || !rt.active || !(state.CURRENT_TASK && state.CURRENT_TASK.id)) return null;
  if (String(rt.taskId || "") !== String(state.CURRENT_TASK.id || "")) return null;
  if (String(rt.benchmark || "") !== String(state.CURRENT_TASK.benchmark || "")) return null;
  return rt;
}

function setCellCommitteeRuntimePhase(phase, patch = {}) {
  const benchmark = (patch && patch.benchmark) || (state.CURRENT_TASK && state.CURRENT_TASK.benchmark) || "";
  const taskId = (patch && patch.taskId) || (state.CURRENT_TASK && state.CURRENT_TASK.id) || "";
  if (!benchmark || !taskId) return null;
  state.CURRENT_CELL_COMMITTEE_RUNTIME = {
    ...(state.CURRENT_CELL_COMMITTEE_RUNTIME || {}),
    ...patch,
    active: true,
    phase: String(phase || "running"),
    benchmark,
    taskId,
  };
  return state.CURRENT_CELL_COMMITTEE_RUNTIME;
}

function clearCellCommitteeRuntime(task = null) {
  if (task && state.CURRENT_CELL_COMMITTEE_RUNTIME) {
    if (String(state.CURRENT_CELL_COMMITTEE_RUNTIME.taskId || "") !== String(task.id || "")) return false;
    if (String(state.CURRENT_CELL_COMMITTEE_RUNTIME.benchmark || "") !== String(task.benchmark || "")) return false;
  }
  state.CURRENT_CELL_COMMITTEE_RUNTIME = null;
  return true;
}

function deferCandidatePostprocessIfNeeded(source = "candidate") {
  const benchmark = state.CURRENT_TASK && state.CURRENT_TASK.benchmark;
  const decision = candidatePostprocessDecision({
    source,
    benchmark,
    candidateCount: Array.isArray(state.CANDIDATES) ? state.CANDIDATES.length : 0,
    committee: currentCandidatePostprocessCommitteeContext(),
    env: process.env,
  });
  if (!decision || decision.action !== "defer") return false;
  state.CANDIDATE_POSTPROCESS_DEFERRED = true;
  const key = [
    decision.source,
    decision.benchmark,
    state.CURRENT_TASK && state.CURRENT_TASK.id,
    decision.candidateCount,
    decision.committee && decision.committee.phase,
  ].join("|");
  if (key !== state.CANDIDATE_POSTPROCESS_LAST_DEFER_KEY) {
    state.CANDIDATE_POSTPROCESS_LAST_DEFER_KEY = key;
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "candidate-postprocess-deferred",
        protocol: decision.protocol,
        benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        source,
        reason: decision.reason,
        candidateCount: decision.candidateCount,
        committee: decision.committee,
      });
    } catch {}
  }
  if (process.env.OMEGA_ORG_DEBUG) {
    try { console.log("[omega-org] CANDIDATE-POSTPROCESS defer " + benchmark + " " + (state.CURRENT_TASK && state.CURRENT_TASK.id) + " source=" + source + " candidates=" + decision.candidateCount + " phase=" + (decision.committee && decision.committee.phase || "")); } catch {}
  }
  return true;
}

function currentProducerProofPipeline() {
  if (state.CURRENT_CELL_COMMITTEE && Array.isArray(state.CURRENT_CELL_COMMITTEE.pipeline) && state.CURRENT_CELL_COMMITTEE.pipeline.length) {
    return state.CURRENT_CELL_COMMITTEE.pipeline.map((p) => p && p.roleId).filter(Boolean);
  }
  if (state.CURRENT_ACTIVE_ROLE_SPEC && Array.isArray(state.CURRENT_ACTIVE_ROLE_SPEC.roleIds) && state.CURRENT_ACTIVE_ROLE_SPEC.roleIds.length) {
    return state.CURRENT_ACTIVE_ROLE_SPEC.roleIds.slice();
  }
  return state.ROSTER_IDS.slice();
}

function currentProducerProofTool(name) {
  const wanted = String(name || "");
  return (Array.isArray(state.CURRENT_DELEGATE_SHARED_TOOLS) ? state.CURRENT_DELEGATE_SHARED_TOOLS : [])
    .find((t) => state.toolNameOfDef(t) === wanted) || null;
}

function auditCommitteeProducerProofDecision(decision, extra = {}) {
  if (!decision) return;
  const key = [
    decision.action,
    decision.reason,
    decision.benchmark,
    state.CURRENT_TASK && state.CURRENT_TASK.id,
    decision.candidateCount,
    extra.toolName || "",
  ].join("|");
  if (key === state.COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY && process.env.OMEGA_ORG_DEBUG !== "1") return;
  state.COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY = key;
  try {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "committee-producer-proof-postprocess",
      benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
      task: state.CURRENT_TASK && state.CURRENT_TASK.id,
      team: TEAM_ID,
      decision,
      ...extra,
    });
  } catch {}
}

function scheduleCommitteeProducerProofIfNeeded(source = "candidate") {
  const task = state.CURRENT_TASK;
  const benchmark = task && String(task.benchmark || "").toLowerCase();
  const proofToolName = benchmark === "tb2" ? "run_task_smoke" : (benchmark === "swe" ? "run_command" : "");
  const decision = candidateProducerProofPostprocessDecision({
    source,
    benchmark,
    candidateCount: Array.isArray(state.CANDIDATES) ? state.CANDIDATES.length : 0,
    lastCandidateCount: state.COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT,
    committee: currentCandidatePostprocessCommitteeContext(),
    producerVerified: !!(task && state.hasProducerVerifiedCandidateFor(benchmark, task.id)),
    won: state.WON_THIS_TASK,
    inFlight: state.COMMITTEE_PRODUCER_PROOF_IN_FLIGHT,
    env: process.env,
  });
  if (!decision || decision.action !== "run") {
    if (decision && process.env.OMEGA_ORG_DEBUG === "1") auditCommitteeProducerProofDecision(decision, { source });
    return false;
  }
  const backoff = candidateProducerProofBackoffDecision({
    benchmark,
    taskId: task && task.id,
    candidateCount: Array.isArray(state.CANDIDATES) ? state.CANDIDATES.length : 0,
    lastAttempt: state.COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE,
    env: process.env,
  });
  if (backoff && backoff.action === "skip") {
    auditCommitteeProducerProofDecision({ ...decision, action: "skip", reason: backoff.reason, backoff }, { source, toolName: proofToolName });
    return false;
  }
  const proofTool = proofToolName ? currentProducerProofTool(proofToolName) : null;
  if (!proofTool) {
    auditCommitteeProducerProofDecision({ ...decision, action: "skip", reason: "producer-proof-tool-unavailable" }, { source, toolName: proofToolName });
    return false;
  }
  const runTaskId = String(task.id || "");
  const runBenchmark = benchmark;
  const runCandidateCount = state.CANDIDATES.length;
  const runPipeline = currentProducerProofPipeline();
  state.COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT = runCandidateCount;
  state.COMMITTEE_PRODUCER_PROOF_IN_FLIGHT = true;
  auditCommitteeProducerProofDecision(decision, { source, toolName: proofToolName, scheduled: true });
  const p = new Promise((resolve) => setTimeout(resolve, 0))
    .then(async () => {
      if (!(state.CURRENT_TASK && String(state.CURRENT_TASK.id || "") === runTaskId && String(state.CURRENT_TASK.benchmark || "").toLowerCase() === runBenchmark)) {
        return { ok: false, skipped: true, reason: "stale-task" };
      }
      const result = await state.runProducerProofAutoSmokeForCurrentCandidates("committee-candidate-auto-smoke", {
        pipeline: runPipeline,
        roleOutcomes: [],
      });
      const finding = String(result && result.finding || "");
      if (result && result.producerProof === true) {
        state.COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE = null;
      } else if (/strength=structural|structural-public-smoke|candidateQueued=false/i.test(finding + " " + String(result && result.reason || ""))) {
        state.COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE = {
          benchmark: runBenchmark,
          taskId: runTaskId,
          candidateCount: runCandidateCount,
          tsMs: Date.now(),
          producerProof: !!(result && result.producerProof),
          candidateQueued: false,
          reason: String(result && result.reason || "").slice(0, 240),
          finding: finding.slice(0, 1000),
        };
      }
      return result;
    })
    .catch((e) => {
      const msg = String(e && e.message ? e.message : e).slice(0, 240);
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "committee-producer-proof-postprocess-error",
          benchmark: runBenchmark,
          task: runTaskId,
          team: TEAM_ID,
          source,
          reason: msg,
          candidateCount: runCandidateCount,
        });
      } catch {}
      return { ok: false, error: msg };
    })
    .finally(() => {
      state.COMMITTEE_PRODUCER_PROOF_IN_FLIGHT = false;
      if (state.COMMITTEE_PRODUCER_PROOF_PROMISE === p) state.COMMITTEE_PRODUCER_PROOF_PROMISE = null;
    });
  state.COMMITTEE_PRODUCER_PROOF_PROMISE = p;
  return true;
}

async function awaitCommitteeProducerProofBeforeOracle(source = "pre-oracle") {
  const p = state.COMMITTEE_PRODUCER_PROOF_PROMISE;
  if (!p) return false;
  const benchmark = state.CURRENT_TASK && state.CURRENT_TASK.benchmark;
  const wall = Math.max(1000, Number(process.env.OMEGA_ORG_COMMITTEE_PRODUCER_PROOF_AWAIT_MS || process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE_MS || (isHeavyRuntimeBenchmark(benchmark) ? 180000 : 60000)));
  try {
    await _withTimeout("committee-producer-proof:" + source, wall, () => p);
    return true;
  } catch (e) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "committee-producer-proof-await-error",
        benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        source,
        reason: String(e && e.message ? e.message : e).slice(0, 240),
      });
    } catch {}
    return false;
  }
}

async function maybeEarlyCertifyQueuedCandidate(source = "candidate") {
  try {
    const benchmark = state.CURRENT_TASK && state.CURRENT_TASK.benchmark;
    if (state.EXIT_AFTER_TASK_REASON) return false;
    if (!benchmark || !state.ORACLES[benchmark] || process.env.OMEGA_ORG_EARLY_CERTIFY !== "1") return false;
    if (state.TASK_ABORT_LEDGER_IN_PROGRESS) return false;
    if (process.env.OMEGA_ORG_PASS_AT_1 !== "0") return false;   // PASS@1: grading each candidate as it arrives (first-to-pass wins) is pass@k across time — forbid it
    if (state.WON_THIS_TASK || state.EARLY_CERTIFY_IN_FLIGHT || state.CANDIDATES.length <= state.LAST_EARLY_GRADED_COUNT) return false;
    state.LAST_EARLY_GRADED_COUNT = state.CANDIDATES.length;
    state.EARLY_CERTIFY_IN_FLIGHT = true;
    state.IN_EARLY_CERTIFY = true;
    try {
      if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] EARLY-CERTIFY queued candidate via " + source + " (" + benchmark + " " + (state.CURRENT_TASK && state.CURRENT_TASK.id) + ") count=" + state.CANDIDATES.length);
      const verdict = await state.verifyNode();
      if (verdict && verdict.ok) state.WON_THIS_TASK = true;
      return !!(verdict && verdict.ok);
    } finally {
      state.IN_EARLY_CERTIFY = false;
      state.EARLY_CERTIFY_IN_FLIGHT = false;
    }
  } catch (e) {
    try { console.log("[omega-org] EARLY-CERTIFY error via " + source + ": " + String(e && e.message ? e.message : e).slice(0, 140)); } catch {}
    return false;
  }
}

async function maybeTriangulateQueuedCandidate(source = "candidate") {
  const benchmark = state.CURRENT_TASK && state.CURRENT_TASK.benchmark;
  if (state.EXIT_AFTER_TASK_REASON) return false;
  if (!benchmark || process.env.OMEGA_ORG_TRIANGULATE === "0") return false;
  if (state.TASK_ABORT_LEDGER_IN_PROGRESS) return false;
  if (state.WON_THIS_TASK || state.TRIANGULATED || state.TRIANGULATION_IN_FLIGHT || !state.CANDIDATES.length) return false;
  const _triDispatch = candidateTriangulationDispatchDecision({
    benchmark,
    source,
    rotationAction: rotationCandidateTriangulationAction(benchmark),
    env: process.env,
  });
  if (!_triDispatch.shouldRun) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "candidate-triangulation-dispatch",
        benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        source,
        decision: _triDispatch,
        candidates: state.CANDIDATES.length,
      });
    } catch {}
    if (process.env.OMEGA_ORG_DEBUG || isHeavyRuntimeBenchmark(benchmark)) {
      console.log("[omega-org] SKIP-TRIANGULATION via " + source + " (" + benchmark + " " + (state.CURRENT_TASK && state.CURRENT_TASK.id) + ") reason=" + _triDispatch.reason + " candidates=" + state.CANDIDATES.length);
    }
    return false;
  }
  state.TRIANGULATED = true;
  state.TRIANGULATION_IN_FLIGHT = true;
  try {
    console.log("[omega-org] TRIANGULATION queued candidate via " + source + " (" + benchmark + " " + (state.CURRENT_TASK && state.CURRENT_TASK.id) + ") candidates=" + state.CANDIDATES.length);
    await state.runTriangulation(state.CURRENT_TASK, benchmark);
    return true;
  } catch (e) {
    state.TRIANGULATED = false;
    try { console.log("[omega-org] TRIANGULATION error via " + source + ": " + String(e && e.message ? e.message : e).slice(0, 140)); } catch {}
    return false;
  } finally {
    state.TRIANGULATION_IN_FLIGHT = false;
  }
}

function exitOnMemberWallEnabled(benchmark) {
  if (rotationMemberWallImmediateExit(benchmark)) return true;
  return MATRIX_V2 &&
    process.env.OMEGA_ORG_EXIT_ON_MEMBER_WALL !== "0" &&
    ["gaia", "finance", "arc"].includes(String(benchmark || "").toLowerCase());
}

function exitOnFinalizerTimeoutEnabled(benchmark) {
  const b = String(benchmark || "").toLowerCase();
  if (MATRIX_V2 && ["gaia", "finance"].includes(b)) {
    return process.env.OMEGA_ORG_EXIT_ON_SHORT_FINALIZER_TIMEOUT === "1";
  }
  return MATRIX_V2 &&
    process.env.OMEGA_ORG_EXIT_ON_FINALIZER_TIMEOUT !== "0" &&
    ["arc"].includes(b);
}

function rotationFinalizerTimeoutAction(benchmark) {
  try {
    return rotationRuntimeFailurePolicy({ matrixV2: MATRIX_V2, benchmark, env: process.env }).finalizerTimeoutAction;
  } catch {
    return "runtime-default";
  }
}

function rotationCandidateTriangulationAction(benchmark) {
  try {
    return rotationRuntimeFailurePolicy({ matrixV2: MATRIX_V2, benchmark, env: process.env }).candidateTriangulationAction || "runtime-default";
  } catch {
    return "runtime-default";
  }
}

function rotationMemberWallNoCandidateAction(benchmark) {
  try {
    return rotationRuntimeFailurePolicy({ matrixV2: MATRIX_V2, benchmark, env: process.env }).memberWallNoCandidateAction || "runtime-default";
  } catch {
    return "runtime-default";
  }
}

function rotationMemberWallExitAfterLedger(benchmark) {
  try {
    return !!rotationRuntimeFailurePolicy({ matrixV2: MATRIX_V2, benchmark, env: process.env }).memberWallExitAfterLedger;
  } catch {
    return false;
  }
}

function rotationMemberWallImmediateExit(benchmark) {
  try {
    return !!rotationRuntimeFailurePolicy({ matrixV2: MATRIX_V2, benchmark, env: process.env }).memberWallImmediateExit;
  } catch {
    return false;
  }
}

function isMemberWallCaptureText(value) {
  return /^\[member\s+.+?\s+ended:\s+member wall \d+ms\]/i.test(String(value || ""));
}

async function afterCandidateQueued(source = "candidate") {
  scheduleCommitteeProducerProofIfNeeded(source);
  if (deferCandidatePostprocessIfNeeded(source)) return false;
  const won = await maybeEarlyCertifyQueuedCandidate(source);
  if (!won) await maybeTriangulateQueuedCandidate(source);
  return won;
}
function scheduleAfterCandidateQueued(source = "candidate") {
  if (process.env.OMEGA_ORG_ADAPTER_CANDIDATE_POSTPROCESS === "0") return;
  scheduleCommitteeProducerProofIfNeeded(source);
  if (deferCandidatePostprocessIfNeeded(source)) return;
  const p = new Promise((resolve) => setTimeout(resolve, 0))
    .then(() => afterCandidateQueued(source))
    .catch((e) => {
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "candidate-postprocess-error",
          benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          team: TEAM_ID,
          source,
          reason: String(e && e.message ? e.message : e).slice(0, 240),
        });
      } catch {}
      return false;
    })
    .finally(() => {
      if (state.CANDIDATE_POSTPROCESS_PROMISE === p) state.CANDIDATE_POSTPROCESS_PROMISE = null;
    });
  state.CANDIDATE_POSTPROCESS_PROMISE = p;
}
async function awaitCandidatePostprocessBeforeOracle(source = "pre-oracle") {
  if (process.env.OMEGA_ORG_AWAIT_CANDIDATE_POSTPROCESS === "0") return false;
  const benchmark = state.CURRENT_TASK && state.CURRENT_TASK.benchmark;
  if (!benchmark || !state.CANDIDATES.length) return false;
  await awaitCommitteeProducerProofBeforeOracle(source);
  const wall = Math.max(1000, Number(process.env.OMEGA_ORG_CANDIDATE_POSTPROCESS_WALL_MS || (isHeavyRuntimeBenchmark(benchmark) ? 180000 : 60000)));
  let won = false;
  try {
    if (process.env.OMEGA_ORG_TRIANGULATE !== "0") {
      const runFresh = state.CANDIDATE_POSTPROCESS_DEFERRED || !state.CANDIDATE_POSTPROCESS_PROMISE;
      if (state.CANDIDATE_POSTPROCESS_DEFERRED) state.CANDIDATE_POSTPROCESS_DEFERRED = false;
      const p = runFresh ? afterCandidateQueued(source) : state.CANDIDATE_POSTPROCESS_PROMISE;
      won = !!(await _withTimeout("candidate-postprocess:" + source, wall, () => p));
    }
    if (!won && process.env.OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR !== "0") {
      const repair = await state.runCandidateArtifactRepairBeforeOracle(source + "-candidate-artifact-repair");
      return !!(repair && repair.ok);
    }
    return won;
  } catch (e) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "candidate-postprocess-error",
        benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        source,
        reason: String(e && e.message ? e.message : e).slice(0, 240),
      });
    } catch {}
    return false;
  }
}
  return { afterCandidateQueued, awaitCandidatePostprocessBeforeOracle, clearCellCommitteeRuntime, currentProducerProofTool, deferTaskDispose, drainTaskDisposers, exitOnFinalizerTimeoutEnabled, exitOnMemberWallEnabled, isMemberWallCaptureText, maybeEarlyCertifyQueuedCandidate, maybeTriangulateQueuedCandidate, rotationFinalizerTimeoutAction, rotationMemberWallExitAfterLedger, rotationMemberWallImmediateExit, rotationMemberWallNoCandidateAction, scheduleAfterCandidateQueued, scheduleCommitteeProducerProofIfNeeded, setCellCommitteeRuntimePhase };
}
