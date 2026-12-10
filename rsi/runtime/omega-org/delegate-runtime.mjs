export function createDelegateRuntime(dependencies, state) {
  const {
    BRAIN,
    MATRIX_V2,
    MODEL,
    ROLE_DEFS,
    ROSTER_IDS,
    TEAM_ID,
    appendOrgAudit,
    broadcastRoleFinding,
    buildDelegateDiscipline,
    buildDelegateSoftFinalizeAudit,
    buildToolForgePreflight,
    core,
    createMemberContextManager,
    currentTaskAbortSignal,
    currentTaskCellAborted,
    delegateSoftFinalizeArtifactOrder,
    delegateTaskBrief,
    ex,
    hasProducerVerifiedCandidateFor,
    isDelegateSoftFinalizeTimeout,
    makeRoleMeshTools,
    mandateFor,
    meshInboxSummary,
    nestedAgentMaxTurns,
    nestedAgentMs,
    normalizeRoleId,
    ownTeamLogTailForTask,
    planDelegateSoftFinalize,
    producerProofDelegateDisciplinePlan,
    proofDelegateToolset,
    provider,
    recordTaskLifecycleOrgan,
    queueDelegateArtifactCandidate,
    queueTb2RoleWorkContainer,
    renderDelegateDisciplinePrompt,
    renderDelegateSoftFinalizePrompt,
    renderProducerProofDelegateDisciplinePrompt,
    renderToolResultsForFinalizer,
    roleCandidateCountSince,
    rotatingOneWaveEnabled,
    rotationMemberTurnCap,
    runAgentBounded,
    runDelegateArtifactFinalizer,
    runOutputToolNames,
    runOutputUsedTool,
    runtimeRecallForTask,
    shouldForceDelegateArtifactFinalizer,
    summarizeTaskCellRoleEvidence,
    tool,
    toolForgePreflightAuditRow,
    traceSink,
    withOmegaMemberMemory,
    wrapToolsWithArtifactProgressGuard,
    wrapToolsWithProducerProofDelegateDiscipline,
    wrapToolsWithToolForgePreflight,
    wrapToolsWithToolForgeWitness,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("delegate runtime state is required");

return function makeDelegateToMember(sharedTools, opts = {}) {
  const currentRoleChoices = () => {
    const ids = state.CURRENT_ACTIVE_ROLE_SPEC && Array.isArray(state.CURRENT_ACTIVE_ROLE_SPEC.roleIds) && state.CURRENT_ACTIVE_ROLE_SPEC.roleIds.length
      ? state.CURRENT_ACTIVE_ROLE_SPEC.roleIds
      : ROSTER_IDS;
    return ids.map(normalizeRoleId).filter((id) => id && id !== "lead").filter((id, i, arr) => arr.indexOf(id) === i);
  };
  return tool({
    name: "delegate_to_member",
    description: "Delegate a step to a specific active society role for this task cell. The named member runs NOW with shared tools/memory/mesh and can propose_solution. Active roles include: " + currentRoleChoices().join(", ") + ". As LEAD: branch the task into the needed roles, then integrate one verified artifact.",
    inputSchema: { role: "string", instruction: "string", wallMs: "number", maxTurns: "number", requiredProofTool: "string" },
    execute: async ({ role, instruction, wallMs, maxTurns, requiredProofTool } = {}) => {
      const r = normalizeRoleId(role);
      const _requiredProofTool = String(requiredProofTool || "").trim();
      const _proofDelegateMode = !!_requiredProofTool;
      const activeDefs = state.CURRENT_ACTIVE_ROLE_SPEC && state.CURRENT_ACTIVE_ROLE_SPEC.roleDefs || {};
      const def = activeDefs[r] || ROLE_DEFS[r];
      const mandate = mandateFor(r, state.CURRENT_TASK && state.CURRENT_TASK.benchmark) || (def && def.mandate);
      if (!mandate) return { ok: false, message: "unknown role '" + r + "' - choose: " + currentRoleChoices().join(", ") };
      const _candidateBefore = state.CANDIDATES.length;
      const _bench = state.CURRENT_TASK && state.CURRENT_TASK.benchmark;
      let _softPolicy = null;
      const _disciplinePlan = buildDelegateDiscipline({
        benchmark: _bench,
        role: r,
        candidateCount: state.CANDIDATES.length,
        trainPairCount: Array.isArray(state.CURRENT_TASK && state.CURRENT_TASK.train) ? state.CURRENT_TASK.train.length : 0,
        requiresReadyCandidate: _bench === "arc",
        hasReadyCandidate: state.CANDIDATES.some((c) => c && c.arcTrainPass),
      });
      try {
        const tb = delegateTaskBrief(state.CURRENT_TASK, _bench);
        const name = def && def.name || r;
        const _delegateBaseTurns = nestedAgentMaxTurns(_bench, 200);
        const _defaultDelegateMaxTurns = rotatingOneWaveEnabled({ matrixV2: MATRIX_V2, benchmark: _bench, env: process.env })
          ? rotationMemberTurnCap({ matrixV2: MATRIX_V2, benchmark: _bench, env: process.env, baseMaxTurns: _delegateBaseTurns })
          : _delegateBaseTurns;
        const _requestedTurns = Math.floor(Number(maxTurns));
        const _delegateMaxTurns = Number.isFinite(_requestedTurns) && _requestedTurns > 0
          ? Math.max(1, Math.min(_delegateBaseTurns, _requestedTurns))
          : _defaultDelegateMaxTurns;
        const _defaultDelegateMs = nestedAgentMs(_bench, 120000, 21600000);
        const _requestedMs = Math.floor(Number(wallMs));
        const _delegateMs = Number.isFinite(_requestedMs) && _requestedMs > 0 ? Math.max(10000, _requestedMs) : _defaultDelegateMs;
        _softPolicy = planDelegateSoftFinalize({
          benchmark: _bench,
          role: r,
          wallMs: _delegateMs,
          maxTurns: _delegateMaxTurns,
          env: process.env,
        });
        const _agentRunMs = _softPolicy && _softPolicy.enabled ? _softPolicy.runMs : _delegateMs;
        // Delegates run the same long tool loops as members → same dynamic working memory (fresh instance per run).
        const _delegateMember = "delegate:" + r;
        const _taskSignal = currentTaskAbortSignal();
        if (_taskSignal && _taskSignal.aborted) throw new Error("task cell already reached terminal oracle verdict");
        const _delegateCtxMgr = createMemberContextManager({ core, provider, benchmark: _bench, taskId: state.CURRENT_TASK && state.CURRENT_TASK.id, member: _delegateMember, env: process.env, ledgerFile: BRAIN + "/context-events.jsonl", signal: _taskSignal, recall: runtimeRecallForTask(state.CURRENT_TASK, _delegateMember) });
        recordTaskLifecycleOrgan("member-context-manager", {
          point: "post-solve",
          outcome: _delegateCtxMgr ? "acted" : "evaluated",
          evidence: "delegate context-manager factory evaluated: member=" + _delegateMember + " managerCreated=" + !!_delegateCtxMgr,
        });
        const _roleMeshTools = makeRoleMeshTools(r);
	        const _proofDisciplinePlan = _proofDelegateMode
	          ? producerProofDelegateDisciplinePlan({
	              benchmark: _bench,
	              taskId: state.CURRENT_TASK && state.CURRENT_TASK.id,
	              role: r,
	              requiredTool: _requiredProofTool,
	              env: process.env,
	            })
	          : null;
	        const _delegateToolsBase = _proofDelegateMode
	          ? proofDelegateToolset([...sharedTools, ..._roleMeshTools], _requiredProofTool)
	          : [...sharedTools, ..._roleMeshTools];
	        const _delegateProofDisciplinedTools = _proofDelegateMode
	          ? wrapToolsWithProducerProofDelegateDiscipline(_delegateToolsBase, {
	              plan: _proofDisciplinePlan,
	              benchmark: _bench,
	              task: state.CURRENT_TASK,
	              member: _delegateMember,
	              role: r,
	            })
	          : _delegateToolsBase;
	        const _delegatePreflight = (() => {
	          try {
	            return buildToolForgePreflight({
	              task: state.CURRENT_TASK,
	              member: _delegateMember,
	              role: r,
	              pressure: opts.toolUsePressure,
	              env: process.env,
	            });
	          } catch { return null; }
	        })();
	        if (_delegatePreflight && _delegatePreflight.active) {
	          try { appendOrgAudit(toolForgePreflightAuditRow({ plan: _delegatePreflight, member: _delegateMember, subtaskId: "delegate_to_member", event: "required" })); } catch {}
	        }
	        const _delegateWitnessedTools = wrapToolsWithToolForgeWitness(_delegateProofDisciplinedTools, {
	          benchmark: _bench,
	          task: state.CURRENT_TASK,
	          member: _delegateMember,
	          subtaskId: "delegate_to_member",
	        });
	        const _delegatePreflightedTools = wrapToolsWithToolForgePreflight(_delegateWitnessedTools, {
	          plan: _delegatePreflight,
	          benchmark: _bench,
	          task: state.CURRENT_TASK,
	          member: _delegateMember,
	          subtaskId: "delegate_to_member",
	        });
		        const _delegateTools = wrapToolsWithArtifactProgressGuard(_delegatePreflightedTools, {
		          benchmark: _bench,
		          task: state.CURRENT_TASK,
		          member: _delegateMember,
          subtaskId: "delegate_to_member",
          role: r,
          cooperativeYield: true,
          getCandidateCount: () => state.CANDIDATES.length,
          getProofCount: () => hasProducerVerifiedCandidateFor(_bench, state.CURRENT_TASK && state.CURRENT_TASK.id) ? 1 : 0,
        });
        const _meshInbox = meshInboxSummary(r);
        const _meshPrompt = _meshInbox ? _meshInbox + "\n\n" : "";
        const _disciplinePrompt = renderDelegateDisciplinePrompt(_disciplinePlan, {
          wallMs: _delegateMs,
          maxTurns: _delegateMaxTurns,
        });
        const _softFinalizePrompt = renderDelegateSoftFinalizePrompt(_softPolicy);
        const _proofToolPrompt = _proofDelegateMode ? [
          "[PRODUCER-PROOF MODE]",
          "This delegated step is not accepted until you call " + _requiredProofTool + " in this member run.",
          "Use terminal_exec only for inspection or setup. Do not use " + _requiredProofTool + " for ls/cat/grep/status-style inspection.",
          "Do not stop after terminal_exec/write_file/edit_file/prose. The required proof tool must exercise the deliverable and queue the verified candidate.",
          "Only proof-relevant tools are available in this mode; inspect/edit only if needed, then call " + _requiredProofTool + " with a behavioral public check.",
        ].join("\n") : "";
        const _proofDisciplinePrompt = _proofDelegateMode ? renderProducerProofDelegateDisciplinePrompt(_proofDisciplinePlan) : "";
        const _instructions = [
          "You are the " + name + " of Omega's society - perform YOUR OWN role inside this task-cell committee.",
          mandate,
          "Use read_mesh/post_mesh to coordinate with peer roles while you work; keep mesh messages concise and evidence-bearing.",
          "Before ending, leave a benchmark-gradeable artifact or concrete container state; the committee will yield to oracle after the wave.",
          _proofToolPrompt,
          _proofDisciplinePrompt,
          _disciplinePrompt,
          _softFinalizePrompt,
        ].filter(Boolean).join("\n\n");
        const _prompt = [
          _meshPrompt,
          "DELEGATED STEP (from the lead): " + String(instruction || "").slice(0, 1000),
          state.CURRENT_CELL_COMMITTEE_PROMPT,
          tb,
        ].filter(Boolean).join("\n\n");
        state.WORKED_ASSIGNEES.add(r);
        const out = await runAgentBounded(
          "delegate_to_member:" + r,
          _agentRunMs,
          withOmegaMemberMemory({ name, instructions: _instructions, model: MODEL, tools: _delegateTools }, _bench),
          _prompt,
          {
            providers: [provider],
            maxTurns: _delegateMaxTurns,
            signal: _taskSignal,
            ...(_delegateCtxMgr ? { contextManager: _delegateCtxMgr } : {}),
            ...(traceSink ? { trace: traceSink } : {}),
            ...(_softPolicy && _softPolicy.enabled ? { timeoutMessage: _softPolicy.timeoutMessage } : {}),
          },
        );
        const finding = String(ex(out)).slice(0, 800);
        if (_proofDelegateMode) {
          const proofToolCalled = runOutputUsedTool(out, _requiredProofTool);
          const verifiedNow = hasProducerVerifiedCandidateFor(_bench, state.CURRENT_TASK && state.CURRENT_TASK.id);
          const evidence = summarizeTaskCellRoleEvidence({
            benchmark: _bench,
            taskId: state.CURRENT_TASK && state.CURRENT_TASK.id,
            role: r,
            phase: proofToolCalled ? "producer-proof-delegate-complete" : "producer-proof-delegate-missing-tool",
            finding,
            note: proofToolCalled ? "required proof tool was called" : "required proof tool was not called",
            artifactQueued: verifiedNow,
            candidateCount: state.CANDIDATES.length,
          });
          const meshSent = broadcastRoleFinding(r, evidence.content);
          try {
            appendOrgAudit({
              ts: new Date().toISOString(),
              kind: "producer-proof-delegate-tool",
              benchmark: _bench,
              task: state.CURRENT_TASK && state.CURRENT_TASK.id,
              team: TEAM_ID,
              role: r,
              requiredProofTool: _requiredProofTool,
              proofToolCalled,
              verifiedCandidateQueued: verifiedNow,
              candidateBefore: _candidateBefore,
              candidates: state.CANDIDATES.length,
              disciplinePlan: _proofDisciplinePlan,
              toolNames: runOutputToolNames(out).slice(-24),
            });
          } catch {}
          return {
            ok: verifiedNow,
            role: r,
            wallMs: _delegateMs,
            runMs: _agentRunMs,
            maxTurns: _delegateMaxTurns,
            finding: finding || evidence.content,
            evidence,
            meshSent,
            artifactQueued: verifiedNow,
            candidateCount: state.CANDIDATES.length,
            softFinalize: _softPolicy,
            producerProofMode: true,
            requiredProofTool: _requiredProofTool,
            proofDiscipline: _proofDisciplinePlan,
            proofToolCalled,
            proofVerified: verifiedNow,
            toolNames: runOutputToolNames(out).slice(-12),
          };
        }
        let artifactQueued = roleCandidateCountSince(r, _candidateBefore) > 0;
        let finalizer = null;
        if (_bench === "tb2" && !artifactQueued) {
          const q = queueTb2RoleWorkContainer(r, "delegate-complete-work-container");
          artifactQueued = !!(q && q.accepted);
        }
        if (!artifactQueued) {
          const q = queueDelegateArtifactCandidate(_bench, r, finding, "delegate-output");
          artifactQueued = !!(q && q.accepted);
        }
        if (!artifactQueued && shouldForceDelegateArtifactFinalizer(_disciplinePlan, { producedArtifact: false, hasReadyCandidate: state.CANDIDATES.some((c) => c && c.arcTrainPass) })) {
          const priorWork = [
            finding,
            renderToolResultsForFinalizer(out, Number(process.env.OMEGA_ORG_DELEGATE_TOOL_RESULT_CHARS || 6000)),
            ownTeamLogTailForTask(state.CURRENT_TASK, Number(process.env.OMEGA_ORG_DELEGATE_TRACE_CHARS || 3000)),
          ].filter(Boolean).join("\n\n");
          finalizer = await runDelegateArtifactFinalizer({
            plan: _disciplinePlan,
            role: r,
            benchmark: _bench,
            taskBrief: tb,
            priorWork,
            instruction,
            reason: "missing-artifact",
            timeoutMs: _softPolicy && _softPolicy.enabled ? _softPolicy.finalizerMs : undefined,
          });
          artifactQueued = !!(finalizer && finalizer.ok);
        }
        const evidence = summarizeTaskCellRoleEvidence({
          benchmark: _bench,
          taskId: state.CURRENT_TASK && state.CURRENT_TASK.id,
          role: r,
          phase: "delegate-complete",
          finding,
          artifactQueued,
          candidateCount: state.CANDIDATES.length,
          finalizer,
        });
        const meshSent = broadcastRoleFinding(r, evidence.content);
        return { ok: true, role: r, wallMs: _delegateMs, runMs: _agentRunMs, maxTurns: _delegateMaxTurns, finding: finding || evidence.content, evidence, meshSent, artifactQueued, candidateCount: state.CANDIDATES.length, finalizer, softFinalize: _softPolicy };
      } catch (e) {
        const note = String(e && e.message ? e.message : e).slice(0, 120);
        const softTimeout = isDelegateSoftFinalizeTimeout(e, _softPolicy);
        if (currentTaskCellAborted()) {
          const evidence = summarizeTaskCellRoleEvidence({
            benchmark: _bench,
            taskId: state.CURRENT_TASK && state.CURRENT_TASK.id,
            role: r,
            phase: "delegate-aborted",
            note: state.EXIT_AFTER_TASK_REASON || note,
            error: note,
            artifactQueued: false,
            candidateCount: state.CANDIDATES.length,
          });
          const meshSent = broadcastRoleFinding(r, evidence.content);
          return { ok: false, role: r, note: state.EXIT_AFTER_TASK_REASON || note, finding: evidence.content, evidence, meshSent, artifactQueued: false, candidateCount: state.CANDIDATES.length, aborted: true };
        }
        if (_proofDelegateMode) {
          const evidence = summarizeTaskCellRoleEvidence({
            benchmark: _bench,
            taskId: state.CURRENT_TASK && state.CURRENT_TASK.id,
            role: r,
            phase: softTimeout ? "producer-proof-delegate-timeout" : "producer-proof-delegate-error",
            note,
            error: note,
            artifactQueued: false,
            candidateCount: state.CANDIDATES.length,
          });
          const meshSent = broadcastRoleFinding(r, evidence.content);
          try {
            appendOrgAudit({
              ts: new Date().toISOString(),
              kind: "producer-proof-delegate-tool",
              benchmark: _bench,
              task: state.CURRENT_TASK && state.CURRENT_TASK.id,
              team: TEAM_ID,
              role: r,
              requiredProofTool: _requiredProofTool,
              proofToolCalled: false,
              verifiedCandidateQueued: false,
              candidates: state.CANDIDATES.length,
              error: note,
            });
          } catch {}
          return {
            ok: false,
            role: r,
            note,
            finding: evidence.content,
            evidence,
            meshSent,
            artifactQueued: false,
            candidateCount: state.CANDIDATES.length,
            producerProofMode: true,
            requiredProofTool: _requiredProofTool,
            proofToolCalled: false,
            proofVerified: false,
            softFinalized: softTimeout,
            softFinalize: _softPolicy,
          };
        }
        let artifactQueued = false;
        let fallbackQueued = false;
        let finalizer = null;
        const _softArtifactOrder = delegateSoftFinalizeArtifactOrder({
          benchmark: _bench,
          softTimeout,
          env: process.env,
        });
        if (_bench === "tb2" && _softArtifactOrder && _softArtifactOrder.preferWorkContainerFallbackFirst) {
          const q = queueTb2RoleWorkContainer(r, "delegate-soft-timeout-work-container");
          artifactQueued = !!(q && q.accepted);
          fallbackQueued = artifactQueued;
        }
        if (!artifactQueued && shouldForceDelegateArtifactFinalizer(_disciplinePlan, { producedArtifact: false, hasReadyCandidate: state.CANDIDATES.some((c) => c && c.arcTrainPass) })) {
          finalizer = await runDelegateArtifactFinalizer({
            plan: _disciplinePlan,
            role: r,
            benchmark: _bench,
            taskBrief: delegateTaskBrief(state.CURRENT_TASK, _bench),
            priorWork: ownTeamLogTailForTask(state.CURRENT_TASK, Number(process.env.OMEGA_ORG_DELEGATE_TRACE_CHARS || 3000)),
            instruction,
            reason: (softTimeout ? "delegate-soft-timeout:" : "delegate-error:") + String(e && e.message ? e.message : e).slice(0, 100),
            timeoutMs: softTimeout && _softPolicy && _softPolicy.enabled ? _softPolicy.finalizerMs : undefined,
          });
          artifactQueued = !!(finalizer && finalizer.ok);
        }
        if (_bench === "tb2" && !artifactQueued) {
          const q = queueTb2RoleWorkContainer(r, softTimeout ? "delegate-soft-timeout-work-container" : "delegate-timeout-work-container");
          artifactQueued = !!(q && q.accepted);
          fallbackQueued = artifactQueued;
        }
        if (softTimeout) {
          try {
            appendOrgAudit({
              ts: new Date().toISOString(),
              kind: "delegate-soft-finalize",
              benchmark: _bench,
              task: state.CURRENT_TASK && state.CURRENT_TASK.id,
              role: r,
              outcome: buildDelegateSoftFinalizeAudit(_softPolicy, {
                artifactQueued,
                finalizerOk: !!(finalizer && finalizer.ok),
                fallbackQueued,
                candidateCount: state.CANDIDATES.length,
                reason: note,
              }),
              artifactOrder: _softArtifactOrder,
              finalizer,
            });
          } catch {}
        }
        const evidence = summarizeTaskCellRoleEvidence({
          benchmark: _bench,
          taskId: state.CURRENT_TASK && state.CURRENT_TASK.id,
          role: r,
          phase: softTimeout ? "delegate-soft-finalize" : "delegate-error",
          note,
          error: note,
          artifactQueued,
          candidateCount: state.CANDIDATES.length,
          finalizer,
        });
        const meshSent = broadcastRoleFinding(r, evidence.content);
        const finalizerOk = softTimeout && !!(finalizer && finalizer.ok);
        return { ok: finalizerOk, role: r, note, finding: evidence.content, evidence, meshSent, artifactQueued, candidateCount: state.CANDIDATES.length, finalizer, artifactFallback: fallbackQueued, softFinalized: softTimeout, softFinalize: _softPolicy };
      }
    },
  });
}
}
