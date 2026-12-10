import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  extractAnswer,
  extractCode,
  extractExplicitAnswer,
  extractPatch,
  extractSolveProgram,
  extractTb2ScriptArtifact,
  looksLikeTb2ScriptArtifact,
} from "./candidate-artifacts.mjs";
import { buildWorkerPromptContext } from "./worker-prompt.mjs";
import { buildWorkerTools } from "./worker-tools.mjs";
import { runCellCommittee } from "./cell-committee-runtime.mjs";
import {
  isMatrixMissionBenchmark,
  matrixMissionActuationVerdict,
  matrixMissionFinalizerInstructions,
  matrixMissionFinalizerPrompt,
  matrixMissionGoalActuationPolicy,
  matrixMissionMaxTurns,
  matrixMissionMemberInstructions,
  matrixMissionToolNamesForGoal,
  renderMatrixSourceAttemptFeedback,
  shouldEscalateMatrixNoActuation,
} from "../../components/matrix-mission-policy.mjs";

export function createWorkerExecutor(dependencies, state) {
  const {
    ADAPTERS,
    ARC_RUNPY_SEEN,
    BRAIN,
    ENV,
    FORGE_SANDBOX_ON,
    HEAVY_RUNTIME_MIN_MS,
    LIVE_REPO,
    M1_TOOLS,
    MATRIX_V2,
    MAXTURNS,
    MISSION,
    MODEL,
    ORACLES,
    ORG_LEDGER,
    PER_SUBTASK_MS,
    PY,
    ROLE_DEFS,
    SANDBOX,
    SMOKE,
    SOL_DIR,
    SOURCE_LINEAGE_LEDGER,
    SOURCE_PATCH_TOOL_ENABLED,
    SOURCE_PROMOTION_LEDGER,
    TEAM_ID,
    TOOL_CONTEXT_SUITABILITY_PROTOCOL,
    _dedupeTools,
    _genomeAllowSet,
    _genomeDenySet,
    _hasNativeToolHealth,
    _isContextUnsuitableTool,
    _isGenomeExcludedTool,
    _isHealthQuarantinedTool,
    _markNativeToolHealth,
    _tb2CurrentWorkContainer,
    _toolId,
    appendMemberWallExitLedger,
    appendOrgAudit,
    appendToolForgeWitness,
    arcRunpyKey,
    arcVisibleTaskPrompt,
    askMatrixTool,
    auditToolResultSummary,
    awaitCandidatePostprocessBeforeOracle,
    brainMemory,
    briefText,
    buildDelegateDiscipline,
    clearCellCommitteeRuntime,
    composeAbortSignal,
    core,
    createImproveTool,
    createMemberContextManager,
    createPyKernel,
    curiosityHintFor,
    currentBestSweCommitteePatch,
    currentExecutingMatrixGoal,
    currentSwePatchPathStatus,
    currentTaskAbortSignal,
    currentTaskCellAborted,
    deferTaskDispose,
    delegateFinalizerSpec,
    delegateTaskBrief,
    demoteSweCandidateAfterProducerProofFailure,
    distilledCrossTaskFailureLessons,
    drainTaskDisposers,
    emitSocietyGenomeRuntimeAudit,
    envFlag,
    ex,
    executeToolDef,
    exitOnFinalizerTimeoutEnabled,
    exitOnMemberWallEnabled,
    failedMemory,
    filterHostPythonTools,
    forgeStore,
    getTok,
    goalKeyOf,
    governance,
    hasGradableCandidateFor,
    hasProducerVerifiedCandidateFor,
    heavyRuntimeMs,
    heavyRuntimeWallMs,
    hostPythonExecutionAllowed,
    isEmptyResult,
    isHeavyRuntimeBenchmark,
    isInfraProviderError,
    isMemberWallCaptureText,
    knowledge,
    lastArcRunPySolve,
    latestPostOracleRepairPrompt,
    loadEditPatterns,
    loadJSONL,
    makeDelegateToMember,
    makeForgeTool,
    makeRequestSpecialist,
    makeRunPython,
    makeToolSearchTools,
    mandateFor,
    matrixCloseFeedbackTool,
    matrixSourceActuationReadyForGoalIds,
    matrixVerdictTool,
    maybeEarlyCertifyQueuedCandidate,
    maybeRunLineageMemberBridge,
    maybeTriangulateQueuedCandidate,
    memoryRender,
    normalizeRoleId,
    observeCuriosityTurn,
    ownTeamLogTailForTask,
    persistSocietyImprovementOrganFindings,
    planSourceRepair,
    promoteSweProducerProofEvidence,
    proposeSolution,
    proposeSourcePatchTool,
    provider,
    pushCandidate,
    queueAdapterCandidate,
    queueTb2RoleWorkContainer,
    readTeamRoomBlock,
    recallInsights,
    recordToolOutcome,
    recordTaskLifecycleOrgan,
    renderEditPatternHints,
    renderSourceEditContractContext,
    renderSourceRepairPrompt,
    renderToolResultsForFinalizer,
    repairSemanticWeakTb2ProducerProof,
    requestPostLedgerExitAfterOracle,
    roomPathForBenchmark,
    rotDetector,
    rotatingOneWaveEnabled,
    rotationFinalizerTimeoutAction,
    rotationMemberTurnCap,
    rotationMemberWallExitAfterLedger,
    rotationMemberWallImmediateExit,
    rotationMemberWallNoCandidateAction,
    rotationTimingDefaults,
    runAgentBounded,
    runArtifactFinalizer,
    runCandidateArtifactRepairBeforeOracle,
    runDelegateArtifactFinalizer,
    runProducerProofAutoSmokeForCurrentCandidates,
    runtimeRecallForTask,
    scheduleCommitteeProducerProofIfNeeded,
    selectRelevantToolPlan,
    sendTaskCellMeshMessages,
    setCellCommitteeRuntimePhase,
    sharedConsciousnessBlock,
    shouldForceFinalizeSubtask,
    sleep,
    stableKeyHash,
    taskInputHash,
    tb2CandidateSemanticWeak,
    tb2ProducerProofSemanticWeak,
    tb2WorkContainerArtifactProof,
    tb2WorkContainerExists,
    tool,
    toolHealth,
    toolNameOfDef,
    toolResultsHaveAnswerSignal,
    traceSink,
    verifyNode,
    withOmegaMemberMemory,
    wrapToolsWithArtifactProgressGuard,
    wrapToolsWithToolForgePreflight,
    wrapToolsWithToolForgeWitness,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("worker runtime state is required");

return async function workerExecutor({ subtaskId, objective, assignee, meshInbox }) {
  const task = state.CURRENT_TASK;
  if (currentTaskCellAborted()) {
    return "[task cell already reached a terminal oracle verdict; worker standing down]";
  }
  if (task && task.benchmark === "arc" && state.WON_THIS_TASK && state.LAST_VERIFY && state.LAST_VERIFY.ok) {
    return "[arc task already execution-proven; worker standing down]";
  }
  // SWE worker stand-down. Two regimes, flag-selected, NEITHER ever touches tb2/gaia/arc:
  //  • OMEGA_SWE_REQUIRE_VERIFY=1 (set in the SWE run config; DEFAULT-OFF so the live fleet is unchanged): require an
  //    EXECUTION-PROVEN win — the bridge-owned oracle (verifyNode via early-certify) ran the hidden tests in docker and
  //    returned ok. This is the SAME honest gate the arc path uses at L3397 (WON_THIS_TASK && LAST_VERIFY.ok), NOT a
  //    self-report. A patch that merely APPLIES CLEAN (the old SWE_CLEAN_PATCH_QUEUED_TASK shortcut) no longer stands
  //    workers down — an apply-clean-but-test-FAILING patch must not silence the other diverse workers (self-verification
  //    has ~0 diversity with the producer; only external execution may collapse the search).
  //  • default (flag off): preserve the prior clean-apply autosubmit behavior verbatim, so the 19 live teams are byte-
  //    for-byte unaffected on respawn.
  if (process.env.OMEGA_ORG_SWE_AUTOSUBMIT !== "0" && task && task.benchmark === "swe") {
    if (process.env.OMEGA_SWE_REQUIRE_VERIFY === "1") {
      if (state.WON_THIS_TASK && state.LAST_VERIFY && state.LAST_VERIFY.ok && state.CANDIDATES.some((c) => c && c.patch)) {
        return "[swe patch oracle-verified (hidden tests passed in docker); worker standing down]";
      }
	    } else if (hasProducerVerifiedCandidateFor("swe", task.id)) {
	      return "[swe producer-verified patch already queued for oracle; worker standing down]";
	    }
	  }
	  if (process.env.OMEGA_ORG_TB2_AUTOSUBMIT !== "0" && task && task.benchmark === "tb2" &&
	    hasProducerVerifiedCandidateFor("tb2", task.id)) {
	    return "[tb2 producer-verified work container already queued for oracle; worker standing down]";
	  }
  state.WORKED_ASSIGNEES.add(assignee);   // record every distinct assignee the tree staffs (round-robin over the roster → distinct workers per node)
  const {
    prompt,
    taskBlock,
    failBlock: _failBlock,
    insightBlock: _insightBlock,
    toolUsePressure: _toolUsePressure,
    toolForgePreflight: _toolForgePreflight,
  } = await buildWorkerPromptContext({
    task,
    subtaskId,
    objective,
    assignee,
    meshInbox,
    ARC_RUNPY_SEEN,
    CANDIDATES: state.CANDIDATES,
    CURRENT_CELL_COMMITTEE: state.CURRENT_CELL_COMMITTEE,
    CURRENT_CELL_COMMITTEE_PROMPT: state.CURRENT_CELL_COMMITTEE_PROMPT,
    CURRENT_TASK_BATCH_PROMPT: state.CURRENT_TASK_BATCH_PROMPT,
    WON_THIS_TASK: state.WON_THIS_TASK,
    WORKED_ASSIGNEES: state.WORKED_ASSIGNEES,
    meshBus: state.meshBus,
  }, {
    ADAPTERS,
    BRAIN,
    MISSION,
    ORG_LEDGER,
    ROLE_DEFS,
    TEAM_ID,
    appendOrgAudit,
    arcRunpyKey,
    arcVisibleTaskPrompt,
    brainMemory,
    core,
    curiosityHintFor,
    distilledCrossTaskFailureLessons,
    failedMemory,
    forgeStore,
    goalKeyOf,
    governance,
    knowledge,
    latestPostOracleRepairPrompt,
    mandateFor,
    memoryRender,
    normalizeRoleId,
    readTeamRoomBlock,
    recallInsights,
    roomPathForBenchmark,
    sharedConsciousnessBlock,
    stableKeyHash,
    taskInputHash,
    tb2CandidateSemanticWeak,
    toolHealth,
  });

  const _memberBenchmark = task && task.benchmark;
  const _memberHostPythonAllowed = hostPythonExecutionAllowed(_memberBenchmark);
  const kernel = _memberHostPythonAllowed ? createPyKernel(PY, SANDBOX) : null;
  let captured = "";
  let _curiosityToolNames = [];
  const _candidateCountBefore = state.CANDIDATES.length;
  const _disposers = [];
  let _memberWallExit = false;
  let _memberWallExitMessage = "";
  let _memberRunOutput = null;
  try {
    const {
      tools,
      delegateSharedTools,
      requestSpecialistTool,
      bench: _bench,
      curiosityToolNames: _assembledCuriosityToolNames,
    } = await buildWorkerTools({
      task,
      assignee,
      objective,
      taskBlock,
      failBlock: _failBlock,
      insightBlock: _insightBlock,
      memberBenchmark: _memberBenchmark,
      memberHostPythonAllowed: _memberHostPythonAllowed,
      kernel,
      disposers: _disposers,
      subtaskId,
      toolUsePressure: _toolUsePressure,
      toolForgePreflight: _toolForgePreflight,
    }, {
      ADAPTERS,
      ENV,
      FORGE_SANDBOX_ON,
      M1_TOOLS,
      PY,
      SANDBOX,
      SOURCE_PATCH_TOOL_ENABLED,
      TOOL_CONTEXT_SUITABILITY_PROTOCOL,
      USED_FORGED_THIS_TASK: state.USED_FORGED_THIS_TASK,
      _dedupeTools,
      _forgeSandbox: state._forgeSandbox,
      _forgeSandboxRoot: state._forgeSandboxRoot,
      _genomeAllowSet,
      _genomeDenySet,
      _hasNativeToolHealth,
      _isContextUnsuitableTool,
      _isGenomeExcludedTool,
      _isHealthQuarantinedTool,
      _markNativeToolHealth,
      _toolId,
      appendOrgAudit,
      appendToolForgeWitness,
      askMatrixTool,
      createImproveTool,
      createPyKernel,
      currentBestSweCommitteePatch,
      currentExecutingMatrixGoal,
      filterHostPythonTools,
      forge: state.forge,
      getTok,
      isEmptyResult,
      makeDelegateToMember,
      makeForgeTool,
      makeRequestSpecialist,
      makeRunPython,
      makeToolSearchTools,
      matrixCloseFeedbackTool,
      matrixVerdictTool,
      proposeSolution,
      proposeSourcePatchTool,
      provider,
      queueAdapterCandidate,
      recordToolOutcome,
      scheduleCommitteeProducerProofIfNeeded,
      selectRelevantToolPlan,
      setCurrentDelegateSharedTools: (value) => { state.CURRENT_DELEGATE_SHARED_TOOLS = value; },
      tool,
      toolHealth,
      wrapToolsWithArtifactProgressGuard,
      wrapToolsWithToolForgePreflight,
      wrapToolsWithToolForgeWitness,
    });
    _curiosityToolNames = _assembledCuriosityToolNames;
    const _committeeResult = await runCellCommittee({
      task,
      assignee,
      bench: _bench,
      delegateSharedTools,
      requestSpecialistTool,
      toolUsePressure: _toolUsePressure,
      CANDIDATES: state.CANDIDATES,
      CURRENT_CELL_COMMITTEE: state.CURRENT_CELL_COMMITTEE,
      CURRENT_CELL_SCHEDULE: state.CURRENT_CELL_SCHEDULE,
      CURRENT_TASK_BATCH_STATS: state.CURRENT_TASK_BATCH_STATS,
      ORACLES,
      REJECTED_CANDIDATE_ARTIFACTS: state.REJECTED_CANDIDATE_ARTIFACTS,
      WORKED_ASSIGNEES: state.WORKED_ASSIGNEES,
    }, {
      TEAM_ID,
      _tb2CurrentWorkContainer,
      appendMemberWallExitLedger,
      appendOrgAudit,
      awaitCandidatePostprocessBeforeOracle,
      clearCellCommitteeRuntime,
      currentSwePatchPathStatus,
      currentTaskCellAborted,
      delegateTaskBrief,
      demoteSweCandidateAfterProducerProofFailure,
      emitSocietyGenomeRuntimeAudit,
      envFlag,
      executeToolDef,
      hasGradableCandidateFor,
      hasProducerVerifiedCandidateFor,
      isHeavyRuntimeBenchmark,
      makeDelegateToMember,
      meshBus: state.meshBus,
      normalizeRoleId,
      ownTeamLogTailForTask,
      promoteSweProducerProofEvidence,
      queueTb2RoleWorkContainer,
      recordTaskLifecycleOrgan,
      repairSemanticWeakTb2ProducerProof,
      requestPostLedgerExitAfterOracle,
      runCandidateArtifactRepairBeforeOracle,
      runDelegateArtifactFinalizer,
      runProducerProofAutoSmokeForCurrentCandidates,
      sendTaskCellMeshMessages,
      setCellCommitteeRuntimePhase,
      tb2ProducerProofSemanticWeak,
      tb2WorkContainerArtifactProof,
      tb2WorkContainerExists,
      toolNameOfDef,
      verifyNode,
    }, {
      get cellCommitteeStaffedTask() { return state.CELL_COMMITTEE_STAFFED_TASK; },
      set cellCommitteeStaffedTask(value) { state.CELL_COMMITTEE_STAFFED_TASK = value; },
      get currentTask() { return state.CURRENT_TASK; },
      get exitAfterTaskReason() { return state.EXIT_AFTER_TASK_REASON; },
      get wonThisTask() { return state.WON_THIS_TASK; },
    });
    if (_committeeResult !== undefined) return _committeeResult;
    // HARD PER-MEMBER WALL through the reusable bounded runner. It revokes stale tools/providers when
    // the member wall fires, so abandoned model streams cannot keep mutating after the scheduler moves on.
    // NO tight per-member TIME limit either: the member wall is a safety valve (heavy swe/tb2 explore real repos/terminals
    // → 6h by default; short-answer benchmarks obey the fleet perSubtaskMs/light-wall setting) so a member does not get cut off mid-work. A productive member ends by calling
    // propose_solution (synchronously deposited to CANDIDATES); the REAL stop is ENTROPY PLATEAU + SUCCESS, not the clock.
    const _heavyMember = task && isHeavyRuntimeBenchmark(task.benchmark);
    const _lightWallMs = Number(process.env.OMEGA_ORG_LIGHT_WALL_MS || PER_SUBTASK_MS || 240000);
    const _arcWallMs = Number(process.env.OMEGA_ORG_ARC_WALL_MS || _lightWallMs || PER_SUBTASK_MS || 240000);
    const _rotationTiming = rotatingOneWaveEnabled({ matrixV2: MATRIX_V2, benchmark: _bench, env: process.env }) ? rotationTimingDefaults({ benchmark: _bench, env: process.env }) : null;
	    const _baseWallMs = SMOKE ? PER_SUBTASK_MS : (_heavyMember ? heavyRuntimeWallMs() : (_bench === "arc" ? Math.max(30000, _arcWallMs) : Math.max(PER_SUBTASK_MS, _lightWallMs)));
    const _wallMs = _rotationTiming ? Math.max(_baseWallMs, _rotationTiming.memberWallMs) : _baseWallMs;
	    const _gaiaMinTurns = MATRIX_V2 ? 8 : 20;
	    const _matrixGoalForTurnPolicy = isMatrixMissionBenchmark(_bench) ? currentExecutingMatrixGoal() : null;
	    const _baseMemberMaxTurns = SMOKE ? 2 : (isMatrixMissionBenchmark(_bench)
	      ? matrixMissionMaxTurns({ maxTurns: MAXTURNS, env: process.env, goal: _matrixGoalForTurnPolicy })
	      : (_bench === "finance"
	      ? Math.min(MAXTURNS, Math.max(8, Number(process.env.OMEGA_ORG_FINANCE_MAXTURNS || 10)))
	      : (_bench === "gaia"
	        ? Math.min(MAXTURNS, Math.max(_gaiaMinTurns, Number(process.env.OMEGA_ORG_GAIA_MAXTURNS || (MATRIX_V2 ? 12 : 64))))
	        : (_bench === "arc"
	          ? Math.min(MAXTURNS, Math.max(8, Number(process.env.OMEGA_ORG_ARC_MAXTURNS || 18)))
	          : MAXTURNS))));
    const _memberMaxTurnsBeforeYield = _rotationTiming ? Math.max(_baseMemberMaxTurns, _rotationTiming.maxTurns) : _baseMemberMaxTurns;
    const _memberMaxTurns = _rotationTiming
      ? rotationMemberTurnCap({ matrixV2: MATRIX_V2, benchmark: _bench, env: process.env, baseMaxTurns: _memberMaxTurnsBeforeYield })
      : _memberMaxTurnsBeforeYield;
    const ac = new AbortController();
    const _taskSignal = currentTaskAbortSignal();
    const _memberSignal = composeAbortSignal(ac.signal, _taskSignal);
	    const memberInstructions = _bench === "arc"
	      ? "You are " + assignee + " on Omega's ARC society-org. Use run_python immediately. Your first run_python cell must include a complete `def solve(grid):` plus train-pair self-checks; analysis-only Python cells are not useful. End by proposing a train-passing solver."
	      : (isMatrixMissionBenchmark(_bench) ? matrixMissionMemberInstructions(assignee) : "You are " + assignee + " on Omega's society-org. Do real work with your tools; end by proposing a solution or reporting your finding on the mesh.");
	    try {
	    const _lineageBridge = await maybeRunLineageMemberBridge({ assignee, subtaskId, objective, prompt, instructions: memberInstructions, maxTurns: _memberMaxTurns, task });
	    if (_lineageBridge && _lineageBridge.ok && (_lineageBridge.mode === "replace" || (state.WON_THIS_TASK && state.LAST_VERIFY && state.LAST_VERIFY.ok))) {
	      captured = _lineageBridge.captured || "[lineage member " + assignee + " completed " + subtaskId + "]";
	      _memberRunOutput = { content: captured, lineageBridge: { ok: true, mode: _lineageBridge.mode, lineageAgentId: _lineageBridge.lineage && _lineageBridge.lineage.agentId } };
	    } else {
	      // Fresh contextManager PER RUN (freshStartsUsed is per-run instance state). null when disabled → spread {}.
	      // ac.signal so a member-wall abort cancels any in-flight summarizer generate (frees the provider budget slot).
      const _memberCtxMgr = createMemberContextManager({ core, provider, benchmark: _bench, taskId: task && task.id, member: assignee, env: process.env, ledgerFile: BRAIN + "/context-events.jsonl", signal: _memberSignal, recall: runtimeRecallForTask(task, assignee) });
      recordTaskLifecycleOrgan("member-context-manager", {
        point: "post-solve",
        outcome: _memberCtxMgr ? "acted" : "evaluated",
        evidence: "member context-manager factory evaluated: member=" + String(assignee || "") + " managerCreated=" + !!_memberCtxMgr,
      });
	      try {
	        const r = await runAgentBounded(
	          "member:" + assignee + "/" + subtaskId,
	          _wallMs,
	        withOmegaMemberMemory({ name: assignee, instructions: memberInstructions, model: MODEL, tools }, _bench),
	        prompt,
	          { providers: [provider], maxTurns: _memberMaxTurns, signal: _memberSignal, rotDetector, ...(_memberCtxMgr ? { contextManager: _memberCtxMgr } : {}), ...(traceSink ? { trace: traceSink } : {}), timeoutMessage: "member wall " + _wallMs + "ms" }
	        );
	        _memberRunOutput = r;
	        captured = ex(r);
	        // CONTEXT-ROT OBSERVABILITY: the runtime surfaced any advisory rot signals on RunOutput.contextRot.
	        // LOG them here (the audit showed organs that signal only to the mesh are invisible — make THIS one
	        // visible on stdout). ADVISORY: signal+log only, the member already finished; we do NOT halt/abort it.
	        // Read from raw `r` (the RunOutput), NOT `captured` (which is ex(r)'s extracted text). Fully fail-safe.
	        try { const _rot = r && Array.isArray(r.contextRot) ? r.contextRot : []; for (const s of _rot) { console.log("[CONTEXT-ROT] kind=" + (s && s.kind) + " tool=" + (s && s.toolName) + " member=" + assignee + "/" + subtaskId + " disposition=" + (s && s.disposition) + (s && s.detail ? " — " + String(s.detail).slice(0, 160) : "")); if (s && s.kind === "empty_result_consumed" && s.toolName) { try { toolHealth.recordEmptyConsumed(s.toolName); } catch {} } } } catch {}
	      } catch (err) {
	        const emsg = String(err && err.message ? err.message : err);
	        if (isInfraProviderError(emsg)) state.INFRA_SKIP_THIS_TASK = emsg.slice(0, 200);
	        if (/^member wall \d+ms\b/.test(emsg) && exitOnMemberWallEnabled(_bench)) {
	          _memberWallExit = true;
	          _memberWallExitMessage = emsg;
	        }
	        captured = "[member " + assignee + " ended: " + emsg.slice(0, 120) + "]";
	      }
		    }
	  } finally { try { ac.abort(); } catch {} }
	  } finally { if (kernel) kernel.dispose(); for (const d of _disposers) deferTaskDispose(d); }
  if (_memberWallExit) {
    const _bench = task && task.benchmark;
    const msg = "[omega-org] MEMBER-WALL EXIT (" + (_bench || "?") + " " + (task && task.id || "?") + ") member=" + assignee + "/" + subtaskId + " reason=" + _memberWallExitMessage + " — ledgering then terminating worker to stop abandoned model/tool calls.";
    console.log(msg);
    appendOrgAudit({ ts: new Date().toISOString(), kind: "member-wall-exit", benchmark: _bench, task: task && task.id, member: assignee, subtaskId, reason: _memberWallExitMessage, matrixV2: MATRIX_V2 });
    if (rotationMemberWallImmediateExit(_bench)) {
      try { await appendMemberWallExitLedger({ task, assignee, subtaskId, reason: _memberWallExitMessage }); } catch (e) {
        console.log("[omega-org] MEMBER-WALL EXIT ledger error (" + (_bench || "?") + " " + (task && task.id || "?") + "): " + String(e && e.message ? e.message : e).slice(0, 180));
      }
    }
    try { await drainTaskDisposers(); } catch {}
    await sleep(25);
    process.exit(124);
  }
  if (process.env.OMEGA_ORG_DEBUG) console.log("[worker " + assignee + "/" + subtaskId + "] captured " + captured.length + " chars; head=" + JSON.stringify(captured.slice(0, 120)));
  // SALVAGE + FORCE A CANDIDATE — benchmark-aware. Gemini Flash often narrates a solution without ever calling
  // propose_solution; salvage it from the member's output (code/answer/patch), and if STILL nothing, force a
  // one-shot finalization GIVEN the member's work — so EVERY benchmark's oracle always gets a gradable candidate.
  const _bench = task && task.benchmark;
  // INFRA-SKIP (NOT a wrong-answer): when the member's run ended on a provider TRANSPORT failure ('fetch failed' /
  // RESOURCE_EXHAUSTED / 429/500/503), `captured` is the "[member … ended: …]" error string — there is NO real work to
  // salvage. Salvaging it (or force-finalizing through the SAME unhealthy provider) only manufactures a garbage candidate
  // that the oracle then FAILS, zeroing the task as if the member were wrong. Detect that condition and treat it as an
  // INFRA event: skip salvage + forced-finalize (member produced no candidate → no graded fail; healthy retry happens
  // elsewhere). This only suppresses infra noise — a REAL wrong answer arrives via propose_solution / genuine member
  // output, where `captured` is NOT an "ended:" transport string, and is still graded and STILL fails.
  const _infraCapture = isInfraProviderError(captured);
  if (_infraCapture && !state.INFRA_SKIP_THIS_TASK) state.INFRA_SKIP_THIS_TASK = captured.slice(0, 200);
  if (isMatrixMissionBenchmark(_bench) && !_infraCapture) {
    const _matrixActuation = matrixMissionActuationVerdict(_memberRunOutput, captured);
    if (_matrixActuation.needsEscalation) {
      const _tools = _matrixActuation.toolNames.slice(-12).join(",");
      const _matrixGoal = currentExecutingMatrixGoal();
      const _shouldEscalate = shouldEscalateMatrixNoActuation({ goal: _matrixGoal, task });
      if (!_shouldEscalate) {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "matrix-mission-no-actuation",
          benchmark: _bench,
          task: task && task.id,
          member: assignee,
          subtaskId,
          toolNames: _matrixActuation.toolNames,
          askMatrix: null,
          suppressedQuestion: true,
          suppressReason: "standing Matrix mission/benchmark goal remains schedulable; no operator decision is needed for patch-vs-verdict policy",
        });
        const _societyImprovement = persistSocietyImprovementOrganFindings({
          task,
          goal: _matrixGoal,
          reason: "standing-matrix-goal-no-actuation",
          member: assignee,
          subtaskId,
          toolNames: _matrixActuation.toolNames,
        });
        console.log("[omega-org] MATRIX-MISSION NO-ACTUATION " + String(task && task.id || "?") + " member=" + assignee + "/" + subtaskId + " tools=" + _tools + " ask=suppressed-standing-goal");
        if (_societyImprovement && _societyImprovement.issues) {
          console.log("[omega-org] SOCIETY-IMPROVEMENT-ORGAN " + String(task && task.id || "?") + " issues=" + _societyImprovement.issues + " createdGoals=" + _societyImprovement.createdGoals + " reactivatedGoals=" + ((_societyImprovement && _societyImprovement.reactivatedGoals) || 0));
        }
        return (captured.slice(-1200) + "\n[matrix mission no-actuation recorded: standing goal, no operator question; society-improvement-organ issues=" + ((_societyImprovement && _societyImprovement.issues) || 0) + " createdFeedbackGoals=" + ((_societyImprovement && _societyImprovement.createdGoals) || 0) + " reactivatedFeedbackGoals=" + ((_societyImprovement && _societyImprovement.reactivatedGoals) || 0) + "]").trim();
      }
      const _sourceRequired = matrixMissionGoalActuationPolicy(_matrixGoal).requiresSourceAttempt;
      const _question = _sourceRequired
        ? "Matrix maintenance member ended an inspection-only pass on a source-actuation-required feedback goal. The worker must call propose_source_patch, or ask_matrix with the exact external blocker if source actuation cannot be attempted."
        : "Matrix maintenance member ended an inspection-only pass without propose_source_patch, matrix_close_feedback, matrix_verdict, or ask_matrix. Should Matrix promote a source patch, close the feedback as no-code/resolved, or ask a concrete external blocker?";
      const _finalizerToolNames = (_sourceRequired && SOURCE_PATCH_TOOL_ENABLED)
        ? ["propose_source_patch"]
        : matrixMissionToolNamesForGoal({ goal: _matrixGoal, sourcePatchToolEnabled: SOURCE_PATCH_TOOL_ENABLED });
      const _finalizerToolNameSet = new Set(_finalizerToolNames);
      const _finalizerTools = [
        ...(SOURCE_PATCH_TOOL_ENABLED && _finalizerToolNameSet.has("propose_source_patch") ? [proposeSourcePatchTool] : []),
        matrixCloseFeedbackTool,
        matrixVerdictTool,
        askMatrixTool,
      ].filter((t) => t && _finalizerToolNameSet.has(t.name || (t.spec && t.spec.name)));
      let _finalizer = null;
      if (_finalizerTools.length && provider) {
        try {
          const _finalizerDefaultMs = _sourceRequired ? 600000 : 90000;
          const _finalizerMs = Math.max(10000, Number(process.env.OMEGA_MATRIX_ACTUATION_FINALIZER_MS || _finalizerDefaultMs));
          const _finalizerTurns = Math.max(1, Math.min(8, Number(process.env.OMEGA_MATRIX_ACTUATION_FINALIZER_TURNS || 3)));
          const _matrixInspectionBlock = renderToolResultsForFinalizer(
            _memberRunOutput,
            Number(process.env.OMEGA_MATRIX_ACTUATION_TOOL_RESULT_CHARS || 12000)
          );
          const _sourceFeedbackBlock = _sourceRequired
            ? renderMatrixSourceAttemptFeedback(
                loadJSONL(SOURCE_LINEAGE_LEDGER, Math.max(1000, Number(process.env.OMEGA_MATRIX_SOURCE_FEEDBACK_ROWS || 5000))),
                [_matrixGoal && _matrixGoal.id, task && task.id],
                Number(process.env.OMEGA_MATRIX_SOURCE_FEEDBACK_CHARS || 3500),
                loadJSONL(SOURCE_PROMOTION_LEDGER, Math.max(1000, Number(process.env.OMEGA_MATRIX_PROMOTION_FEEDBACK_ROWS || 5000)))
              )
            : "";
          const _sourceContractContextBlock = _sourceRequired
            ? (() => {
                const _goalFileHints = matrixMissionGoalActuationPolicy(_matrixGoal).fileHints;
                const _contextText = renderSourceEditContractContext({
                  sourceRoot: LIVE_REPO,
                  files: _goalFileHints,
                  sourceRows: loadJSONL(SOURCE_LINEAGE_LEDGER, Math.max(1000, Number(process.env.OMEGA_MATRIX_SOURCE_FEEDBACK_ROWS || 5000))),
                  goalIds: [_matrixGoal && _matrixGoal.id, task && task.id],
                  maxChars: Number(process.env.OMEGA_SOURCE_EDIT_CONTRACT_CONTEXT_CHARS || 50000),
                });
                let _repairText = "";
                try {
                  _repairText = renderSourceRepairPrompt(planSourceRepair({
                    rows: loadJSONL(SOURCE_LINEAGE_LEDGER, 2000),
                    files: _goalFileHints,
                  }), Number(process.env.OMEGA_SOURCE_REPAIR_PROMPT_CHARS || 2200));
                } catch {}
                let _patternText = "";
                try {
                  _patternText = renderEditPatternHints(
                    loadEditPatterns(resolve(BRAIN, "source-edit-patterns.jsonl"), { targetFile: _goalFileHints[0] || "", limit: 200 }),
                    { targetFile: _goalFileHints[0] || "", maxChars: Number(process.env.OMEGA_SOURCE_EDIT_PATTERN_CHARS || 900) }
                  );
                } catch {}
                const _workflowText = [
                  "SOURCE EDIT SELF-REVIEW (do this BEFORE the real proposal):",
                  "1) Kept every export? kept protocol constants? kept --selftest? changed ONLY the intended component?",
                  "2) Prefer editsJson anchored edits (exact unique oldText copied from the CURRENT file) over regenerating the file.",
                  "3) Call propose_source_patch with dryRun=\"1\" first: the full gate runs and returns EVERY failing clause with no recorded rejection.",
                  "4) Resubmit the same arguments without dryRun only after the dry run passes.",
                ].join("\n");
                return [_contextText, _repairText, _patternText, _workflowText].filter(Boolean).join("\n\n");
              })()
            : "";
          const _finalizerPrompt = matrixMissionFinalizerPrompt({
            task,
            goal: _matrixGoal,
            member: assignee,
            subtaskId,
            toolNames: _matrixActuation.toolNames,
            captured: [captured, _matrixInspectionBlock].filter(Boolean).join("\n\n"),
            sourceFeedback: _sourceFeedbackBlock,
            sourceContractContext: _sourceContractContextBlock,
            availableTools: _finalizerToolNames,
          });
          const _finalizerRunOutput = await runAgentBounded(
            "matrix-actuation-finalizer:" + String(task && task.id || "?") + ":" + subtaskId,
            _finalizerMs,
            withOmegaMemberMemory({
              name: assignee + "-matrix-finalizer",
              instructions: matrixMissionFinalizerInstructions(assignee, _finalizerToolNames),
              model: MODEL,
              tools: _finalizerTools,
            }, _bench),
            _finalizerPrompt,
            { providers: [provider], maxTurns: _finalizerTurns, ...(traceSink ? { trace: traceSink } : {}) }
          );
          const _finalizerCaptured = ex(_finalizerRunOutput);
          const _finalizerActuation = matrixMissionActuationVerdict(_finalizerRunOutput, _finalizerCaptured);
          const _sourceStatusAfterFinalizer = _sourceRequired ? matrixSourceActuationReadyForGoalIds([
            _matrixGoal && _matrixGoal.id,
            task && task.id,
          ]) : { ready: true, hasSourceAttempt: false, reason: "" };
          _finalizer = {
            ok: true,
            acted: _finalizerActuation.acted,
            toolNames: _finalizerActuation.toolNames,
            textChars: String(_finalizerCaptured || "").length,
            sourceAttemptAfterFinalizer: _sourceStatusAfterFinalizer.hasSourceAttempt,
            sourceActuationReadyAfterFinalizer: _sourceStatusAfterFinalizer.ready,
            sourceActuationReason: _sourceStatusAfterFinalizer.reason,
          };
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "matrix-actuation-finalizer",
            benchmark: _bench,
            task: task && task.id,
            member: assignee,
            subtaskId,
            priorToolNames: _matrixActuation.toolNames,
            toolNames: _finalizerActuation.toolNames,
            acted: _finalizerActuation.acted,
            sourceAttemptAfterFinalizer: _sourceStatusAfterFinalizer.hasSourceAttempt,
            sourceActuationReadyAfterFinalizer: _sourceStatusAfterFinalizer.ready,
            sourceActuationReason: _sourceStatusAfterFinalizer.reason,
          });
          console.log("[omega-org] MATRIX-ACTUATION-FINALIZER " + String(task && task.id || "?") + " member=" + assignee + "/" + subtaskId + " acted=" + (_finalizerActuation.acted ? "1" : "0") + " tools=" + _finalizerActuation.toolNames.join(","));
          if (_finalizerActuation.acted && _sourceStatusAfterFinalizer.ready) {
            return (captured.slice(-1200) + "\n[matrix actuation finalizer completed: " + (_finalizerActuation.toolNames.join(",") || "tool call") + "]\n" + String(_finalizerCaptured || "").slice(-1200)).trim();
          }
        } catch (e) {
          _finalizer = { ok: false, reason: String(e && e.message || e).slice(0, 300) };
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "matrix-actuation-finalizer-error",
            benchmark: _bench,
            task: task && task.id,
            member: assignee,
            subtaskId,
            priorToolNames: _matrixActuation.toolNames,
            reason: _finalizer.reason,
          });
          console.log("[omega-org] MATRIX-ACTUATION-FINALIZER error " + String(task && task.id || "?") + " member=" + assignee + "/" + subtaskId + " reason=" + _finalizer.reason);
        }
      }
      if (_sourceRequired && SOURCE_PATCH_TOOL_ENABLED) {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "matrix-source-required-finalizer-no-actuation",
          benchmark: _bench,
          task: task && task.id,
          goalId: _matrixGoal && _matrixGoal.id,
          member: assignee,
          subtaskId,
          finalizer: _finalizer,
        });
        console.log("[omega-org] MATRIX-SOURCE-REQUIRED-FINALIZER no-ready-actuation " + String(task && task.id || "?") + " member=" + assignee + "/" + subtaskId + " — goal remains active for source-patch retry.");
        return (captured.slice(-1200) + "\n[matrix source-required finalizer did not produce a non-rejected source proposal; goal remains active for retry]").trim();
      }
      let _ask = null;
      try {
        const _askExec = askMatrixTool && (askMatrixTool.execute || (askMatrixTool.spec && askMatrixTool.spec.execute));
        if (typeof _askExec === "function") {
          _ask = await _askExec.call(askMatrixTool, {
            question: _question,
            options: _sourceRequired
              ? "1. Call propose_source_patch for a reusable source/runtime gap. 2. Call ask_matrix only for a concrete external blocker. Closing is blocked until a source patch attempt exists."
              : "1. Call propose_source_patch for a reusable source/runtime gap. 2. Call matrix_close_feedback or matrix_verdict with no-code-needed/resolved and a reason. 3. Call ask_matrix only for a concrete external blocker.",
            urgency: "high",
            context: "benchmark=matrix task=" + String(task && task.id || "?") + " member=" + assignee + "/" + subtaskId + " tools=" + _tools + " captured=" + String(captured || "").replace(/\s+/g, " ").slice(0, 500),
          }, { callerId: assignee, memberName: assignee, agent: { id: assignee, name: assignee } });
        }
      } catch (e) {
        _ask = { ok: false, reason: String(e && e.message || e).slice(0, 300) };
      }
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "matrix-mission-no-actuation",
        benchmark: _bench,
        task: task && task.id,
        member: assignee,
        subtaskId,
        toolNames: _matrixActuation.toolNames,
        finalizer: _finalizer,
        askMatrix: _ask,
      });
      console.log("[omega-org] MATRIX-MISSION NO-ACTUATION " + String(task && task.id || "?") + " member=" + assignee + "/" + subtaskId + " tools=" + _tools + " ask=" + JSON.stringify(_ask).slice(0, 240));
      return (captured.slice(-1200) + "\n[matrix mission auto-escalated: inspection-only pass produced no source patch, question, or no-code-needed verdict]").trim();
    }
  }
	  const _skipArcForcedFinalize = _bench === "arc" && process.env.OMEGA_ORG_ARC_FORCE_FINALIZE !== "1";
	  if (!hasGradableCandidateFor(_bench) && _bench && !_infraCapture) {
	    if (_bench === "arc") {
	      const c = extractSolveProgram(captured);
	      if (c) {
	        const n = pushCandidate({ by: assignee, code: c, note: "salvaged" });
	        try { writeFileSync(SOL_DIR + "/cand_" + n + ".py", c); } catch {}
	        console.log("[omega-org] ARC SALVAGE queued candidate (" + task.id + ") by " + assignee + " count=" + n + " codeChars=" + c.length);
	      } else {
	        const last = lastArcRunPySolve(task, assignee);
	        if (last && last.code && process.env.OMEGA_ORG_ARC_QUEUE_LAST_RUNPY !== "0") {
	          const q = queueAdapterCandidate({ by: assignee + ":last-runpy", code: last.code, note: "last-runpy-best-effort" });
	          if (q && q.accepted) {
	            const n = q.candidateCount || state.CANDIDATES.length;
	            try { writeFileSync(SOL_DIR + "/cand_" + n + ".py", last.code); } catch {}
	            console.log("[omega-org] ARC LAST-RUNPY queued best-effort candidate (" + task.id + ") by " + assignee + (last.memberName && last.memberName !== assignee ? " via " + last.memberName : "") + " count=" + n + " codeChars=" + last.code.length + " trainPass=" + !!last.lastTrainPass + (q.duplicate ? " duplicate=true" : ""));
	          }
	        } else if (process.env.OMEGA_ORG_DEBUG) {
	          console.log("[omega-org] ARC LAST-RUNPY none (" + task.id + ") by " + assignee + " seen=" + ARC_RUNPY_SEEN.size);
	        }
	      }
    }
    else if (_bench === "swe") { const p = extractPatch(captured); if (p) queueAdapterCandidate({ by: assignee, patch: p, note: "salvaged" }, { postprocess: false, source: "member-salvage" }); }
    else if (_bench === "tb2") {
      const q = queueTb2RoleWorkContainer(assignee, "member-salvage-work-container");
      if (!(q && q.accepted)) {
        const p = extractPatch(captured);
        if (p) queueAdapterCandidate({ by: assignee, patch: p, note: "salvaged" }, { postprocess: false, source: "member-salvage" });
        else {
          const script = extractTb2ScriptArtifact(captured);
          if (script) pushCandidate({ by: assignee, answer: script, note: "salvaged" });
        }
      }
    }
    else { const a = (_bench === "gaia" || _bench === "finance") ? extractExplicitAnswer(captured) : extractAnswer(captured); if (a) pushCandidate({ by: assignee, answer: a, note: "salvaged" }); }
  }
  const _memberWallCapture = isMemberWallCaptureText(captured);
  if (_memberWallCapture && rotationMemberWallExitAfterLedger(_bench) && !state.EXIT_AFTER_TASK_REASON) {
    state.EXIT_AFTER_TASK_REASON = "rotation member wall after ledger: " + String(captured || "").slice(0, 140);
  }
  if (_memberWallCapture && !hasGradableCandidateFor(_bench) && rotationMemberWallNoCandidateAction(_bench) === "skip-after-salvage") {
    state.INFRA_SKIP_THIS_TASK = "rotation member wall produced no candidate after salvage (NOT a solve fail): " + String(captured || "").slice(0, 120);
    console.log("[omega-org] MEMBER-WALL ROTATION-SKIP (" + (_bench || "?") + " " + (task && task.id || "?") + ") member=" + assignee + "/" + subtaskId + " — no candidate after salvage; ledger skip, then restart worker.");
    appendOrgAudit({ ts: new Date().toISOString(), kind: "member-wall-rotation-skip", benchmark: _bench, task: task && task.id, member: assignee, subtaskId, reason: state.INFRA_SKIP_THIS_TASK, exitAfterLedger: rotationMemberWallExitAfterLedger(_bench), matrixV2: MATRIX_V2 });
    return captured.slice(-1500) || ("member " + assignee + " hit member wall with no candidate");
  }
  const _allowForcedFinalize = shouldForceFinalizeSubtask(_bench, subtaskId, objective);
  if (!hasGradableCandidateFor(_bench) && _bench && !_infraCapture && !_skipArcForcedFinalize && _allowForcedFinalize) {
    try {
      const _toolResultBlock = renderToolResultsForFinalizer(_memberRunOutput, Number(process.env.OMEGA_ORG_FINALIZE_TOOL_RESULT_CHARS || 9000));
      auditToolResultSummary(task, assignee, subtaskId, _toolResultBlock);
      if (!toolResultsHaveAnswerSignal(_bench, task, _toolResultBlock)) {
        console.log("[omega-org] MATRIX-V2 SKIP-FINALIZE no answer-like tool result (" + _bench + " " + (task && task.id) + ") member=" + assignee + "/" + subtaskId);
      } else {
      const _workSoFar = (() => {
        const s = String(captured || "");
        if (!/^\[member\s+.*ended:\s+member wall/i.test(s)) return [s, _toolResultBlock].filter(Boolean).join("\n\n");
        const tail = ownTeamLogTailForTask(task);
        return [s, _toolResultBlock, tail ? "RECENT TASK TRACE / TOOL OUTPUT TAIL:\n" + tail : ""].filter(Boolean).join("\n\n");
      })();
      let fp;
      try {
        const _disciplinePlan = buildDelegateDiscipline({
          benchmark: _bench,
          role: assignee,
          candidateCount: state.CANDIDATES.length,
          trainPairCount: Array.isArray(task && task.train) ? task.train.length : 0,
          runCount: 0,
          solveSeen: 0,
          requiresReadyCandidate: _bench === "arc",
          hasReadyCandidate: state.CANDIDATES.some((c) => c && c.arcTrainPass),
        });
        const _spec = delegateFinalizerSpec(_disciplinePlan, {
          taskBrief: _bench === "arc" ? arcVisibleTaskPrompt(task) : briefText(task),
          priorWork: _workSoFar,
          instruction: objective,
        });
        fp = {
          instr: _spec.instructions,
          prompt: _spec.prompt,
        };
      } catch (e) {
        fp = _bench === "arc"
          ? {
              instr: "Output ONLY one ```python code block with a complete `def solve(grid)`. No prose. The code must be directly executable and must not call tools. Do not continue analysis.",
              prompt: "Write your single best `def solve(grid)` (grid = list of lists of ints 0-9) for this ARC task NOW.\n" +
                "You MUST return exactly one python code block containing a complete `def solve(grid)`.\n" +
                "Use the train pairs and visible test inputs below. If the earlier worker timed out, use its trace as partial analysis and still emit a best-effort solver.\n\n" +
                arcVisibleTaskPrompt(task) + "\n\nYOUR WORK SO FAR / RECENT TRACE:\n" + _workSoFar.slice(-Math.max(500, Number(process.env.OMEGA_ORG_ARC_FINALIZE_TRACE_CHARS || 2500)))
            }
          : _bench === "swe"
          ? { instr: "Output ONLY a unified diff patch inside a ```diff code block. No prose.", prompt: "Output your single best patch NOW for this issue.\nISSUE:\n" + String(task.problem || "").slice(0, 4000) + "\n\nYOUR ANALYSIS SO FAR:\n" + _workSoFar.slice(0, 6000) }
          : { instr: "Output ONLY the final answer on ONE line, prefixed exactly 'FINAL ANSWER:'. No prose, no working.", prompt: "Give your single best FINAL ANSWER NOW, exactly in the asked format.\nQUESTION:\n" + String(task.question || task.problem || task.id).slice(0, 3000) + "\n\nYOUR WORK SO FAR:\n" + _workSoFar.slice(0, 6000) };
      }
      // GOVERNANCE INTO SALVAGE (#7a): the tool-less forced-finalize is the ONLY path that survives a 400, but it built fp.prompt
      // WITHOUT the live governance() steer — so format/quality steers (e.g. "emit the bare figure") never reached the GRADED answer.
      // Prefix the same governance() text injected into the member-worker prompt (~838) so live steers shape the salvage answer.
      const _gov = governance();
      const _finPrompt = (_gov ? "GOVERNANCE (the human is steering you live — follow this):\n" + _gov + "\n\n" : "") + fp.prompt;
      const _historyFinalize = (_bench === "gaia" || _bench === "finance") &&
        _memberRunOutput && Array.isArray(_memberRunOutput.messages) && _memberRunOutput.messages.length &&
        process.env.OMEGA_ORG_FINALIZE_USE_HISTORY === "1";
      const _finalizerPrompt = _historyFinalize
        ? ((_gov ? "GOVERNANCE (the human is steering you live — follow this):\n" + _gov + "\n\n" : "") +
          "Based on the preceding run history, including tool results, give your single best FINAL ANSWER for the current task now. Return exactly one line: FINAL ANSWER: <answer>.")
        : _finPrompt;
		      const _shortMatrixFinalize = MATRIX_V2 && ["gaia", "finance"].includes(String(_bench || "").toLowerCase());
		      const _defaultFinalizeMs = _shortMatrixFinalize ? 45000 : (_bench === "gaia" ? 180000 : (_bench === "finance" ? 120000 : (_bench === "arc" ? 60000 : 60000)));
          const _rotationFinalize = rotatingOneWaveEnabled({ matrixV2: MATRIX_V2, benchmark: _bench, env: process.env }) ? rotationTimingDefaults({ benchmark: _bench, env: process.env }) : null;
          const _configuredFinalizeRaw = Number(process.env.OMEGA_ORG_FINALIZE_MS || _defaultFinalizeMs);
          const _configuredFinalizeMs = isHeavyRuntimeBenchmark(_bench)
            ? heavyRuntimeMs(_configuredFinalizeRaw, { benchmark: _bench, env: process.env, fallback: HEAVY_RUNTIME_MIN_MS })
            : Math.max(15000, _configuredFinalizeRaw);
		      const _finalizeMs = _rotationFinalize ? Math.max(15000, (isHeavyRuntimeBenchmark(_bench) ? Math.max(_configuredFinalizeMs, _rotationFinalize.finalizeMs) : Math.min(_configuredFinalizeMs, _rotationFinalize.finalizeMs))) : _configuredFinalizeMs;
			      let ft = "";
			      if (_bench === "arc" && process.env.OMEGA_ORG_ARC_FINALIZE_DIRECT !== "0" && provider) {
			        const fin = await runArtifactFinalizer({
			          benchmark: _bench,
			          role: assignee,
			          model: MODEL,
			          provider,
			          runAgentBounded,
			          timeoutMs: _finalizeMs,
			          spec: { instructions: fp.instr, prompt: _finPrompt },
			          traceSink,
			        });
			        ft = String((fin && fin.content) || "");
			      } else {
	        const _finOptions = { providers: [provider], maxTurns: 1, ...(traceSink ? { trace: traceSink } : {}) };
	        if (_historyFinalize) _finOptions.run = { history: _memberRunOutput.messages };
	        if (process.env.OMEGA_ORG_DEBUG && _historyFinalize) console.log("[omega-org] HISTORY-FINALIZE enabled (" + _bench + " " + (task && task.id) + ") messages=" + _memberRunOutput.messages.length + " member=" + assignee);
	        const fin = await runAgentBounded("member-finalize:" + assignee, _finalizeMs, withOmegaMemberMemory({ name: assignee + "-finalize", instructions: fp.instr, model: MODEL, tools: [] }, _bench), _finalizerPrompt, _finOptions);
	        ft = ex(fin);
	      }
      if (process.env.OMEGA_ORG_DEBUG && (_bench === "gaia" || _bench === "finance")) console.log("[omega-org] FINALIZER output (" + _bench + " " + (task && task.id) + ") chars=" + ft.length + " head=" + JSON.stringify(String(ft || "").slice(0, 180)));
      if (_bench === "arc") {
        const c = extractSolveProgram(ft);
        if (c) {
          const n = pushCandidate({ by: assignee, code: c, note: "forced" });
          try { writeFileSync(SOL_DIR + "/cand_" + n + ".py", c); } catch {}
          console.log("[omega-org] ARC FORCED-FINALIZE queued candidate (" + task.id + ") by " + assignee + " count=" + n + " codeChars=" + c.length);
        } else {
          console.log("[omega-org] ARC FORCED-FINALIZE no-code (" + task.id + ") by " + assignee + " textChars=" + ft.length + " head=" + JSON.stringify(String(ft || "").slice(0, 180)));
        }
      }
      else if (_bench === "swe") { const p = extractPatch(ft); if (p) queueAdapterCandidate({ by: assignee, patch: p, note: "forced" }, { postprocess: false, source: "member-forced-finalize" }); }
      else if (_bench === "tb2") {
        const p = extractPatch(ft);
        if (p) queueAdapterCandidate({ by: assignee, patch: p, note: "forced" }, { postprocess: false, source: "member-forced-finalize" });
        else {
          const script = extractTb2ScriptArtifact(ft);
          if (script) pushCandidate({ by: assignee, answer: script, note: "forced" });
        }
      }
      else { const a = extractAnswer(ft); if (a) pushCandidate({ by: assignee, answer: a, note: "forced" }); }
      }
	    } catch (e) {
	      const emsg = String(e && e.message ? e.message : e);
	      const isFinalizerTimeout = /(?:member-finalize(?:-direct)?|artifact-finalize):.*timeout/i.test(emsg);
	      if (isFinalizerTimeout && rotationFinalizerTimeoutAction(_bench) === "skip") {
	        state.INFRA_SKIP_THIS_TASK = "rotation finalizer timeout (NOT a solve fail): " + emsg.slice(0, 160);
	        console.log("[omega-org] FINALIZER-TIMEOUT SKIP (" + (_bench || "?") + " " + (task && task.id || "?") + ") member=" + assignee + "/" + subtaskId + " reason=" + emsg.slice(0, 180) + " — rotation will ledger skip/requeue instead of killing the worker.");
	        appendOrgAudit({ ts: new Date().toISOString(), kind: "finalizer-timeout-skip", benchmark: _bench, task: task && task.id, member: assignee, subtaskId, reason: emsg.slice(0, 240), matrixV2: MATRIX_V2 });
	        return captured.slice(-1500) || ("member " + assignee + " finalizer timed out");
	      }
	      if (isFinalizerTimeout && exitOnFinalizerTimeoutEnabled(_bench)) {
	        console.log("[omega-org] FINALIZER-TIMEOUT EXIT (" + (_bench || "?") + " " + (task && task.id || "?") + ") member=" + assignee + "/" + subtaskId + " reason=" + emsg.slice(0, 180) + " — terminating worker to stop abandoned finalizer calls.");
	        appendOrgAudit({ ts: new Date().toISOString(), kind: "finalizer-timeout-exit", benchmark: _bench, task: task && task.id, member: assignee, subtaskId, reason: emsg.slice(0, 240), matrixV2: MATRIX_V2 });
        try { await drainTaskDisposers(); } catch {}
        await sleep(25);
        process.exit(125);
      }
      if (_bench === "arc") console.log("[omega-org] ARC FORCED-FINALIZE error (" + (task && task.id) + ") by " + assignee + ": " + emsg.slice(0, 180));
      else if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] FORCED-FINALIZE error (" + (_bench || "?") + " " + (task && task.id) + ") by " + assignee + ": " + emsg.slice(0, 180));
    }
  } else if (!hasGradableCandidateFor(_bench) && _bench && !_infraCapture && !_skipArcForcedFinalize && !_allowForcedFinalize && process.env.OMEGA_ORG_DEBUG) {
    console.log("[omega-org] MATRIX-V2 SKIP-FINALIZE explore node (" + _bench + " " + (task && task.id) + ") member=" + assignee + "/" + subtaskId);
  }
  const _noForcedEmpty = MATRIX_V2 && (_bench === "finance" || _bench === "gaia") && process.env.OMEGA_MATRIX_V2_FORCE_EMPTY !== "1";
  if (!hasGradableCandidateFor(_bench) && (_bench === "finance" || _bench === "gaia") && !_infraCapture && !_noForcedEmpty) {
    pushCandidate({ by: assignee, answer: "NO GRADABLE ANSWER PRODUCED", note: "forced-empty" });
    console.log("[omega-org] FORCED-EMPTY ANSWER (" + _bench + " " + (task && task.id) + ") after member/finalizer produced no gradable answer.");
  } else if (!hasGradableCandidateFor(_bench) && (_bench === "finance" || _bench === "gaia") && !_infraCapture && _noForcedEmpty) {
    console.log("[omega-org] MATRIX-V2 NO-FORCED-EMPTY (" + _bench + " " + (task && task.id) + ") — no fabricated answer queued.");
  }
  try {
    const _meaningful = !_infraCapture && !/^\[member\s+/i.test(String(captured || "")) && String(captured || "").replace(/\s+/g, " ").trim().length > 240;
    observeCuriosityTurn({
      task,
      assignee,
      subtaskId,
      toolNames: _curiosityToolNames,
      progressed: state.CANDIDATES.length > _candidateCountBefore || _meaningful,
    });
  } catch {}
  // ── CHANGE 2 — INCREMENTAL GRADE-AND-SAVE (the real Bug-B fix, conservative subset). ─────────────────────────
  // The win-SAVE lives in verifyNode (verifiedMemory.saveVerified on res.ok), reached only AFTER the full society
  // pass returns and certify fires. But the pass is non-terminating (solo-lead ~45 turns + the 3-agent triangulation
  // below) and gets killed by an EXTERNAL guard (OOM/harness cadence) before certify → a real, oracle-passing
  // candidate was produced but NEVER durably saved (solved-cumulative 0). FIX: the MOMENT a candidate exists, grade
  // it through verifyNode (acceptance-gate → execution oracle → saveVerified on pass), so a win persists IMMEDIATELY,
  // robust to whatever kills the pass later. ADDITIVE + cuts NO member (we do NOT cap turns — "err generous"):
  // verifyNode runs on the candidate already deposited. IDEMPOTENT: saveVerified is keyed by (goalKey, inputHash)
  // with the re-read-first wrapper, so a later certify/verifyNode re-save just overwrites the one key. On a confirmed
  // win we SKIP the expensive 3-agent triangulation (the candidate is already proven against ground truth).
  // Explicit opt-in only; OMEGA_ORG_EARLY_CERTIFY=1 enables this pre-close save path. Clean benchmark runs keep it
  // disabled so verified memory cannot advance before normal task accounting. Fail-safe: a
  // verifyNode error never breaks the member return. Only attempt when there's a real oracle for this benchmark.
  // !WON_THIS_TASK: once a member's candidate already proved a win this task, stop re-grading every subsequent member
  // (saves repeated oracle spawns + avoids over-charging recordToolOutcome(true)); a later member's win still saves
  // while the flag is false. saveVerified's (goalKey, inputHash) key + re-read wrapper keep the persisted win idempotent.
  let _earlyWin = false;
  if (!state.WON_THIS_TASK && _bench && state.CANDIDATES.length > state.LAST_EARLY_GRADED_COUNT && ORACLES[_bench] && process.env.OMEGA_ORG_EARLY_CERTIFY === "1") {
    _earlyWin = await maybeEarlyCertifyQueuedCandidate("member-return");
  }
  // TRIANGULATION (bridge runVerifier pattern): once per task, after a candidate exists, run the 3 verification roles as
  // DISTINCT input-independent passes — the real multi-agent society the per-node staffing collapses away.
  // Skipped when the early grade already PROVED a win (the candidate passed the execution oracle — no need to triangulate).
  if (!_earlyWin) await maybeTriangulateQueuedCandidate("member-return");
  return captured.slice(-1500) || ("member " + assignee + " completed " + subtaskId);
}
}
