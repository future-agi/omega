export function createTriangulationRuntime(dependencies, state) {
  const {
    ADAPTERS,
    ENV,
    M1_TOOLS,
    MODEL,
    OMEGA_ADVERSARIAL_REFUTATION_PROTOCOL,
    OMEGA_INDEPENDENT_VERIFY_PROTOCOL,
    OMEGA_TRIANGULATE_PROTOCOL,
    PY,
    ROLE_DEFS,
    SANDBOX,
    TEAM_ID,
    VERDICT,
    appendOrgAudit,
    arcVisibleTaskPrompt,
    coreBasicTools,
    createPyKernel,
    deferTaskDispose,
    envFlag,
    ex,
    executeToolDef,
    extractAnswer,
    extractCode,
    extractPatch,
    filterHostPythonTools,
    hostPythonExecutionAllowed,
    independentVerify,
    makeRunPython,
    mandateFor,
    mentorGuidanceFor,
    nestedAgentMaxTurns,
    nestedAgentMs,
    planTriangulationRuntime,
    proposeSolution,
    provider,
    pushCandidate,
    queueAdapterCandidate,
    refutationHandoff,
    refute,
    roster,
    runAgentBounded,
    tool,
    toolNameOfDef,
    traceSink,
    triangulate,
    withOmegaMemberMemory,
    wrapToolsWithArtifactProgressGuard,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("triangulation runtime state is required");

async function runTriangulation(task, benchmark) {
  const hostPythonAllowed = hostPythonExecutionAllowed(benchmark);
  let kernel = null;
  const _disposers = [];   // anti-leak: collect adapter onDispose handlers (tb2/swe solve container) → tear down in finally
  try {
    console.log("[omega-org] TRIANGULATION start (" + benchmark + " " + (task && task.id) + ") candidates=" + state.CANDIDATES.length);
    if (hostPythonAllowed) kernel = createPyKernel(PY, SANDBOX);
    let benchTools = [];
    try {
      if (ADAPTERS[benchmark]) {
        const bt = ADAPTERS[benchmark].memberTools({ tool, provider, task, memberName: "triangulation", ENV, getTok: state.getTok, kernelFactory: () => hostPythonAllowed ? createPyKernel(PY, SANDBOX) : null, onDispose: (fn) => _disposers.push(fn), proposeCandidate: queueAdapterCandidate, latestCandidatePatch: () => state.currentBestSweCommitteePatch() }) || [];
        benchTools = filterHostPythonTools(bt, hostPythonAllowed);
        if (bt && typeof bt.dispose === "function") _disposers.push(bt.dispose);
      }
    } catch {}
    const _leanTriTools = benchmark === "swe" || benchmark === "tb2";
    const _triCoreTools = [...(hostPythonAllowed && kernel ? [makeRunPython(kernel)] : []), proposeSolution];
    const _triCoreBasic = coreBasicTools({ tool, ENV, bench: benchmark }); // lean CORE basics (web_search + run_bash) for the triangulation pre-pass
    const _triSeen = new Set();
    const stools = [..._triCoreTools, ...benchTools, ..._triCoreBasic, ...(_leanTriTools ? [] : M1_TOOLS)].filter((t) => { const n = t && (t.name || (t.spec && t.spec.name)); if (!n || _triSeen.has(n)) return false; _triSeen.add(n); return true; }); // dedupe by name (bench tools win over basics/m1)
    const _triRuntime = planTriangulationRuntime({
      benchmark,
      env: process.env,
      fallbackAgentMs: Math.max(30000, nestedAgentMs(benchmark, 90000, 21600000)),
      fallbackMaxTurns: nestedAgentMaxTurns(benchmark, 200),
      fallbackRefuterMs: Math.max(15000, Number(process.env.OMEGA_ORG_REFUTER_MS || 45000)),
    });
    const tb = ADAPTERS[benchmark] ? ADAPTERS[benchmark].brief(task) : (benchmark === "arc" ? arcVisibleTaskPrompt(task) : "");
    const spec = tb + "\n\nThe deliverable must satisfy the task's ground-truth check (ARC: reproduce every train pair AND generalise to held-out test; SWE: the repo's tests; GAIA/finance: exact/numeric match to gold).";
    const roleEvidence = {};   // roleId -> the agent's free-text output (drives the orthogonal candidate + the organ verdicts)
    const auditVerification = (kind, payload = {}) => {
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind,
          benchmark,
          task: task && task.id,
          team: TEAM_ID,
          candidateCount: state.CANDIDATES.length,
          ...payload,
        });
      } catch {}
    };
    const auditIndependentVerify = (roleId, result) => auditVerification("independent-verify", {
      protocol: OMEGA_INDEPENDENT_VERIFY_PROTOCOL,
      roleId,
      verdict: result && result.verdict,
      admissible: !!(result && result.admissible),
      independenceScore: result && result.independenceScore != null ? result.independenceScore : null,
      effectiveVotes: result && result.effectiveVotes != null ? result.effectiveVotes : null,
      guardFailures: result && Array.isArray(result.guardFailures) ? result.guardFailures.slice(0, 8) : [],
      guards: result && Array.isArray(result.guards) ? result.guards.map((g) => ({ id: g.id, ok: !!g.ok })).slice(0, 8) : [],
      reason: String(result && result.reason || "").slice(0, 240),
    });
    auditVerification("triangulation-runtime-policy", {
      protocol: _triRuntime.protocol,
      mode: _triRuntime.mode,
      hardProbe: !!_triRuntime.hardProbe,
      agentMs: _triRuntime.agentMs,
      maxTurns: _triRuntime.maxTurns,
      refuterMs: _triRuntime.refuterMs,
      reason: _triRuntime.reason,
    });

    // ── PHASE 1: run the three distinct-role agent passes (SIDE EFFECT: feed orthogonal CANDIDATES). ──
    for (const roleId of ["re_performer", "red_teamer", "reviewer"]) {
      const def = ROLE_DEFS[roleId]; if (!def) continue;
      const cands = state.CANDIDATES.slice(-3).map((c, i) => i + ": " + String(c.code || c.answer || c.patch || "").slice(0, 500)).join("\n");
      const instr = "You are the " + def.name + " of Omega's society — perform your OWN role, INPUT-INDEPENDENT: author your OWN derivation/checks from the task itself; do NOT trust the producer's reasoning or chosen inputs (a check that only passes the producer's friendly inputs proves nothing). " + mandateFor(def.id || roleId, benchmark);
      // P2 MENTORSHIP (default-off): if THIS role is empirically struggling, prepend a selectTeacher-chosen
      // peer mentor's coaching directive to its prompt (advisory; "" when off / low-data / no abler peer).
      const prompt = mentorGuidanceFor(roleId) + "TASK:\n" + tb + (cands ? "\n\nCANDIDATES SO FAR:\n" + cands : "") + "\n\nPerform your role NOW. If you derive or confirm a solution, CALL propose_solution with it.";
      try {
        const roleTools = wrapToolsWithArtifactProgressGuard(stools, {
          benchmark,
          task,
          member: "triangulation:" + roleId,
          subtaskId: "triangulation",
          role: roleId,
        });
        const out = await runAgentBounded("triangulation:" + roleId, _triRuntime.agentMs, withOmegaMemberMemory({ name: def.name, instructions: instr, model: MODEL, tools: roleTools }, benchmark), prompt, { providers: [provider], maxTurns: _triRuntime.maxTurns, ...(traceSink ? { trace: traceSink } : {}) });
        state.WORKED_ASSIGNEES.add(roleId);
        const t = ex(out); roleEvidence[roleId] = t;
        if (benchmark === "arc") { const c = extractCode(t); if (c && !state.CANDIDATES.some((x) => x.code === c)) pushCandidate({ by: roleId, code: c, note: "triangulation" }); }
        else if (benchmark === "swe") { const p = extractPatch(t); if (p && !state.CANDIDATES.some((x) => x.patch === p)) queueAdapterCandidate({ by: roleId, patch: p, note: "triangulation" }, { postprocess: false, source: "triangulation" }); }
        else { const a = extractAnswer(t); if (a && !state.CANDIDATES.some((x) => x.answer === a)) pushCandidate({ by: roleId, answer: a, note: "triangulation" }); }
      } catch {}
    }

    // ── PHASE 2: compose the grounded conjunctive-corroboration verdict over the BEST candidate. ──
    const best = state.CANDIDATES.slice().reverse().find((c) => c.code || c.answer || c.patch);
    if (!best) { console.log("[omega-org] TRIANGULATION no gradable candidate (" + benchmark + " " + (task && task.id) + ")"); return; }
    const artifact = String(best.code || best.answer || best.patch || "");
    // refute's ACTUATION path: a real runAgent adapter (prompt->text) so the red-teamer organ can actually
    // PROPOSE a counterexample (otherwise, with no runAgent/refuter and a provenance-only provider, refute is
    // structurally inert and can never return refuted:true).
    const refuteRunAgent = async (prompt) => { try { const o = await runAgentBounded("refuter", _triRuntime.refuterMs, withOmegaMemberMemory({ name: "refuter", instructions: "You are the adversarial RED-TEAMER. Try to BREAK the candidate with a concrete, reproducible counterexample.", model: MODEL, tools: [] }, benchmark), String(prompt), { providers: [provider], maxTurns: 1 }); return ex(o); } catch { return ""; } };
    // Counterexample commands must execute through the benchmark adapter. Calling
    // bash here would run model-authored text on the host with the process env.
    const executorToolName = benchmark === "swe" ? "run_command" : (benchmark === "tb2" ? "terminal_exec" : "");
    const executorTool = executorToolName ? stools.find((entry) => toolNameOfDef(entry) === executorToolName) : null;
    const benchmarkExecutor = executorTool ? async (command) => {
      try {
        const result = await executeToolDef(executorTool, {
          command: String(command).slice(0, 4000),
          timeoutMs: 20000,
          ...(benchmark === "swe" && best.patch ? { patch: best.patch } : {}),
        });
        if (!result || result.ok === false || result.error) {
          return { exitCode: 127, stdout: "", stderr: "benchmark executor unavailable: " + String(result && result.error || "empty result").slice(0, 500), timedOut: false };
        }
        return {
          exitCode: Number.isFinite(Number(result.exitCode)) ? Number(result.exitCode) : 1,
          stdout: String(result.stdout || "").slice(0, 4000),
          stderr: String(result.stderr || "").slice(0, 2000),
          timedOut: !!result.timedOut,
        };
      } catch (e) {
        return { exitCode: 127, stdout: "", stderr: "benchmark executor unavailable: " + String(e && e.message || e).slice(0, 500), timedOut: false };
      }
    } : undefined;
    // Each triad role's run() returns a PRECOMPUTED verdict so triangulate never re-runs a model and its
    // short-circuit cannot lose work. Distinct family/method/source ⇒ the independence guard earns the product.
    const rePerf = async () => {
      try { const r = await independentVerify({ spec, artifact, producerTrace: { inputs: [], method: "synthesis" }, opts: { verifierEvidence: { method: "orthogonal-re-derivation", adversarialInputs: [String(roleEvidence.re_performer || "").slice(0, 200)], readProducerTrace: false, rawVerdict: { verdict: roleEvidence.re_performer ? "PASS" : "ABSTAIN" } } } });
        auditIndependentVerify("re_performer", r);
        return { verdict: r.verdict === VERDICT.PASS ? "pass" : r.verdict === VERDICT.FAIL ? "fail" : "fail", evidence: r.reason }; }
      catch (e) { return { verdict: "fail", evidence: String(e && e.message).slice(0, 120) }; }
    };
    let refutation = null;
    const redTeam = async () => {
      try { refutation = await refute({ candidate: artifact, spec, runAgent: refuteRunAgent, executor: benchmarkExecutor, provider: { family: "gemini", model: MODEL } });
        auditVerification("adversarial-refutation", {
          protocol: OMEGA_ADVERSARIAL_REFUTATION_PROTOCOL,
          roleId: "red_teamer",
          refuted: !!refutation.refuted,
          severity: refutation.severity || "",
          executed: !!(refutation.validated && refutation.validated.executed),
          admitted: !!(refutation.validated && refutation.validated.admitted),
          reproduced: !!(refutation.validated && refutation.validated.reproduced),
          counterexampleAttempted: !!(refutation.proposal && (refutation.proposal.broken || refutation.proposal.checkScript || refutation.proposal.counterexample)),
          hasCounterexample: !!(refutation.counterexample || (refutation.proposal && refutation.proposal.counterexample)),
          targetStage: refutation.targetStage || "",
          reason: String(refutation.reason || "").slice(0, 240),
        });
        return { verdict: refutation.refuted ? "refuted" : "pass", evidence: refutation.reason }; }
      catch (e) { return { verdict: "fail", evidence: "refute unavailable: " + String(e && e.message).slice(0, 100) }; }
    };
    const review = async () => {
      try { const r = await independentVerify({ spec, artifact, producerTrace: { inputs: [], method: "synthesis" }, opts: { verifierEvidence: { method: "ground-truth-recheck", adversarialInputs: [String(roleEvidence.reviewer || "").slice(0, 200)], readProducerTrace: false, rawVerdict: { verdict: roleEvidence.reviewer ? "PASS" : "ABSTAIN" } } } });
        auditIndependentVerify("reviewer", r);
        return { verdict: r.verdict === VERDICT.PASS ? "pass" : r.verdict === VERDICT.FAIL ? "fail" : "fail", evidence: r.reason }; }
      catch (e) { return { verdict: "fail", evidence: String(e && e.message).slice(0, 120) }; }
    };
    const roles = [
      { id: "re_performer", kind: "re-perform", family: "gemini", method: "orthogonal-re-derivation", source: "spec", run: rePerf },
      { id: "red_teamer", kind: "red-team", family: "execution", method: "adversarial-counterexample", source: "reality", run: redTeam },
      { id: "reviewer", kind: "review", family: "gemini", method: "ground-truth-recheck", source: "task", run: review },
    ];
    let tri = null;
    try { tri = await triangulate({ roles, opts: { minIndependence: 0.34, maxConflict: 0.5, candidate: artifact, runAllRoles: envFlag(process.env, "OMEGA_ORG_TRIANGULATION_RUN_ALL_ROLES", true) } }); } catch (e) { tri = { accepted: false, reason: "triangulate error: " + String(e && e.message).slice(0, 100) }; }
    state.LAST_TRIANGULATION = tri;
    auditVerification("triangulate", {
      protocol: OMEGA_TRIANGULATE_PROTOCOL,
      accepted: !!tri.accepted,
      independenceScore: tri.independenceScore != null ? tri.independenceScore : null,
      conflict: tri.conflict != null ? tri.conflict : null,
      posterior: tri.posterior != null ? tri.posterior : null,
      falseAcceptBound: tri.falseAcceptBound != null ? tri.falseAcceptBound : null,
      quorum: tri.quorum || null,
      transcript: Array.isArray(tri.transcript) ? tri.transcript.map((r) => ({ id: r.id, kind: r.kind, verdict: r.verdict })).slice(0, 6) : [],
      reason: String(tri.reason || "").slice(0, 240),
    });
    console.log("[omega-org] TRIANGULATION done (" + benchmark + " " + (task && task.id) + ") accepted=" + !!tri.accepted + " reason=" + String(tri.reason || "").slice(0, 140));
    // A validated refutation → route the directive back to the producer (refutationHandoff, organ #4 / D1).
    if (refutation && refutation.refuted) {
      const handoff = refutationHandoff(refutation, artifact);
      if (!handoff.accept) { try { for (const id of roster) state.meshBus.send("red_teamer", id, handoff.directive.slice(0, 500)); } catch {} }
    }
    // The triad verdict is a SIGNAL on the mesh — NOT the ground truth (the execution oracle decides).
    try { state.meshBus.send("triangulation", "reviewer", "[TRIANGULATION] " + (tri.accepted ? "corroborated" : "NOT corroborated") + " (independence=" + (tri.independenceScore != null ? tri.independenceScore.toFixed(2) : "?") + ", conflict=" + (tri.conflict != null ? tri.conflict.toFixed(2) : "?") + (tri.reason ? ", " + tri.reason : "") + "). The EXECUTION oracle remains the final word."); } catch {}
  } finally { if (kernel) kernel.dispose(); for (const d of _disposers) deferTaskDispose(d); }
}
  return { runTriangulation };
}
