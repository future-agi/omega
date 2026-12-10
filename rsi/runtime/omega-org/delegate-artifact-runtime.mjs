export function createDelegateArtifactRuntime(dependencies, state) {
  const {
    ADAPTERS,
    ENV,
    MODEL,
    SOL_DIR,
    TEAM_ID,
    _tb2CurrentWorkContainer,
    appendOrgAudit,
    candidateArtifactRepairDecision,
    candidateArtifactRepairSpec,
    composeAbortSignal,
    createSweToolBackedArtifactProgressState,
    currentTaskAbortSignal,
    deferTaskDispose,
    delegateFinalizerSpec,
    delegateTaskBrief,
    ex,
    extractAnswer,
    extractExplicitAnswer,
    extractPatch,
    extractSolveProgram,
    extractTb2ScriptArtifact,
    hasProducerVerifiedCandidateFor,
    isHeavyRuntimeBenchmark,
    ownTeamLogTailForTask,
    proposeSolution,
    provider,
    queueAdapterCandidate,
    recordSweToolBackedArtifactToolCall,
    renderSweToolBackedArtifactPrompt,
    renderSweToolBackedRepairPrompt,
    runAgentBounded,
    runArtifactFinalizer,
    runOutputUsedTool,
    summarizeSweToolBackedArtifactProgressState,
    sweToolBackedArtifactBudget,
    sweToolBackedArtifactDecision,
    sweToolBackedArtifactOutcome,
    sweToolBackedArtifactTerminalBlock,
    sweToolBackedArtifactToolPolicy,
    sweToolBackedArtifactToolResultFailed,
    sweToolBackedRepairDecision,
    tb2WorkContainerArtifactProof,
    tool,
    toolNameOfDef,
    traceSink,
    withOmegaMemberMemory,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("delegate artifact state is required");

function queueTb2RoleWorkContainer(role, note = "role-work-container") {
  try {
    if (!state.CURRENT_TASK || state.CURRENT_TASK.benchmark !== "tb2") return { accepted: false, reason: "not tb2" };
    const wc = _tb2CurrentWorkContainer(role);
    if (!wc) return { accepted: false, reason: "no live work container" };
    const proof = tb2WorkContainerArtifactProof(wc);
    if (!proof || proof.ok !== true) {
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "work-container-artifact-proof",
          benchmark: "tb2",
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          team: TEAM_ID,
          role: String(role || "delegate"),
          note,
          queued: false,
          proof,
        });
      } catch {}
      return { accepted: false, reason: "unproven work container: " + String(proof && proof.reason || "no artifact proof").slice(0, 160), proof };
    }
    const q = queueAdapterCandidate({
      by: String(role || "delegate"),
      workContainer: wc,
      tb2WorkContainer: wc,
      note,
      workContainerArtifactProof: proof,
    });
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "work-container-artifact-proof",
        benchmark: "tb2",
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        role: String(role || "delegate"),
        note,
        queued: !!(q && q.accepted && !q.duplicate),
        duplicate: !!(q && q.duplicate),
        candidateCount: q && q.candidateCount,
        proof,
      });
    } catch {}
    if (q && q.accepted && !q.duplicate) {
      console.log("[omega-org] TB2 ROLE-WORK-CONTAINER queued (" + state.CURRENT_TASK.id + ") role=" + String(role || "?") + " container=" + wc + " count=" + (q.candidateCount || state.CANDIDATES.length));
    }
    return q;
  } catch (e) {
    return { accepted: false, reason: String(e && e.message ? e.message : e).slice(0, 180) };
  }
}

