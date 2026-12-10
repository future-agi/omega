export function createFleetLoop(dependencies, state) {
  const {
    ADAPTERS,
    ANDON_WINDOW,
    ARC_DIR,
    loadArcTaskFile,
    BRAIN,
    CANDIDATE_CHECKPOINT_FILE,
    CANDIDATE_CHECKPOINT_RESUME_TARGET,
    CTX,
    FLEET_FRESH_COVERAGE,
    FLEET_IDLE_MS,
    FLEET_LANE_LABEL,
    FLEET_PERSIST,
    GENOME,
    LINEAGE_DAG_FILE,
    MATRIX_V2,
    MISSION,
    NUM_TEAMS,
    ORACLES,
    RUN_OUTPUT_ROOT,
    SELECTED_BENCHMARKS,
    SMOKE,
    TASK_OVERRIDE,
    TEAM_ID,
    THIS_FILE,
    _withTimeout,
    activeGoals,
    andonShouldStop,
    appendBenchmarkLedger,
    appendFileSync,
    appendOrgAudit,
    appendTeamRoomNote,
    appendToolForgeWitness,
    appendWorkboardResult,
    applyGenomeToLiveSelection,
    applyRotationCooldown,
    beginTaskLifecycleOrgans,
    buildCurrentTaskBatchPrompt,
    buildForge,
    checkpointResumeBypassDecision,
    consolidateLibrary,
    currentFleetRunStartedAtIso,
    drainTaskDisposers,
    emitOrganActivationProofAudit,
    existsSync,
    exportTraces,
    filterBenchmarkLists,
    forgeStore,
    freshCoverageStatusMap,
    goalStamp,
    governance,
    heavyRuntimeBudgetMs,
    heavyRuntimeMs,
    isHeavyRuntimeBenchmark,
    loadGenomePopulation,
    loadJSON,
    matrixIdleSourceActuationKey,
    matrixMissionLaneForRuntime,
    matrixPreferredGoalIds,
    openTaskAttemptStore,
    persistMatrixIdleSourceActuationFindings,
    persistOrgMeshSnapshot,
    planSelfHeal,
    prioritizeCandidateCheckpointResumeQueue,
    pruneDroppedTools,
    qaHealthCheck,
    readFileSync,
    readdirSync,
    rebuildFleetPersistQueue,
    recombineGenomes,
    recommendPersistence,
    recordGenomeVersion,
    recordTaskLifecycleOrgan,
    releaseActiveTask,
    reliabilityScore,
    resolve,
    roster,
    runOrgOnTaskWithRotationWall,
    runPopulationGeneration,
    runPromotionGate,
    runSelfVersioning,
    runSocietyForNode,
    selectRunnableActiveGoal,
    selectVersionForTeam,
    selectedBenchmarkAllows,
    shouldDeferForCooldown,
    shouldRepair,
    sleep,
    stampOmegaSchemaVersion,
    taskAttemptRotationDecision,
    taskCoverageKey,
    taskFromQueueItem,
    taskRotationActiveFor,
    taskRotationKey,
    tryClaimActiveTask,
    unlinkSync,
    updateSharedConsciousness,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("fleet loop state is required");

return async function main() {
  let genome = loadJSON(GENOME, { generation: 0, bestScores: {} });
  state.CURRENT_GENERATION = genome.generation ?? 0;
  // PLANE-1 in-loop promotion gate (OMEGA_ORG_GATE_IN_LOOP) bootstrap: snapshot the forge store as it is at loop start,
  // so a gen0 with no genome.keptTools still has a real CHAMPION baseline for the challenger to beat. Captured ONLY when
  // the flag is on (off → null, no extra I/O, byte-identical).
  const STORE_AT_START = process.env.OMEGA_ORG_GATE_IN_LOOP !== "0"
    ? forgeStore.load().filter((r) => r && r.name && !r.retired).map((r) => r.name) : null;
  // Overridable so fitness canaries can run isolated from the SHARED stop file — a fleet-wide
  // `touch omega_ctx/omega-org.stop` was silently killing in-flight canary candidates mid-task.
  const STOP_FILE = process.env.OMEGA_ORG_STOP_FILE || resolve(CTX, "omega-org.stop");
  const ARC_ONLY = new Set(String(process.env.OMEGA_ARC_ONLY || "").split(",").map((s) => s.trim().replace(/\.json$/i, "")).filter(Boolean));
  const allFiles = readdirSync(ARC_DIR)
    .filter((f) => f.endsWith(".json"))
    .filter((f) => !TASK_OVERRIDE || f.replace(".json", "") === TASK_OVERRIDE)
    .filter((f) => !ARC_ONLY.size || ARC_ONLY.has(f.replace(".json", "")));
  const MAX_TASKS = Number(process.env.OMEGA_ORG_MAX_TASKS || (SMOKE ? 1 : Infinity));
  const SELF_REWRITE = process.env.OMEGA_ORG_SELF_REWRITE === "1";
  // SELF-HEAL: the witness (qaHealthCheck) ALWAYS runs (read-only). The three MODIFYING organs
  // (repair-organ repair / prune-organ / organ-forge) MODIFY the society, so they are DEFAULT-OFF —
  // available only when OMEGA_ORG_SELF_HEAL=1, and even then every change passes through
  // safeConstitutionGuard (no-weakening, fail-closed) before any snapshot/apply.
  const SELF_HEAL = process.env.OMEGA_ORG_SELF_HEAL !== "0";
  console.log("[omega-org] CONTINUOUS RSI — stop via `touch " + STOP_FILE + "`. gen " + state.CURRENT_GENERATION + ", forged tools " + forgeStore.load().length + ", " + allFiles.length + " ARC tasks. self-rewrite=" + SELF_REWRITE);

  // ── ALL 5 BENCHMARKS: ARC files + adapter-loaded tasks (gaia/finance/swe/tb2), round-robin interleaved so all progress. ──
  const benchLists = { arc: allFiles.map((f) => ({ benchmark: "arc", _file: f })) };
  for (const [b, m] of Object.entries(ADAPTERS)) { try { benchLists[b] = (m.load() || []); } catch (e) { benchLists[b] = []; console.log("[omega-org] " + b + " load failed: " + String(e && e.message).slice(0, 80)); } }
  const selectedBenchLists = filterBenchmarkLists(benchLists, SELECTED_BENCHMARKS);
  if (selectedBenchLists.filtered) console.log("[omega-org] selected benchmarks: " + selectedBenchLists.selectedBenchmarks.join(",") + " (dropped " + (selectedBenchLists.droppedBenchmarks.join(",") || "none") + ").");
  const _lists = Object.entries(selectedBenchLists.benchLists).filter(([, l]) => l.length);
  const unified = []; { const w = _lists.map(([, l]) => [...l]); let i = 0; while (w.some((l) => l.length)) { const l = w[i % w.length]; if (l.length) unified.push(l.shift()); i++; } }
  console.log("[omega-org] benchmarks: " + _lists.map(([b, l]) => b + " " + l.length).join(", ") + " → " + unified.length + " tasks interleaved (round-robin).");
  // HIERARCHY: org → a team DEDICATED to one benchmark (OMEGA_ORG_BENCHMARK) → OMEGA_BENCH_TEAMS sub-teams split its
  // tasks (offset OMEGA_BENCH_TEAM_ID) → each sub-team's society recurses into sub-/sub-sub-societies (grow-on-struggle
  // + depthRemaining). So: benchmark teams (processes) × sub-teams (processes) × recursive societies (in-process).
  const MY_BENCH = process.env.OMEGA_ORG_BENCHMARK || "";
  const BENCH_TEAMS = Math.max(1, Number(process.env.OMEGA_BENCH_TEAMS || 1)), BENCH_TEAM_ID = Number(process.env.OMEGA_BENCH_TEAM_ID || 0);
  const _isGlobalSocietyLane = String(process.env.OMEGA_MATRIX_SOCIETY_MODE || "").trim().toLowerCase() === "global-society";
  if (MY_BENCH) { const b0 = unified.length; for (let i = unified.length - 1; i >= 0; i--) if (unified[i].benchmark !== MY_BENCH) unified.splice(i, 1); console.log("[omega-org] BENCHMARK TEAM '" + MY_BENCH + "' — " + unified.length + "/" + b0 + " tasks."); }
  const globalUnified = [...unified];
  if (BENCH_TEAMS > 1) { for (let i = unified.length - 1; i >= 0; i--) if (i % BENCH_TEAMS !== BENCH_TEAM_ID) unified.splice(i, 1); console.log("[omega-org] sub-team " + BENCH_TEAM_ID + "/" + BENCH_TEAMS + " of '" + (MY_BENCH || "queue") + "' — " + unified.length + " tasks."); }
  else if (!MY_BENCH && _isGlobalSocietyLane) {
    console.log("[omega-org] GLOBAL-SOCIETY queue unsharded — " + unified.length + " selected tasks visible to one shared society.");
  }
  else if (!MY_BENCH && NUM_TEAMS > 1) { for (let i = unified.length - 1; i >= 0; i--) if (i % NUM_TEAMS !== TEAM_ID) unified.splice(i, 1); console.log("[omega-org] TEAM " + TEAM_ID + "/" + NUM_TEAMS + " — " + unified.length + " tasks (queue partition)."); }

  // ── CHAT GOVERNS THE GOAL: the active goal from the chat's goal queue drives the org. ──
  //   • benchmark goal (kind:'benchmark' or matches a known oracle) → run that benchmark's tasks (ARC below);
  //   • non-benchmark goal → run the society on the goal TEXT directly via runRsiGoal (chat steers live).
  // GOAL-GATE (CHANGE 3, prevents the hijack class): an ORACLE-LESS goal must NOT preempt the standing benchmark
  // mission. A stray chat question (kind:"task" "whats the accuracy", priority 10 > benchmark 1, NO oracle) once
  // seized the whole fleet onto unscorable "free" tasks → 0 wins. FAIL-CLOSED on TWO conditions: the free-goal
  // branch runs ONLY when there is genuinely NO benchmark work queued (unified.length === 0) AND the goal is not a
  // transient chat question (kind:"task"). A deliberate standing free goal with no benchmark tasks still runs.
  const activeGoalList = activeGoals();
  updateSharedConsciousness({ phase: "start", attempted: 0, solved: 0 });
  const _benchWorkQueued = unified.length > 0;
  const _isMatrixMissionLane = matrixMissionLaneForRuntime({
    matrixV2: MATRIX_V2,
    benchmark: MY_BENCH,
    matrixRole: process.env.OMEGA_ORG_MATRIX_ROLE || "",
  });
  const ag = selectRunnableActiveGoal(activeGoalList, {
    matrixV2: MATRIX_V2,
    matrixMissionLane: _isMatrixMissionLane,
    benchmarkWorkQueued: _benchWorkQueued,
    oracleBenchmarks: Object.keys(ORACLES),
    smoke: SMOKE,
    preferredGoalIds: matrixPreferredGoalIds(),
  });
  const _shouldRunActiveGoal = !!ag;
  const runFreeGoalPass = async (goal, reason = "active-goal") => {
	    console.log("[omega-org] ACTIVE GOAL (" + reason + "): " + String(goal.text || goal.goal || goal.id).slice(0, 120));
	    state.forge = buildForge();
    const previousTask = state.CURRENT_TASK;
    const previousMatrixGoal = state.CURRENT_MATRIX_GOAL;
    state.CURRENT_TASK = { benchmark: MATRIX_V2 ? "matrix" : "free", id: goal.id || "goal", train: [], test: [] };
    state.CURRENT_MATRIX_GOAL = MATRIX_V2 ? goal : null;
    state.CURRENT_TASK_BATCH_PROMPT = "";
    state.CURRENT_TASK_BATCH_STATS = null;
	    state.CANDIDATES = []; state.REJECTED_CANDIDATE_ARTIFACTS = []; state.FORGED_THIS_ROUND = []; state.WORKED_ASSIGNEES = new Set();
    try {
      const gov = governance();
      const goalText = String(goal.text || goal.goal || goal.id) + (gov ? "\n\n[GOVERNANCE — the human steers you live]\n" + gov : "");
      const soc = await runSocietyForNode(MISSION + "\n\nCURRENT GOAL: " + goalText);
      console.log("[omega-org] active-goal society pass complete — succeeded=" + (soc.result.rootResult?.succeeded === true) + ", mesh=" + state.meshBus.stats().delivered);
      appendOrgAudit({ ts: new Date().toISOString(), activeGoal: goal.id, kind: MATRIX_V2 ? "matrix-v2-goal" : "free", generation: state.CURRENT_GENERATION, succeeded: soc.result.rootResult?.succeeded === true, meshDelivered: state.meshBus.stats().delivered, forged: state.forge ? state.forge.registeredTools().length : 0 });
    } catch (e) { console.log("[omega-org] active-goal pass errored: " + String(e && e.message).slice(0, 120)); }
    finally {
      state.CURRENT_MATRIX_GOAL = previousMatrixGoal;
      state.CURRENT_TASK = previousTask;
    }
    return goalStamp(goal);
  };
  if (_shouldRunActiveGoal) {
    let lastFreeGoalStamp = await runFreeGoalPass(ag, MATRIX_V2 ? "matrix-v2 mission lane" : "chat-governed non-benchmark");
    if (MATRIX_V2 && _isMatrixMissionLane && !_benchWorkQueued && FLEET_PERSIST) {
      let lastIdleSourceActuationKey = "";
      console.log("[omega-org] Matrix v2 mission lane idle — waiting for new goals/governance every " + FLEET_IDLE_MS + "ms.");
      while (!existsSync(STOP_FILE)) {
        await sleep(FLEET_IDLE_MS);
        const nextGoal = selectRunnableActiveGoal(activeGoals(), {
          matrixV2: MATRIX_V2,
          matrixMissionLane: _isMatrixMissionLane,
          benchmarkWorkQueued: false,
          oracleBenchmarks: Object.keys(ORACLES),
          smoke: SMOKE,
          preferredGoalIds: matrixPreferredGoalIds(),
        });
        if (!nextGoal) continue;
        const nextStamp = goalStamp(nextGoal);
        if (nextStamp === lastFreeGoalStamp && process.env.OMEGA_MATRIX_V2_REPEAT_GOALS !== "1") {
          const idleSourceKey = matrixIdleSourceActuationKey(nextGoal);
          if (idleSourceKey && idleSourceKey !== lastIdleSourceActuationKey) {
            lastIdleSourceActuationKey = idleSourceKey;
            const idleFinding = persistMatrixIdleSourceActuationFindings(nextGoal);
            if (idleFinding && (idleFinding.createdGoals || idleFinding.reactivatedGoals || idleFinding.issues)) {
              console.log("[omega-org] MATRIX-IDLE SOURCE-ACTUATION observer issues=" +
                (idleFinding.issues || 0) +
                " created=" + (idleFinding.createdGoals || 0) +
                " reactivated=" + (idleFinding.reactivatedGoals || 0));
              lastFreeGoalStamp = "";
            }
          }
          continue;
        }
        lastFreeGoalStamp = await runFreeGoalPass(nextGoal, nextStamp === lastFreeGoalStamp ? "matrix-v2 repeat" : "matrix-v2 updated goal/governance");
      }
      console.log("[omega-org] Matrix v2 mission lane stop detected.");
      return;
    }
    // Non-v2 chat goals still fall through to the standing benchmark loop after one pass.
  }
  const initialQueue = FLEET_PERSIST ? rebuildFleetPersistQueue(unified, 0, globalUnified) : { queue: [...unified], unresolved: unified.length, verified: 0, recallProbes: 0 };
  const checkpointQueuePriority = prioritizeCandidateCheckpointResumeQueue(initialQueue.queue, CANDIDATE_CHECKPOINT_RESUME_TARGET, {
    fallbackQueue: globalUnified,
    taskKeyOf: (item) => taskCoverageKey(taskFromQueueItem(item)),
  });
  if (CANDIDATE_CHECKPOINT_RESUME_TARGET.ok || checkpointQueuePriority.found || process.env.OMEGA_ORG_DEBUG === "1") {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "candidate-checkpoint-resume-queue",
        benchmark: CANDIDATE_CHECKPOINT_RESUME_TARGET.benchmark,
        task: CANDIDATE_CHECKPOINT_RESUME_TARGET.taskId,
        team: TEAM_ID,
        ok: !!CANDIDATE_CHECKPOINT_RESUME_TARGET.ok,
        found: !!checkpointQueuePriority.found,
        changed: !!checkpointQueuePriority.changed,
        source: checkpointQueuePriority.source,
        reason: checkpointQueuePriority.reason,
        queueBefore: Array.isArray(initialQueue.queue) ? initialQueue.queue.length : 0,
        queueAfter: Array.isArray(checkpointQueuePriority.queue) ? checkpointQueuePriority.queue.length : 0,
      });
    } catch {}
    if (checkpointQueuePriority.found) {
      console.log("[omega-org] CANDIDATE-CHECKPOINT resume queue " + checkpointQueuePriority.source + " " + CANDIDATE_CHECKPOINT_RESUME_TARGET.key + " — " + checkpointQueuePriority.reason + ".");
    } else if (CANDIDATE_CHECKPOINT_RESUME_TARGET.ok) {
      console.log("[omega-org] CANDIDATE-CHECKPOINT resume target " + CANDIDATE_CHECKPOINT_RESUME_TARGET.key + " not found in loaded benchmark set — " + checkpointQueuePriority.reason + ".");
    }
  }
  if (FLEET_PERSIST) {
    console.log("[omega-org] initial fleet queue team " + TEAM_ID + " (" + initialQueue.mode + "): unresolved=" + initialQueue.unresolved + ", memory-priority=" + (initialQueue.memoryPriority || 0) + ", covered-skipped=" + Math.max(0, initialQueue.verified - initialQueue.recallProbes) + ", failed-retries=" + (initialQueue.failedRetries || 0) + ", global-steals=" + (initialQueue.globalSteals || 0) + ", recall-probes=" + initialQueue.recallProbes + ", queue=" + initialQueue.queue.length + (checkpointQueuePriority.changed ? "→" + checkpointQueuePriority.queue.length + " checkpoint-prioritized" : "") + ".");
  }
	  let attempted = 0, solved = 0, recalledSolved = 0, passNum = 0; let queue = checkpointQueuePriority.queue;
	  const attemptsByTask = new Map();
  const rotationCooldownUntilByKey = new Map();
  // Durable rotation state (survives worker kills/hot-restarts within one fleet run):
  // in-memory-only counters made every respawn re-pick the same queue head — the
  // 2026-07-02 livelock (one swe task activated 9x, oracle reached 0x).
  // Per-LANE file (2026-07-03 review fix): the filename carries the benchmark selection AND
  // the shard — shard numbers alone collided across lanes (arc 0-of-3 vs gaia 0-of-3 opened
  // the SAME file and clobbered each other via load-once + full-state persist).
  const taskAttemptStore = openTaskAttemptStore({
    file: process.env.OMEGA_ORG_TASK_ATTEMPT_STORE || resolve(BRAIN, "task-attempts-" + FLEET_LANE_LABEL + "-" + String(process.env.OMEGA_BENCH_TEAM_ID || 0) + "-of-" + String(process.env.OMEGA_BENCH_TEAMS || 1) + ".json"),
    runMarker: currentFleetRunStartedAtIso() || "",
  });
  state.TASK_ATTEMPT_STORE = taskAttemptStore;   // module-level ref: the task-cell-wall exit path records its skip verdict through this
  let taskBatchPriorResults = [];
  while (!existsSync(STOP_FILE) && attempted < MAX_TASKS && queue.length) {
    passNum++; const rotationPassNum = taskAttemptStore.recordPass(); const nextQueue = []; const attemptedAtPassStart = attempted;
    // ── REPLICATION — fitness-proportional version adoption (OMEGA_ORG_REPLICATION=1, default-OFF) ─────────────────
    //   Owner: "if a mutation survives it replicates more." THIS team runs the genome VERSION the population allocates to
    //   it (a fitter/surviving version is run by MORE teams; a dead one by none). Takes precedence over the single "on
    //   all" sync below. Non-destructive (env only). Off → block skipped.
    if (process.env.OMEGA_ORG_REPLICATION !== "0") {
      try {
        const mine = selectVersionForTeam(loadGenomePopulation(), TEAM_ID, NUM_TEAMS);
        if (mine && Array.isArray(mine.droppedTools)) {
          if ((mine.generation ?? 0) > state.CURRENT_GENERATION) state.CURRENT_GENERATION = mine.generation ?? state.CURRENT_GENERATION;
          applyGenomeToLiveSelection(mine, "pass " + passNum + " replication team" + TEAM_ID + "→" + mine.id);
        }
      } catch {}
    } else if (process.env.OMEGA_ORG_APPLY_GENOME !== "0") {
      // ── GENOME SYNC — "matrix update, on all" ──
      //   Every team re-reads the SHARED genome.json each pass and adopts the latest PROVEN genome's droppedTools (additive
      //   denylist). A promotion by ANY team (or a prior run) propagates to the WHOLE population on its next pass — and a
      //   respawn starts on the evolved genome. Non-destructive (env only). Never overrides an external allowlist canary pin.
      try {
        const gj = loadJSON(GENOME, null);
        const gjGen = gj && (gj.generation ?? 0);
        if (gj && Array.isArray(gj.droppedTools) && gj.droppedTools.length && gjGen >= state.CURRENT_GENERATION) {
          if (gjGen > state.CURRENT_GENERATION) state.CURRENT_GENERATION = gjGen;
          genome = gj;   // REFRESH the local genome to the shared latest (Codex catch) — else the pass-end persist would re-write STALE keptTools/droppedTools at the new generation and clobber another team's promotion
          applyGenomeToLiveSelection(gj, "pass " + passNum + " genome-sync");
        }
      } catch {}
    }
    console.log("[omega-org] ===== PASS " + passNum + " — " + queue.length + " task(s) (gen " + state.CURRENT_GENERATION + ", forged " + forgeStore.load().length + ", fresh-solved-cumulative " + solved + ", recall-cumulative " + recalledSolved + ") =====");
	    for (let queueIndex = 0; queueIndex < queue.length; queueIndex++) {
      const file = queue[queueIndex];
	      if (existsSync(STOP_FILE)) { console.log("[omega-org] STOP file detected — graceful stop."); try { unlinkSync(STOP_FILE); } catch {} break; }
	      if (attempted >= MAX_TASKS) { console.log("[omega-org] reached MAX_TASKS=" + MAX_TASKS + "."); break; }
	      let task;
      try {
        if (file && file.benchmark === "arc") { task = loadArcTaskFile(ARC_DIR, file._file); }   // C3b 2a: test outputs go to the grading service
        else { task = file; }
      } catch (e) { console.log("[omega-org] task load failed: " + String(e && e.message).slice(0, 80)); continue; }
	      beginTaskLifecycleOrgans(task);
	      const rotationActive = taskRotationActiveFor(task);
	      recordTaskLifecycleOrgan("task-rotation-policy", {
	        point: "pre-solve",
	        outcome: rotationActive ? "advised" : "evaluated",
	        evidence: "rotation eligibility evaluated: enabled=" + rotationActive + " matrixV2=" + MATRIX_V2 + " benchmark=" + String(task && task.benchmark || ""),
	      });
	      if (rotationActive) {
	        const rotationKey = taskRotationKey(task);
	        const durableCooldownUntil = taskAttemptStore.cooldownUntilPass(rotationKey);
	        if (durableCooldownUntil > Number(rotationCooldownUntilByKey.get(rotationKey) || 0)) {
	          rotationCooldownUntilByKey.set(rotationKey, durableCooldownUntil);
	        }
	        const defer = shouldDeferForCooldown({ task, passNum: rotationPassNum, cooldownUntilByKey: rotationCooldownUntilByKey });
	        const checkpointCooldownBypass = checkpointResumeBypassDecision({ task, target: CANDIDATE_CHECKPOINT_RESUME_TARGET, barrier: "rotation-cooldown" });
	        if (defer.defer && !checkpointCooldownBypass.bypass) {
	          nextQueue.push(file);
	          console.log("[omega-org] TASK-ROTATION defer " + task.benchmark + " " + task.id + " until rotation pass " + defer.untilPass + " (current " + rotationPassNum + ").");
	          continue;
	        } else if (defer.defer && checkpointCooldownBypass.bypass) {
	          appendOrgAudit({ ts: new Date().toISOString(), kind: "candidate-checkpoint-resume-bypass", benchmark: task.benchmark, task: task.id, team: TEAM_ID, barrier: "rotation-cooldown", reason: checkpointCooldownBypass.reason });
	          console.log("[omega-org] CANDIDATE-CHECKPOINT bypass rotation cooldown for " + task.benchmark + " " + task.id + ".");
	        }
	        // Durable deferral: crash-looping tasks (activations that never reached a verdict —
	        // the worker was killed mid-flight) and infra-skip wall-clock backoff both survive
	        // process restarts, so a respawned worker moves PAST yesterday's stuck head task.
	        const durableDefer = taskAttemptStore.deferral(taskRotationKey(task) || file);
	        const checkpointDurableBypass = checkpointResumeBypassDecision({ task, target: CANDIDATE_CHECKPOINT_RESUME_TARGET, barrier: "rotation-durable-defer" });
	        if (durableDefer.defer && !checkpointDurableBypass.bypass) {
	          nextQueue.push(file);
	          console.log("[omega-org] TASK-ROTATION durable-defer " + task.benchmark + " " + task.id + " — " + durableDefer.reason + "; rotating onward.");
	          continue;
	        } else if (durableDefer.defer && checkpointDurableBypass.bypass) {
	          appendOrgAudit({ ts: new Date().toISOString(), kind: "candidate-checkpoint-resume-bypass", benchmark: task.benchmark, task: task.id, team: TEAM_ID, barrier: "rotation-durable-defer", reason: checkpointDurableBypass.reason, deferredReason: durableDefer.reason });
	          console.log("[omega-org] CANDIDATE-CHECKPOINT bypass durable defer for " + task.benchmark + " " + task.id + " — " + durableDefer.reason + ".");
	        }
	      }
		      let activeClaim = null;
		      if (FLEET_FRESH_COVERAGE) {
		        const _freshStatus = freshCoverageStatusMap().get(taskCoverageKey(task));
	        if (_freshStatus && _freshStatus.oracle === "pass") {
	          console.log("[omega-org] FRESH-COVERAGE skip already-passed task " + task.benchmark + " " + task.id + " (covered by another worker/current run).");
	          continue;
	        }
	        if (_freshStatus && _freshStatus.oracle === "fail") {
	          const _retryFails = process.env.OMEGA_ORG_FRESH_RETRY_FAILS !== "0";
	          const _maxFailRows = Math.max(1, Number(process.env.OMEGA_ORG_FRESH_FAIL_RETRIES || 2));
	          const checkpointFreshBypass = checkpointResumeBypassDecision({ task, target: CANDIDATE_CHECKPOINT_RESUME_TARGET, barrier: "fresh-fail-retry-cap" });
	          const retryCapReached = !_retryFails || _freshStatus.failRows > _maxFailRows;
	          if (retryCapReached && !checkpointFreshBypass.bypass) {
	            console.log("[omega-org] FRESH-COVERAGE skip failed task " + task.benchmark + " " + task.id + " (retry cap reached: fails=" + _freshStatus.failRows + "/" + _maxFailRows + ").");
	            continue;
	          } else if (retryCapReached && checkpointFreshBypass.bypass) {
	            appendOrgAudit({ ts: new Date().toISOString(), kind: "candidate-checkpoint-resume-bypass", benchmark: task.benchmark, task: task.id, team: TEAM_ID, barrier: "fresh-fail-retry-cap", reason: checkpointFreshBypass.reason, failRows: _freshStatus.failRows, maxFailRows: _maxFailRows });
	            console.log("[omega-org] CANDIDATE-CHECKPOINT bypass fresh retry cap for " + task.benchmark + " " + task.id + " (fails=" + _freshStatus.failRows + "/" + _maxFailRows + ").");
	          } else {
	            console.log("[omega-org] FRESH-COVERAGE retry failed task " + task.benchmark + " " + task.id + " (fails=" + _freshStatus.failRows + "/" + _maxFailRows + ").");
	          }
	        }
		        activeClaim = tryClaimActiveTask(task);
		        if (activeClaim && activeClaim.claimed === false) {
		          console.log("[omega-org] FRESH-COVERAGE active-lease skip " + task.benchmark + " " + task.id + " (claimed by team " + String(activeClaim.team || "?") + ", expiresInMs=" + Math.max(0, Number(activeClaim.expiresInMs || 0)) + ").");
		          continue;
		        }
		      }
      state.CURRENT_TASK_BATCH_PROMPT = "";
      state.CURRENT_TASK_BATCH_STATS = null;
      if (rotationActive) {
        const batch = buildCurrentTaskBatchPrompt({ queue, index: queueIndex, task, passNum, priorResults: taskBatchPriorResults });
        state.CURRENT_TASK_BATCH_PROMPT = batch.prompt || "";
        state.CURRENT_TASK_BATCH_STATS = batch.stats || null;
        if (batch.enabled && batch.stats) {
          console.log("[omega-org] TASK-ROTATION active " + task.benchmark + " " + task.id + " batch=" + String(batch.stats.batchKey || "-") + " cells=" + batch.stats.cells + " perTaskCells=" + (Number(batch.stats.minPerTaskCells || 0) === Number(batch.stats.maxPerTaskCells || 0) ? Number(batch.stats.maxPerTaskCells || 0) : (String(batch.stats.minPerTaskCells || 0) + "-" + String(batch.stats.maxPerTaskCells || 0))) + " logicalCells=" + Number(batch.stats.logicalCells || batch.stats.cells || 0) + " elastic=" + Number(batch.stats.elasticCells || 0) + " policy=" + batch.stats.passPolicy + ".");
        }
      }
      if (rotationActive) {
        const activations = taskAttemptStore.recordActivation(taskRotationKey(task) || file);
	        recordTaskLifecycleOrgan("task-attempt-store", {
	          point: "pre-solve",
	          outcome: "acted",
	          evidence: "durable task activation recorded: activationsSinceVerdict=" + activations + " key=" + String(taskRotationKey(task) || task.id || "").slice(0, 220),
	        });
        if (activations > 1) console.log("[omega-org] TASK-ROTATION activation " + activations + " without a verdict yet for " + task.benchmark + " " + task.id + " (crash-loop deferral engages at the configured threshold).");
      }
		      let round; try { round = await runOrgOnTaskWithRotationWall(task); } catch (e) { try { await drainTaskDisposers(); } catch {} releaseActiveTask(task, activeClaim); console.log("[omega-org] task " + task.id + " errored: " + String(e && e.message).slice(0, 100)); continue; }
      attempted++;
      const pass = !!(round.oracle && round.oracle.ok);
      // ANDON (verifier-fabric) — cross-task regression tripwire. A RUN of consecutive oracle FAILS (Western-Electric
      // run rule) signals an out-of-control regression (a bad genome / forge / promotion). RUN-RULE ONLY (maxFailRate:1
      // disables the p-chart rate mode, so a naturally-hard benchmark like ARC ~45%-fail never misfires). Emits a
      // durable SIGNAL once per run (audit row + log); it NEVER aborts the loop — the team keeps working.
      if (process.env.OMEGA_ORG_ANDON !== "0") {
        try {
          ANDON_WINDOW.push({ ok: pass });
          if (ANDON_WINDOW.length > 200) ANDON_WINDOW.shift();
          const _a = andonShouldStop(ANDON_WINDOW, { runRule: Math.max(2, Number(process.env.OMEGA_ORG_ANDON_RUNRULE || 8)), maxFailRate: 1, window: 50 });
          if (_a.stop && !state.ANDON_TRIPPED) {
            state.ANDON_TRIPPED = true;
            appendOrgAudit({ ts: new Date().toISOString(), kind: "andon", benchmark: task.benchmark, reason: _a.reason, fails: _a.fails, n: _a.n });
            console.log("[omega-org] ANDON tripped (" + task.benchmark + "): " + _a.reason + " — likely a regression; inspect (loop continues).");
          } else if (!_a.stop) { state.ANDON_TRIPPED = false; }
        } catch { /* andon is advisory; never disrupt the loop */ }
      }
      const recalled = !!round.recalled;
      const memorySeededPass = pass && !!round.memorySeeded;
      if (pass && (recalled || memorySeededPass)) recalledSolved++;
      else if (pass) solved++;

      const skipped = !!(round.oracle && round.oracle.skipped);
      const statusText = pass ? (recalled ? "[RECALL] ✓ SOLVED" : (memorySeededPass ? "[MEMORY-SEED] ✓ REVERIFIED" : "[FRESH] ✓ SOLVED")) : (skipped ? "SKIP " + (round.oracle ? String(round.oracle.reason).slice(0, 46) : "n/a") : "✗ " + (round.oracle ? String(round.oracle.reason).slice(0, 46) : "n/a"));
      // ORACLE VERDICT FIRST: benchmark accounting must not wait behind git-lineage/population work.
      // SWE/TB2 can produce a real oracle verdict and then spend minutes in lineage/evolution; if the
      // process is killed or a git op hangs before the JSONL append, the task becomes invisible and the
      // fleet appears to repeat/stall. Ledger the terminal oracle result immediately; lineage is attached
      // separately as best-effort audit below.
      const ledgerFresh = !round.recalled && !round.memorySeeded;
      const ledgerRow = { ts: new Date().toISOString(), benchmark: task.benchmark, team: process.env.TEAM_ID || "0", task: task.id, recalled: !!round.recalled, fresh: ledgerFresh, memorySeeded: !!round.memorySeeded, generation: state.CURRENT_GENERATION, solved: pass, heldOutProven: round.heldOutProven, entropy: round.entropy, membersWorked: round.membersWorked, subSocieties: round.subSocieties, grew: round.grew, meshDelivered: round.meshStats.delivered, candidates: round.candidates, gradedAttempt: (() => { const m = /graded\s+(\d+)\s*\//.exec((round.oracle && round.oracle.reason) || ""); return m ? Number(m[1]) : null; })(), oracle: pass ? "pass" : (skipped ? "skip" : "fail"), forged: round.forged, officialAligned: !round.oracle || round.oracle.officialAligned !== false, officialMetric: round.oracle && round.oracle.officialMetric ? round.oracle.officialMetric : null, ...(state.LAST_TRIANGULATION ? { independenceScore: state.LAST_TRIANGULATION.independenceScore != null ? state.LAST_TRIANGULATION.independenceScore : null, triangulation: { accepted: !!state.LAST_TRIANGULATION.accepted, conflict: state.LAST_TRIANGULATION.conflict != null ? state.LAST_TRIANGULATION.conflict : null, reason: String(state.LAST_TRIANGULATION.reason || "").slice(0, 200) } } : {}) };
	      if (round.recalled) appendFileSync(process.env.OMEGA_ORG_RECALL_LEDGER || resolve(RUN_OUTPUT_ROOT, "omega-org.recall.jsonl"), JSON.stringify(ledgerRow) + "\n");
	      // A PASS outcome is suppressed only when a PASS row was already early-ledgered; a prior
	      // fail/skip row does NOT satisfy it (2026-07-03: an early-ledgered OOM-skip swallowed the
	      // subsequent SOLVED row for filter-js-from-html — the win never reached the ledger).
	      else if (!(pass ? round.earlyLedgeredPass : round.earlyLedgered)) appendBenchmarkLedger(ledgerRow);
      updateSharedConsciousness({ phase: "task", attempted, solved, recalledSolved, lastTask: { benchmark: task.benchmark, id: task.id, oracle: pass ? "pass" : (skipped ? "skip" : "fail"), recalled } });
      try { persistOrgMeshSnapshot({ task: task.id, roster, stats: round.meshStats, messages: state.meshBus.log() }); } catch {}
	      if (!round.earlyLedgered) appendTeamRoomNote(task, round, pass ? "pass" : (skipped ? "skip" : "fail"));
	      // Verdict reached → the in-flight candidate checkpoint for THIS task is obsolete.
	      try { if (existsSync(CANDIDATE_CHECKPOINT_FILE)) { const _ck = JSON.parse(readFileSync(CANDIDATE_CHECKPOINT_FILE, "utf8")); if (_ck && _ck.task === task.id && _ck.benchmark === task.benchmark) unlinkSync(CANDIDATE_CHECKPOINT_FILE); } } catch {}
	      releaseActiveTask(task, activeClaim);

	      // ── PARALLEL git-lineage population: evolve a branch per version, build the tamper-evident DAG. ──
	      let popSummary = "";
	      let lineageInfo = null;
	      if (recalled) {
	        popSummary = " pop:recall-skip (memory proof; no genome evolution)";
	      } else if (!pass && (task.benchmark === "swe" || task.benchmark === "tb2") && process.env.OMEGA_ORG_LINEAGE_ON_HEAVY_FAIL !== "1") {
	        popSummary = " pop:skip-heavy-fail (oracle fail already ledgered)";
	      } else try {
	        const _popWallRaw = Number(process.env.OMEGA_ORG_POP_WALL_MS || (isHeavyRuntimeBenchmark(task && task.benchmark) ? heavyRuntimeBudgetMs() : 120000));
	        const popWallMs = isHeavyRuntimeBenchmark(task && task.benchmark)
	          ? heavyRuntimeMs(_popWallRaw, { benchmark: task && task.benchmark, env: process.env, fallback: heavyRuntimeBudgetMs() })
	          : Math.max(1000, _popWallRaw);
	        const { evo, dag, git, adoptedBranch, priorBranch, lineageAgentType } = await _withTimeout("population-lineage", popWallMs, () => runPopulationGeneration(genome, [task], pass ? 1 : 0));
	        const verify = dag.verify();
	        if (!SMOKE) try { writeFileSync(LINEAGE_DAG_FILE, JSON.stringify(stampOmegaSchemaVersion({ protocol: "omega-org-lineage/v0", nodes: dag.nodes(), best: evo.best, meanFitnessByGeneration: evo.meanFitnessByGeneration, verified: verify.ok }, { artifactKind: "omega-org-lineage" }), null, 1)); } catch {}
	        lineageInfo = {
	          protocol: "omega-git-lineage/v1",
	          mode: git && git.mode,
	          repo: git && git.repo,
	          lineageAgentType,
	          priorBranch,
	          adoptedBranch,
	          branches: git && git.branches,
	          commits: git && git.commits,
	          offspring: (evo.offspringByGeneration || []).flat(),
	          dagNodes: dag.nodes().length,
	          tamperOk: verify.ok,
	        };
	        appendOrgAudit({ ts: new Date().toISOString(), kind: "lineage", benchmark: task.benchmark, task: task.id, team: process.env.TEAM_ID || "0", solved: pass, lineage: lineageInfo });
	        popSummary = " pop:gen" + evo.generationsRun + " best=" + (evo.best ? evo.best.fitness.toFixed(2) : "-") + " dagNodes=" + dag.nodes().length + " tamperOk=" + verify.ok + " gitBranches=" + (git && git.branches) + " commits=" + (git && git.commits) + " adopted=" + String(adoptedBranch || "-").slice(0, 42);
	      } catch (e) { popSummary = " pop:err " + String(e && e.message).slice(0, 60); }

	      // ── persistence policy: in rotation mode a verdict yields/drop/cooldown, then the scheduler advances to other task cells. ──
      const attemptKey = taskRotationKey(task) || file;
      const spent = (attemptsByTask.get(attemptKey) || 0) + 1;
      attemptsByTask.set(attemptKey, spent);
      // Durable verdict record: real attempts (pass/fail) and infra skips are counted
      // separately and survive restarts, so max-attempts and the skip cap actually bind.
      const durableCounts = taskAttemptStore.recordVerdict(attemptKey, { skipped });
      if (rotationActive) taskBatchPriorResults = appendWorkboardResult(taskBatchPriorResults, task, round);
	      if (skipped && task.benchmark === "finance" && round.oracle && round.oracle.officialMetric === "finance-official-unavailable") {
	        console.log("[omega-org] FINANCE OFFICIAL-SKIP DROP " + task.id + " (Vals result unavailable; no local proxy retry).");
	      } else if (rotationActive) {
        const decision = taskAttemptRotationDecision({
          task,
          pass,
          skipped,
          freshCoverage: FLEET_FRESH_COVERAGE && !skipped,
          // durable attempts count ONLY graded verdicts (pass/fail); skips are tracked
          // separately — the old in-memory `spent` conflated them and could drop a task
          // after 1 real fail preceded by 2 infra skips.
          attemptsSpent: durableCounts.attempts,
          skipsSpent: durableCounts.skips,
          oracleReason: round.oracle && round.oracle.reason,
          env: process.env,
        });
        const appliedCooldown = applyRotationCooldown(rotationCooldownUntilByKey, decision, rotationPassNum);
        taskAttemptStore.setCooldownUntilPass(decision.key, appliedCooldown.applied ? appliedCooldown.untilPass : 0);
        appendOrgAudit({ ts: new Date().toISOString(), kind: "task-rotation", benchmark: task.benchmark, task: task.id, team: process.env.TEAM_ID || "0", pass: passNum, rotationPass: rotationPassNum, decision, attemptsSpent: spent, batchResults: taskBatchPriorResults.slice(-6) });
        if (decision.action === "cooldown") {
          nextQueue.push(file);
          console.log("[omega-org] TASK-ROTATION COOLDOWN " + task.id + " (" + decision.reason + ", retry after " + decision.cooldownPasses + " rotation pass(es)); rotating onward.");
        } else {
          console.log("[omega-org] TASK-ROTATION DROP " + task.id + " (" + decision.reason + "); rotating onward.");
        }
	      } else if (skipped) {
	        nextQueue.push(file);
	      } else {
	        if (!pass && FLEET_FRESH_COVERAGE) {
	          console.log("[omega-org] FRESH-COVERAGE DROP " + task.id + " (scored fail once; moving to uncovered tasks).");
	        } else if (!pass) {
	          const trainPassing = !!(round.oracle && round.oracle.trainPassing);
	          const belief = trainPassing ? 0.5 : Math.max(0.1, 0.45 - 0.1 * (spent - 1)); // overfit-train → mid; repeated total-miss → collapse
	          const rec = recommendPersistence(belief, { maxAttempts: 6, attemptsSpent: spent });
	          if (rec.action === "persist") nextQueue.push(file);
	          else console.log("[omega-org] DROP " + task.id + " (" + rec.action + (rec.isLearnedHelplessness ? "/learned-helplessness" : "") + ", belief " + belief.toFixed(2) + ")");
	        }
	      }

	      console.log("[omega-org] task " + attempted + "/" + (MAX_TASKS === Infinity ? "∞" : MAX_TASKS) + " " + task.id + ": " + statusText + " | members=" + round.membersWorked + " mesh=" + round.meshStats.delivered + " cand=" + round.candidates + " forged=" + round.forged.length + " entropy=" + (round.entropy != null ? round.entropy.toFixed(2) : "-") + popSummary + " || fresh " + solved + "/" + attempted + ", recall " + recalledSolved + ", gen " + state.CURRENT_GENERATION + ", tools " + forgeStore.load().length);
      await exportTraces(state.CURRENT_GENERATION);
      if (state.EXIT_AFTER_TASK_REASON) {
        const _exitReason = state.EXIT_AFTER_TASK_REASON;
        emitOrganActivationProofAudit(task, _exitReason);
        console.log("[omega-org] POST-LEDGER EXIT reason=" + String(_exitReason).slice(0, 180) + " — fleet will restart this society to kill abandoned member calls.");
        appendOrgAudit({ ts: new Date().toISOString(), kind: "post-ledger-exit", benchmark: task && task.benchmark, task: task && task.id, team: process.env.TEAM_ID || "0", reason: _exitReason, matrixV2: MATRIX_V2 });
        try { await drainTaskDisposers(); } catch {}
        await sleep(25);
        process.exit(124);
      }
    }

    // ── WATCHER — the WITNESS runs after every task batch (READ-ONLY, no spend, never gated by SMOKE). ──
    //   qaHealthCheck reads the bytes on disk (BRAIN) and scans THIS org file (THIS_FILE — a FILE, so
    //   listSourceFiles hits the single-file branch; passing a DIR would skip `runs/` and false-flag every
    //   store) for live readers. wired≠working: it flags components that are present-but-inert (orphan stores,
    //   genesis-only ledgers, zero-move counters). It mutates NOTHING. The report goes to the log + ORG_AUDIT_LEDGER.
    let healthReport = [];
    try {
      healthReport = qaHealthCheck({ brain: BRAIN, orgPath: THIS_FILE });
      const broken = healthReport.filter((r) => !r.wired || !r.working);
      console.log("[omega-org] WITNESS (qaHealthCheck, READ-ONLY) — " + healthReport.length + " components, " + broken.length + " FLAGGED:");
      for (const r of healthReport) {
        console.log("[omega-org]   " + (r.wired && r.working ? "✓" : "✗") + " " + r.component + " — wired=" + r.wired + " working=" + r.working + " :: " + String(r.evidence).slice(0, 120));
      }
      appendOrgAudit({ ts: new Date().toISOString(), kind: "witness", pass: passNum, generation: state.CURRENT_GENERATION, components: healthReport.length, flagged: broken.length, report: healthReport.map((r) => ({ component: r.component, wired: r.wired, working: r.working, evidence: String(r.evidence).slice(0, 200) })) });
    } catch (e) { console.log("[omega-org] witness errored (non-fatal): " + String(e && e.message).slice(0, 120)); }

    // ── SELF-HEAL — the three MODIFYING organs are DEFAULT-OFF (they change the society). They fire ONLY
    //   when OMEGA_ORG_SELF_HEAL=1, and EVERY proposed change passes through safeConstitutionGuard
    //   (safe-modify's no-weakening diff scan, fail-closed) before any snapshot/apply. When OFF, only the
    //   read-only witness above runs. We do NOT weaken or replace any organ's internal guard/oracle here. ──
    if (SELF_HEAL && !SMOKE) {
      // SELF-MAINTENANCE — the orchestrator turns the witness report into a concrete plan: prunes dead/
      // net-negative forged tools, repair repairs flagged components from a FIXED safe battery, synthesize forges only a
      // NOVEL capability gap. PURE planning (self-heal.mjs) → the runner APPLIES only the safe + reversible parts here.
      try {
        const _toolRecs = (() => { try { return forgeStore.load() || []; } catch { return []; } })();
        const _heal = planSelfHeal({
          healthReport,
          toolRecords: _toolRecs,
          organLibrary: [],
          protectedIds: [],
          gaps: [],
          opts: { prune: { harmMargin: 2 } }, // conservative: failures must exceed successes by ≥2 (or zero uses)
        });
        appendOrgAudit({ ts: new Date().toISOString(), kind: "self-heal-plan", pass: passNum, generation: state.CURRENT_GENERATION, witness: _heal.witness, prune: _heal.prune.length, repair: _heal.repair.length, forge: _heal.forge.length, plan: { prune: _heal.prune.slice(0, 30), repair: _heal.repair, forge: _heal.forge } });
        console.log("[omega-org] SELF-HEAL (self-maintenance) — witness flagged " + _heal.witness.flagged + "; plan: prune " + _heal.prune.length + ", repair " + _heal.repair.length + ", synthesize forge " + _heal.forge.length + ".");
        // PRUNE APPLY — retire (REVERSIBLE: backup + mark retired, never delete) the dead/net-negative tools.
        if (_heal.prune.length && process.env.OMEGA_ORG_SELF_HEAL_PRUNE !== "0") {
          try {
            const kill = new Set(_heal.prune.map((p) => p.name));
            const backup = BRAIN + "/forged-org-tools.prune-backup-" + Date.now() + ".json";
            try { writeFileSync(backup, JSON.stringify(_toolRecs)); } catch {}
            let n = 0;
            for (const r of _toolRecs) if (r && kill.has(r.name) && !r.retired) { r.retired = true; r.retiredBy = "prune-organ"; n++; }
            if (n) { forgeStore.save(_toolRecs); console.log("[omega-org]   prune: retired " + n + " dead/net-negative tool(s) (reversible; backup " + backup + ")."); }
          } catch (e) { console.log("[omega-org]   prune apply errored (non-fatal): " + String(e && e.message).slice(0, 100)); }
        }
        // D1 RELIABILITY-GROWTH (tool-lifecycle) PRODUCER — deterministic, sample-size-aware REPAIR-candidate flagging
        // over the EXECUTION-ORACLE counts (stronger than the core call-ledger improve_tool: it catches a forged tool
        // that never ERRORS but returns confidently-WRONG answers). Runs AFTER prune (a just-retired tool is skipped).
        // Stamps additive fields only (repairCandidate/repairReason/reliability) → the _repairBlock consumer steers
        // members off them / toward improve_tool. Store-mutating → DEFAULT-OFF; byte-identical when unset (no save).
        if (process.env.OMEGA_ORG_LIFECYCLE_REPAIR !== "0") {
          try {
            const floor = Number(process.env.OMEGA_ORG_LIFECYCLE_REPAIR_FLOOR || 0.5);
            const minFailures = Number(process.env.OMEGA_ORG_LIFECYCLE_REPAIR_MINFAIL || 2);
            const flagged = []; let changed = 0;
	            for (const r of _toolRecs) {
	              if (!r || r.retired) continue;
	              const v = shouldRepair(r, { floor, minFailures });
	              if (v && v.repair) { if (!r.repairCandidate) changed++; r.repairCandidate = true; r.repairReason = v.reason; r.reliability = reliabilityScore(r); flagged.push({ name: r.name, reliability: r.reliability }); }
	              else if (r.repairCandidate) { delete r.repairCandidate; delete r.repairReason; delete r.reliability; changed++; } // self-correct: a repaired tool clears
	            }
	            appendToolForgeWitness({
	              benchmark: "matrix",
	              task: { id: "lifecycle-repair-scan" },
	              source: "omega-org.lifecycle-repair-scan",
	              lifecycle: {
	                scannedCount: _toolRecs.filter((r) => r && !r.retired).length,
	                repairCandidates: flagged.map((f) => f.name),
	                floor,
	                minFailures,
	                pass: passNum,
	                generation: state.CURRENT_GENERATION,
	              },
	            });
	            if (changed) {
	              forgeStore.save(_toolRecs);
	              appendOrgAudit({ ts: new Date().toISOString(), kind: "lifecycle-repair-flag", pass: passNum, generation: state.CURRENT_GENERATION, flagged: flagged.slice(0, 50) });
              console.log("[omega-org]   lifecycle-repair: " + flagged.length + " oracle-unreliable repair-candidate tool(s) (improve_tool can act).");
            }
          } catch (e) { console.log("[omega-org]   lifecycle-repair errored (non-fatal): " + String(e && e.message).slice(0, 100)); }
        }
        // SYNTHESIZE / source-repair — novel-gap forges + arbitrary source repairs go through the GATED SOURCE-PATCH
        // lane (propose_source_patch → proposeSourcePatch → the constitution-guarded, git-native promoteSourceCandidate
        // gate in rsi-git-matrix), never an arbitrary live self-patch here. No inline organ orchestrators to discard.
      } catch (e) { console.log("[omega-org] self-heal errored (non-fatal): " + String(e && e.message).slice(0, 120)); }
    } else {
      console.log("[omega-org] SELF-HEAL off (OMEGA_ORG_SELF_HEAL=" + (process.env.OMEGA_ORG_SELF_HEAL || "unset") + (SMOKE ? ", SMOKE" : "") + ") — witness-only (read-only).");
    }

    // ── PLANE-1 IN-LOOP PROMOTION GATE (OMEGA_ORG_GATE_IN_LOOP=1, default-OFF) — the mechanical-correctness fix: the
    //    SAFE, unit-proven organ-genome self-improvement (McNemar over a held-out ARC slice) was previously reachable
    //    ONLY via the manual --gate-live entry, so the "continuous RSI" loop forged+pruned tools but NEVER promoted a
    //    genome (generation stuck gen0). Run it INSIDE the loop, every OMEGA_ORG_GATE_EVERY passes. champion = the
    //    last-promoted genome's keptTools (gen0 bootstrap = STORE_AT_START); challenger = the current reused+rep library.
    //    Eval-children run with per-variant ISOLATED brains (no recall) — see _evalVariant. Fail-closed HOLD; reversible.
    //    COST: 2 eval-children REALLY solve N ARC tasks (Gemini spend + RAM) — run in a SINGLE isolated process, NOT the
    //    multi-team fleet (concurrent genome writes would race). Off → byte-identical (this whole block is skipped).
    if (process.env.OMEGA_ORG_GATE_IN_LOOP !== "0" && !SMOKE && !selectedBenchmarkAllows("arc")) {
      const selected = SELECTED_BENCHMARKS.join(",") || "all";
      console.log("[omega-org] GATE-IN-LOOP skipped: ARC held-out gate disabled by selected benchmarks (" + selected + ").");
      appendOrgAudit({ ts: new Date().toISOString(), kind: "gate-in-loop-skip", reason: "arc-not-selected", selectedBenchmarks: SELECTED_BENCHMARKS.slice(), pass: passNum });
    } else if (process.env.OMEGA_ORG_GATE_IN_LOOP !== "0" && !SMOKE) {
      const gateEvery = Math.max(1, Number(process.env.OMEGA_ORG_GATE_EVERY || 1));
      if (passNum % gateEvery === 0) {
        try {
          const gateN = Math.max(1, Number(process.env.OMEGA_ORG_GATE_HELDOUT || 12));
          // Held-out source, best→worst: (1) a dedicated DISJOINT eval dir (OMEGA_ORG_GATE_HELDOUT_DIR, e.g.
          // omega_ctx/ARC-AGI-2/data/evaluation) — eval-children read it via OMEGA_ARC_DIR (set in _evalVariant); (2) the
          // training files this team did NOT train on; (3) a tail slice (honest because _evalVariant isolates recall).
          const gateHeldDir = process.env.OMEGA_ORG_GATE_HELDOUT_DIR;
          let gateHeldOut;
          if (gateHeldDir && existsSync(gateHeldDir)) {
            gateHeldOut = readdirSync(gateHeldDir).filter((f) => f.endsWith(".json")).slice(0, gateN);
          } else {
            const trainedFiles = new Set(unified.filter((t) => t.benchmark === "arc").map((t) => t._file).filter(Boolean));
            gateHeldOut = allFiles.filter((f) => !trainedFiles.has(f));
            if (gateHeldOut.length < gateN) gateHeldOut = allFiles.slice(-gateN);   // fallback (e.g. BENCH_TEAMS=1): _evalVariant isolation keeps it honest (no recall)
            gateHeldOut = gateHeldOut.slice(0, gateN);
          }
          const gateCons = consolidateLibrary();
          // MODE: 'consolidate' (PRODUCTION default) — champion = last-promoted keptTools (gen0 bootstrap = full
          // STORE_AT_START); since the challenger (reused+rep) is a SUBSET of a full champion, this naturally HOLDs
          // unless this run forged NEW reused tools (correct fail-closed behavior). 'capability' (WIRING-CHECK/demo) —
          // cripple the champion (strip ARC-capability tools) so the challenger genuinely has capability the champion
          // lacks → a real PROMOTE fires, exercising the promote→reload→gen++ path. Run capability mode ONLY in an
          // ISOLATED brain (the genome write is throwaway there).
          const gateMode = process.env.OMEGA_ORG_GATE_MODE || "consolidate";
          const gateChamp = gateMode === "capability"
            ? gateCons.kept.filter((n) => !/grid|arc|shape|symmetry|object|tile|color|rectang|pattern|gravity|contour|isomorph|collide|mirror|ray|region|component/i.test(n))
            : ((genome.keptTools && genome.keptTools.length) ? genome.keptTools : STORE_AT_START);
          // RECOMBINATION (OMEGA_ORG_RECOMBINE=1): cross the top-2 PROVEN population versions → the child's keptTools
          // becomes the challenger the gate tests (recombination PROPOSES, the gate DISPOSES — fail-closed).
          let gateChallenger = gateCons.kept, recombChild = null;
          if (process.env.OMEGA_ORG_RECOMBINE !== "0") {
            const pop = loadGenomePopulation().filter((v) => v && Array.isArray(v.keptTools) && v.keptTools.length).sort((a, b) => (Number(b.fitness) || 0) - (Number(a.fitness) || 0));
            if (pop.length >= 2) {
              recombChild = recombineGenomes(pop[0], pop[1]);
              if (recombChild.keptTools.length) { gateChallenger = recombChild.keptTools; console.log("[omega-org] RECOMBINE: top-2 (gen " + pop[0].generation + " + gen " + pop[1].generation + ") → child keptTools=" + recombChild.keptTools.length + "; gate tests it as the challenger."); }
            }
          }
          console.log("[omega-org] GATE-IN-LOOP pass " + passNum + " (mode=" + gateMode + (recombChild ? ", recombined-challenger" : "") + "): champion(" + (gateChamp ? gateChamp.length + " tools" : "full") + ") vs challenger(" + gateChallenger.length + ") on " + gateHeldOut.length + " held-out ARC tasks.");
          const gv = await runPromotionGate({ heldOut: gateHeldOut, challenger: gateChallenger, championAllow: gateChamp, label: "in-loop", apply: true });
          if (gv.promoted) {
            try {
              genome = loadJSON(GENOME, genome); state.CURRENT_GENERATION = genome.generation ?? state.CURRENT_GENERATION;
              applyGenomeToLiveSelection(genome, "in-loop promote");   // ACTUATE: this process adopts the evolved genome immediately
              // POPULATION: record this PROVEN version (with held-out fitness) so it can REPLICATE + be a RECOMBINE parent.
              const _fit = (gv.challengerSolved != null && gateHeldOut.length) ? gv.challengerSolved / gateHeldOut.length : 0;
              recordGenomeVersion({ id: "gen" + state.CURRENT_GENERATION, generation: state.CURRENT_GENERATION, keptTools: genome.keptTools || [], droppedTools: genome.droppedTools || [], fitness: _fit, ...(recombChild ? { recombinedFrom: recombChild.recombinedFrom } : {}), at: new Date().toISOString() });
              // STORE-PRUNE (OMEGA_ORG_PRUNE_ON_PROMOTE=1, DESTRUCTIVE): the store BECOMES the genome. NEVER on the live shared brain.
              if (process.env.OMEGA_ORG_PRUNE_ON_PROMOTE !== "0") pruneDroppedTools(genome.droppedTools, "in-loop promote gen" + state.CURRENT_GENERATION);
            } catch {}
          }
          appendOrgAudit({ ts: new Date().toISOString(), kind: "gate-in-loop", pass: passNum, promote: gv.promote, promoted: gv.promoted, generation: gv.generation, b: gv.b, c: gv.c, p: gv.p, championSolved: gv.championSolved, challengerSolved: gv.challengerSolved, heldOut: gateHeldOut.length, recombined: !!recombChild });
        } catch (e) { console.log("[omega-org] gate-in-loop skipped (no state change): " + String(e && e.message).slice(0, 200) + (e && e.signal ? " [signal=" + e.signal + "]" : "") + (e && e.code != null ? " [code=" + e.code + "]" : "") + (e && e.killed ? " [killed]" : "") + (e && e.stderr ? " stderr-tail=«" + String(e.stderr).slice(-400) + "»" : "")); }
      }
    }

    // ── OUTER self-versioning (gated): rewrite the org's OWN source, gated fail-closed; bumps generation INTERNALLY. ──
    if (SELF_REWRITE && !SMOKE && process.env.OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE === "1") {
      try {
        const heldOut = allFiles.slice(0, Math.min(3, allFiles.length));
        const sv = await runSelfVersioning(genome, heldOut);
        state.CURRENT_GENERATION = sv.finalConsciousness.generation;
        genome = { ...genome, generation: state.CURRENT_GENERATION, updated: new Date().toISOString(), stoppedReason: sv.stoppedReason };
        writeFileSync(GENOME, JSON.stringify(stampOmegaSchemaVersion(genome, { artifactKind: "omega-org-genome" }), null, 1));
        console.log("[omega-org] SELF-VERSION → gen " + state.CURRENT_GENERATION + " (" + sv.stoppedReason + ", fitness " + sv.finalFitness.toFixed(3) + ", lineage " + sv.lineage.length + ")");
      } catch (e) { console.log("[omega-org] self-versioning skipped: " + String(e && e.message).slice(0, 100)); }
    } else if (SELF_REWRITE && !SMOKE) {
      console.log("[omega-org] direct self-rewrite blocked; use propose_source_patch -> matrix promote-source for Git lineage + whole-society restart. Set OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE=1 only for isolated experiments.");
      try { writeFileSync(GENOME, JSON.stringify(stampOmegaSchemaVersion({ ...genome, generation: state.CURRENT_GENERATION, sourceRewriteMode: "git-proposal-only" }, { artifactKind: "omega-org-genome" }), null, 1)); } catch {}
    } else {
      // persist the genome (generation unchanged) with schema stamp.
      try { writeFileSync(GENOME, JSON.stringify(stampOmegaSchemaVersion({ ...genome, generation: state.CURRENT_GENERATION }, { artifactKind: "omega-org-genome" }), null, 1)); } catch {}
    }
    updateSharedConsciousness({ phase: "pass", attempted, solved, recalledSolved, passNum });

    if (!nextQueue.length && FLEET_PERSIST && attempted < MAX_TASKS && !existsSync(STOP_FILE)) {
      console.log("[omega-org] queue exhausted for team " + TEAM_ID + "; fleet-persist sleeping " + FLEET_IDLE_MS + "ms, then rebuilding benchmark queue.");
      await sleep(FLEET_IDLE_MS);
	      attemptsByTask.clear();
      rotationCooldownUntilByKey.clear();
      const rebuilt = rebuildFleetPersistQueue(unified, passNum, globalUnified);
      appendOrgAudit({ ts: new Date().toISOString(), kind: "fleet-persist-rebuild", team: TEAM_ID, pass: passNum, mode: rebuilt.mode, unresolved: rebuilt.unresolved, verified: rebuilt.verified, failedRetries: rebuilt.failedRetries || 0, globalSteals: rebuilt.globalSteals || 0, recallProbes: rebuilt.recallProbes, queue: rebuilt.queue.length });
      console.log("[omega-org] fleet-persist rebuild team " + TEAM_ID + " (" + rebuilt.mode + "): unresolved=" + rebuilt.unresolved + ", covered-skipped=" + Math.max(0, rebuilt.verified - rebuilt.recallProbes) + ", failed-retries=" + (rebuilt.failedRetries || 0) + ", global-steals=" + (rebuilt.globalSteals || 0) + ", recall-probes=" + rebuilt.recallProbes + ", nextQueue=" + rebuilt.queue.length + ".");
      queue = rebuilt.queue.length ? rebuilt.queue : (FLEET_FRESH_COVERAGE ? [] : [...unified]);
    } else {
      // ALL-DEFERRED IDLE (2026-07-03 review fix): when every remaining queue item was pushed
      // to nextQueue by a deferral (durable skip-backoff / crash-loop / cooldown) without a
      // single attempt, the loop used to spin at full speed re-checking wall-clock deferrals —
      // burning CPU and log volume for hours. Sleep one idle beat before the next pass.
      if (nextQueue.length && attempted === attemptedAtPassStart) {
        console.log("[omega-org] pass " + passNum + " attempted nothing (" + nextQueue.length + " task(s) all deferred/cooling) — idling " + FLEET_IDLE_MS + "ms before the next pass.");
        await sleep(FLEET_IDLE_MS);
      }
      queue = nextQueue; // ONLY tasks recommendPersistence kept unless fleet-persist restarts the partition after an idle gap.
    }
  }
  updateSharedConsciousness({ phase: "stop", attempted, solved, recalledSolved });
  console.log("[omega-org] ===== STOPPED ===== attempted " + attempted + ", solved " + solved + ", generation " + state.CURRENT_GENERATION + ", forged tools " + forgeStore.load().length + ".");
}
}
