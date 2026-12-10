export function createTaskRuntime(dependencies, state) {
  const {
    ADAPTERS,
    ARC_RUNPY_SEEN,
    CANDIDATE_CHECKPOINT_FILE,
    CANDIDATE_CHECKPOINT_RESUME_TARGET,
    FLEET_FRESH_COVERAGE,
    MATRIX_V2,
    MISSION,
    NUM_TEAMS,
    ORACLES,
    ROLE_DEFS,
    ROSTER_IDS,
    TEAM_ID,
    TOOL_COMPOUNDING_PROTOCOL,
    _withTimeout,
    afterCandidateQueued,
    appendCandidateAuditSnapshot,
    appendCandidateOracleReadinessAudit,
    appendOrgAudit,
    arcVisibleTaskPrompt,
    awaitCandidatePostprocessBeforeOracle,
    buildForge,
    candidateOutcomeEntropy,
    checkpointResumeOracleFirstDecision,
    commitForGrading,
    createSocietyMeshBus,
    decompositionDirectiveFor,
    drainTaskDisposers,
    emitTaskFreshnessAudit,
    emitVerifierFabricTraveler,
    ensureTaskLifecycleOrgans,
    existsSync,
    forgeStore,
    gateCandidates,
    goalKeyOf,
    loadSpecialists,
    node,
    planSocietyCellCommittee,
    planTaskCellSchedule,
    queueAdapterCandidate,
    readFileSync,
    recordFailure,
    recordFitness,
    recordTaskLifecycleOrgan,
    renderSocietyCellCommitteePrompt,
    renderTaskCellSchedulePrompt,
    requestPostLedgerExitAfterOracle,
    restoredCandidateProducerProofState,
    roster,
    rotatingOneWaveEnabled,
    roundHasMemorySeededCandidate,
    runArcDeterministicPreflight,
    runArcPreflightCodegen,
    runCandidateArtifactRepairBeforeOracle,
    runRsiGoal,
    runSocietyForNode,
    sanitizeCandidateCheckpointCandidates,
    selectCompoundableTools,
    shouldSkipFinalSinglePassVerification,
    submitVerifiedRecallSeed,
    taskInputHash,
    toolHealth,
    unlinkSync,
    verifiedMemory,
    verifiedRecallCandidate,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("task runtime state is required");

return async function runOrgOnTask(task) {
  state.CURRENT_TASK = task;
  const taskLifecycleOrgans = ensureTaskLifecycleOrgans(task);
  emitTaskFreshnessAudit(task, "task-start");
  state.CURRENT_CELL_COMMITTEE = null;
  state.CURRENT_CELL_COMMITTEE_PROMPT = "";
  state.CURRENT_CELL_COMMITTEE_RUNTIME = null;
  state.CURRENT_CELL_SCHEDULE = null;
  state.CURRENT_CELL_SCHEDULE_PROMPT = "";
  state.CURRENT_ACTIVE_ROLE_SPEC = null;
  // P28 CONTAMINATION FIX (2nd source): the mesh bus accumulated messages across ALL tasks in the process
  // (created once at module level, never reset) → task A's members posted their answer to the mesh, and task B's
  // members read it and regurgitated it (proven: same answer on same-team task pairs). Recreate the bus per task.
  try { state.meshBus = createSocietyMeshBus({ roster }); } catch {}
  state.LAST_VERIFY = null;                  // reset per task so certify/held-out mirrors cannot inherit a prior oracle verdict
  state.CANDIDATES = [];
  state.REJECTED_CANDIDATE_ARTIFACTS = [];
  state.CURRENT_DELEGATE_SHARED_TOOLS = [];
  state.COMMITTEE_PRODUCER_PROOF_PROMISE = null;
  state.COMMITTEE_PRODUCER_PROOF_IN_FLIGHT = false;
  state.COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT = 0;
  state.COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY = "";
  state.COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE = null;
  let restoredCandidateCount = 0;
  // SIGTERM-drain salvage: a predecessor process checkpointed this task's candidates when it
  // was killed mid-flight. Restore them so the attempt resumes instead of restarting from zero.
  // IDENTITY GUARD (2026-07-03 review fix): salvage requires the SAME lineage + source commit —
  // rotation rebinds workers to different genomes across restarts, and crediting an oracle pass
  // to a lineage that didn't produce the candidates corrupts fitness attribution. A mismatched
  // checkpoint is left in place for its own lineage (or 24h expiry) rather than consumed.
  try {
    if (existsSync(CANDIDATE_CHECKPOINT_FILE)) {
      const ck = JSON.parse(readFileSync(CANDIDATE_CHECKPOINT_FILE, "utf8"));
      const fresh = ck && ck.ts && (Date.now() - Date.parse(ck.ts)) < 24 * 60 * 60 * 1000;
      const sameIdentity =
        String(ck && ck.agentId || "") === String(process.env.OMEGA_MATRIX_AGENT_ID || "") &&
        String(ck && ck.sourceCommit || "") === String(process.env.OMEGA_MATRIX_SOURCE_COMMIT || "");
      if (fresh && sameIdentity && ck.task === task.id && ck.benchmark === task.benchmark && Array.isArray(ck.candidates) && ck.candidates.length) {
        const sanitized = sanitizeCandidateCheckpointCandidates(ck.candidates, "candidate-checkpoint-restore");
        state.CANDIDATES = sanitized.accepted;
        restoredCandidateCount = state.CANDIDATES.length;
        unlinkSync(CANDIDATE_CHECKPOINT_FILE);
        try {
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "candidate-checkpoint-restore-sanitized",
            benchmark: task.benchmark,
            task: task.id,
            team: TEAM_ID,
            accepted: sanitized.accepted.length,
            rejected: sanitized.rejected.length,
            lineage: ck.agentId || "",
            reasons: sanitized.rejected.slice(0, 8).map((r) => String(r.admission && r.admission.reason || "").slice(0, 180)),
          });
        } catch {}
        if (restoredCandidateCount) {
          console.log("[omega-org] SIGTERM-CHECKPOINT salvage: restored " + state.CANDIDATES.length + " admitted candidate(s) for " + task.benchmark + " " + task.id + " from a drained predecessor (rejected " + sanitized.rejected.length + ", lineage " + (ck.agentId || "unbound") + ").");
        } else {
          console.log("[omega-org] SIGTERM-CHECKPOINT salvage: rejected all " + sanitized.rejected.length + " checkpoint candidate(s) for " + task.benchmark + " " + task.id + " by current admission gate.");
        }
      } else if (fresh && !sameIdentity && ck.task === task.id && ck.benchmark === task.benchmark) {
        console.log("[omega-org] SIGTERM-CHECKPOINT salvage SKIPPED for " + task.benchmark + " " + task.id + ": checkpoint lineage/commit (" + String(ck.agentId || "?") + "@" + String(ck.sourceCommit || "").slice(0, 8) + ") differs from mine (" + String(process.env.OMEGA_MATRIX_AGENT_ID || "?") + "@" + String(process.env.OMEGA_MATRIX_SOURCE_COMMIT || "").slice(0, 8) + ") — fitness attribution must stay clean.");
      } else if (!fresh) {
        unlinkSync(CANDIDATE_CHECKPOINT_FILE);
      }
    }
  } catch {}
  state.INFRA_SKIP_THIS_TASK = null;
  state.SWE_CLEAN_PATCH_QUEUED_TASK = null;
  state.TB2_PASSING_CONTAINER_QUEUED_TASK = null;
  if (restoredCandidateCount > 0) {
    try {
      const restoredProof = restoredCandidateProducerProofState({
        benchmark: task.benchmark,
        taskId: task.id,
        candidates: state.CANDIDATES,
      });
      if (restoredProof.sweProducerVerified) state.SWE_CLEAN_PATCH_QUEUED_TASK = task.id;
      if (restoredProof.tb2ProducerVerified) state.TB2_PASSING_CONTAINER_QUEUED_TASK = task.id;
      if (restoredProof.verifiedCount || process.env.OMEGA_ORG_DEBUG === "1") {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "candidate-checkpoint-proof-restored",
          protocol: "omega-candidate-checkpoint-proof-restore/v0",
          benchmark: task.benchmark,
          task: task.id,
          team: TEAM_ID,
          restoredCandidateCount,
          verifiedCount: restoredProof.verifiedCount,
          sweProducerVerified: !!restoredProof.sweProducerVerified,
          tb2ProducerVerified: !!restoredProof.tb2ProducerVerified,
        });
      }
    } catch (e) {
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "candidate-checkpoint-proof-restore-error",
          benchmark: task.benchmark,
          task: task.id,
          team: TEAM_ID,
          restoredCandidateCount,
          reason: String(e && e.message ? e.message : e).slice(0, 240),
        });
      } catch {}
    }
  }
  state.TB2_SOCIETY_STAFFED_TASK = null;     // reset per task: the tb2 auto-staffed role hand-off may fire once for this task
  state.CELL_COMMITTEE_STAFFED_TASK = null;  // reset per task: dynamic committee auto-staffing may fire once for this task
  state.TASK_DISPOSERS = [];
  state.FORGED_THIS_ROUND = [];
  state.USED_FORGED_THIS_TASK = new Set();    // reset per task: forge-counter attribution is per-task (#5)
  if (restoredCandidateCount > 0 && process.env.OMEGA_ORG_RESTORED_CANDIDATE_POSTPROCESS !== "0") {
    await runCandidateArtifactRepairBeforeOracle("checkpoint-restore-candidate-artifact-repair");
    await afterCandidateQueued("checkpoint-restore");
  }
  state.WORKED_ASSIGNEES = new Set();
  state.TRIANGULATED = false;
  state.WON_THIS_TASK = false;                // reset per task (Change 2): the early-grade "already won" guard is per-task
  state.EARLY_LEDGERED_THIS_TASK = false;      // reset per task: execution-proven mid-task passes ledger once, immediately
  state.ORACLE_VERDICT_LEDGERED_THIS_TASK = false; // reset per task: fail/skip verdicts may be ledgered inside verifyNode
  state.TASK_ABORT_LEDGER_IN_PROGRESS = false; // reset per task: abort/wall ledgers own one terminal row and suppress late certifiers
  state.LAST_EARLY_GRADED_COUNT = 0;           // reset per task: early certify should grade each new candidate set once
  state.EARLY_CERTIFY_IN_FLIGHT = false;       // reset per task: no stale tool-triggered early-certify guard
	  state.TRIANGULATION_IN_FLIGHT = false;       // reset per task: no stale candidate-triggered triangulation guard
	  state.CANDIDATE_POSTPROCESS_DEFERRED = false; // reset per task: no stale committee deferral
	  state.CANDIDATE_POSTPROCESS_LAST_DEFER_KEY = "";
	  state.COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY = "";
	  state.COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE = null;
	  state.LAST_TRIANGULATION = null;            // reset per task so the ledger never carries a PRIOR task's triangulation verdict (#7b)
	  ARC_RUNPY_SEEN.clear();               // reset per task: last-runpy salvage must never carry a prior task's solver
  state.EXIT_AFTER_TASK_REASON = null;          // reset per task; set again only by current-task rotation safety paths
  state.CURRENT_TASK_ABORT_CONTROLLER = new AbortController();
	  state.forge = buildForge();                 // ONE RuntimeToolForge per task (loads store + recompiles prior tools)
  try {
    const _toolRecords = forgeStore.load();
    const _healthRows = typeof toolHealth.list === "function" ? toolHealth.list() : [];
    const _healthByName = {};
    for (const h of Array.isArray(_healthRows) ? _healthRows : []) if (h && h.name) _healthByName[h.name] = h;
    const _compound = selectCompoundableTools(_toolRecords, _healthByName);
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "tool-compounding",
      protocol: TOOL_COMPOUNDING_PROTOCOL,
      benchmark: task.benchmark,
      task: task.id,
      source: "omega-org.runtime-tool-compounding",
      storeCount: Array.isArray(_toolRecords) ? _toolRecords.length : 0,
      healthRows: Array.isArray(_healthRows) ? _healthRows.length : 0,
      keptNames: _compound.keptNames,
      dropped: _compound.drop.slice(0, 40),
      compoundable: _compound.keptNames.length,
      droppedCount: _compound.drop.length,
    });
  } catch {}
	  const forgedBefore = new Set(state.forge ? state.forge.registeredTools().map((t) => t.name) : []);
	  console.log("[omega-org] task " + task.id + " (" + task.benchmark + ")" + (task.benchmark === "arc" ? " — " + task.train.length + " train pairs, " + task.test.length + " test input(s)" : "") + ".");

	  const checkpointOracleFirst = checkpointResumeOracleFirstDecision({
	    task,
	    target: CANDIDATE_CHECKPOINT_RESUME_TARGET,
	    restoredCandidateCount,
	    hasOracle: !!ORACLES[task.benchmark],
	    env: process.env,
	  });
	  if (checkpointOracleFirst.run) {
	    appendOrgAudit({
	      ts: new Date().toISOString(),
	      kind: "candidate-checkpoint-resume-oracle-first",
	      benchmark: task.benchmark,
	      task: task.id,
	      team: TEAM_ID,
	      restoredCandidateCount,
	      candidates: state.CANDIDATES.length,
	      reason: checkpointOracleFirst.reason,
	    });
	    console.log("[omega-org] CANDIDATE-CHECKPOINT oracle-first " + task.benchmark + " " + task.id + " candidates=" + state.CANDIDATES.length + ".");
	    try {
	      state.LAST_VERIFY = await state.verifyNode();
	    } catch (e) {
	      state.LAST_VERIFY = { ok: false, reason: "checkpoint resume verifyNode error: " + String(e && e.message ? e.message : e).slice(0, 200), by: "checkpoint-resume" };
	      console.log("[omega-org] ORACLE FAIL (" + task.benchmark + " " + task.id + "): " + state.LAST_VERIFY.reason);
	    }
	    return {
	      result: { rootResult: { succeeded: !!(state.LAST_VERIFY && state.LAST_VERIFY.ok) } },
	      treeTrace: [],
	      succeeded: !!(state.LAST_VERIFY && state.LAST_VERIFY.ok),
	      grew: 0,
	      subSocieties: 0,
	      membersWorked: 0,
	      meshStats: state.meshBus.stats(),
	      oracle: state.LAST_VERIFY,
	      candidates: state.CANDIDATES.length,
	      forged: [],
	      heldOutProven: !!(state.LAST_VERIFY && state.LAST_VERIFY.ok),
	      entropy: 0,
	      memorySeeded: false,
	      earlyLedgered: state.EARLY_LEDGERED_THIS_TASK || state.ORACLE_VERDICT_LEDGERED_THIS_TASK,
	      earlyLedgeredPass: state.EARLY_LEDGERED_THIS_TASK,
	      checkpointOracleFirst: true,
	    };
	  }

	  let verifiedRecallHint = "";
  let verifiedRecallSeed = null;
  let usedVerifiedRecallSeed = false;
  // ── STEP 2: verified-memory RECALL. In normal persistent mode it can skip known wins. In fresh-coverage mode it is
  //    advisory only: memory may guide the society, but it must not suppress a fresh task attempt or ledger row.
  try {
    const rec = verifiedMemory.recallVerified(goalKeyOf(task.benchmark + ":" + task.id), taskInputHash(task));
    if (rec && rec.result && rec.result.ok) {
      const recallGen = rec.lineage && rec.lineage.generation;
      const recallBy = String(rec.result.by || "recall");
      const recallCode = rec.code ? "\nPrior verified code/context:\n" + String(rec.code).slice(0, 1600) : "";
      const recallArtifact = String(rec.code || rec.patch || rec.answer || rec.output || "");
      const recallArtifactHint = !rec.code && recallArtifact
        ? "\nPrior verified " + String((rec.result && rec.result.artifactKind) || (rec.patch ? "patch" : (rec.answer ? "answer" : "artifact"))) + " for this exact task:\n" + recallArtifact.slice(0, 1600)
        : recallCode;
      if (task.benchmark === "arc" && rec.code) {
        const rv = await ORACLES.arc(task, [{ by: rec.result.by || "recall", code: rec.code, note: "verified-memory-recall" }]);
        if (rv && rv.ok) {
          if (FLEET_FRESH_COVERAGE) {
            if (process.env.OMEGA_ORG_FRESH_MEMORY_FASTPATH !== "0") {
              queueAdapterCandidate({ by: rv.by || rec.result.by || "verified-memory", code: rec.code, note: "fresh-coverage-memory-seed-fastpath", memorySeeded: true, fromVerifiedMemory: true });
              try {
                const vv = await state.verifyNode();
                if (vv && vv.ok) {
                  state.LAST_VERIFY = { ...vv, reason: "fresh memory fastpath re-executed current oracle: " + vv.reason };
                  return {
                    result: { rootResult: { succeeded: true } },
                    treeTrace: [],
                    succeeded: true,
                    grew: 0,
                    subSocieties: 0,
                    membersWorked: 0,
                    meshStats: state.meshBus.stats(),
                    oracle: state.LAST_VERIFY,
                    candidates: state.CANDIDATES.length,
                    forged: [],
                    recalled: false,
                    heldOutProven: true,
                    entropy: 0,
                    memorySeeded: true,
                    earlyLedgered: state.EARLY_LEDGERED_THIS_TASK,
                  };
                }
              } catch {}
            }
            console.log("[omega-org] RECALL advisory — " + task.id + " reverified against current ARC oracle (gen " + recallGen + "); solving fresh for coverage.");
            verifiedRecallHint = "\n\nVERIFIED MEMORY HINT (advisory only; still solve fresh and pass the oracle): prior winner by " + recallBy + "." + recallCode;
            verifiedRecallSeed = verifiedRecallCandidate(rec, recallBy);
          } else {
            console.log("[omega-org] RECALL hit — " + task.id + " reverified against current ARC oracle (gen " + (rec.lineage && rec.lineage.generation) + "); skipping re-solve.");
            state.LAST_VERIFY = { ...rv, reason: "recalled from verified memory and re-executed: " + rv.reason };
            return { result: { rootResult: { succeeded: true } }, treeTrace: [], succeeded: true, grew: 0, subSocieties: 0, membersWorked: 0, meshStats: state.meshBus.stats(), oracle: state.LAST_VERIFY, candidates: 0, forged: [], recalled: true, heldOutProven: true };
          }
        } else {
          console.log("[omega-org] RECALL stale — " + task.id + " stored ARC code no longer passes current oracle; solving fresh.");
        }
      } else {
        if (!recallArtifact.trim()) {
          console.log("[omega-org] RECALL incomplete — " + task.id + " has a verified-memory marker but no stored artifact; solving fresh.");
        } else if (FLEET_FRESH_COVERAGE) {
          console.log("[omega-org] RECALL advisory — " + task.id + " already verified (gen " + recallGen + "); solving fresh for coverage.");
          verifiedRecallHint = "\n\nVERIFIED MEMORY HINT (advisory only; still solve fresh and pass the oracle): prior winner by " + recallBy + "." + recallArtifactHint;
          verifiedRecallSeed = verifiedRecallCandidate(rec, recallBy);
          if (MATRIX_V2 && ["gaia", "finance"].includes(task.benchmark) && verifiedRecallSeed && process.env.OMEGA_ORG_FRESH_MEMORY_FASTPATH !== "0") {
            const beforeCandidates = state.CANDIDATES.slice();
            const beforeLastVerify = state.LAST_VERIFY;
            if (submitVerifiedRecallSeed(task, verifiedRecallSeed)) {
              try {
                const oracle = ORACLES[task.benchmark];
                const rv = oracle ? await oracle(task, state.CANDIDATES.slice(-1)) : null;
                if (rv && rv.ok) {
                  usedVerifiedRecallSeed = true;
                  state.LAST_VERIFY = { ...rv, reason: "fresh memory fastpath re-executed current oracle: " + rv.reason };
                  console.log("[omega-org] MEMORY-SEED fastpath — " + task.id + " reverified prior answer against current " + task.benchmark + " oracle.");
                  return {
                    result: { rootResult: { succeeded: true } },
                    treeTrace: [],
                    succeeded: true,
                    grew: 0,
                    subSocieties: 0,
                    membersWorked: 0,
                    meshStats: state.meshBus.stats(),
                    oracle: state.LAST_VERIFY,
                    candidates: state.CANDIDATES.length,
                    forged: [],
                    recalled: false,
                    heldOutProven: true,
                    entropy: 0,
                    memorySeeded: true,
                    earlyLedgered: state.EARLY_LEDGERED_THIS_TASK,
                  };
                }
              } catch {}
              state.CANDIDATES = beforeCandidates;
              state.LAST_VERIFY = beforeLastVerify;
            }
          }
        } else {
          verifiedRecallSeed = verifiedRecallCandidate(rec, recallBy);
          const beforeCandidates = state.CANDIDATES.slice();
          const beforeLastVerify = state.LAST_VERIFY;
          if (verifiedRecallSeed && submitVerifiedRecallSeed(task, verifiedRecallSeed)) {
            try {
              const oracle = ORACLES[task.benchmark];
              const rv = oracle ? await oracle(task, state.CANDIDATES.slice(-1)) : null;
              if (rv && rv.ok) {
                state.LAST_VERIFY = { ...rv, reason: "recalled from verified memory and re-executed: " + rv.reason };
                console.log("[omega-org] RECALL hit — " + task.id + " reverified against current " + task.benchmark + " oracle (gen " + (rec.lineage && rec.lineage.generation) + "); skipping re-solve.");
                return { result: { rootResult: { succeeded: true } }, treeTrace: [], succeeded: true, grew: 0, subSocieties: 0, membersWorked: 0, meshStats: state.meshBus.stats(), oracle: state.LAST_VERIFY, candidates: state.CANDIDATES.length, forged: [], recalled: true, heldOutProven: true };
              }
            } catch {}
          }
          state.CANDIDATES = beforeCandidates;
          state.LAST_VERIFY = beforeLastVerify;
          console.log("[omega-org] RECALL advisory — " + task.id + " stored artifact did not reverify against current " + task.benchmark + " oracle; solving fresh.");
          verifiedRecallHint = "\n\nVERIFIED MEMORY HINT (advisory only; still solve fresh and pass the oracle): prior winner by " + recallBy + "." + recallArtifactHint;
        }
      }
    }
	  } catch {}

	  if (task.benchmark === "arc" && process.env.OMEGA_ORG_ARC_DETERMINISTIC_PREFLIGHT !== "0") {
	    try {
	      const dv = await runArcDeterministicPreflight(task);
	      if (dv && dv.ok) {
	        state.LAST_VERIFY = dv;
	        return {
	          result: { rootResult: { succeeded: true } },
	          treeTrace: [],
	          succeeded: true,
	          grew: 0,
	          subSocieties: 0,
	          membersWorked: 0,
	          meshStats: state.meshBus.stats(),
	          oracle: state.LAST_VERIFY,
	          candidates: state.CANDIDATES.length,
	          forged: [],
	          recalled: false,
	          heldOutProven: true,
	          entropy: 0,
	          memorySeeded: false,
	          earlyLedgered: state.EARLY_LEDGERED_THIS_TASK,
	          deterministicPreflight: true,
	        };
	      }
	    } catch (e) {
	      console.log("[omega-org] ARC DETERMINISTIC-PREFLIGHT error (falling back): " + String(e && e.message).slice(0, 100));
	    }
	  }

	  if (task.benchmark === "arc" && process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN !== "0") {
	    try {
	      const cv = await runArcPreflightCodegen(task);
      if (cv && cv.ok) {
        state.LAST_VERIFY = cv;
        return {
          result: { rootResult: { succeeded: true } },
          treeTrace: [],
          succeeded: true,
          grew: 0,
          subSocieties: 0,
          membersWorked: 0,
          meshStats: state.meshBus.stats(),
          oracle: state.LAST_VERIFY,
          candidates: state.CANDIDATES.length,
          forged: [],
          recalled: false,
          heldOutProven: true,
          entropy: 0,
          memorySeeded: false,
          earlyLedgered: state.EARLY_LEDGERED_THIS_TASK,
          preflightCodegen: true,
        };
      }
    } catch (e) {
      console.log("[omega-org] ARC PREFLIGHT-CODEGEN error (falling back): " + String(e && e.message).slice(0, 100));
    }
  }

  if (task.benchmark === "arc" && process.env.OMEGA_ORG_ARC_PREFLIGHT_TTA === "1") {
    try {
      console.log("[omega-org] ARC PREFLIGHT-TTA — " + task.id + " attempting firewalled TTA before long society work.");
      const ttaMs = Math.max(15000, Number(process.env.OMEGA_ORG_ARC_PREFLIGHT_TTA_MS || 120000));
      const pv = await _withTimeout("ARC PREFLIGHT-TTA " + task.id, ttaMs, () => ORACLES.arc(task, []));
      if (pv && pv.ok) {
        if (pv.code) {
          queueAdapterCandidate({ by: pv.by || "arc-tta", code: pv.code, note: "arc-preflight-tta" });
          try {
            const vv = await state.verifyNode();
            if (vv && vv.ok) state.LAST_VERIFY = { ...vv, reason: "preflight " + vv.reason };
            else state.LAST_VERIFY = { ...pv, reason: "preflight " + pv.reason };
          } catch {
            state.LAST_VERIFY = { ...pv, reason: "preflight " + pv.reason };
          }
        } else {
          state.LAST_VERIFY = { ...pv, reason: "preflight " + pv.reason };
        }
        return {
          result: { rootResult: { succeeded: true } },
          treeTrace: [],
          succeeded: true,
          grew: 0,
          subSocieties: 0,
          membersWorked: 0,
          meshStats: state.meshBus.stats(),
          oracle: state.LAST_VERIFY,
          candidates: state.CANDIDATES.length,
          forged: [],
          recalled: false,
          heldOutProven: true,
          entropy: 0,
          memorySeeded: false,
          earlyLedgered: state.EARLY_LEDGERED_THIS_TASK,
          preflightTta: true,
        };
      }
      console.log("[omega-org] ARC PREFLIGHT-TTA miss — " + task.id + "; falling back to society.");
    } catch (e) {
      console.log("[omega-org] ARC PREFLIGHT-TTA error (falling back): " + String(e && e.message).slice(0, 100));
    }
  }

  // ── INNER per-task TOP LOOP = runRsiGoal: entropy-driven depthPolicy + held-out generalisation gate.
  //    solve = the EXISTING runSocietyTree society; certify = the execution ORACLE router;
  //    decompose = DECOMP_DIRECTIVE; entropyOf = entropyFromOutcomes(distinct candidate train-outcomes).
  // DECOMPOSE-TREE (organ #9), ONCE per task (after the RECALL early-return above, so a recall hit costs no spend):
  // replace the COLLAPSING free DECOMP_DIRECTIVE with an EXPLICIT verifiable-node RECOMMENDED PLAN (or fall back to it).
  const taskBriefForCommittee = task.benchmark === "arc"
    ? arcVisibleTaskPrompt(task)
    : (ADAPTERS[task.benchmark] ? ADAPTERS[task.benchmark].brief(task) : String(task.id || ""));
  try {
    const populationSlots = Math.max(1, Number(process.env.OMEGA_MATRIX_POPULATION_SLOTS || NUM_TEAMS || 1));
    state.CURRENT_CELL_COMMITTEE = planSocietyCellCommittee({
      task,
      benchmark: task.benchmark,
      brief: taskBriefForCommittee,
      baseRoleDefs: ROLE_DEFS,
      baseRoleIds: ROSTER_IDS,
      specialists: loadSpecialists(),
      populationSlots,
      env: process.env,
    });
    state.CURRENT_ACTIVE_ROLE_SPEC = state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.roleSpec || null;
    state.CURRENT_CELL_SCHEDULE = planTaskCellSchedule({
      taskId: task.id,
      benchmark: task.benchmark,
      pipeline: state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.pipeline || [],
      env: process.env,
    });
    state.CURRENT_CELL_SCHEDULE_PROMPT = renderTaskCellSchedulePrompt(state.CURRENT_CELL_SCHEDULE);
    state.CURRENT_CELL_COMMITTEE_PROMPT = [renderSocietyCellCommitteePrompt(state.CURRENT_CELL_COMMITTEE), state.CURRENT_CELL_SCHEDULE_PROMPT].filter(Boolean).join("\n\n");
    recordTaskLifecycleOrgan("society-cell-committee", {
      point: "pre-solve",
      outcome: state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.enabled ? "advised" : "evaluated",
      evidence: "committee plan evaluated: enabled=" + !!(state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.enabled) + " protocol=" + String(state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.protocol || "") + " roles=" + Number(state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.pipeline && state.CURRENT_CELL_COMMITTEE.pipeline.length || 0) + " maxMembers=" + Number(state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.maxMembers || 0),
    });
    recordTaskLifecycleOrgan("task-cell-scheduler", {
      point: "pre-solve",
      outcome: state.CURRENT_CELL_SCHEDULE && state.CURRENT_CELL_SCHEDULE.enabled ? "advised" : "evaluated",
      evidence: "role schedule evaluated: enabled=" + !!(state.CURRENT_CELL_SCHEDULE && state.CURRENT_CELL_SCHEDULE.enabled) + " protocol=" + String(state.CURRENT_CELL_SCHEDULE && state.CURRENT_CELL_SCHEDULE.protocol || "") + " mode=" + String(state.CURRENT_CELL_SCHEDULE && state.CURRENT_CELL_SCHEDULE.mode || "") + " slices=" + Number(state.CURRENT_CELL_SCHEDULE && state.CURRENT_CELL_SCHEDULE.slices && state.CURRENT_CELL_SCHEDULE.slices.length || 0),
    });
    if (state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.cellGenome) {
      const cellGenome = state.CURRENT_CELL_COMMITTEE.cellGenome;
      recordTaskLifecycleOrgan("society-cell-genome", {
        point: "pre-solve",
        outcome: "advised",
        evidence: "wild cell genome evaluated through committee planning: protocol=" + String(cellGenome.protocol || "") + " variants=" + Number(cellGenome.variants && cellGenome.variants.length || 0) + " assignments=" + Number(cellGenome.assignments && cellGenome.assignments.length || 0) + " taskKey=" + String(cellGenome.taskKey || "").slice(0, 220),
      });
    }
    const activeRoster = state.CURRENT_ACTIVE_ROLE_SPEC && Array.isArray(state.CURRENT_ACTIVE_ROLE_SPEC.roster) && state.CURRENT_ACTIVE_ROLE_SPEC.roster.length ? state.CURRENT_ACTIVE_ROLE_SPEC.roster : roster;
    try { state.meshBus = createSocietyMeshBus({ roster: activeRoster }); } catch {}
    if (state.CURRENT_CELL_COMMITTEE && state.CURRENT_CELL_COMMITTEE.enabled) {
      const _cellGenome = state.CURRENT_CELL_COMMITTEE.cellGenome || null;
      const _cellDna = _cellGenome && Array.isArray(_cellGenome.variants) ? _cellGenome.variants.map((v) => v.variant).join(",") : "";
      console.log("[omega-org] CELL-COMMITTEE planned " + task.benchmark + " " + task.id + " roles=" + state.CURRENT_CELL_COMMITTEE.pipeline.map((p) => p.roleId).join("->") + " maxMembers=" + state.CURRENT_CELL_COMMITTEE.maxMembers + (_cellDna ? " cellDNA=" + _cellDna : "") + ".");
      if (state.CURRENT_CELL_SCHEDULE && state.CURRENT_CELL_SCHEDULE.enabled) console.log("[omega-org] CELL-SCHEDULER planned " + task.benchmark + " " + task.id + " mode=" + state.CURRENT_CELL_SCHEDULE.mode + " roles=" + state.CURRENT_CELL_SCHEDULE.slices.length + " roleWallMs=" + state.CURRENT_CELL_SCHEDULE.defaultRoleWallMs + " roleTurns=" + state.CURRENT_CELL_SCHEDULE.defaultRoleMaxTurns + ".");
    }
  } catch (e) {
    recordTaskLifecycleOrgan("society-cell-committee", {
      point: "pre-solve",
      outcome: "failed",
      evidence: "committee planning failed before runtime fallback: " + String(e && e.message ? e.message : e).slice(0, 600),
    });
    state.CURRENT_CELL_COMMITTEE = null;
    state.CURRENT_CELL_SCHEDULE = null;
    state.CURRENT_CELL_SCHEDULE_PROMPT = "";
    state.CURRENT_ACTIVE_ROLE_SPEC = null;
    state.CURRENT_CELL_COMMITTEE_PROMPT = "";
    console.log("[omega-org] CELL-COMMITTEE planning failed (falling back to base roster): " + String(e && e.message ? e.message : e).slice(0, 140));
  }
  const taskDirective = await decompositionDirectiveFor(task);
  const goalTaskBrief = task.benchmark === "arc" ? "ARC-AGI-2 task " + task.id + ". Solve it by producing a `def solve(grid)` an execution oracle will run." : taskBriefForCommittee;
  const goalText = MISSION + "\n\nCURRENT CONCRETE TASK (this round, " + task.benchmark + "): " + goalTaskBrief + "\n\n" + state.CURRENT_CELL_COMMITTEE_PROMPT + taskDirective + verifiedRecallHint;
  let lastSociety = null;
  let nodeEntropy = 1;
  const rotatingSinglePass = rotatingOneWaveEnabled({ matrixV2: MATRIX_V2, benchmark: task && task.benchmark, env: process.env });
  const shortBenchSinglePass = rotatingSinglePass || (MATRIX_V2 && ["gaia", "finance"].includes(String(task.benchmark || "").toLowerCase()));
  recordTaskLifecycleOrgan("task-rotation-policy", {
    point: "pre-solve",
    outcome: shortBenchSinglePass ? "advised" : "evaluated",
    evidence: "RSI depth mode evaluated: rotatingSinglePass=" + rotatingSinglePass + " shortBenchSinglePass=" + shortBenchSinglePass,
  });
  const rsiMaxDepthBound = shortBenchSinglePass
    ? 0
    : Number(process.env.OMEGA_ORG_MAXDEPTH || 4);
  let societyPassRan = false;
  let singlePassCertificate = null;
  if (shortBenchSinglePass) {
    console.log("[omega-org] MATRIX-V2 " + (rotatingSinglePass ? "ROTATION SINGLE-PASS" : "SINGLE-PASS") + " " + task.benchmark + " " + task.id + " — depth-0 runRsiGoal, one society pass, one oracle check, then ledger/advance.");
  }
  const solveTaskCell = async (node) => {
    if (state.LAST_VERIFY && state.LAST_VERIFY.ok) {
      return { output: state.LAST_VERIFY.code || state.LAST_VERIFY.patch || state.LAST_VERIFY.answer || "PROVEN" };
    }
    if (!shortBenchSinglePass || !societyPassRan) {
      societyPassRan = true;
      lastSociety = await runSocietyForNode(node.goal || goalText);
      if (!usedVerifiedRecallSeed && verifiedRecallSeed && !state.LAST_VERIFY?.ok && submitVerifiedRecallSeed(task, verifiedRecallSeed)) {
        usedVerifiedRecallSeed = true;
        console.log("[omega-org] MEMORY-SEED candidate — " + task.id + " submitted prior verified " + String(verifiedRecallSeed.code ? "code" : (verifiedRecallSeed.patch ? "patch" : "answer")) + " for current-oracle recheck.");
      }
      nodeEntropy = await candidateOutcomeEntropy();
    }
    // A depth-0 single pass may be revisited by verified-tree route bookkeeping after a FAIL.
    // Reuse its output and certificate; never replay the society or oracle side effects.
    const best = (state.LAST_VERIFY && state.LAST_VERIFY.ok && state.LAST_VERIFY.code) || (state.CANDIDATES.length ? state.CANDIDATES[state.CANDIDATES.length - 1].code : "");
    return { output: best };
  };
  const certifyTaskCell = async () => {
    if (shortBenchSinglePass) {
      if (singlePassCertificate) return singlePassCertificate;
      const terminalVerdictAlreadyExists = shouldSkipFinalSinglePassVerification({
        hasVerdict: !!state.LAST_VERIFY,
        inFlight: state.IN_EARLY_CERTIFY,
        allowRegrade: process.env.OMEGA_ORG_ALLOW_POST_VERDICT_REVERIFY === "1",
      });
      if (!terminalVerdictAlreadyExists && !state.ORACLE_VERDICT_LEDGERED_THIS_TASK) {
        try {
          state.LAST_VERIFY = await state.verifyNode();
        } catch (e) {
          state.LAST_VERIFY = { ok: false, reason: "verifyNode error: " + String(e && e.message ? e.message : e).slice(0, 200) };
          console.log("[omega-org] ORACLE FAIL (" + task.benchmark + " " + task.id + "): " + state.LAST_VERIFY.reason);
        }
      } else if (terminalVerdictAlreadyExists && !(state.LAST_VERIFY && state.LAST_VERIFY.ok)) {
        try {
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "single-pass-final-verify-reuse",
            benchmark: task && task.benchmark,
            task: task && task.id,
            team: TEAM_ID,
            oracle: state.LAST_VERIFY && state.LAST_VERIFY.skipped ? "skip" : "fail",
            ledgered: !!state.ORACLE_VERDICT_LEDGERED_THIS_TASK,
            reason: String(state.LAST_VERIFY && state.LAST_VERIFY.reason || "").slice(0, 240),
          });
        } catch {}
      }
      const evidence = String(state.LAST_VERIFY && state.LAST_VERIFY.reason || "single-pass oracle produced no verdict evidence");
      singlePassCertificate = {
        verdict: state.LAST_VERIFY && state.LAST_VERIFY.ok ? "pass" : (state.LAST_VERIFY && state.LAST_VERIFY.skipped ? "insufficient" : "fail"),
        certificateKind: "execute",
        evidence,
      };
      return singlePassCertificate;
    }
    const oracle = ORACLES[task.benchmark];
    if (state.EXIT_AFTER_TASK_REASON && state.LAST_VERIFY) {
      const evidence = state.LAST_VERIFY.reason || "reused prior execution verdict after probe-exit request";
      console.log("[omega-org] ORACLE " + (state.LAST_VERIFY.skipped ? "SKIP" : (state.LAST_VERIFY.ok ? "PASS" : "FAIL")) + " (" + task.benchmark + " " + task.id + "): " + String(evidence).slice(0, 140) + " [probe-exit-reuse]");
      return { verdict: state.LAST_VERIFY.ok ? "pass" : (state.LAST_VERIFY.skipped ? "insufficient" : "fail"), certificateKind: "execute", evidence };
    }
    if (state.LAST_VERIFY && state.LAST_VERIFY.ok) {
      // verifyNode already ran the execution oracle for this task during the society pass.
      // Reuse that certificate instead of re-running heavy SWE/TB2 graders before ledgering.
      const evidence = state.LAST_VERIFY.reason || "reused prior execution PASS";
      recordFitness(task, true, "reuse");   // A9: attribute the certified WIN to the genome (dedup-safe)
      console.log("[omega-org] ORACLE PASS (" + task.benchmark + " " + task.id + "): " + String(evidence).slice(0, 140) + " [reuse]");
      return { verdict: "pass", certificateKind: "execute", evidence };
    }
    if (state.ORACLE_VERDICT_LEDGERED_THIS_TASK && state.LAST_VERIFY && !state.LAST_VERIFY.ok) {
      const evidence = state.LAST_VERIFY.reason || "reused prior execution verdict";
      console.log("[omega-org] ORACLE " + (state.LAST_VERIFY.skipped ? "SKIP" : "FAIL") + " (" + task.benchmark + " " + task.id + "): " + String(evidence).slice(0, 140) + " [reuse]");
      return { verdict: state.LAST_VERIFY.skipped ? "insufficient" : "fail", certificateKind: "execute", evidence };
    }
    // CHEAP PRE-VERIFY (acceptance-gate, organ #2): the same malformed-candidate filter as verifyNode.
    let toGrade = state.CANDIDATES;
    if (state.CANDIDATES.length) {
      const g = await gateCandidates(task.benchmark, state.CANDIDATES);
      if (g.accepted.length) {
        toGrade = g.accepted;
      } else if (g.violations.length) {
        const reason = "acceptance gate rejected all candidates before oracle: " + JSON.stringify(g.violations).slice(0, 300);
        const res = { ok: false, reason, by: "acceptance-gate" };
        state.LAST_VERIFY = res;
        emitVerifierFabricTraveler(task, res, { source: "rsi-certify.acceptance-gate", candidateCount: state.CANDIDATES.length, acceptedCount: 0, oracleCalled: false });
        appendCandidateAuditSnapshot("rsi-certify.acceptance-gate", [], res);
        recordFailure(task, res, state.CANDIDATES);
        try { for (const id of roster) state.meshBus.send("oracle", id, "[ORACLE] REJECTED before execution. REASON: " + reason + ". Produce a candidate matching the task artifact contract."); } catch {}
        console.log("[omega-org] ORACLE FAIL (" + task.benchmark + " " + task.id + "): " + reason.slice(0, 140));
        recordFitness(task, false, res.by);
        return { verdict: "fail", certificateKind: "execute", evidence: reason };
      }
    }
    await awaitCandidatePostprocessBeforeOracle("rsi-certify");
    toGrade = commitForGrading(toGrade);   // PASS@1: grade only the single committed candidate (no-op when off)
    appendCandidateOracleReadinessAudit("rsi-certify.pre-oracle", state.CANDIDATES, toGrade);
    const res = oracle ? await oracle(task, toGrade) : { ok: false, reason: "no oracle" };
    appendCandidateAuditSnapshot("rsi-certify.oracle", toGrade, res);
    emitVerifierFabricTraveler(task, res, { source: "rsi-certify.oracle", candidateCount: state.CANDIDATES.length, acceptedCount: toGrade.length, oracleCalled: !!oracle });
    state.LAST_VERIFY = res;
    if (!res.ok) { // PERSIST true dead-ends; keep infra skips visible but non-poisoning.
      let lesson;
      if (res.skipped) {
        lesson = "[ORACLE-SKIP] The check was skipped because benchmark/provider infrastructure was unavailable. This is NOT a solution refutation. REASON: " + res.reason + ". Retry when infrastructure/context is healthy.";
      } else {
        recordFailure(task, res, toGrade.length ? toGrade : state.CANDIDATES);
        lesson = "[ORACLE] REJECTED by an EXECUTED check. REASON: " + res.reason + ". Try a fundamentally different transformation, then propose_solution again.";
      }
      try { for (const id of roster) state.meshBus.send("oracle", id, lesson); } catch {}
    }
    // OBSERVABILITY (#8): the certify path had NO oracle log (verifyNode logs at ORACLE PASS/FAIL, certify was silent —
    // so oracle activity on swe/tb2 was invisible). Emit one concise verdict line (pass/fail/skip) mirroring verifyNode's format.
    console.log("[omega-org] ORACLE " + (res.skipped ? "SKIP" : (res.ok ? "PASS" : "FAIL")) + " (" + task.benchmark + " " + task.id + "): " + String(res.reason || "").slice(0, 140));
    if (!res.skipped) recordFitness(task, !!res.ok, res && res.by);
    requestPostLedgerExitAfterOracle(task.benchmark + " " + task.id + " " + (res.skipped ? "skip" : (res.ok ? "pass" : "fail")));
    return { verdict: res.ok ? "pass" : (res.skipped ? "insufficient" : "fail"), certificateKind: "execute", evidence: res.reason || "" };
  };
  const rsi = await runRsiGoal({
    goal: goalText,
    solve: solveTaskCell,
    certify: certifyTaskCell,
    decompose: async () => ({ subgoals: [] }), // the society's own decomposition (DECOMP_DIRECTIVE inside the goal) fans out; the tree stays shallow
    entropyOf: () => nodeEntropy,              // real progress signal (computed in solve); plateau -> entropyShouldDecompose stops
    depthPolicyOptions: { entropyThreshold: 0.3, maxDepthBound: rsiMaxDepthBound, minDepth: 0 },
    runId: taskLifecycleOrgans.runId,
    treeId: taskLifecycleOrgans.treeId,
    hooks: taskLifecycleOrgans.hooks,
    onLifecycleEvent: taskLifecycleOrgans.onLifecycleEvent,
    // HELD-OUT generalisation is authoritatively enforced by the ARC oracle's heldOutGate INSIDE certify
    // (producer-independent: the gold is loaded inside the gate, the producer never sees it, the candidate's
    // test output is EXECUTED via runProg and compared to gold). The runRsiGoal-level heldOut below mirrors
    // that verdict into rsi.heldOutProven (scorer is synchronous, so it reads the already-executed oracle
    // result rather than re-executing). answerOf marks whether the oracle proved generalisation.
    heldOut: {
      source: async () => ({ kind: "answer", gold: "PROVEN" }),
      scorer: (out) => {
        const pass = out === "PROVEN";
        return { pass, reward: pass ? 1 : 0, evidence: pass ? "ARC oracle held-out gate PROVEN generalisation" : "held-out generalisation NOT proven" };
      },
      answerOf: () => (state.LAST_VERIFY && state.LAST_VERIFY.ok ? "PROVEN" : "NOT_PROVEN"),
    },
  });

  const result = (lastSociety && lastSociety.result) || { rootResult: { succeeded: false } };
  const treeTrace = (lastSociety && lastSociety.treeTrace) || [];
  try {
    const applications = Array.isArray(result && result.societyEvolutionApplications) ? result.societyEvolutionApplications : [];
    for (const app of applications) {
      const survival = app && app.survivalSelectionApplied;
      if (!survival) continue;
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "survival-pressure-selection",
        benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        waveIndex: app.waveIndex,
        carryingCapacity: survival.carryingCapacity,
        survivorCount: Array.isArray(survival.survivors) ? survival.survivors.length : 0,
        culledCount: Array.isArray(survival.culled) ? survival.culled.length : 0,
        offspringCount: Array.isArray(survival.offspring) ? survival.offspring.length : 0,
        populationFitnessBeforeSelection: survival.populationFitnessBeforeSelection,
        populationFitnessAfterSelection: survival.populationFitnessAfterSelection,
        survivors: Array.isArray(survival.survivors) ? survival.survivors.slice(0, 12) : [],
        culled: Array.isArray(survival.culled) ? survival.culled.slice(0, 8).map((c) => ({
          memberId: c && c.memberId,
          fitness: c && c.fitness,
          archiveRef: c && c.archiveRef,
          reviveRef: c && c.reviveRef,
        })) : [],
        offspring: Array.isArray(survival.offspring) ? survival.offspring.slice(0, 8).map((o) => ({
          memberId: o && o.memberId,
          parentMemberId: o && o.parentMemberId,
          inheritedTools: Array.isArray(o && o.inheritedTools) ? o.inheritedTools.slice(0, 8) : [],
        })) : [],
      });
    }
  } catch {}
  const succeeded = result.rootResult?.succeeded === true || (state.LAST_VERIFY && state.LAST_VERIFY.ok === true);
  const grew = treeTrace.filter((e) => e.kind === "agent.society.expanded" && e.metadata && e.metadata.trigger === "grow-on-struggle").length;
  const subSocieties = result.rootNode?.subSocieties?.length ?? 0;
  const membersWorked = state.WORKED_ASSIGNEES.size;
  const meshStats = state.meshBus.stats();
  // net-new ADOPTED forged tools this round = registeredTools() name-set delta (real, test-gated).
  state.FORGED_THIS_ROUND = state.forge ? state.forge.registeredTools().map((t) => t.name).filter((n) => !forgedBefore.has(n)) : [];
  // earlyLedgeredPass distinguishes "a PASS row was already written" (EARLY_LEDGERED_THIS_TASK)
  // from "some fail/skip verdict row was written" (ORACLE_VERDICT_LEDGERED_THIS_TASK). 2026-07-03
  // live bug: an OOM-skip was early-ledgered, a later re-grade PASSED, and the main loop
  // suppressed the SOLVED row because the conflated flag said "already ledgered" — the win
  // vanished from the ledger (invisible to fresh-coverage/scoreboard/canary champion rows).
  const out = { result, treeTrace, succeeded, grew, subSocieties, membersWorked, meshStats, oracle: state.LAST_VERIFY, candidates: state.CANDIDATES.length, forged: state.FORGED_THIS_ROUND.slice(), heldOutProven: rsi.heldOutProven, entropy: nodeEntropy, memorySeeded: usedVerifiedRecallSeed || roundHasMemorySeededCandidate(), earlyLedgered: state.EARLY_LEDGERED_THIS_TASK || state.ORACLE_VERDICT_LEDGERED_THIS_TASK, earlyLedgeredPass: state.EARLY_LEDGERED_THIS_TASK };
  if (shortBenchSinglePass) {
    drainTaskDisposers().catch(() => {});
  } else {
    await drainTaskDisposers();
  }
  return out;
}
}