function queueDelegateArtifactCandidate(benchmark, role, text, note = "delegate-artifact") {
  const b = String(benchmark || "").toLowerCase();
  const by = String(role || "delegate");
  if (!String(text || "").trim()) return { accepted: false, reason: "empty artifact" };
  try {
    if (b === "arc") {
      const c = extractSolveProgram(text);
      if (!c) return { accepted: false, reason: "no def solve artifact" };
      const q = queueAdapterCandidate({ by, code: c, note });
      if (q && q.accepted && !q.duplicate) {
        try { writeFileSync(SOL_DIR + "/cand_" + (q.candidateCount || state.CANDIDATES.length) + ".py", c); } catch {}
      }
      return q;
    }
    if (b === "swe") {
      const p = extractPatch(text);
      return p ? queueAdapterCandidate({ by, patch: p, note }) : { accepted: false, reason: "no diff artifact" };
    }
    if (b === "tb2") {
      const p = extractPatch(text);
      if (p) return queueAdapterCandidate({ by, patch: p, note });
      const script = extractTb2ScriptArtifact(text);
      return script ? queueAdapterCandidate({ by, answer: script, note }) : { accepted: false, reason: "no tb2 script artifact" };
    }
    const a = b === "gaia" || b === "finance" ? extractExplicitAnswer(text) : extractAnswer(text);
    return a ? queueAdapterCandidate({ by, answer: a, note }) : { accepted: false, reason: "no answer artifact" };
  } catch (e) {
    return { accepted: false, reason: String(e && e.message ? e.message : e).slice(0, 180) };
  }
}

async function runDelegateArtifactFinalizer({ plan, role, benchmark, taskBrief, priorWork, instruction, reason, timeoutMs: requestedTimeoutMs } = {}) {
  if (!plan || !benchmark || !provider) return { ok: false, skipped: true, reason: "missing finalizer plan/provider" };
  const spec = delegateFinalizerSpec(plan, { taskBrief, priorWork, instruction });
  const configuredTimeoutMs = Number(requestedTimeoutMs) || Number(process.env.OMEGA_ORG_DELEGATE_FINALIZE_MS || (isHeavyRuntimeBenchmark(benchmark) ? 120000 : 60000));
  const timeoutMs = Math.max(5000, configuredTimeoutMs);
  if (String(benchmark || "").toLowerCase() === "swe") {
    const toolFinalizer = await runSweToolBackedDelegateArtifactFinalizer({ plan, role, benchmark, taskBrief, priorWork, instruction, reason, timeoutMs });
    const directFallback = process.env.OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_DIRECT_FALLBACK === "1";
    if (!directFallback || (toolFinalizer && !toolFinalizer.skipped) || (toolFinalizer && toolFinalizer.queued)) {
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "delegate-artifact-finalizer",
          benchmark,
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          role,
          reason,
          method: "swe-tool-backed-artifact",
          contentChars: String(toolFinalizer && toolFinalizer.content || "").length,
          queued: !!(toolFinalizer && toolFinalizer.queued),
          duplicate: !!(toolFinalizer && toolFinalizer.duplicate),
          queueReason: toolFinalizer && (toolFinalizer.reason || toolFinalizer.error || ""),
          verifiedQueued: !!(toolFinalizer && toolFinalizer.verifiedQueued),
          usedTools: toolFinalizer && toolFinalizer.usedTools || [],
        });
      } catch {}
      return toolFinalizer || { ok: false, skipped: true, reason: "swe-tool-backed-artifact-unavailable" };
    }
  }
  try {
    const fin = await runArtifactFinalizer({
      benchmark,
      role,
      model: MODEL,
      provider,
      runAgentBounded,
      timeoutMs,
      spec,
      traceSink,
    });
    const content = String((fin && fin.content) || "");
    const q = queueDelegateArtifactCandidate(benchmark, role, content, "delegate-finalizer:" + String(reason || "missing-artifact"));
    appendOrgAudit({ ts: new Date().toISOString(), kind: "delegate-artifact-finalizer", benchmark, task: state.CURRENT_TASK && state.CURRENT_TASK.id, role, reason, contentChars: content.length, queued: !!(q && q.accepted && !q.duplicate), duplicate: !!(q && q.duplicate), queueReason: q && q.reason });
    return { ok: !!(q && q.accepted), queued: !!(q && q.accepted && !q.duplicate), duplicate: !!(q && q.duplicate), content: content.slice(0, 1200), reason: q && q.reason };
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).slice(0, 240);
    appendOrgAudit({ ts: new Date().toISOString(), kind: "delegate-artifact-finalizer-error", benchmark, task: state.CURRENT_TASK && state.CURRENT_TASK.id, role, reason, error: msg });
    return { ok: false, error: msg };
  }
}

