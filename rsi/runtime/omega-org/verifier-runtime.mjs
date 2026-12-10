// The lessons every member receives after an oracle verdict (C3b 2a follow-up: exported so the conformance test can check
// that no lesson built from a FAIL or SKIP reason carries a reference value, ruling 55). The TB2 path appends a typed
// diagnosis to the FAIL lesson below.
export function oracleSkipLesson(reason) {
  return "[ORACLE-SKIP] The check was skipped because benchmark/provider infrastructure was unavailable. This is NOT a solution refutation. REASON: " + reason + ". Do not mark the approach wrong; retry when infrastructure/context is healthy.";
}
export function oracleFailLesson(reason) {
  return "[ORACLE] Your proposed solution was REJECTED by an EXECUTED check (run against reality, not opinion). REASON: " + reason + ". Do not re-assert done — reason about WHY and try a fundamentally different transformation, then propose_solution again.";
}

export function createVerifyNode(dependencies, state) {
  const {
    ADAPTERS,
    BRAIN,
    BRAIN_CONSOLIDATE,
    BRAIN_SQLITE,
    ORACLES,
    SMOKE,
    TEAM_ID,
    WIN_PERSIST_CAP,
    _kw,
    appendCandidateAuditSnapshot,
    appendCandidateOracleReadinessAudit,
    appendEarlyPassLedger,
    appendFileSync,
    appendImmediateOracleVerdictLedger,
    appendOrgAudit,
    brainMemory,
    candidateReadinessBlockedVerdict,
    commitForGrading,
    compactWinArtifactForMemory,
    core,
    emitVerifierFabricTraveler,
    gateCandidates,
    generalizeText,
    goalKeyOf,
    memberReliability,
    memoryRemember,
    persistPostOracleRepairFeedback,
    recordFailure,
    recordFitness,
    recordMemberOutcome,
    recordToolOutcome,
    requestPostLedgerExitAfterOracle,
    roster,
    runOracleBoundary,
    shouldReuseTerminalOracleVerdict,
    taskInputHash,
    verifiedMemory,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("verifier runtime state is required");

return async function verifyNode() {
  const task = state.CURRENT_TASK;
  const oracle = task ? ORACLES[task.benchmark] : null;
  if (!oracle) { state.LAST_VERIFY = { ok: false, reason: "no oracle for benchmark " + (task && task.benchmark) }; return state.LAST_VERIFY; }
  if (shouldReuseTerminalOracleVerdict({
    ledgered: state.ORACLE_VERDICT_LEDGERED_THIS_TASK || state.EARLY_LEDGERED_THIS_TASK,
    hasVerdict: !!state.LAST_VERIFY,
    inFlight: state.IN_EARLY_CERTIFY,
    allowRegrade: process.env.OMEGA_ORG_ALLOW_POST_VERDICT_REVERIFY === "1",
  })) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "oracle-verdict-reuse",
        benchmark: task && task.benchmark,
        task: task && task.id,
        team: TEAM_ID,
        source: "verifyNode.terminal-ledgered",
        oracle: state.LAST_VERIFY && state.LAST_VERIFY.ok ? "pass" : (state.LAST_VERIFY && state.LAST_VERIFY.skipped ? "skip" : "fail"),
        reason: String(state.LAST_VERIFY && state.LAST_VERIFY.reason || "").slice(0, 240),
      });
    } catch {}
    return state.LAST_VERIFY;
  }
  if (state.EXIT_AFTER_TASK_REASON && state.LAST_VERIFY) return state.LAST_VERIFY;
  if (state.WON_THIS_TASK && state.LAST_VERIFY && state.LAST_VERIFY.ok) return state.LAST_VERIFY;
  // CHEAP PRE-VERIFY (acceptance-gate, organ #2): drop malformed candidates BEFORE the expensive oracle.
  let toGrade = state.CANDIDATES;
  if (state.CANDIDATES.length) {
    const gated = await gateCandidates(task.benchmark, state.CANDIDATES);
    if (gated.accepted.length === 0) {
      const why = gated.violations.flatMap((v) => v.violations).slice(0, 4).join("; ");
      state.LAST_VERIFY = { ok: false, reason: "acceptance-gate: ALL " + state.CANDIDATES.length + " candidate(s) malformed (skipped the oracle) — " + (why || "missing the prescribed deliverable") };
      emitVerifierFabricTraveler(task, state.LAST_VERIFY, { source: "verifyNode.acceptance-gate", candidateCount: state.CANDIDATES.length, acceptedCount: 0, oracleCalled: false });
      appendCandidateAuditSnapshot("verifyNode.acceptance-gate", [], state.LAST_VERIFY);
      console.log("[omega-org] ACCEPTANCE-GATE rejected all " + state.CANDIDATES.length + " candidate(s) (" + task.benchmark + " " + task.id + "): " + (why || "malformed"));
      appendImmediateOracleVerdictLedger(task, state.LAST_VERIFY);
      try { for (const id of roster) state.meshBus.send("gate", id, "[ACCEPTANCE-GATE] your candidate was MALFORMED (" + (why || "missing the prescribed deliverable") + ") — produce the exact prescribed shape, then propose_solution again."); } catch {}
      requestPostLedgerExitAfterOracle(task.benchmark + " " + task.id + " acceptance-gate verdict");
      return state.LAST_VERIFY;
    }
    toGrade = gated.accepted;
  }
  // METACOGNITION CALIBRATION (#12) — ADVISORY rank: STABLE-sort the accepted candidates so the empirically
  // -most-reliable member's candidate is graded first (ARC tries all in order → first PASS wins; gaia/finance pick
  // among answers). FAIL-CLOSED: no calibration data → every reliability is the neutral 0.5 → the stable index
  // tiebreak preserves the original order (existing last-wins behavior). Never drops a candidate; errors no-op.
  try {
    if (toGrade.length > 1) {
      const ranked = toGrade.map((c, i) => ({ c, i, r: memberReliability(c && c.by) }));
      ranked.sort((a, b) => (b.r - a.r) || (a.i - b.i));   // stable on ties → identity when no data
      toGrade = ranked.map((x) => x.c);
    }
  } catch {}
  toGrade = commitForGrading(toGrade);   // PASS@1: commit to ONE oracle-free-selected candidate (no-op when OMEGA_ORG_PASS_AT_1 off)
  const readiness = appendCandidateOracleReadinessAudit("verifyNode.pre-oracle", state.CANDIDATES, toGrade);
  if (readiness && readiness.action === "block") {
    state.LAST_VERIFY = candidateReadinessBlockedVerdict(readiness);
    emitVerifierFabricTraveler(task, state.LAST_VERIFY, { source: "verifyNode.candidate-readiness", candidateCount: state.CANDIDATES.length, acceptedCount: toGrade.length, oracleCalled: false });
    appendCandidateAuditSnapshot("verifyNode.candidate-readiness", toGrade, state.LAST_VERIFY);
    appendImmediateOracleVerdictLedger(task, state.LAST_VERIFY);
    console.log("[omega-org] CANDIDATE-READINESS blocked oracle (" + task.benchmark + " " + task.id + "): " + String(readiness.reason || readiness.status || "").slice(0, 180));
    try { for (const id of roster) state.meshBus.send("candidate-readiness", id, "[CANDIDATE-READINESS] unverified heavy artifact blocked from oracle: " + String(readiness.feedback || readiness.reason || "").slice(0, 240)); } catch {}
    requestPostLedgerExitAfterOracle(task.benchmark + " " + task.id + " candidate-readiness blocked");
    return state.LAST_VERIFY;
  }
  const res = await runOracleBoundary({
    task,
    candidates: toGrade,
    oracle,
    env: process.env,
    audit: appendOrgAudit,
    team: TEAM_ID,
    source: "verifyNode.oracle",
    smoke: SMOKE,
  });
  appendCandidateAuditSnapshot("verifyNode.oracle", toGrade, res);
  emitVerifierFabricTraveler(task, res, { source: "verifyNode.oracle", candidateCount: state.CANDIDATES.length, acceptedCount: toGrade.length, oracleCalled: true });
  state.LAST_VERIFY = res;
  if (!res.ok) appendImmediateOracleVerdictLedger(task, res);
  if (res.ok) {
    state.WON_THIS_TASK = true;
    const winArtifactKind = res.code ? "code" : (res.patch ? "patch" : (res.answer != null ? "answer" : "none"));
    const winArtifact = winArtifactKind === "code" ? res.code : (winArtifactKind === "patch" ? res.patch : (winArtifactKind === "answer" ? res.answer : ""));
    const winArtifactText = String(winArtifact || "");
    // PERSIST the verified win into shared memory so every future task benefits.
    // FIX: key on inputHashOf(task.train) (the literal "round" collided every round); STAMP the lineage
    // (current generation) so memories from different lineages/generations coexist in the one file.
    try {
      verifiedMemory.saveVerified({
        goalKey: goalKeyOf(task.benchmark + ":" + task.id),
        inputHash: taskInputHash(task),
        benchmark: task.benchmark,
        taskId: task.id,
        artifactKind: winArtifactKind,
        result: { ok: true, by: res.by, artifactKind: winArtifactKind, officialAligned: res.officialAligned !== false, officialMetric: res.officialMetric || null },
        // 200k cap (was 50k): the recall-replay lane REBUILDS candidates from these stored
        // fields — a winning patch/script larger than the cap replayed CORRUPTED (silent).
        // 200k covers every win observed to date; env-tunable for pathological artifacts.
        output: winArtifactText.slice(0, WIN_PERSIST_CAP),
        evidence: res.reason,
        certificateKind: "execution",
        verifiedBy: "execution-oracle",
        lineage: { generation: state.CURRENT_GENERATION, branchRef: state.CURRENT_BRANCH_REF },
        code: String(res.code || "").slice(0, WIN_PERSIST_CAP),
        ...(res.answer != null ? { answer: String(res.answer).slice(0, WIN_PERSIST_CAP) } : {}),
        ...(res.patch != null ? { patch: String(res.patch).slice(0, WIN_PERSIST_CAP) } : {}),
      });
    } catch {}
    // INSIGHT WRITER (closes the dead compounding channel): the fleet harness READS memory.jsonl (line ~336) but
    // The previous composition path never wrote this event, so the insight stream went silent.
    // ~30h ago when the fleet moved to omega-org.mjs. On a win, append a concise SOLVED-EXAMPLE insight so future
    // same-benchmark tasks recall it (recallInsights, line ~952). Cheap (no LLM — the winning approach IS the lesson);
    // per-process dedup so a re-graded win never duplicates; append-only + truncated + fail-closed.
    try {
      const _ik = task.benchmark + ":" + task.id;
      const _seen = (globalThis.__omegaWroteInsight ||= new Set());
      if (!_seen.has(_ik)) {
        _seen.add(_ik);
        const _brief = (ADAPTERS[task.benchmark] && ADAPTERS[task.benchmark].brief) ? String(ADAPTERS[task.benchmark].brief(task) || "") : (task.benchmark === "arc" ? "ARC grid transformation" : "");
        const _summary = (_brief || (task.benchmark + " task " + task.id)).replace(/\s+/g, " ").slice(0, 160);
        const _artifactKind = winArtifactKind === "none" ? "unknown" : winArtifactKind;
        // P30 CONTAMINATION FIX (3rd source): the win artifact can be the task-specific answer/code/patch. Embedding
        // exact payloads in associative recall leaks prior deliverables to the next task. Store transferable method
        // text only; omit exact answers/code/diffs when the transfer filter cannot generalize them.
        const _answerKind = _artifactKind === "answer" || task.benchmark === "gaia" || task.benchmark === "finance";
        const _artifactForRecall = (() => {
          if (_answerKind) return "; exact answer omitted - recall the METHOD, not the answer";
          const generic = generalizeText(compactWinArtifactForMemory(_artifactKind, winArtifactText, 700), { maxChars: 700 });
          return generic ? "; reusable-pattern=" + generic : "; exact " + _artifactKind + " omitted - recall the METHOD, not the payload";
        })();
        const _insight = "EXECUTION-VERIFIED win; by=" + (res.by || "?") + "; artifact=" + _artifactKind + _artifactForRecall + (res.reason ? "; oracle=" + String(res.reason).slice(0, 120) : "");
        // DURABLE path (OMEGA_BRAIN_SQLITE): persist the win THROUGH the unified activation backend (one governed
        // store) and SKIP the contamination-prone memory.jsonl side-channel (replace, not dual-write — the jsonl is
        // the leak source). OFF-path: BYTE-IDENTICAL — the jsonl append + fire-and-forget in-memory store, unchanged.
        if (BRAIN_SQLITE) {
          try { if (brainMemory) await brainMemory.store({ content: (_summary + " " + _insight).slice(0, 500), tags: [String(task.benchmark || "?"), ...[..._kw(_summary + " " + _insight)].slice(0, 8)], metadata: { benchmark: task.benchmark } }); } catch {} // unified durable store; no jsonl side-channel
        } else {
        memoryRemember({ ts: Date.now(), benchmark: task.benchmark, summary: _summary, insight: _insight, correct: true });
        try { if (brainMemory) brainMemory.store({ content: (_summary + " " + _insight).slice(0, 500), tags: [String(task.benchmark || "?"), ...[..._kw(_summary + " " + _insight)].slice(0, 8)], metadata: { benchmark: task.benchmark } }); } catch {} // feed the new win into the associative graph too
        }
      }
    } catch {}
    // CONSOLIDATION (episodic→semantic / CLS systems-consolidation, #6): on every Nth WIN (this runs in the win-write
    // region of verifyNode), cluster near-duplicate episodic insights in the DURABLE activation store into ONE semantic
    // summary that CITES all sources (the growing knowledge graph / Obsidian move). DEFAULT-OFF (OMEGA_BRAIN_CONSOLIDATE=1)
    // and requires the durable SQLITE store (reconcileMemory reads kind/scope/createdAt off MemoryRecords, which
    // allRecords() — not retrieve() — provides). PROPOSAL-ONLY + DRY-RUN by default: it LOGS the abstraction proposals
    // (sourceIds + gist) and mutates NOTHING. The OMEGA_BRAIN_CONSOLIDATE_APPLY=1 path is EXPERIMENTAL (beyond the
    // required dry-run scope): it stores the semantic summaries back (additive — the originals are kept). To avoid a
    // re-clustering loop, already-consolidated summaries (metadata.consolidatedFrom present) are EXCLUDED from the next
    // reconcile input. Throttled to every Nth win per process so a growing corpus isn't re-clustered on every win.
    // FAIL-CLOSED: any error is swallowed.
    try {
      if (BRAIN_CONSOLIDATE && BRAIN_SQLITE && brainMemory && typeof brainMemory.allRecords === "function" && typeof core.reconcileMemory === "function") {
        const _every = Math.max(1, Number(process.env.OMEGA_BRAIN_CONSOLIDATE_EVERY || 10));
        const _c = (globalThis.__omegaConsolidateCount = (globalThis.__omegaConsolidateCount || 0) + 1);
        if (_c % _every === 0) {
          // Exclude prior summaries from the reconcile input so a consolidated gist never re-clusters with its own sources.
          const _pop = (await brainMemory.allRecords()).filter((r) => !(r && r.metadata && r.metadata.consolidatedFrom));
          const _rec = core.reconcileMemory(_pop, { now: new Date().toISOString() });
          const _abs = _rec.abstractionProposals || [];
          const _apply = process.env.OMEGA_BRAIN_CONSOLIDATE_APPLY === "1";
          if (!SMOKE) console.log("[omega-org] CONSOLIDATE (episodic→semantic): pop=" + _pop.length + ", abstraction-proposals=" + _abs.length + (_apply ? " (APPLYING — experimental)" : " (dry-run)"));
          for (const p of _abs.slice(0, 20)) {
            if (!SMOKE) console.log("[omega-org]   • semantic gist of " + p.clusterSize + " episodics [sources: " + p.sourceIds.slice(0, 6).join(", ") + (p.sourceIds.length > 6 ? ", …" : "") + "]: " + String(p.semanticSummary.content || "").slice(0, 160));
            if (_apply) {
              // Additive: store the consolidated SEMANTIC summary, citing all source ids (the originals are NOT deleted).
              try {
                await brainMemory.store({
                  content: String(p.semanticSummary.content || "").slice(0, 500),
                  tags: [...(p.semanticSummary.tags || [])].slice(0, 12),
                  importance: p.semanticSummary.importance,
                  metadata: { benchmark: task.benchmark, kind: "semantic", consolidatedFrom: p.sourceIds, reconciliation: _rec.protocol }
                });
              } catch {}
            }
          }
          try { appendOrgAudit({ ts: new Date().toISOString(), kind: "brain-consolidate", team: TEAM_ID, pop: _pop.length, abstractionProposals: _abs.length, applied: _apply, fingerprint: _rec.fingerprint }); } catch {}
        }
      }
    } catch {}
    // PEER-TRACE WRITE (P3, default-OFF behind OMEGA_ORG_PEER_TRACE=1). Persist THIS team's winning REASONING to the
    // shared, append-only peer-traces.jsonl so OTHER teams can imitate it (distillFromPeerTrace consumes it in
    // _insightBlock). Same additive append-only JSONL pattern as memory.jsonl above. The approach stores the verified
    // outcome pattern, not the literal answer/code/patch payload.
    // Per-process dedup (own __omegaWroteInsight-style set) so a re-graded win never duplicates. Fully fail-closed.
    try {
      if (process.env.OMEGA_ORG_PEER_TRACE === "1") {
        const _ptk = task.benchmark + ":" + task.id + ":t" + TEAM_ID;
        const _ptSeen = (globalThis.__omegaWrotePeerTrace ||= new Set());
        if (!_ptSeen.has(_ptk)) {
          _ptSeen.add(_ptk);
          const _artifactSummary = winArtifactKind === "none"
            ? "unknown"
            : (winArtifactKind + " exact artifact omitted - learn the method, not the payload");
          const _approach = ("EXECUTION-VERIFIED " + _artifactSummary + " win; by=" + String(res.by || "?") + (res.reason ? "; oracle=" + String(res.reason).slice(0, 400) : "")).replace(/\s+/g, " ").slice(0, 1800);
          if (_approach) {
            const _brief2 = (ADAPTERS[task.benchmark] && ADAPTERS[task.benchmark].brief) ? String(ADAPTERS[task.benchmark].brief(task) || "") : "";
            appendFileSync(BRAIN + "/peer-traces.jsonl", JSON.stringify({ ts: Date.now(), team: TEAM_ID, peerId: "team" + TEAM_ID, benchmark: task.benchmark, taskId: task.id, taskName: (_brief2 || (task.benchmark + " " + task.id)).replace(/\s+/g, " ").slice(0, 160), outcome: "passed", approach: _approach, by: String(res.by || "?"), reason: String(res.reason || "").slice(0, 200) }) + "\n");
          }
        }
      }
    } catch {}
    // FORGE COUNTER ATTRIBUTION (#5): the EXECUTED oracle PASSED → credit the forged tools the members used.
    // CAUSAL ATTRIBUTION (P0): the old code blunt-credited EVERY tool in USED_FORGED_THIS_TASK on a win, so a
    // POISON tool that merely rode along on someone else's winning candidate got an unearned success — corrupting
    // the very prune signal this counter exists to produce. core.attributeRun wants a full RunOutput+trace shape
    // the org never builds, so we do its real minimal kernel: credit a forged tool ONLY when its name actually
    // appears in the WINNING candidate's code/patch (res.code/res.patch — the literal solution the oracle graded),
    // i.e. the solver genuinely CALLED it to produce the win. Tools that ran but don't appear in the winning code
    // get NO success (correlation ≠ causation). FAIL-CLOSED for non-code wins: an answer-only oracle pass (GAIA/
    // finance — res.answer is a short string, never contains a tool name) keeps the old broad credit so we don't
    // silently zero the forge signal on those benchmarks; only code/patch wins get the precise filter.
    try {
      const _winText = String(res.code || res.patch || "");
      const _credit = _winText
        ? [...state.USED_FORGED_THIS_TASK].filter((n) => n && _winText.includes(n))   // only tools whose call fed the winning code
        : [...state.USED_FORGED_THIS_TASK];                                            // answer-only win → no code to scan → broad (unchanged)
      for (const n of _credit) recordToolOutcome(n, true);
    } catch {}
    // METACOGNITION CALIBRATION (#12) — feed the PASS verdict into the per-member reliability diagram: the member
    // whose candidate the oracle PASSED accrues a success (used by memberReliability to rank candidates next time).
    try { recordMemberOutcome(res.by, true); } catch {}
    recordFitness(task, true, res.by);   // A9: attribute this executed WIN to the genome
    console.log("[omega-org] ORACLE PASS (" + task.benchmark + " " + task.id + ") via " + (res.by || "?") + ": " + res.reason);
    appendEarlyPassLedger(task, res);
    requestPostLedgerExitAfterOracle(task.benchmark + " " + task.id + " pass");
    return { ok: true };
  }
  // SKIP — infra/no-gold/harness absence is not a refutation. Keep it visible, but do not poison
  // failure memory, forged-tool counters, member reliability, or TB2 diagnosis/reflection.
  if (res.skipped) {
    const lesson = oracleSkipLesson(res.reason);
    try { for (const id of roster) state.meshBus.send("oracle", id, lesson); } catch {}
    console.log("[omega-org] ORACLE SKIP (" + (task && task.benchmark) + " " + (task && task.id) + "): " + res.reason);
    requestPostLedgerExitAfterOracle((task && task.benchmark) + " " + (task && task.id) + " skip");
    return { ok: false, skipped: true, reason: res.reason };
  }
  // FAIL — PERSIST the dead-end into shared FAILURE memory (Popper: a recorded refutation prunes hypothesis space)
  // so every future member skips it, AND teach reality to the whole mesh (struggle signal → grow-on-struggle).
  recordFailure(task, res, toGrade.length ? toGrade : state.CANDIDATES);
  // FORGE COUNTER ATTRIBUTION (#5): a REAL refutation (NOT an infra-skip — gated by !res.skipped exactly like
  // recordFailure, so a GAIA/SWE no-gold skip never poisons the counter) → charge a failure to every forged tool
  // the members used this task. Over time a poison/useless tool accumulates failures and becomes prunable.
  try { for (const n of state.USED_FORGED_THIS_TASK) recordToolOutcome(n, false); } catch {}
  // METACOGNITION CALIBRATION (#12) — feed the (REAL, non-skip) FAIL verdict into the per-member reliability
  // diagram: every member whose candidate the oracle graded-and-rejected accrues a failure. Gated by !res.skipped
  // exactly like the forge/recordFailure attribution so an infra-skip (no-gold / harness-absent) never poisons it.
  try { const _seen = new Set(); for (const c of (toGrade.length ? toGrade : state.CANDIDATES)) { const b = c && c.by; if (b && !_seen.has(b)) { _seen.add(b); recordMemberOutcome(b, false); } } } catch {}
  let lesson = oracleFailLesson(res.reason);
  // TB2 REFLECTION (#4): for tb2 tasks, AUGMENT the generic mesh lesson with a TYPED diagnosis + corrected-approach
  // hint (terminal-bench-reflection.ts). reflectOnFailedAttempt classifies the EXECUTION reason into a failure class
  // and returns a concrete corrected approach; tbReflectionHintToBridgeHint serializes it into a compact hint string.
  // Fail-closed: any error leaves the generic lesson untouched. attemptOrdinal=0 (no priorHint here → no escalation).
  if (task && task.benchmark === "tb2") {
    try {
      const _hint = await core.reflectOnFailedAttempt({ failureReason: String(res.reason || ""), attemptOrdinal: 0 });
      lesson += " [TB2-REFLECTION] " + core.tbReflectionHintToBridgeHint(_hint);
    } catch {}
  }
  // TB2 DIAGNOSIS TRIO (P4) — SEPARATE from TB2-REFLECTION above. classifyTbRun (tb-failure-classifier.ts) bins the
  // EXECUTION reason into a fix-LEVER taxonomy (model_side vs budget vs infra vs verification_gate), then chooses
  // retry-vs-abandon from the classification's adaptiveContinuationEligible — the EXACT boolean the adaptive-continuation
  // hook keys on. SCOPE (per the prior-audit caveat — treeTrace carries society-tree kinds, the tb classifiers want
  // standard TraceEvent kinds, and the org has NO live turn-budget loop so the rich AdaptiveContinuationInput ledger
  // (capExhausted/containerLost/commandSha+exitCode/missingProofFieldsDelta) simply does not exist here): we wire ONLY
  // the part backed by REAL signals — classifyTbRun on res.reason via classifyTbRunFromDiagnosisOnly. Signals are honest:
  // a numeric reward is parsed from the "reward=N" the tb2 oracle wrote (rewardPresent), a candidate WAS proposed+graded
  // (finalContentDoneClaim/hasAttempt0Trace/hasCodeWorkerContent), and turnCap reads the real env. attempt0Turns is set
  // as a TRUE LOWER BOUND (1), NOT a fabricated precise count: producing a graded candidate
  // required >=1 model turn, and MAXTURNS=1000 is a pure safety valve the org NEVER hits ("the REAL stop is ENTROPY
  // PLATEAU + SUCCESS, never the turn count" — L1055), so a graded-fail candidate is, with certainty, a stop BELOW the
  // cap (attempt0Turns < turnCap is provably true). That faithfully resolves the classifier to wrong_solution_early_stop
  // → the model_side lever (strengthen the stop-criterion), the CORRECT lever here. We surface only mode/lever/action +
  // the adaptiveContinuationEligible-driven retry-vs-abandon decision — NOT the classifier's "N/turnCap" evidence string
  // — so no false-precise magnitude is asserted. adaptiveContinuationEligible is correctly false → "abandon this approach".
  // Fail-closed: any error leaves the lesson untouched. The full aggregateTbDiagnoses (corpus-level) + the live
  // decideAdaptiveContinuation budget-extension are DEFERRED — the org has no per-attempt ledger to feed them honestly.
  if (task && task.benchmark === "tb2") {
    try {
      const _rwMatch = String(res.reason || "").match(/reward=(-?\d+(?:\.\d+)?)/i);
      const _rwPresent = _rwMatch !== null;
      const _sig = {
        taskId: String(task.id || "tb2"),
        rewardPresent: _rwPresent,
        ...(_rwPresent ? { reward: Number(_rwMatch[1]) } : {}),
        turnCap: Number(process.env.OMEGA_TB_MAX_TURNS || 40),
        attempt0Turns: 1,                    // TRUE lower bound (>=1 turn produced the candidate); org never hits the cap → provably a below-cap stop
        finalContentDoneClaim: true,         // a candidate was PROPOSED + graded — the agent declared done of its own accord
        hasAttempt0Trace: true,
        hasCodeWorkerContent: true,
      };
      const _cls = core.classifyTbRunFromDiagnosisOnly(_sig);
      const _retry = _cls.prescription && _cls.prescription.adaptiveContinuationEligible
        ? "RETRY with more budget (the run was cut off mid-progress, not wrong)"
        : "ABANDON this approach and try a fundamentally different one (not a budget problem)";
      lesson += " [TB2-DIAGNOSIS] mode=" + _cls.mode + " lever=" + (_cls.prescription && _cls.prescription.lever) +
        " → " + _retry + (_cls.prescription && _cls.prescription.action ? ". FIX: " + String(_cls.prescription.action).slice(0, 200) : "");
    } catch {}
  }
  try { for (const id of roster) state.meshBus.send("oracle", id, lesson); } catch {}
  recordFitness(task, false, res && res.by);   // A9: attribute this executed LOSS to the genome
  try {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "post-oracle-repair-needed",
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: TEAM_ID,
      reason: String(res && res.reason || "").slice(0, 700),
      candidates: state.CANDIDATES.length,
      gradedCandidates: toGrade.length,
      membersWorked: state.WORKED_ASSIGNEES.size,
      meshDelivered: state.meshBus.stats().delivered,
      action: "route verifier output through society-improvement-organ/matrix-feedback-loop; repair reusable loop, do not hand-solve benchmark",
    });
  } catch {}
  persistPostOracleRepairFeedback(task, res);
  console.log("[omega-org] ORACLE FAIL (" + (task && task.benchmark) + " " + (task && task.id) + "): " + res.reason);
  requestPostLedgerExitAfterOracle((task && task.benchmark) + " " + (task && task.id) + " fail");
  return res;
}
}
