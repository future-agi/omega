import { buildDelegateDiscipline } from "../../components/delegate-discipline.mjs";
import { candidateArtifactEarlyRepairDecision } from "../../components/candidate-artifact-repair.mjs";
import { cellStaffingDecision } from "../../components/cell-staffing-policy.mjs";
import {
  buildSweAutoSmokeProofCommand,
  buildTb2AutoSmokeProofCommands,
  producerProofAutoSmokeFirstDecision,
  producerProofObligationDecision,
  producerProofOutcomeDecision,
  producerProofRuntimePlan,
  renderProducerProofRetryPrompt,
  summarizeProducerProofToolResult,
  tb2ProofRoleWorkContainerCandidate,
} from "../../components/producer-proof-obligation.mjs";
import { planTaskCellExecutionWaves } from "../../components/task-cell-scheduler.mjs";
import { planTaskCellMeshMessages } from "../../components/task-cell-mesh-protocol.mjs";
import { renderTaskCellArtifactInstruction, taskCellArtifactDecision } from "../../components/task-cell-artifact-policy.mjs";
import { taskCellCertificationDecision } from "../../components/task-cell-certification-policy.mjs";
import { taskProfileRuntimeSummary } from "../../components/task-profile.mjs";

export async function runCellCommittee(input, dependencies, state) {
  const {
    task,
    assignee,
    bench: _bench,
    delegateSharedTools,
    requestSpecialistTool,
    toolUsePressure: _toolUsePressure,
    CANDIDATES,
    CURRENT_CELL_COMMITTEE,
    CURRENT_CELL_SCHEDULE,
    CURRENT_TASK_BATCH_STATS,
    ORACLES,
    REJECTED_CANDIDATE_ARTIFACTS,
    WORKED_ASSIGNEES,
  } = input;
  const {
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
    meshBus,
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
  } = dependencies;

// ── TASK-CELL COMMITTEE AUTO-STAFFING ───────────────────────────────────────────────────────────────────────
// The reusable planner chooses roles for the active task cell. The runtime executes those roles through the
// existing delegate_to_member tool so members still share the same task state, container, mesh, memory, and oracle.
if (process.env.OMEGA_ORG_CELL_COMMITTEE !== "0" && assignee === "lead" && task && CURRENT_CELL_COMMITTEE && CURRENT_CELL_COMMITTEE.enabled && state.cellCommitteeStaffedTask !== task.id) {
  state.cellCommitteeStaffedTask = task.id;
  const dm = makeDelegateToMember(delegateSharedTools, { toolUsePressure: _toolUsePressure });
  const _pipeline = Array.isArray(CURRENT_CELL_COMMITTEE.pipeline) ? CURRENT_CELL_COMMITTEE.pipeline : [];
  const _schedule = CURRENT_CELL_SCHEDULE && CURRENT_CELL_SCHEDULE.enabled && Array.isArray(CURRENT_CELL_SCHEDULE.slices) ? CURRENT_CELL_SCHEDULE : null;
  const _cellGenome = CURRENT_CELL_COMMITTEE.cellGenome || null;
  const _cellDna = _cellGenome && Array.isArray(_cellGenome.variants) ? _cellGenome.variants.map((v) => v.variant).join(",") : "";
  const _innerCellCount = Math.max(1, Number(CURRENT_TASK_BATCH_STATS && CURRENT_TASK_BATCH_STATS.maxPerTaskCells || 0) || Number(CURRENT_CELL_COMMITTEE.maxMembers || 0) || _pipeline.length || 1);
  const _executionWaves = planTaskCellExecutionWaves({
    benchmark: _bench,
    taskId: task.id,
    schedule: _schedule,
    pipeline: _pipeline,
    innerCellCount: _innerCellCount,
    env: process.env,
  });
  recordTaskLifecycleOrgan("task-cell-scheduler", {
    point: "post-solve",
    outcome: _executionWaves && _executionWaves.enabled ? "advised" : "evaluated",
    evidence: "execution waves evaluated: enabled=" + !!(_executionWaves && _executionWaves.enabled) + " protocol=" + String(_executionWaves && _executionWaves.protocol || "") + " mode=" + String(_executionWaves && _executionWaves.mode || "") + " waves=" + Number(_executionWaves && _executionWaves.waves && _executionWaves.waves.length || 0) + " concurrency=" + Number(_executionWaves && _executionWaves.concurrency || 0) + " innerCellCount=" + Number(_executionWaves && _executionWaves.innerCellCount || 0),
  });
	      const _committeeCandidateBefore = CANDIDATES.length;
	      const _pipelineByRole = new Map(_pipeline.map((p) => [normalizeRoleId(p && p.roleId), p]));
	      const _roleOutcomes = [];
	      let _earlyRepairRejectedCount = 0;
	      const _committeeVerifiedCandidateQueuedNow = () => (
	        hasProducerVerifiedCandidateFor(_bench, task.id)
	      );
  const _recordCertificationHandoff = (phase, decision) => {
    if (!decision) return;
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "cell-certification-handoff",
        benchmark: _bench,
        task: task.id,
        team: TEAM_ID,
        phase,
        decision,
        candidates: CANDIDATES.length,
      });
    } catch {}
    if (decision.closeWaves) {
      console.log("[omega-org] CELL-CERTIFICATION-HANDOFF " + _bench + " " + task.id + " phase=" + phase + " reason=" + decision.reason + " candidates=" + CANDIDATES.length + " — closing exploration waves for proof/oracle.");
    }
  };
  let _skipCommitteeWaves = false;
	      setCellCommitteeRuntimePhase("running", {
	        benchmark: _bench,
	        taskId: task.id,
    roleCount: _pipeline.length,
    candidateBefore: _committeeCandidateBefore,
    startedAt: new Date().toISOString(),
  });
  let _lastStaffingDecision = null;
  const _taskProfileSummary = taskProfileRuntimeSummary(task, { rolePipeline: _pipeline, source: "cell-committee-preflight" });
  appendOrgAudit({
    ts: new Date().toISOString(),
    kind: "task-profile",
    benchmark: _bench,
    task: task.id,
    team: TEAM_ID,
    profile: _taskProfileSummary.profile,
    artifactKind: _taskProfileSummary.artifactKind,
    fields: _taskProfileSummary.fields,
    checker: _taskProfileSummary.checker,
    readiness: _taskProfileSummary.readiness,
    rolePipeline: _taskProfileSummary.rolePipeline,
    source: _taskProfileSummary.source,
  });
  console.log("[omega-org] CELL-COMMITTEE auto-staffing " + _bench + " " + task.id + " roles=" + _pipeline.map((p) => p.roleId).join("->") + " maxMembers=" + CURRENT_CELL_COMMITTEE.maxMembers + (_schedule ? " schedule=" + _schedule.mode + " roleWallMs=" + _schedule.defaultRoleWallMs + " roleTurns=" + _schedule.defaultRoleMaxTurns : "") + (_cellDna ? " cellDNA=" + _cellDna : "") + ".");
  const _meshIntentPlan = planTaskCellMeshMessages({ benchmark: _bench, taskId: task.id, pipeline: _pipeline, phase: "intent", env: process.env });
  const _meshIntentSent = sendTaskCellMeshMessages(_meshIntentPlan, { kind: "cell-mesh-intent", task });
  if (_meshIntentSent.messages) {
    console.log("[omega-org] CELL-MESH intent " + _bench + " " + task.id + " delivered=" + _meshIntentSent.delivered + " blocked=" + _meshIntentSent.blocked + " roles=" + _pipeline.length + ".");
  }
  const _specialistGap = CURRENT_CELL_COMMITTEE.specialistGap || null;
  let _specialistGapResult = null;
  if (_specialistGap && _specialistGap.needsSpecialist && process.env.OMEGA_ORG_SPECIALIST_AUTO_REQUEST !== "0") {
    console.log("[omega-org] SPECIALIST-GAP " + _bench + " " + task.id + " capability=" + JSON.stringify(_specialistGap.capability) + " rule=" + _specialistGap.ruleId + " — requesting specialist.");
    const _skipHeavyAutoSpecialist = isHeavyRuntimeBenchmark(_bench) && process.env.OMEGA_ORG_HEAVY_SPECIALIST_AUTO_REQUEST !== "1";
    if (_skipHeavyAutoSpecialist) {
      _specialistGapResult = { ok: false, skipped: true, message: "heavy benchmark pre-wave specialist skipped; member tool remains available" };
    } else {
      try {
        _specialistGapResult = await requestSpecialistTool.execute({
          capability: _specialistGap.capability,
          reason: _specialistGap.reason + " Preferred roles: " + (_specialistGap.preferredRoles || []).join(", "),
        });
      } catch (e) {
        _specialistGapResult = { ok: false, message: String(e && e.message ? e.message : e).slice(0, 500) };
      }
    }
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "cell-specialist-gap",
      benchmark: _bench,
      task: task.id,
      team: TEAM_ID,
      plan: _specialistGap,
      result: _specialistGapResult,
      candidates: CANDIDATES.length,
	        });
	        console.log("[omega-org] SPECIALIST-GAP result " + _bench + " " + task.id + " ok=" + !!(_specialistGapResult && _specialistGapResult.ok) + " specialist=" + String(_specialistGapResult && _specialistGapResult.specialist || "").slice(0, 80) + " candidates=" + CANDIDATES.length + ".");
	        const _specialistHandoff = taskCellCertificationDecision({
	          benchmark: _bench,
	          phase: "after-specialist",
	          candidateBefore: _committeeCandidateBefore,
	          candidateCount: CANDIDATES.length,
	          hasGradableCandidate: hasGradableCandidateFor(_bench),
	          verifiedCandidateQueued: _committeeVerifiedCandidateQueuedNow(),
	          won: state.wonThisTask,
	          specialistResult: _specialistGapResult,
	          env: process.env,
	        });
	        _recordCertificationHandoff("after-specialist", _specialistHandoff);
	        if (_specialistHandoff && _specialistHandoff.closeWaves) {
	          _skipCommitteeWaves = true;
	          setCellCommitteeRuntimePhase("candidate-handoff", {
	            roleCount: _pipeline.length,
	            candidateBefore: _committeeCandidateBefore,
	            handoffReason: _specialistHandoff.reason,
	          });
	        }
	      }
	      if (_executionWaves && _executionWaves.enabled) {
	        console.log("[omega-org] CELL-SCHEDULER execute " + _bench + " " + task.id + " mode=" + _executionWaves.mode + " innerCells=" + _executionWaves.innerCellCount + " concurrency=" + _executionWaves.concurrency + " waves=" + _executionWaves.waves.length + ".");
	      }
	      const _waves = _skipCommitteeWaves ? [] : (_executionWaves && Array.isArray(_executionWaves.waves) && _executionWaves.waves.length
	        ? _executionWaves.waves
	        : _pipeline.map((step, index) => ({ ordinal: index + 1, roles: [{ ordinal: index + 1, roleId: normalizeRoleId(step && step.roleId) }], roleIds: [normalizeRoleId(step && step.roleId)].filter(Boolean), concurrency: 1 })));
	      if (_skipCommitteeWaves) {
	        console.log("[omega-org] CELL-SCHEDULER skipped pending waves " + _bench + " " + task.id + " because a gradeable candidate is ready for proof/oracle.");
	      }
  for (const _wave of _waves) {
    setCellCommitteeRuntimePhase("waves", { waveOrdinal: _wave && _wave.ordinal });
    if (currentTaskCellAborted()) {
      console.log("[omega-org] CELL-SCHEDULER stop " + _bench + " " + task.id + " before wave " + _wave.ordinal + " reason=" + String(state.exitAfterTaskReason || "task cell aborted").slice(0, 160) + ".");
      break;
    }
    const _roles = Array.isArray(_wave.roles) ? _wave.roles.filter((s) => normalizeRoleId(s && s.roleId)) : [];
    if (!_roles.length) continue;
    console.log("[omega-org] CELL-SCHEDULER wave " + _bench + " " + task.id + " #" + _wave.ordinal + " roles=" + _roles.map((s) => normalizeRoleId(s && s.roleId)).join(",") + " concurrency=" + _roles.length + ".");
    const _settled = await Promise.allSettled(_roles.map(async (_slice) => {
      const role = normalizeRoleId(_slice && _slice.roleId);
      const step = _pipelineByRole.get(role) || {};
      const instruction = step && step.instruction || "";
      if (!role) return { ok: false, role, skipped: true, note: "missing role" };
      if (currentTaskCellAborted()) return { ok: false, role, skipped: true, aborted: true, note: state.exitAfterTaskReason || "task cell aborted before role slice" };
      const r = await dm.execute({ role, instruction, wallMs: _slice && _slice.wallMs, maxTurns: _slice && _slice.maxTurns });
      return { ...(r || {}), role };
    }));
    const _waveOutcomes = [];
    for (const item of _settled) {
	          if (item.status === "fulfilled") {
	            const r = item.value || {};
	            const role = normalizeRoleId(r.role);
	            const _outcome = { role, ok: !!(r && r.ok), artifactQueued: !!(r && r.artifactQueued), artifactFallback: !!(r && r.artifactFallback), candidateCount: Number(r && r.candidateCount || CANDIDATES.length || 0), finding: String((r && r.finding) || "").slice(0, 600), note: String((r && (r.note || r.message || r.reason)) || "").slice(0, 240) };
	            _roleOutcomes.push(_outcome);
	            _waveOutcomes.push(_outcome);
	            console.log("[omega-org] CELL-COMMITTEE " + role + " (" + task.id + ") -> " + (r && r.ok ? "worked (finding " + String((r && r.finding) || "").length + "ch mesh=" + Number(r.meshSent || 0) + ")" : (r && r.artifactFallback ? "no-role-completion (fallback artifact queued; " + String(r.note || "").slice(0, 80) + ")" : "skipped/err: " + JSON.stringify(r).slice(0, 120))) + " candidates=" + CANDIDATES.length);
	          } else {
	            const _outcome = { role: "wave-role", ok: false, artifactQueued: false, candidateCount: CANDIDATES.length, note: String(item.reason && item.reason.message ? item.reason.message : item.reason).slice(0, 240) };
	            _roleOutcomes.push(_outcome);
	            _waveOutcomes.push(_outcome);
	            console.log("[omega-org] CELL-COMMITTEE wave-role (" + task.id + ") errored: " + String(item.reason && item.reason.message ? item.reason.message : item.reason).slice(0, 140));
	          }
	        }
    const _meshOutcomePlan = planTaskCellMeshMessages({ benchmark: _bench, taskId: task.id, pipeline: _pipeline, phase: "outcome", roleOutcomes: _waveOutcomes, env: process.env });
    const _meshOutcomeSent = sendTaskCellMeshMessages(_meshOutcomePlan, { kind: "cell-mesh-outcome", task });
    if (_meshOutcomeSent.messages) {
      console.log("[omega-org] CELL-MESH outcome " + _bench + " " + task.id + " wave=" + _wave.ordinal + " delivered=" + _meshOutcomeSent.delivered + " blocked=" + _meshOutcomeSent.blocked + ".");
    }
    if (currentTaskCellAborted()) {
      console.log("[omega-org] CELL-SCHEDULER stop " + _bench + " " + task.id + " after wave " + _wave.ordinal + " reason=" + String(state.exitAfterTaskReason || "task cell aborted").slice(0, 160) + ".");
      break;
    }
    const _earlyRepairDecision = candidateArtifactEarlyRepairDecision({
      benchmark: _bench,
      candidates: CANDIDATES,
      rejectedCandidates: REJECTED_CANDIDATE_ARTIFACTS,
      roleOutcomes: _roleOutcomes,
      completed: _roleOutcomes.length,
      waveOrdinal: _wave.ordinal,
      lastRepairRejectedCount: _earlyRepairRejectedCount,
      env: process.env,
    });
    if (_earlyRepairDecision && _earlyRepairDecision.shouldRepair && !hasGradableCandidateFor(_bench) && !currentTaskCellAborted()) {
      const _candidateCountBeforeEarlyRepair = CANDIDATES.length;
      console.log("[omega-org] CANDIDATE-EARLY-REPAIR " + _bench + " " + task.id + " wave=" + _wave.ordinal + " rejected=" + _earlyRepairDecision.rejectedCandidateCount + " roles=" + _earlyRepairDecision.completed + ".");
      setCellCommitteeRuntimePhase("repairing", { roleCount: _pipeline.length, candidateBefore: _committeeCandidateBefore, waveOrdinal: _wave.ordinal });
      const _earlyRepairResult = await runCandidateArtifactRepairBeforeOracle("early-rejected-draft-repair-wave-" + _wave.ordinal, { roleOutcomes: _roleOutcomes });
      _earlyRepairRejectedCount = Array.isArray(REJECTED_CANDIDATE_ARTIFACTS) ? REJECTED_CANDIDATE_ARTIFACTS.length : _earlyRepairDecision.rejectedCandidateCount;
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "candidate-artifact-early-repair",
          benchmark: _bench,
          task: task.id,
          team: TEAM_ID,
          waveOrdinal: _wave.ordinal,
          decision: _earlyRepairDecision,
          result: {
            ok: !!(_earlyRepairResult && _earlyRepairResult.ok),
            queued: !!(_earlyRepairResult && _earlyRepairResult.queued),
            duplicate: !!(_earlyRepairResult && _earlyRepairResult.duplicate),
            skipped: !!(_earlyRepairResult && _earlyRepairResult.skipped),
            reason: _earlyRepairResult && _earlyRepairResult.reason,
          },
          candidateCountBefore: _candidateCountBeforeEarlyRepair,
          candidateCountAfter: CANDIDATES.length,
          rejectedCandidateCountAfter: _earlyRepairRejectedCount,
        });
      } catch {}
    }
	        const tb2Queued = _bench === "tb2" && hasProducerVerifiedCandidateFor(_bench, task.id);
	        const sweQueued = _bench === "swe" && hasProducerVerifiedCandidateFor(_bench, task.id);
    const _completedIndex = Math.max(..._roles.map((s) => Number(s && s.ordinal) || 0)) - 1;
    const _lastRole = normalizeRoleId(_roles[_roles.length - 1] && _roles[_roles.length - 1].roleId);
    const _staffingDecision = cellStaffingDecision({
      benchmark: _bench,
      pipeline: _pipeline,
      roleIndex: _completedIndex,
      roleId: _lastRole,
      won: state.wonThisTask,
      candidateQueued: CANDIDATES.length > 0,
	          verifiedCandidateQueued: tb2Queued || sweQueued,
	          env: process.env,
    });
    _lastStaffingDecision = _staffingDecision;
    recordTaskLifecycleOrgan("cell-staffing-policy", {
      point: "post-solve",
      outcome: _staffingDecision.stop ? "acted" : "advised",
      evidence: "staffing decision evaluated after wave " + Number(_wave && _wave.ordinal || 0) + ": stop=" + !!_staffingDecision.stop + " reason=" + String(_staffingDecision.reason || "") + " completed=" + Number(_staffingDecision.completed || 0) + " minRoles=" + Number(_staffingDecision.minRoles || 0),
    });
    if (_staffingDecision.stop) {
	          console.log("[omega-org] CELL-COMMITTEE stop " + _bench + " " + task.id + " after wave " + _wave.ordinal + " reason=" + _staffingDecision.reason + " completed=" + _staffingDecision.completed + "/" + _pipeline.length + " candidates=" + CANDIDATES.length + ".");
	          break;
	        }
	      }
		      let _tb2QueuedAfter = _bench === "tb2" && hasProducerVerifiedCandidateFor(_bench, task.id);
		      let _sweQueuedAfter = _bench === "swe" && hasProducerVerifiedCandidateFor(_bench, task.id);
	      let _committeeHasGradableCandidate = hasGradableCandidateFor(_bench);
	      const _producerProofDecision = producerProofObligationDecision({
	        benchmark: _bench,
	        taskId: task.id,
	        candidates: CANDIDATES,
	        pipeline: _pipeline,
	        verifiedCandidateQueued: _tb2QueuedAfter || _sweQueuedAfter,
	        won: state.wonThisTask,
	        env: process.env,
	      });
	      if (_producerProofDecision && (_producerProofDecision.needsProofDelegate || process.env.OMEGA_ORG_DEBUG)) {
	        appendOrgAudit({
	          ts: new Date().toISOString(),
	          kind: "producer-proof-obligation",
	          benchmark: _bench,
	          task: task.id,
	          team: TEAM_ID,
	          phase: "decision",
	          decision: {
	            protocol: _producerProofDecision.protocol,
	            enabled: _producerProofDecision.enabled,
	            heavy: _producerProofDecision.heavy,
	            needsProofDelegate: !!_producerProofDecision.needsProofDelegate,
	            reason: _producerProofDecision.reason,
	            role: _producerProofDecision.role,
	            requiredTool: _producerProofDecision.requiredTool,
	            summary: _producerProofDecision.summary,
	          },
	        });
	      }
		      if (_producerProofDecision && _producerProofDecision.needsProofDelegate && !currentTaskCellAborted()) {
		        setCellCommitteeRuntimePhase("producer-proof", { roleCount: _pipeline.length, candidateBefore: _committeeCandidateBefore });
		        const _proofRole = normalizeRoleId(_producerProofDecision.role) || "test_runner";
		        const _proofSlice = (_schedule && Array.isArray(_schedule.slices) ? _schedule.slices : []).find((s) => normalizeRoleId(s && s.roleId) === _proofRole) || {};
		        const _proofBudget = producerProofRuntimePlan({
		          benchmark: _bench,
		          scheduledWallMs: _proofSlice.wallMs || (_schedule && _schedule.defaultRoleWallMs),
		          scheduledMaxTurns: _proofSlice.maxTurns || (_schedule && _schedule.defaultRoleMaxTurns),
		          env: process.env,
		        });
		        let _proofInstruction = _producerProofDecision.instruction;
		        let _lastProofOutcome = null;
		        let _proofAutoSmokeAlreadyRan = false;
		        let _proofAutoSmokeCandidateCount = -1;
		        let _producerProofRepairAttempted = false;
			        const _refreshProducerProofState = () => {
			          _tb2QueuedAfter = _bench === "tb2" && hasProducerVerifiedCandidateFor(_bench, task.id);
			          _sweQueuedAfter = _bench === "swe" && hasProducerVerifiedCandidateFor(_bench, task.id);
			          _committeeHasGradableCandidate = hasGradableCandidateFor(_bench);
			        };
		        const _runProducerProofAutoSmoke = async (_phaseName) => {
		          if (process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE === "0" || currentTaskCellAborted()) return null;
		          _proofAutoSmokeAlreadyRan = true;
		          _proofAutoSmokeCandidateCount = CANDIDATES.length;
		          if (_bench === "tb2") {
		            const _proofCandidates = [...CANDIDATES];
		            let _liveProofContainer = "";
		            let _liveProof = null;
		            let _liveProofCandidate = null;
		            try {
		              _liveProofContainer = _tb2CurrentWorkContainer(_proofRole);
		              _liveProof = _liveProofContainer ? tb2WorkContainerArtifactProof(_liveProofContainer) : null;
		              _liveProofCandidate = tb2ProofRoleWorkContainerCandidate({
		                role: _proofRole,
		                workContainer: _liveProofContainer,
		                proof: _liveProof,
		                note: _phaseName + ":live-proof-role-container",
		              });
		              if (_liveProofCandidate && !_proofCandidates.some((c) => String(c && (c.workContainer || c.tb2WorkContainer) || "") === _liveProofContainer)) {
		                _proofCandidates.push(_liveProofCandidate);
		              }
		            } catch {}
			            const _autoBatch = buildTb2AutoSmokeProofCommands(_proofCandidates, {
			              limit: Number(process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE_PLANS || 4),
			              workContainerArtifactProof: (candidate, context = {}) => {
			                const _wc = String((context && context.container) || (candidate && (candidate.workContainer || candidate.tb2WorkContainer)) || "").trim();
			                if (_wc && !tb2WorkContainerExists(_wc)) return null;
			                return _wc ? tb2WorkContainerArtifactProof(_wc) : null;
			              },
			            });
		            const _autoPlans = _autoBatch && _autoBatch.ok && Array.isArray(_autoBatch.plans) ? _autoBatch.plans : [];
		            let _autoPlan = _autoPlans[0] || _autoBatch;
		            const _smokeTool = (delegateSharedTools || []).find((t) => toolNameOfDef(t) === "run_task_smoke");
		            let _autoResult = null;
		            let _autoError = "";
		            const _autoAttempts = [];
		            if (_autoPlans.length && _smokeTool) {
		              for (let _planIndex = 0; _planIndex < _autoPlans.length && !currentTaskCellAborted(); _planIndex++) {
		                _autoPlan = _autoPlans[_planIndex];
		                let _attemptError = "";
		                try {
		                  console.log("[omega-org] PRODUCER-PROOF " + _phaseName + " " + _bench + " " + task.id + " plan=" + (_planIndex + 1) + "/" + _autoPlans.length + " candidate=" + _autoPlan.candidateIndex + " reason=" + _autoPlan.reason + ".");
				                  _autoResult = await executeToolDef(_smokeTool, {
				                    command: _autoPlan.command,
				                    timeoutMs: Math.max(30000, Number(process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE_MS || 120000)),
				                    submit: true,
				                    workContainer: _autoPlan.workContainer || "",
				                    workContainerArtifactProof: _autoPlan.workContainerArtifactProof,
				                  });
		                } catch (e) {
		                  _autoResult = null;
		                  _attemptError = String(e && e.message ? e.message : e).slice(0, 240);
		                }
		                _autoError = _attemptError;
		                _refreshProducerProofState();
		                _autoAttempts.push({
		                  plan: _planIndex + 1,
			                  candidateIndex: _autoPlan.candidateIndex,
			                  by: _autoPlan.by,
			                  workContainer: _autoPlan.workContainer,
			                  reason: _autoPlan.reason,
			                  ok: !!(_autoResult && _autoResult.ok),
		                  exitCode: _autoResult && _autoResult.exitCode,
		                  candidateQueued: !!(_autoResult && _autoResult.candidateQueued),
		                  tb2Verified: !!(_autoResult && _autoResult.tb2Verified),
		                  strong: !!(_autoResult && _autoResult.strong),
		                  strength: String(_autoResult && _autoResult.strength || "").slice(0, 80),
		                  error: _attemptError,
		                  summary: summarizeProducerProofToolResult({ benchmark: _bench, phase: _phaseName, result: _autoResult, error: _attemptError }),
		                });
		                if (_tb2QueuedAfter || _sweQueuedAfter) break;
		              }
		            } else if (!_smokeTool) {
		              _autoError = "run_task_smoke tool unavailable";
		            } else {
		              _autoError = _autoBatch && _autoBatch.reason || "no auto-smoke plan";
		            }
		            _refreshProducerProofState();
		            const _autoOutcome = producerProofOutcomeDecision({
		              decision: _producerProofDecision,
		              run: {
		                ok: _autoResult && _autoResult.ok,
		                artifactQueued: _autoResult && _autoResult.candidateQueued,
		                finding: summarizeProducerProofToolResult({ benchmark: _bench, phase: _phaseName, result: _autoResult, error: _autoError }),
		                reason: _autoError,
		              },
		              verifiedCandidateQueued: _tb2QueuedAfter || _sweQueuedAfter,
		              candidateCount: CANDIDATES.length,
		            });
		            _lastProofOutcome = _autoOutcome;
		            _roleOutcomes.push(_autoOutcome);
		            const _autoMeshPlan = planTaskCellMeshMessages({ benchmark: _bench, taskId: task.id, pipeline: _pipeline, phase: "outcome", roleOutcomes: [_autoOutcome], env: process.env });
		            const _autoMeshSent = sendTaskCellMeshMessages(_autoMeshPlan, { kind: "cell-mesh-outcome", task });
		            appendOrgAudit({
		              ts: new Date().toISOString(),
		              kind: "producer-proof-obligation",
		              benchmark: _bench,
		              task: task.id,
		              team: TEAM_ID,
		              phase: _phaseName,
		              role: _proofRole,
		              requiredTool: _producerProofDecision.requiredTool,
		              autoPlan: _autoPlan,
		              autoBatch: _autoBatch ? { ok: !!_autoBatch.ok, totalPlans: _autoBatch.totalPlans, usedPlans: _autoPlans.length, reason: _autoBatch.reason } : null,
		              liveProofRoleContainer: {
		                role: _proofRole,
		                container: _liveProofContainer,
		                proofOk: !!(_liveProof && _liveProof.ok),
		                proofReason: _liveProof && _liveProof.reason,
		                included: !!_liveProofCandidate,
		              },
		              autoAttempts: _autoAttempts,
		              autoResult: _autoResult ? { ok: !!_autoResult.ok, exitCode: _autoResult.exitCode, timedOut: !!_autoResult.timedOut, candidateQueued: !!_autoResult.candidateQueued, candidateCount: _autoResult.candidateCount, tb2Verified: !!_autoResult.tb2Verified, strong: !!_autoResult.strong, strength: String(_autoResult.strength || "").slice(0, 80), reason: String(_autoResult.reason || "").slice(0, 180), stderr: String(_autoResult.stderr || "").slice(-1200), stdout: String(_autoResult.stdout || "").slice(-1200), summary: summarizeProducerProofToolResult({ benchmark: _bench, phase: _phaseName, result: _autoResult, error: _autoError }) } : null,
		              error: _autoError,
		              outcome: _autoOutcome,
		              mesh: _autoMeshSent,
		              verifiedCandidateQueued: _tb2QueuedAfter || _sweQueuedAfter,
		              candidates: CANDIDATES.length,
			            });
			            console.log("[omega-org] PRODUCER-PROOF " + _phaseName + " result " + _bench + " " + task.id + " ok=" + _autoOutcome.ok + " verified=" + !!(_tb2QueuedAfter || _sweQueuedAfter) + " candidates=" + CANDIDATES.length + (_autoError ? " error=" + _autoError : "") + ".");
			            if (_autoOutcome.needsRetry && tb2ProducerProofSemanticWeak(_autoOutcome) && !currentTaskCellAborted()) {
			              const _semanticRepair = await repairSemanticWeakTb2ProducerProof(_phaseName, {
			                outcome: _autoOutcome,
			                roleOutcomes: _roleOutcomes,
			                pipeline: _pipeline,
			              });
			              _producerProofRepairAttempted = _producerProofRepairAttempted || !!(_semanticRepair && !_semanticRepair.skipped);
			              _refreshProducerProofState();
			              if (_semanticRepair && _semanticRepair.repairAddedCandidate && !(_tb2QueuedAfter || _sweQueuedAfter) && !currentTaskCellAborted()) {
			                return await _runProducerProofAutoSmoke(_phaseName + "-post-semantic-weak-repair");
			              }
			            }
			            return _autoOutcome;
			          }
		          if (_bench === "swe") {
		            const _autoPlan = buildSweAutoSmokeProofCommand(CANDIDATES, {
		              patchPathStatus: (candidate) => currentSwePatchPathStatus(candidate),
		            });
		            const _cmdTool = (delegateSharedTools || []).find((t) => toolNameOfDef(t) === "run_command");
		            let _autoResult = null;
		            let _autoError = "";
		            if (_autoPlan && _autoPlan.ok && _cmdTool) {
		              try {
		                console.log("[omega-org] PRODUCER-PROOF " + _phaseName + " " + _bench + " " + task.id + " candidate=" + _autoPlan.candidateIndex + " reason=" + _autoPlan.reason + ".");
		                _autoResult = await executeToolDef(_cmdTool, {
		                  command: _autoPlan.command,
		                  patch: _autoPlan.patch,
		                  timeoutMs: Math.max(30000, Number(process.env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE_MS || 180000)),
		                });
		              } catch (e) {
		                _autoError = String(e && e.message ? e.message : e).slice(0, 240);
		              }
		            } else if (!_cmdTool) {
		              _autoError = "run_command tool unavailable";
			            } else {
			              _autoError = _autoPlan && _autoPlan.reason === "swe-patch-path-grounding-failed"
			                ? "producer proof path grounding failed: " + JSON.stringify((_autoPlan.rejected || []).slice(0, 3)).slice(0, 700)
			                : (_autoPlan && _autoPlan.reason || "no auto-swe plan");
			            }
			            const _evidencePromoted = promoteSweProducerProofEvidence({
			              taskId: task.id,
			              autoPlan: _autoPlan,
			              result: _autoResult,
			              phase: _phaseName,
			            });
			            const _candidateDemoted = demoteSweCandidateAfterProducerProofFailure({
			              autoPlan: _autoPlan,
			              result: _autoResult,
			              source: _phaseName,
			            });
			            _refreshProducerProofState();
			            const _autoOutcome = producerProofOutcomeDecision({
			              decision: _producerProofDecision,
			              run: {
			                ok: _autoResult && _autoResult.verified,
		                artifactQueued: _autoResult && _autoResult.candidateQueued,
		                finding: summarizeProducerProofToolResult({ benchmark: _bench, phase: _phaseName, result: _autoResult, error: _autoError }),
		                reason: _autoError,
		              },
		              verifiedCandidateQueued: _tb2QueuedAfter || _sweQueuedAfter,
		              candidateCount: CANDIDATES.length,
		            });
		            _lastProofOutcome = _autoOutcome;
		            _roleOutcomes.push(_autoOutcome);
		            const _autoMeshPlan = planTaskCellMeshMessages({ benchmark: _bench, taskId: task.id, pipeline: _pipeline, phase: "outcome", roleOutcomes: [_autoOutcome], env: process.env });
		            const _autoMeshSent = sendTaskCellMeshMessages(_autoMeshPlan, { kind: "cell-mesh-outcome", task });
		            appendOrgAudit({
		              ts: new Date().toISOString(),
		              kind: "producer-proof-obligation",
		              benchmark: _bench,
		              task: task.id,
		              team: TEAM_ID,
		              phase: _phaseName,
		              role: _proofRole,
		              requiredTool: _producerProofDecision.requiredTool,
			              autoPlan: _autoPlan ? { ..._autoPlan, patch: undefined, patchChars: String(_autoPlan.patch || "").length } : null,
			              autoResult: _autoResult ? { verified: !!_autoResult.verified, exitCode: _autoResult.exitCode, patchApplied: _autoResult.patchApplied, candidateQueued: !!_autoResult.candidateQueued, candidateCount: _autoResult.candidateCount, sweVerified: !!_autoResult.sweVerified, reason: String(_autoResult.reason || _autoResult.next || "").slice(0, 180), stderr: String(_autoResult.stderr || "").slice(-1200), stdout: String(_autoResult.stdout || "").slice(-1200), summary: summarizeProducerProofToolResult({ benchmark: _bench, phase: _phaseName, result: _autoResult, error: _autoError }) } : null,
			              error: _autoError,
			              outcome: _autoOutcome,
			              evidencePromoted: !!_evidencePromoted,
			              candidateDemoted: !!_candidateDemoted,
			              mesh: _autoMeshSent,
			              verifiedCandidateQueued: _tb2QueuedAfter || _sweQueuedAfter,
			              candidates: CANDIDATES.length,
			            });
		            console.log("[omega-org] PRODUCER-PROOF " + _phaseName + " result " + _bench + " " + task.id + " ok=" + _autoOutcome.ok + " verified=" + !!(_tb2QueuedAfter || _sweQueuedAfter) + " candidates=" + CANDIDATES.length + (_autoError ? " error=" + _autoError : "") + ".");
		            return _autoOutcome;
		          }
		          return null;
		        };
		        const _autoFirstDecision = producerProofAutoSmokeFirstDecision({
		          benchmark: _bench,
		          decision: _producerProofDecision,
		          env: process.env,
		        });
		        if (_autoFirstDecision && _autoFirstDecision.runFirst && !currentTaskCellAborted()) {
		          appendOrgAudit({
		            ts: new Date().toISOString(),
		            kind: "producer-proof-obligation",
		            benchmark: _bench,
		            task: task.id,
		            team: TEAM_ID,
		            phase: "auto-smoke-first-decision",
		            decision: _autoFirstDecision,
		            candidates: CANDIDATES.length,
		          });
		          await _runProducerProofAutoSmoke(_autoFirstDecision.phase + "-first");
		        }
		        for (let _proofAttempt = 1; _proofAttempt <= _proofBudget.attempts && !currentTaskCellAborted() && !(_lastProofOutcome && !_lastProofOutcome.needsRetry); _proofAttempt++) {
		          console.log("[omega-org] PRODUCER-PROOF " + _bench + " " + task.id + " attempt=" + _proofAttempt + "/" + _proofBudget.attempts + " role=" + _proofRole + " tool=" + _producerProofDecision.requiredTool + " reason=" + _producerProofDecision.reason + " wallMs=" + _proofBudget.wallMs + " turns=" + _proofBudget.maxTurns + " candidates=" + CANDIDATES.length + ".");
		          const _proofRun = await dm.execute({
		            role: _proofRole,
		            instruction: _proofInstruction,
		            wallMs: _proofBudget.wallMs,
		            maxTurns: _proofBudget.maxTurns,
		            requiredProofTool: _producerProofDecision.requiredTool,
		          });
		          _refreshProducerProofState();
		          const _proofOutcome = producerProofOutcomeDecision({
		            decision: _producerProofDecision,
		            run: _proofRun,
		            verifiedCandidateQueued: _tb2QueuedAfter || _sweQueuedAfter,
		            candidateCount: CANDIDATES.length,
		          });
		          _lastProofOutcome = _proofOutcome;
		          _roleOutcomes.push(_proofOutcome);
		          const _proofMeshPlan = planTaskCellMeshMessages({ benchmark: _bench, taskId: task.id, pipeline: _pipeline, phase: "outcome", roleOutcomes: [_proofOutcome], env: process.env });
		          const _proofMeshSent = sendTaskCellMeshMessages(_proofMeshPlan, { kind: "cell-mesh-outcome", task });
		          appendOrgAudit({
		            ts: new Date().toISOString(),
		            kind: "producer-proof-obligation",
		            benchmark: _bench,
		            task: task.id,
		            team: TEAM_ID,
		            phase: "result",
		            attempt: _proofAttempt,
		            role: _proofRole,
		            requiredTool: _producerProofDecision.requiredTool,
		            budget: _proofBudget,
		            outcome: _proofOutcome,
		            mesh: _proofMeshSent,
		            verifiedCandidateQueued: _tb2QueuedAfter || _sweQueuedAfter,
		            candidates: CANDIDATES.length,
		          });
		          console.log("[omega-org] PRODUCER-PROOF result " + _bench + " " + task.id + " attempt=" + _proofAttempt + "/" + _proofBudget.attempts + " role=" + _proofRole + " ok=" + _proofOutcome.ok + " producerProof=" + _proofOutcome.producerProof + " verified=" + !!(_tb2QueuedAfter || _sweQueuedAfter) + " candidates=" + CANDIDATES.length + ".");
			          if (!_proofOutcome.needsRetry) break;
			          if (_bench === "tb2" && _tb2CurrentWorkContainer(_proofRole) && !currentTaskCellAborted()) {
			            const _postDelegateSmoke = await _runProducerProofAutoSmoke("post-producer-proof-delegate-auto-smoke");
			            _refreshProducerProofState();
			            if (_postDelegateSmoke && !_postDelegateSmoke.needsRetry) break;
			            if (_tb2QueuedAfter || _sweQueuedAfter) break;
			          }
			          _proofInstruction = renderProducerProofRetryPrompt(_producerProofDecision, _lastProofOutcome || _proofOutcome);
			        }
			        if (_lastProofOutcome && _lastProofOutcome.needsRetry && (!_proofAutoSmokeAlreadyRan || CANDIDATES.length > _proofAutoSmokeCandidateCount) && !currentTaskCellAborted()) {
			          await _runProducerProofAutoSmoke(_bench === "swe" ? "auto-swe-smoke" : "auto-smoke");
			        }
			        if (_lastProofOutcome && _lastProofOutcome.needsRetry) {
			          console.log("[omega-org] PRODUCER-PROOF incomplete " + _bench + " " + task.id + ": " + _lastProofOutcome.reason + ".");
			        }
			        if (_lastProofOutcome && _lastProofOutcome.needsRetry && envFlag(process.env, "OMEGA_ORG_PRODUCER_PROOF_REPAIR", true) && !currentTaskCellAborted()) {
			          const _repairCandidateBefore = CANDIDATES.length;
			          setCellCommitteeRuntimePhase("repairing", { roleCount: _pipeline.length, candidateBefore: _committeeCandidateBefore, reason: "producer-proof-retry" });
			          const _repairResult = await runCandidateArtifactRepairBeforeOracle("producer-proof-retry-repair", { roleOutcomes: _roleOutcomes });
			          _producerProofRepairAttempted = !!(_repairResult && !_repairResult.skipped);
			          const _repairAddedCandidate = CANDIDATES.length > _repairCandidateBefore;
			          appendOrgAudit({
			            ts: new Date().toISOString(),
			            kind: "producer-proof-repair-handoff",
			            protocol: "omega-producer-proof-repair-handoff/v0",
			            benchmark: _bench,
			            task: task.id,
			            team: TEAM_ID,
			            outcome: {
			              reason: _lastProofOutcome.reason,
			              note: _lastProofOutcome.note,
			              finding: _lastProofOutcome.finding,
			              needsRetry: !!_lastProofOutcome.needsRetry,
			            },
			            repair: _repairResult ? {
			              ok: !!_repairResult.ok,
			              skipped: !!_repairResult.skipped,
			              queued: !!_repairResult.queued,
			              duplicate: !!_repairResult.duplicate,
			              reason: _repairResult.reason,
			              planReason: _repairResult.plan && _repairResult.plan.reason,
			              semanticWeakCount: _repairResult.plan && _repairResult.plan.semanticWeakCount,
			              repairInputCount: _repairResult.plan && _repairResult.plan.repairInputCount,
			            } : null,
			            candidateCountBefore: _repairCandidateBefore,
			            candidateCountAfter: CANDIDATES.length,
			            repairAddedCandidate: _repairAddedCandidate,
			          });
			          if (_repairAddedCandidate && isHeavyRuntimeBenchmark(_bench) && !hasProducerVerifiedCandidateFor(_bench, task.id) && !currentTaskCellAborted()) {
			            await _runProducerProofAutoSmoke(_bench === "swe" ? "post-producer-proof-repair-auto-swe-smoke" : "post-producer-proof-repair-auto-smoke");
			            _refreshProducerProofState();
			          }
			        }
		      }
	      const _artifactDecision = taskCellArtifactDecision({
	        benchmark: _bench,
	        pipeline: _pipeline,
	        completedRoles: _roleOutcomes.map((r) => r && r.role).filter(Boolean),
	        completed: _lastStaffingDecision && _lastStaffingDecision.completed,
	        candidateBefore: _committeeCandidateBefore,
	        candidateCount: CANDIDATES.length,
	        hasGradableCandidate: _committeeHasGradableCandidate,
	        verifiedCandidateQueued: _tb2QueuedAfter || _sweQueuedAfter,
	        won: state.wonThisTask,
	        staffingStopReason: _lastStaffingDecision && _lastStaffingDecision.reason,
	        env: process.env,
  });
  let _artifactGateYieldNoCandidate = false;
  let _artifactQueuedByPolicy = null;
  if (_artifactDecision && _artifactDecision.needsFinalizer) {
	        setCellCommitteeRuntimePhase("artifact-gate", { roleCount: _pipeline.length, candidateBefore: _committeeCandidateBefore });
	        const _artifactInstruction = renderTaskCellArtifactInstruction(_artifactDecision, { pipeline: _pipeline, roleOutcomes: _roleOutcomes });
	        console.log("[omega-org] CELL-ARTIFACT-GATE " + _bench + " " + task.id + " reason=" + _artifactDecision.reason + " roles=" + _artifactDecision.completed + "/" + _artifactDecision.roleCount + " candidates=" + CANDIDATES.length + " — forcing committee integration.");
	        const _artifactPlan = buildDelegateDiscipline({
	          benchmark: _bench,
	          role: _artifactDecision.role,
	          candidateCount: CANDIDATES.length,
	          trainPairCount: Array.isArray(state.currentTask && state.currentTask.train) ? state.currentTask.train.length : 0,
	          requiresReadyCandidate: _bench === "arc",
	          hasReadyCandidate: CANDIDATES.some((c) => c && c.arcTrainPass),
	        });
	        const _artifactPriorWork = [
	          _artifactInstruction,
	          ownTeamLogTailForTask(task, Number(process.env.OMEGA_ORG_CELL_ARTIFACT_TRACE_CHARS || 8000)),
	        ].filter(Boolean).join("\n\n");
	        const _artifactFinalizer = await runDelegateArtifactFinalizer({
	          plan: _artifactPlan,
	          role: _artifactDecision.role,
	          benchmark: _bench,
	          taskBrief: delegateTaskBrief(state.currentTask, _bench),
	          priorWork: _artifactPriorWork,
	          instruction: _artifactInstruction,
	          reason: _artifactDecision.reason,
	        });
	        let _artifactQueued = !!(_artifactFinalizer && _artifactFinalizer.ok);
      if (!_artifactQueued && _bench === "tb2") {
        const q = queueTb2RoleWorkContainer(_artifactDecision.role, "committee-artifact-gate-work-container");
        _artifactQueued = !!(q && q.accepted);
      }
      _artifactQueuedByPolicy = _artifactQueued;
      appendOrgAudit({ ts: new Date().toISOString(), kind: "cell-artifact-gate", benchmark: _bench, task: task.id, team: TEAM_ID, decision: _artifactDecision, finalizer: _artifactFinalizer, queued: _artifactQueued, candidates: CANDIDATES.length });
	        console.log("[omega-org] CELL-ARTIFACT-GATE result " + _bench + " " + task.id + " queued=" + _artifactQueued + " candidates=" + CANDIDATES.length + " reason=" + String(_artifactFinalizer && (_artifactFinalizer.reason || _artifactFinalizer.error) || "").slice(0, 160));
	        if (!_artifactQueued && process.env.OMEGA_ORG_CELL_ARTIFACT_GATE_YIELD !== "0") {
	          _artifactGateYieldNoCandidate = true;
      }
    }
  recordTaskLifecycleOrgan("task-cell-artifact-policy", {
    point: "post-solve",
    outcome: _artifactDecision && _artifactDecision.needsFinalizer ? (_artifactQueuedByPolicy ? "acted" : "attempted") : (_artifactDecision && _artifactDecision.yieldToOracle ? "advised" : "evaluated"),
    evidence: "artifact policy evaluated: reason=" + String(_artifactDecision && _artifactDecision.reason || "") + " needsFinalizer=" + !!(_artifactDecision && _artifactDecision.needsFinalizer) + " yieldToOracle=" + !!(_artifactDecision && _artifactDecision.yieldToOracle) + " finalizerQueued=" + String(_artifactQueuedByPolicy) + " candidates=" + CANDIDATES.length,
  });
  try { appendOrgAudit({ ts: new Date().toISOString(), kind: "cell-committee-staffed", benchmark: _bench, task: task.id, team: TEAM_ID, roles: _pipeline.map((p) => p.roleId), worked: [...WORKED_ASSIGNEES], candidates: CANDIDATES.length, schedule: _schedule ? { protocol: _schedule.protocol, mode: _schedule.mode, slices: (_schedule.slices || []).map((s) => ({ ordinal: s.ordinal, roleId: s.roleId, wallMs: s.wallMs, maxTurns: s.maxTurns })) } : null, executionWaves: _executionWaves ? { protocol: _executionWaves.protocol, mode: _executionWaves.mode, innerCellCount: _executionWaves.innerCellCount, concurrency: _executionWaves.concurrency, waves: (_executionWaves.waves || []).map((w) => ({ ordinal: w.ordinal, roleIds: w.roleIds, concurrency: w.concurrency })) } : null, meshStats: meshBus && typeof meshBus.stats === "function" ? meshBus.stats() : null, versioning: CURRENT_CELL_COMMITTEE.versioning, specialistGap: _specialistGap ? { protocol: _specialistGap.protocol, ruleId: _specialistGap.ruleId, capability: _specialistGap.capability, needsSpecialist: _specialistGap.needsSpecialist, archivedCovered: _specialistGap.archivedCovered, result: _specialistGapResult ? { ok: !!_specialistGapResult.ok, specialist: _specialistGapResult.specialist || null, admitted: !!_specialistGapResult.admitted, reused: !!_specialistGapResult.reused } : null } : null, cellGenome: _cellGenome ? { protocol: _cellGenome.protocol, taskKey: _cellGenome.taskKey, variants: (_cellGenome.variants || []).map((v) => ({ id: v.id, variant: v.variant, status: v.status })), assignments: _cellGenome.assignments || [], promotionPolicy: _cellGenome.promotionPolicy } : null }); } catch {}
  recordTaskLifecycleOrgan("society-cell-committee", {
    point: "post-solve",
    outcome: "acted",
    evidence: "committee staffing completed: roles=" + _pipeline.length + " worked=" + WORKED_ASSIGNEES.size + " candidates=" + CANDIDATES.length + " waves=" + Number(_executionWaves && _executionWaves.waves && _executionWaves.waves.length || 0),
  });
  emitSocietyGenomeRuntimeAudit({ task, reason: "cell-committee-staffed", cellGenome: _cellGenome });
	      if (_artifactGateYieldNoCandidate && REJECTED_CANDIDATE_ARTIFACTS.length) {
	        setCellCommitteeRuntimePhase("repairing", { roleCount: _pipeline.length, candidateBefore: _committeeCandidateBefore });
	        const _preRepairCandidateCount = CANDIDATES.length;
	        await runCandidateArtifactRepairBeforeOracle("cell-artifact-gate-rejected-drafts", { roleOutcomes: _roleOutcomes });
	        const _repairAddedCandidate = CANDIDATES.length > _preRepairCandidateCount;
	        if (_repairAddedCandidate) {
	          _artifactGateYieldNoCandidate = false;
	          _committeeHasGradableCandidate = hasGradableCandidateFor(_bench);
	          if (isHeavyRuntimeBenchmark(_bench) && !hasProducerVerifiedCandidateFor(_bench, task.id)) {
	            await runProducerProofAutoSmokeForCurrentCandidates("post-rejected-draft-repair-auto-smoke", { pipeline: _pipeline, roleOutcomes: _roleOutcomes });
	            _tb2QueuedAfter = _bench === "tb2" && hasProducerVerifiedCandidateFor(_bench, task.id);
	            _sweQueuedAfter = _bench === "swe" && hasProducerVerifiedCandidateFor(_bench, task.id);
	            _committeeHasGradableCandidate = hasGradableCandidateFor(_bench);
	          }
	        }
	      }
	      if (_artifactGateYieldNoCandidate) {
	        await appendMemberWallExitLedger({
	          task,
	          assignee: _artifactDecision && _artifactDecision.role,
	          reason: _artifactDecision && _artifactDecision.reason,
	          abortKind: "cell-artifact-gate-no-candidate",
	          abortLabel: "cell artifact gate",
	          noCandidateSkipped: false,
	        });
	        requestPostLedgerExitAfterOracle(_bench + " " + task.id + " cell-artifact-gate-no-candidate");
	        clearCellCommitteeRuntime(task);
	        return "[cell committee completed without a gradeable artifact and yielded to oracle/rotation]";
	      }
	      if (process.env.OMEGA_ORG_CELL_COMMITTEE_CERTIFY !== "0" && (CANDIDATES.length > _committeeCandidateBefore || (_artifactDecision && _artifactDecision.yieldToOracle)) && _committeeHasGradableCandidate && ORACLES[_bench]) {
    console.log("[omega-org] CELL-COMMITTEE certifying " + _bench + " " + task.id + " candidates=" + CANDIDATES.length + " new=" + (CANDIDATES.length - _committeeCandidateBefore) + " reason=" + String(_artifactDecision && _artifactDecision.reason || "new-candidate").slice(0, 120) + ".");
    setCellCommitteeRuntimePhase("repairing", { roleCount: _pipeline.length, candidateBefore: _committeeCandidateBefore });
    const _preRepairCandidateCount = CANDIDATES.length;
    if (!_producerProofRepairAttempted) {
      await runCandidateArtifactRepairBeforeOracle("cell-committee-certify", { roleOutcomes: _roleOutcomes });
    }
    const _repairAddedCandidate = CANDIDATES.length > _preRepairCandidateCount;
    if (_repairAddedCandidate && isHeavyRuntimeBenchmark(_bench) && !hasProducerVerifiedCandidateFor(_bench, task.id)) {
      await runProducerProofAutoSmokeForCurrentCandidates("post-repair-auto-smoke", { pipeline: _pipeline, roleOutcomes: _roleOutcomes });
      _tb2QueuedAfter = _bench === "tb2" && hasProducerVerifiedCandidateFor(_bench, task.id);
      _sweQueuedAfter = _bench === "swe" && hasProducerVerifiedCandidateFor(_bench, task.id);
      _committeeHasGradableCandidate = hasGradableCandidateFor(_bench);
    }
    setCellCommitteeRuntimePhase("certifying", { roleCount: _pipeline.length, candidateBefore: _committeeCandidateBefore });
    await awaitCandidatePostprocessBeforeOracle("cell-committee-certify");
    const _committeeVerdict = await verifyNode();
    const _committeeWon = !!(_committeeVerdict && _committeeVerdict.ok);
    if (_committeeWon || process.env.OMEGA_ORG_CELL_COMMITTEE_YIELD_ON_CANDIDATE !== "0") {
      console.log("[omega-org] CELL-COMMITTEE yielded " + _bench + " " + task.id + " verdict=" + (_committeeWon ? "pass" : "fail") + " reason=" + String(_committeeVerdict && _committeeVerdict.reason || "").slice(0, 180));
      clearCellCommitteeRuntime(task);
      return "[cell committee queued a gradable candidate and yielded to oracle]";
    }
  }
  clearCellCommitteeRuntime(task);
}
}