function buildSweToolBackedRepairTools(role = "candidate_repair_surgeon") {
  if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe")) return [];
  const out = [proposeSolution];
  try {
    const adapter = ADAPTERS && ADAPTERS.swe;
    const benchTools = adapter && typeof adapter.memberTools === "function"
      ? adapter.memberTools({
        tool,
        provider,
        task: state.CURRENT_TASK,
        memberName: role,
        ENV,
        getTok: state.getTok,
        proposeCandidate: queueAdapterCandidate,
        latestCandidatePatch: () => state.currentBestSweCommitteePatch(),
        onDispose: (fn) => deferTaskDispose(fn),
      }) || []
      : [];
    for (const t of benchTools) out.push(t);
  } catch (e) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "swe-tool-backed-repair-tool-build-error",
        benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        role,
        reason: String(e && e.message ? e.message : e).slice(0, 240),
      });
    } catch {}
  }
  const seen = new Set();
  return out.filter((t) => {
    const name = toolNameOfDef(t);
    if (!name || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

function wrapToolsWithSweToolBackedArtifactProgress(tools, { state = null, role = "", reason = "", attempt = 0, onTerminalBlock = null } = {}) {
  if (!state || !Array.isArray(tools) || !tools.length) return tools;
  const emit = (event, toolName = "", decision = null, result = null) => {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "swe-tool-backed-artifact-progress",
        protocol: "omega-swe-tool-backed-artifact/v0",
        benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        role,
        reason,
        attempt,
        event,
        toolName,
        decision,
        result: result && typeof result === "object" ? {
          ok: !sweToolBackedArtifactToolResultFailed(result),
          accepted: result.accepted,
          blocked: result.blocked,
          candidateQueued: result.candidateQueued,
          verified: result.verified,
          error: String(result.error || result.reason || "").slice(0, 240),
        } : null,
        progress: summarizeSweToolBackedArtifactProgressState(state),
      });
    } catch {}
  };
  const wrapExec = (name, fn) => {
    if (typeof fn !== "function") return fn;
    return async function sweToolBackedArtifactProgressTool(...args) {
      const decision = sweToolBackedArtifactToolPolicy({ toolName: name, state, env: process.env });
      if (decision && decision.action === "block") {
        const blocked = {
          ok: false,
          accepted: false,
          blocked: true,
          protocol: decision.protocol,
          reason: decision.reason,
          hint: decision.hint,
        };
        recordSweToolBackedArtifactToolCall(state, name, blocked);
        emit("blocked", name, decision, blocked);
        const terminalBlock = sweToolBackedArtifactTerminalBlock(decision, state);
        if (terminalBlock && terminalBlock.terminal && typeof onTerminalBlock === "function") {
          try { onTerminalBlock({ toolName: name, decision, blocked, terminalBlock }); } catch {}
        }
        return blocked;
      }
      let result = null;
      try {
        result = await fn.apply(this, args);
        recordSweToolBackedArtifactToolCall(state, name, result);
        emit("used", name, decision, result);
        return result;
      } catch (e) {
        recordSweToolBackedArtifactToolCall(state, name, { ok: false, error: String(e && e.message ? e.message : e).slice(0, 240) });
        emit("error", name, decision, { ok: false, error: String(e && e.message ? e.message : e).slice(0, 240) });
        throw e;
      }
    };
  };
  return tools.map((toolDef) => {
    if (!toolDef || typeof toolDef !== "object") return toolDef;
    const name = toolNameOfDef(toolDef);
    let out = toolDef;
    if (typeof toolDef.execute === "function") out = { ...out, execute: wrapExec(name, toolDef.execute) };
    if (toolDef.spec && typeof toolDef.spec === "object" && typeof toolDef.spec.execute === "function") {
      out = { ...out, spec: { ...toolDef.spec, execute: wrapExec(name, toolDef.spec.execute) } };
    }
    return out;
  });
}

