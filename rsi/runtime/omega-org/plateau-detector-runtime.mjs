export function createPlateauDetectorRuntime(dependencies, state) {
  const {
    TEAM_ID,
    _rawRotDetector,
    appendOrgAudit,
    artifactProgressRotSignal,
    hasProducerVerifiedCandidateFor,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("plateau detector runtime state is required");

const rotDetector = { inspect: (i) => {
  try {
    const tr = i && i.toolResult;
    const content = tr && tr.content;
    if (process.env.OMEGA_ORG_ARC_AUTOSUBMIT !== "0" && state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "arc" &&
      tr && tr.ok && tr.name === "propose_solution" && content && typeof content === "object" &&
      content.accepted === true && Number(content.candidateCount || state.CANDIDATES.length || 0) > 0) {
      return {
        protocol: "omega-context-rot-signal/v0",
        kind: "plan_divergence",
        toolCallId: i.toolCallId,
        toolName: tr.name,
        turn: i.turn,
        disposition: "halt_needs_review",
        detail: "ARC candidate has been queued; halt this member so the execution oracle can grade it immediately.",
        evidence: { candidateCount: content.candidateCount || state.CANDIDATES.length, accepted: true },
      };
    }
	    if (process.env.OMEGA_ORG_ARC_AUTOSUBMIT !== "0" && state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "arc" &&
	      tr && tr.ok && tr.name === "run_python" && content && typeof content === "object" &&
	      content.candidateQueued === true && Number(content.candidateCount || state.CANDIDATES.length || 0) > 0) {
	      return {
        protocol: "omega-context-rot-signal/v0",
        kind: "plan_divergence",
        toolCallId: i.toolCallId,
        toolName: tr.name,
        turn: i.turn,
        disposition: "halt_needs_review",
        detail: "ARC run_python produced a train-passing candidate and queued it; halt so the execution oracle can grade it.",
	        evidence: { candidateCount: content.candidateCount || state.CANDIDATES.length, autoProposed: content.autoProposed || true },
	      };
	    }
	    if (process.env.OMEGA_ORG_ARC_STOP_REPEATED_RUNPY !== "0" && state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "arc" &&
	      tr && tr.ok && tr.name === "run_python" && content && typeof content === "object" &&
	      content.arcNoProgressStopSuggested === true) {
	      return {
	        protocol: "omega-context-rot-signal/v0",
	        kind: "plan_divergence",
	        toolCallId: i.toolCallId,
	        toolName: tr.name,
	        turn: i.turn,
	        disposition: "halt_needs_review",
	        detail: "ARC member has repeated run_python without queueing a train-passing candidate; halt and let the scheduler salvage/grade the last solver attempt.",
	        evidence: { runs: content.arcRunPythonRuns || null, solveSeen: content.arcSolveCandidates || null },
	      };
	    }
    // SWE stand-down (mirrors the TB2 producer-smoke gate below): halt ONLY when the member has
    // VERIFIED its fix — ran run_command WITH the patch applied and it exited 0 (its reproduction/tests pass on
    // the patched code). A patch that merely APPLIES (check_patch_applies/make_patch) is NOT a reason to stand
    // down — that was the bug that capped swe at ~0.09 (submitting first well-formed diff, never test-verifying,
    // while the model's own baseline that reproduces+tests+iterates scores far higher). make_patch/check_patch_applies
    // still queue a FALLBACK candidate, but the member keeps iterating until run_command confirms the fix.
    if (process.env.OMEGA_ORG_SWE_AUTOSUBMIT !== "0" && state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe" &&
      tr && tr.ok && tr.name === "run_command" && content && typeof content === "object" &&
      content.verified === true && content.candidateQueued === true) {
      return {
        protocol: "omega-context-rot-signal/v0",
        kind: "plan_divergence",
        toolCallId: i.toolCallId,
        toolName: tr.name,
        turn: i.turn,
        disposition: "halt_needs_review",
        detail: "SWE patch VERIFIED via run_command (patch applied + command exited 0) and queued; halt this member so the execution oracle can grade the test-passing patch.",
        evidence: { candidateCount: content.candidateCount || state.CANDIDATES.length, exitCode: content.exitCode },
      };
    }
    if (process.env.OMEGA_ORG_TB2_AUTOSUBMIT !== "0" && state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "tb2" &&
      tr && tr.ok && tr.name === "run_task_smoke" && content && typeof content === "object" &&
      content.ok === true && content.candidateQueued === true && content.tb2Verified === true &&
      hasProducerVerifiedCandidateFor("tb2", state.CURRENT_TASK.id)) {
      return {
        protocol: "omega-context-rot-signal/v0",
        kind: "plan_divergence",
        toolCallId: i.toolCallId,
        toolName: tr.name,
        turn: i.turn,
        disposition: "halt_needs_review",
        detail: "TB2 producer smoke passed and queued a verified work-container candidate; halt this member so the execution oracle can grade it.",
        evidence: { candidateCount: content.candidateCount || state.CANDIDATES.length, exitCode: content.exitCode, duplicate: !!content.duplicate },
      };
    }
    const artifactSignal = artifactProgressRotSignal({
      benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
      toolResult: tr,
      toolCallId: i && i.toolCallId,
      turn: i && i.turn,
      candidateCount: state.CANDIDATES.length,
      env: process.env,
    });
    if (artifactSignal) {
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "artifact-progress-guard",
          benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          team: TEAM_ID,
          signal: artifactSignal,
        });
      } catch {}
      return artifactSignal;
    }
    return _rawRotDetector.inspect(i);
  } catch { return undefined; }
} };
  return { rotDetector };
}