async function runSweToolBackedDelegateArtifactFinalizer({
  role = "swe_artifact_surgeon",
  benchmark = "swe",
  taskBrief = "",
  priorWork = "",
  instruction = "",
  reason = "missing-artifact",
  timeoutMs = 120000,
} = {}) {
  if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe") || !provider) {
    return { ok: false, skipped: true, reason: "not-swe-or-missing-provider" };
  }
  const finalizerRole = String(role || "swe_artifact_surgeon");
  const artifactTools = buildSweToolBackedRepairTools(finalizerRole);
  const decision = sweToolBackedArtifactDecision({
    benchmark,
    reason,
    tools: artifactTools,
    env: process.env,
  });
  if (!decision.shouldRun) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "swe-tool-backed-artifact-finalizer-skip",
        protocol: decision.protocol,
        benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        role: finalizerRole,
        reason,
        decisionReason: decision.decisionReason,
        tools: decision.tools,
      });
    } catch {}
    return { ok: false, skipped: true, reason: decision.decisionReason, decision };
  }
  const candidateCountBefore = state.CANDIDATES.length;
  const verifiedBefore = hasProducerVerifiedCandidateFor("swe", state.CURRENT_TASK.id);
  const artifactBudget = sweToolBackedArtifactBudget({
    benchmark,
    requestedTimeoutMs: timeoutMs,
    env: process.env,
  });
  const totalTimeoutMs = Math.max(5000, Number(artifactBudget && artifactBudget.totalMs) || Number(timeoutMs) || 120000);
  const startedAt = Date.now();
  const maxAttempts = Math.max(1, Number(artifactBudget && artifactBudget.maxAttempts) || 2);
  const maxTurns = Math.max(2, Number(artifactBudget && artifactBudget.maxTurns) || 32);
  const requireRunCommand = process.env.OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_REQUIRE_RUN_COMMAND !== "0";
  const usedToolSet = new Set();
  const attemptSummaries = [];
  let out = null;
  let content = "";
  let queueFromText = null;
  let error = "";
  let finalOutcome = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remainingMs = Math.max(0, totalTimeoutMs - (Date.now() - startedAt));
    if (remainingMs < 5000) break;
    const retryReserveMs = attempt < maxAttempts
      ? Math.min(Math.max(5000, Number(artifactBudget && artifactBudget.retryReserveMs) || 60000), Math.max(5000, remainingMs - 5000))
      : 0;
    const attemptWallMs = attempt < maxAttempts
      ? Math.max(5000, remainingMs - retryReserveMs)
      : Math.max(5000, remainingMs);
    const candidateCountBeforeAttempt = state.CANDIDATES.length;
    const verifiedBeforeAttempt = hasProducerVerifiedCandidateFor("swe", state.CURRENT_TASK.id);
    const progressState = createSweToolBackedArtifactProgressState({ env: process.env });
    const attemptAbort = new AbortController();
    let terminalBlock = null;
    const attemptTools = wrapToolsWithSweToolBackedArtifactProgress(artifactTools, {
      state: progressState,
      role: finalizerRole,
      reason,
      attempt,
      onTerminalBlock: (info) => {
        terminalBlock = info && info.terminalBlock ? info.terminalBlock : info;
        try {
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "swe-tool-backed-artifact-terminal-block",
            protocol: decision.protocol,
            benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            team: TEAM_ID,
            role: finalizerRole,
            reason,
            attempt,
            toolName: info && info.toolName,
            terminalBlock,
          });
        } catch {}
        try {
          attemptAbort.abort(new Error("swe tool-backed artifact submit-required: " + String(terminalBlock && terminalBlock.reason || "terminal-block")));
        } catch {
          try { attemptAbort.abort(); } catch {}
        }
      },
    });
    const rendered = renderSweToolBackedArtifactPrompt({
      role: finalizerRole,
      reason,
      taskBrief,
      priorWork,
      instruction,
      retry: attempt > 1 && finalOutcome ? finalOutcome : null,
    });
    let attemptOut = null;
    let attemptContent = "";
    let attemptQueueFromText = null;
    let attemptError = "";
    try {
      attemptOut = await runAgentBounded(
        "swe-tool-backed-artifact:" + state.CURRENT_TASK.id + ":" + finalizerRole + ":" + String(reason || "missing-artifact") + ":attempt-" + attempt,
        attemptWallMs,
        withOmegaMemberMemory({
          name: finalizerRole,
          instructions: rendered.instructions,
          model: MODEL,
          tools: attemptTools,
        }, "swe"),
        rendered.prompt,
        {
          providers: [provider],
          maxTurns,
          signal: composeAbortSignal(attemptAbort.signal, currentTaskAbortSignal()),
          ...(traceSink ? { trace: traceSink } : {}),
          timeoutMessage: "swe tool-backed artifact wall " + attemptWallMs + "ms",
        },
      );
      attemptContent = String(ex(attemptOut) || "");
      if (state.CANDIDATES.length === candidateCountBeforeAttempt && attemptContent.trim()) {
        const patch = extractPatch(attemptContent);
        if (patch) {
          attemptQueueFromText = queueAdapterCandidate(
            { by: finalizerRole, patch, note: "swe-tool-backed-artifact:" + String(reason || "missing-artifact") },
            { source: "swe-tool-backed-artifact-output" },
          );
        }
      }
    } catch (e) {
      attemptError = String(e && e.message ? e.message : e).slice(0, 300);
    }
    out = attemptOut || out;
    content = attemptContent || content;
    queueFromText = attemptQueueFromText || queueFromText;
    error = attemptError;
    const candidateCountAfterAttempt = state.CANDIDATES.length;
    const verifiedAfterAttempt = hasProducerVerifiedCandidateFor("swe", state.CURRENT_TASK.id);
    const progressSummary = summarizeSweToolBackedArtifactProgressState(progressState);
    const progressUsedTools = Array.isArray(progressSummary.usedTools) ? progressSummary.usedTools : [];
    const rawFallbackTools = ["read_file", "grep", "list_dir", "make_patch", "check_patch_applies", "propose_solution"]
      .filter((name) => runOutputUsedTool(attemptOut, name));
    const attemptUsedTools = [...new Set([
      ...(progressUsedTools.length ? progressUsedTools : rawFallbackTools),
    ])].sort();
    for (const name of attemptUsedTools) usedToolSet.add(name);
    finalOutcome = sweToolBackedArtifactOutcome({
      candidateQueued: candidateCountAfterAttempt > candidateCountBeforeAttempt,
      verifiedQueued: !verifiedBeforeAttempt && verifiedAfterAttempt,
      usedTools: attemptUsedTools,
      contentChars: attemptContent.length,
      error: attemptError,
      requireRunCommand,
    });
    const retryableTimeout = !!(attemptError && /wall|timeout/i.test(attemptError) && candidateCountAfterAttempt === candidateCountBeforeAttempt && verifiedAfterAttempt === verifiedBeforeAttempt);
    const willRetry = !terminalBlock && !!((finalOutcome && finalOutcome.needsRetry) || retryableTimeout)
      && attempt < maxAttempts
      && Date.now() - startedAt < totalTimeoutMs - 5000;
    attemptSummaries.push({
      attempt,
      reason: finalOutcome.reason,
      needsRetry: !!finalOutcome.needsRetry,
      retryableTimeout,
      willRetry,
      usedTools: attemptUsedTools,
      candidateQueued: candidateCountAfterAttempt > candidateCountBeforeAttempt,
      verifiedQueued: !verifiedBeforeAttempt && verifiedAfterAttempt,
      contentChars: attemptContent.length,
      error: attemptError,
      progress: progressSummary,
      terminalBlock,
    });
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "swe-tool-backed-artifact-finalizer",
        protocol: decision.protocol,
        benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        role: finalizerRole,
        reason,
        decisionReason: decision.decisionReason,
        tools: decision.tools,
        budget: artifactBudget,
        attempt,
        maxAttempts,
        maxTurns,
        attemptWallMs,
        retryReserveMs,
        usedTools: attemptUsedTools,
        progress: progressSummary,
        candidateCountBefore: candidateCountBeforeAttempt,
        candidateCountAfter: candidateCountAfterAttempt,
        candidateQueued: candidateCountAfterAttempt > candidateCountBeforeAttempt,
        verifiedBefore: verifiedBeforeAttempt,
        verifiedAfter: verifiedAfterAttempt,
        verifiedQueued: !verifiedBeforeAttempt && verifiedAfterAttempt,
        outcome: finalOutcome,
        retryableTimeout,
        willRetry,
        queueFromText: attemptQueueFromText ? {
          accepted: !!attemptQueueFromText.accepted,
          duplicate: !!attemptQueueFromText.duplicate,
          reason: attemptQueueFromText.reason || attemptQueueFromText.error || "",
        } : null,
        contentChars: attemptContent.length,
        error: attemptError,
        terminalBlock,
      });
    } catch {}
    if (terminalBlock) break;
    if (!willRetry) break;
  }
  const candidateCountAfter = state.CANDIDATES.length;
  const verifiedAfter = hasProducerVerifiedCandidateFor("swe", state.CURRENT_TASK.id);
  const usedTools = [...usedToolSet];
  return {
    ok: !error && (candidateCountAfter > candidateCountBefore || (!verifiedBefore && verifiedAfter)),
    queued: candidateCountAfter > candidateCountBefore,
    duplicate: !!(queueFromText && queueFromText.duplicate),
    verifiedQueued: !verifiedBefore && verifiedAfter,
    skipped: false,
    usedTools,
    error,
    outcome: finalOutcome,
    attempts: attemptSummaries,
    reason: error || (finalOutcome && finalOutcome.reason) || (candidateCountAfter > candidateCountBefore ? "tool-backed-artifact-queued" : "no-clean-swe-patch"),
    content: content.slice(0, 1200),
    decision,
    budget: artifactBudget,
  };
}

async function runSweToolBackedCandidateRepair({ plan, spec, source = "pre-oracle", timeoutMs = 120000 } = {}) {
  if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe") || !provider) {
    return { ok: false, skipped: true, reason: "not-swe-or-missing-provider" };
  }
  const role = String((plan && plan.role) || "candidate_repair_surgeon");
  const repairTools = buildSweToolBackedRepairTools(role);
  const decision = sweToolBackedRepairDecision({
    benchmark: state.CURRENT_TASK.benchmark,
    repairPlan: plan,
    tools: repairTools,
    env: process.env,
  });
  if (!decision.shouldRun) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "swe-tool-backed-repair-skip",
        protocol: decision.protocol,
        benchmark: state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK.id,
        team: TEAM_ID,
        source,
        reason: decision.reason,
        tools: decision.tools,
      });
    } catch {}
    return { ok: false, skipped: true, reason: decision.reason, decision };
  }
  const candidateCountBefore = state.CANDIDATES.length;
  const verifiedBefore = hasProducerVerifiedCandidateFor("swe", state.CURRENT_TASK.id);
  const rendered = renderSweToolBackedRepairPrompt({
    repairSpec: spec,
    repairPlan: plan,
    taskBrief: delegateTaskBrief(state.CURRENT_TASK, "swe"),
  });
  let out = null;
  let content = "";
  let queueFromText = null;
  let error = "";
  try {
    out = await runAgentBounded(
      "swe-tool-backed-repair:" + state.CURRENT_TASK.id + ":" + source,
      Math.max(5000, Number(timeoutMs) || 120000),
      withOmegaMemberMemory({
        name: role,
        instructions: rendered.instructions,
        model: MODEL,
        tools: repairTools,
      }, "swe"),
      rendered.prompt,
      {
        providers: [provider],
        maxTurns: Math.max(2, Number(process.env.OMEGA_ORG_SWE_TOOL_BACKED_REPAIR_TURNS || 8)),
        signal: currentTaskAbortSignal(),
        ...(traceSink ? { trace: traceSink } : {}),
        timeoutMessage: "swe tool-backed repair wall " + Math.max(5000, Number(timeoutMs) || 120000) + "ms",
      },
    );
    content = String(ex(out) || "");
    if (state.CANDIDATES.length === candidateCountBefore && content.trim()) {
      const patch = extractPatch(content);
      if (patch) queueFromText = queueAdapterCandidate({ by: role, patch, note: "swe-tool-backed-repair:" + source }, { source: "swe-tool-backed-repair-output" });
    }
  } catch (e) {
    error = String(e && e.message ? e.message : e).slice(0, 300);
  }
  const verifiedAfter = hasProducerVerifiedCandidateFor("swe", state.CURRENT_TASK.id);
  const candidateCountAfter = state.CANDIDATES.length;
  const usedTools = ["read_file", "grep", "list_dir", "make_patch", "check_patch_applies", "run_command", "propose_solution"]
    .filter((name) => runOutputUsedTool(out, name));
  try {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "swe-tool-backed-repair",
      protocol: decision.protocol,
      benchmark: state.CURRENT_TASK.benchmark,
      task: state.CURRENT_TASK.id,
      team: TEAM_ID,
      source,
      role,
      reason: plan && plan.reason,
      tools: decision.tools,
      usedTools,
      candidateCountBefore,
      candidateCountAfter,
      candidateQueued: candidateCountAfter > candidateCountBefore,
      verifiedBefore,
      verifiedAfter,
      verifiedQueued: !verifiedBefore && verifiedAfter,
      queueFromText: queueFromText ? {
        accepted: !!queueFromText.accepted,
        duplicate: !!queueFromText.duplicate,
        reason: queueFromText.reason || queueFromText.error || "",
      } : null,
      contentChars: content.length,
      error,
    });
  } catch {}
  return {
    ok: !error && candidateCountAfter > candidateCountBefore,
    queued: candidateCountAfter > candidateCountBefore,
    verifiedQueued: !verifiedBefore && verifiedAfter,
    skipped: false,
    usedTools,
    error,
    decision,
    content: content.slice(0, 1200),
  };
}

async function runCandidateArtifactRepairBeforeOracle(source = "pre-oracle", { roleOutcomes = [] } = {}) {
  const benchmark = state.CURRENT_TASK && state.CURRENT_TASK.benchmark;
  const rejectedCandidates = Array.isArray(state.REJECTED_CANDIDATE_ARTIFACTS) ? state.REJECTED_CANDIDATE_ARTIFACTS : [];
  if (!benchmark || !provider || (!state.CANDIDATES.length && !rejectedCandidates.length)) return { ok: false, skipped: true, reason: "missing task/provider/candidates" };
  const plan = candidateArtifactRepairDecision({
    benchmark,
    candidates: state.CANDIDATES,
    rejectedCandidates,
    roleOutcomes,
    taskBrief: delegateTaskBrief(state.CURRENT_TASK, benchmark),
    meshTail: ownTeamLogTailForTask(state.CURRENT_TASK, Number(process.env.OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_TRACE_CHARS || 6000)),
    source,
    env: process.env,
  });
  if (!plan.shouldRepair) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "candidate-artifact-repair-skip",
        benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        source,
        reason: plan.reason,
        candidateCount: plan.candidateCount,
        rejectedCandidateCount: plan.rejectedCandidateCount,
        repairInputCount: plan.repairInputCount,
        summarizedCandidates: (plan.summarizedCandidates || []).length,
        rejectedArtifacts: (plan.rejectedArtifacts || []).length,
        semanticWeakCount: plan.semanticWeakCount,
        hasSemanticWeakProofFailure: !!plan.hasSemanticWeakProofFailure,
      });
    } catch {}
    return { ok: false, skipped: true, reason: plan.reason, plan };
  }
  const spec = candidateArtifactRepairSpec(plan);
  const configuredTimeoutMs = Number(process.env.OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_MS || process.env.OMEGA_ORG_DELEGATE_FINALIZE_MS || (isHeavyRuntimeBenchmark(benchmark) ? 120000 : 60000));
  const timeoutMs = Math.max(5000, configuredTimeoutMs);
  if (benchmark === "swe") {
    const toolRepair = await runSweToolBackedCandidateRepair({ plan, spec, source, timeoutMs });
    const directFallback = process.env.OMEGA_ORG_SWE_TOOL_BACKED_REPAIR_DIRECT_FALLBACK === "1";
    if (toolRepair && !toolRepair.skipped && (toolRepair.queued || !directFallback)) {
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "candidate-artifact-repair",
          protocol: plan.protocol,
          benchmark,
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          team: TEAM_ID,
          source,
          reason: plan.reason,
          role: plan.role,
          timeoutMs,
          method: "swe-tool-backed-repair",
          attempts: 1,
          contentChars: String(toolRepair.content || "").length,
          queued: !!toolRepair.queued,
          duplicate: false,
          queueReason: toolRepair.error || "",
          candidateCountBefore: plan.candidateCount,
          rejectedCandidateCountBefore: plan.rejectedCandidateCount,
          repairInputCount: plan.repairInputCount,
          candidateCountAfter: state.CANDIDATES.length,
          summarizedCandidates: (plan.summarizedCandidates || []).map((c) => ({
            ordinal: c.ordinal,
            by: c.by,
            kind: c.kind,
            note: c.note,
            chars: c.chars,
          })),
          rejectedArtifacts: (plan.rejectedArtifacts || []).map((c) => ({
            ordinal: c.ordinal,
            by: c.by,
            kind: c.kind,
            note: c.note,
            reason: String(c.rejectReason || "").slice(0, 260),
            chars: c.chars,
          })),
          roleEvidenceCount: (plan.roleEvidence || []).length,
          proofFailureCount: (plan.proofFailures || []).length,
          proofFailures: (plan.proofFailures || []).slice(0, 4).map((x) => String(x).slice(0, 700)),
          toolBacked: {
            usedTools: toolRepair.usedTools || [],
            verifiedQueued: !!toolRepair.verifiedQueued,
            error: toolRepair.error || "",
          },
        });
      } catch {}
      return { ok: !!toolRepair.queued, queued: !!toolRepair.queued, duplicate: false, reason: toolRepair.error || "swe-tool-backed-repair", content: toolRepair.content || "", plan, toolRepair };
    }
  }
  try {
    const fin = await runArtifactFinalizer({
      benchmark,
      role: plan.role,
      model: MODEL,
      provider,
      runAgentBounded,
      timeoutMs,
      spec,
      traceSink,
    });
    const content = String((fin && fin.content) || "");
    const q = queueDelegateArtifactCandidate(benchmark, plan.role, content, "candidate-artifact-repair:" + source);
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "candidate-artifact-repair",
      protocol: plan.protocol,
      benchmark,
      task: state.CURRENT_TASK && state.CURRENT_TASK.id,
      team: TEAM_ID,
      source,
      reason: plan.reason,
      role: plan.role,
      timeoutMs,
      method: fin && fin.method,
      attempts: fin && fin.attempts,
      contentChars: content.length,
      queued: !!(q && q.accepted && !q.duplicate),
      duplicate: !!(q && q.duplicate),
      queueReason: q && q.reason,
      candidateCountBefore: plan.candidateCount,
      rejectedCandidateCountBefore: plan.rejectedCandidateCount,
      repairInputCount: plan.repairInputCount,
      candidateCountAfter: state.CANDIDATES.length,
      summarizedCandidates: (plan.summarizedCandidates || []).map((c) => ({
        ordinal: c.ordinal,
        by: c.by,
        kind: c.kind,
        note: c.note,
        chars: c.chars,
      })),
      rejectedArtifacts: (plan.rejectedArtifacts || []).map((c) => ({
        ordinal: c.ordinal,
        by: c.by,
        kind: c.kind,
        note: c.note,
        reason: String(c.rejectReason || "").slice(0, 260),
        chars: c.chars,
      })),
      roleEvidenceCount: (plan.roleEvidence || []).length,
      proofFailureCount: (plan.proofFailures || []).length,
      proofFailures: (plan.proofFailures || []).slice(0, 4).map((x) => String(x).slice(0, 700)),
    });
    return { ok: !!(q && q.accepted), queued: !!(q && q.accepted && !q.duplicate), duplicate: !!(q && q.duplicate), reason: q && q.reason, content: content.slice(0, 1200), plan };
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).slice(0, 240);
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "candidate-artifact-repair-error",
      protocol: plan.protocol,
      benchmark,
      task: state.CURRENT_TASK && state.CURRENT_TASK.id,
      team: TEAM_ID,
      source,
      reason: plan.reason,
      error: msg,
      candidateCountBefore: plan.candidateCount,
      rejectedCandidateCountBefore: plan.rejectedCandidateCount,
      repairInputCount: plan.repairInputCount,
    });
    return { ok: false, error: msg, plan };
  }
}
  return { queueDelegateArtifactCandidate, queueTb2RoleWorkContainer, runCandidateArtifactRepairBeforeOracle, runDelegateArtifactFinalizer };
}
