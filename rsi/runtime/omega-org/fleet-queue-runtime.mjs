export function createFleetQueueRuntime(dependencies, state) {
  const {
    ARC_DIR,
    loadArcTaskFile,
    BRAIN,
    FLEET_FRESH_COVERAGE,
    FLEET_RECALL_PROBE_TASKS,
    MATRIX_V2,
    NUM_TEAMS,
    ORG_LEDGER,
    SELECTED_BENCHMARKS,
    SMOKE,
    TEAM_ID,
    benchmarkFairQueue,
    benchmarkFairTieredQueue,
    buildElasticTaskTree,
    buildSocietyWorkboard,
    buildTaskBatchTree,
    createTaskCellContexts,
    currentFleetRunStartedAtIso,
    goalKeyOf,
    heavyRuntimeBudgetMs,
    heavyRuntimeMs,
    ledgerOracleForProgress,
    loadJSON,
    planSocietyWorkboard,
    planTaskCellCapacity,
    readFileSync,
    recordTaskLifecycleOrgan,
    renderElasticTaskTreePrompt,
    renderSocietyWorkboardPrompt,
    renderTaskBatchTreePrompt,
    renderTaskCellCapacityPrompt,
    renderTaskCellContextPrompt,
    roster,
    taskBatchTreeStats,
    taskInputHash,
    taskRotationEnabled,
    taskRotationKey,
    treeRecordKey,
    verifiedMemory,
    withBrainFileLock,
    writeJSONAtomic,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("fleet queue runtime state is required");

function taskFromQueueItem(file) {
  if (file && file.benchmark === "arc" && file._file) {
    return loadArcTaskFile(ARC_DIR, file._file);   // C3b 2a: test outputs go to the grading service
  }
  return file;
}

function taskVerifiedKey(task) {
  return treeRecordKey({ goalKey: goalKeyOf(task.benchmark + ":" + task.id), inputHash: taskInputHash(task) });
}

function taskCoverageKey(task) {
  return String(task && task.benchmark || "").toLowerCase() + ":" + String(task && task.id || "");
}

function taskRotationActiveFor(task) {
  return taskRotationEnabled({ matrixV2: MATRIX_V2, benchmark: task && task.benchmark, env: process.env });
}

function globalSocietyBenchmarkFairQueueEnabled() {
  return MATRIX_V2 &&
    process.env.OMEGA_ORG_BENCHMARK === "" &&
    String(process.env.OMEGA_MATRIX_SOCIETY_MODE || "").trim().toLowerCase() === "global-society" &&
    SELECTED_BENCHMARKS.length > 1 &&
    process.env.OMEGA_ORG_BENCHMARK_FAIR_QUEUE !== "0";
}

function fairQueueOptions() {
  return {
    selectedBenchmarks: SELECTED_BENCHMARKS,
    enabled: globalSocietyBenchmarkFairQueueEnabled(),
  };
}

function buildCurrentTaskBatchPrompt({ queue = [], index = 0, task = null, passNum = 0, priorResults = [] } = {}) {
  if (!taskRotationActiveFor(task)) return { enabled: false, prompt: "", width: 1, stats: null };
  const populationSlots = Math.max(1, Number(process.env.OMEGA_MATRIX_POPULATION_SLOTS || NUM_TEAMS || 1));
  const plan = planSocietyWorkboard({
    matrixV2: MATRIX_V2,
    benchmark: task && task.benchmark,
    populationSlots,
    lineageCount: roster.length,
    env: process.env,
  });
  const width = Math.max(1, Number((plan && plan.width) || process.env.OMEGA_ORG_WORKBOARD_WIDTH || 1));
  const visible = [];
  const seen = new Set();
  const addTask = (t) => {
    const key = taskRotationKey(t);
    if (!key || seen.has(key)) return;
    seen.add(key);
    visible.push(t);
  };
  addTask(task);
  const start = Math.max(0, Number(index) || 0);
  for (const item of queue.slice(start, start + width)) {
    try { addTask(taskFromQueueItem(item)); } catch {}
  }
  const activeTasks = visible.slice(0, width);
  const board = buildSocietyWorkboard({
    queue: activeTasks,
    index: 0,
    width: activeTasks.length || 1,
    passNum,
    generation: state.CURRENT_GENERATION,
    lineageCount: roster.length,
    populationSlots,
    priorResults,
  });
  const cellCapacity = planTaskCellCapacity({
    tasks: activeTasks,
    currentTask: task,
    populationSlots,
    lineageCount: roster.length,
    priorResults,
    env: process.env,
  });
  const tree = buildTaskBatchTree({
    tasks: activeTasks,
    currentTask: task,
    width: activeTasks.length || 1,
    passNum,
    generation: state.CURRENT_GENERATION,
    lineageCount: roster.length,
    populationSlots,
    priorResults,
    cellCapacity,
  });
  const elastic = buildElasticTaskTree({
    batchTree: tree,
    workboard: board,
    task,
    populationSlots,
    lineageCount: roster.length,
    priorResults,
    env: process.env,
  });
  const taskCellContexts = createTaskCellContexts({
    tasks: activeTasks,
    tree,
    epochId: tree && tree.batchKey,
    lineageIds: roster.map((r) => r && (r.agentId || r.id)).filter(Boolean),
  });
  recordTaskLifecycleOrgan("task-cell-capacity", {
    point: "pre-solve",
    outcome: "advised",
    evidence: "capacity plan evaluated: protocol=" + String(cellCapacity && cellCapacity.protocol || "") + " activeTaskCells=" + Number(cellCapacity && cellCapacity.activeTaskCells || 0) + " logicalCells=" + Number(cellCapacity && cellCapacity.logicalCells || 0) + " innerCells=" + Number(cellCapacity && cellCapacity.minPerTaskCells || 0) + "-" + Number(cellCapacity && cellCapacity.maxPerTaskCells || 0),
  });
  recordTaskLifecycleOrgan("task-cell-context", {
    point: "pre-solve",
    outcome: "evaluated",
    evidence: "task-cell contexts created: count=" + taskCellContexts.length + " currentKey=" + String(taskRotationKey(task) || "").slice(0, 220) + " statuses=" + taskCellContexts.map((ctx) => ctx && ctx.status || "unknown").join(","),
  });
  const prompt = [
    renderSocietyWorkboardPrompt(board, task),
    renderTaskCellCapacityPrompt(cellCapacity),
    renderTaskBatchTreePrompt(tree, task),
    renderTaskCellContextPrompt(taskCellContexts, taskRotationKey(task)),
    renderElasticTaskTreePrompt(elastic),
  ].filter(Boolean).join("\n\n");
  return {
    enabled: true,
    prompt,
    width: activeTasks.length || 1,
    stats: { ...taskBatchTreeStats(tree), taskCellContexts: taskCellContexts.length, elasticCells: Array.isArray(elastic && elastic.expansionCells) ? elastic.expansionCells.length : 0, elasticMode: elastic && elastic.mode || "off" },
    planReason: plan && plan.reason,
  };
}

const ACTIVE_LEASES_FILE = BRAIN + "/active-task-leases.json";
const ACTIVE_LEASE_OWNER = process.pid + ":" + TEAM_ID + ":" + Math.random().toString(36).slice(2);
function activeLeaseMs() {
  const benches = String(process.env.OMEGA_ORG_SELECTED_BENCHMARKS || process.env.OMEGA_ORG_BENCHMARK || "").toLowerCase();
  const heavy = /\b(?:swe|tb2)\b/.test(benches);
  const raw = Number(process.env.OMEGA_ORG_ACTIVE_LEASE_MS || (heavy ? heavyRuntimeBudgetMs() : 1200000));
  return heavy ? heavyRuntimeMs(raw, { benchmark: "swe", env: process.env, fallback: heavyRuntimeBudgetMs() }) : Math.max(60000, raw);
}
function activeLeasePidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch { return false; }
}
function cleanActiveLeases(leases, now) {
  const out = {};
  const runStartedAt = currentFleetRunStartedAtIso();
  for (const [key, rec] of Object.entries(leases || {})) {
    const exp = Number(rec && rec.expiresAtMs || 0);
    if (rec && rec.runStartedAt && runStartedAt && rec.runStartedAt !== runStartedAt) continue;
    if (!activeLeasePidAlive(rec && rec.pid)) continue;
    if (exp > now) out[key] = rec;
  }
  return out;
}
function tryClaimActiveTask(task) {
  if (SMOKE || process.env.OMEGA_ORG_ACTIVE_LEASES === "0") return { claimed: true, disabled: true };
  const key = taskCoverageKey(task);
  if (!key || key === ":") return { claimed: true, disabled: true };
  const now = Date.now();
  const ttl = activeLeaseMs();
  try {
    return withBrainFileLock("active-task-leases", () => {
      const doc = loadJSON(ACTIVE_LEASES_FILE, {});
      const leases = cleanActiveLeases(doc.leases || {}, now);
      const cur = leases[key];
      if (cur && cur.owner && cur.owner !== ACTIVE_LEASE_OWNER && Number(cur.expiresAtMs || 0) > now) {
        writeJSONAtomic(ACTIVE_LEASES_FILE, { protocol: "omega-active-task-leases/v1", updatedAt: new Date().toISOString(), leases });
        return { claimed: false, key, owner: cur.owner, team: cur.team, pid: cur.pid, expiresInMs: Number(cur.expiresAtMs || 0) - now };
      }
      leases[key] = {
        owner: ACTIVE_LEASE_OWNER,
        pid: process.pid,
        team: String(process.env.TEAM_ID || TEAM_ID),
        benchmark: task.benchmark,
        task: task.id,
        claimedAt: new Date(now).toISOString(),
        claimedAtMs: now,
        expiresAtMs: now + ttl,
        runStartedAt: currentFleetRunStartedAtIso(),
      };
      writeJSONAtomic(ACTIVE_LEASES_FILE, { protocol: "omega-active-task-leases/v1", updatedAt: new Date().toISOString(), leases });
      return { claimed: true, key, owner: ACTIVE_LEASE_OWNER };
    });
  } catch (error) {
    return { claimed: false, key, owner: ACTIVE_LEASE_OWNER, reason: "lease-lock-unavailable: " + String(error && error.message || error).slice(0, 160) };
  }
}
function releaseActiveTask(task, claim) {
  if (SMOKE || process.env.OMEGA_ORG_ACTIVE_LEASES === "0" || !claim || !claim.key || !claim.owner) return;
  const now = Date.now();
  try {
    withBrainFileLock("active-task-leases", () => {
      const doc = loadJSON(ACTIVE_LEASES_FILE, {});
      const leases = cleanActiveLeases(doc.leases || {}, now);
      const cur = leases[claim.key];
      if (cur && cur.owner === claim.owner) delete leases[claim.key];
      writeJSONAtomic(ACTIVE_LEASES_FILE, { protocol: "omega-active-task-leases/v1", updatedAt: new Date().toISOString(), leases });
    });
  } catch {}
}

// ROLLING COVERAGE WINDOW (2026-07-03 Stage-3 fix): coverage was scoped to the CURRENT fleet-run
// start, so every restart (promotions, stale-kills, operator cycles — many per day) amnesia'd the
// fleet and the queue re-walked the same head tasks (measured 07-02: 6/50 attempts hit untouched
// tasks; 07-03 morning: 0). Not re-grinding attempted tasks is a TIME property, not a run property.
// Default 72h; OMEGA_ORG_FRESH_COVERAGE_WINDOW_H=0 restores run-scoped behavior. Fail-retry
// mechanics are unchanged — failed tasks within the window still retry up to the failRows cap.
function freshCoverageSinceIso() {
  const hours = Number(process.env.OMEGA_ORG_FRESH_COVERAGE_WINDOW_H ?? 72);
  if (!Number.isFinite(hours) || hours <= 0) return currentFleetRunStartedAtIso();
  return new Date(Date.now() - hours * 3600 * 1000).toISOString();
}
function freshCoverageStatusMap(since = freshCoverageSinceIso(), fixtureRows = null) {
  const out = new Map();
  const rank = { unknown: 0, skip: 1, fail: 2, pass: 3 };
  try {
    const rows = Array.isArray(fixtureRows)
      ? fixtureRows
      : readFileSync(ORG_LEDGER, "utf8").split(/\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } });
    for (const r of rows) {
      if (!r || r.kind || r.recalled || r.fresh === false) continue;
      if (since && (!r.ts || r.ts < since)) continue;
      const benchmark = String(r.benchmark || "").toLowerCase();
      const task = String(r.task || r.id || "");
      const oracle = ledgerOracleForProgress(r);
      if (!benchmark || !task) continue;
      const key = benchmark + ":" + task;
      const prev = out.get(key) || { oracle: "unknown", failRows: 0, rawRows: 0 };
      out.set(key, {
        oracle: rank[oracle] > rank[prev.oracle] ? oracle : prev.oracle,
        failRows: prev.failRows + (oracle === "fail" ? 1 : 0),
        rawRows: prev.rawRows + 1,
        ts: r.ts || prev.ts,
      });
    }
  } catch {}
  return out;
}

function freshCoveredTaskKeySet(since = freshCoverageSinceIso(), statusMap = null) {
  const out = new Set();
  for (const [key, rec] of (statusMap || freshCoverageStatusMap(since))) {
    if (rec && rec.oracle !== "skip") out.add(key);
  }
  return out;
}

function freshCoverageStatusCovered(rec) {
  return !!rec && (rec.oracle === "pass" || rec.oracle === "fail");
}

function verifiedRecordHasArtifact(r) {
  return !!(
    (typeof r?.code === "string" && r.code.trim()) ||
    (typeof r?.patch === "string" && r.patch.trim()) ||
    (typeof r?.answer === "string" && r.answer.trim()) ||
    (typeof r?.output === "string" && r.output.trim())
  );
}

function verifiedTaskKeyIndex() {
  try {
    const records = (verifiedMemory.snapshot().verified || []);
    const verified = new Set();
    const artifact = new Set();
    for (const r of records) {
      if (!r || ownField(r, "sanitized") === true || !r.goalKey || !r.inputHash || !r.result || !r.result.ok) continue;
      const key = treeRecordKey(r);
      verified.add(key);
      if (verifiedRecordHasArtifact(r)) artifact.add(key);
    }
    return { verified, artifact };
  } catch {
    return { verified: null, artifact: null };
  }
}

function verifiedTaskKeySet() {
  return verifiedTaskKeyIndex().verified;
}

function isQueueItemVerified(file, verifiedKeys = null) {
  try {
    const task = taskFromQueueItem(file);
    if (!task || !task.benchmark || !task.id) return false;
    if (verifiedKeys) return verifiedKeys.has(taskVerifiedKey(task));
    const rec = verifiedMemory.recallVerified(goalKeyOf(task.benchmark + ":" + task.id), taskInputHash(task));
    return !!(rec && ownField(rec, "sanitized") !== true && rec.result && rec.result.ok);
  } catch {
    return false;
  }
}

function isQueueItemVerifiedArtifact(file, artifactKeys = null) {
  try {
    const task = taskFromQueueItem(file);
    if (!task || !task.benchmark || !task.id) return false;
    if (artifactKeys) return artifactKeys.has(taskVerifiedKey(task));
    const rec = verifiedMemory.recallVerified(goalKeyOf(task.benchmark + ":" + task.id), taskInputHash(task));
    return !!(rec && ownField(rec, "sanitized") !== true && rec.result && rec.result.ok && verifiedRecordHasArtifact(rec));
  } catch {
    return false;
  }
}

function takeRotating(items, n, seed) {
  if (!items.length || n <= 0) return [];
  const out = [];
  const start = Math.abs(Number(seed) || 0) % items.length;
  for (let i = 0; i < Math.min(n, items.length); i++) out.push(items[(start + i) % items.length]);
  return out;
}

function classifyFleetQueueItems(items, freshStatus, retryFails, maxFailRows, verifiedKeys, artifactKeys) {
  const unresolved = [];
  const memoryPriority = [];
  const verified = [];
  const failedRetries = [];
  for (const item of items) {
    let covered = false;
    let memoryHit = false;
    try {
      if (FLEET_FRESH_COVERAGE) {
        const st = freshStatus.get(taskCoverageKey(taskFromQueueItem(item)));
        if (!st) {
          covered = false;
        } else if (freshCoverageStatusCovered(st)) {
          covered = true;
          if (st.oracle === "fail" && retryFails && st.failRows <= maxFailRows) failedRetries.push(item);
        }
        if (!covered && process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY !== "0") {
          memoryHit = isQueueItemVerifiedArtifact(item, artifactKeys);
        }
      } else {
        covered = isQueueItemVerified(item, verifiedKeys);
      }
    } catch { covered = false; }
    (covered ? verified : (memoryHit ? memoryPriority : unresolved)).push(item);
  }
  return { unresolved, memoryPriority, verified, failedRetries };
}

function rebuildFleetPersistQueue(items, passNum, globalItems = null) {
  const freshStatus = FLEET_FRESH_COVERAGE ? freshCoverageStatusMap() : null;
  const retryFails = FLEET_FRESH_COVERAGE && process.env.OMEGA_ORG_FRESH_RETRY_FAILS !== "0";
  const maxFailRows = Math.max(1, Number(process.env.OMEGA_ORG_FRESH_FAIL_RETRIES || 2));
  const verifiedIndex = verifiedTaskKeyIndex();
  const verifiedKeys = verifiedIndex.verified;
  const artifactKeys = verifiedIndex.artifact;
  const local = classifyFleetQueueItems(items, freshStatus, retryFails, maxFailRows, verifiedKeys, artifactKeys);
  const { unresolved, memoryPriority, verified, failedRetries } = local;
  const recallProbeCount = FLEET_FRESH_COVERAGE ? 0 : (unresolved.length ? Math.min(FLEET_RECALL_PROBE_TASKS, verified.length) : Math.min(Math.max(1, FLEET_RECALL_PROBE_TASKS), verified.length));
  const recallProbes = takeRotating(verified, recallProbeCount, passNum + TEAM_ID);
  const unresolvedFirst = MATRIX_V2 && process.env.OMEGA_MATRIX_V2_MEMORY_FIRST !== "1";
  const fairEnabled = globalSocietyBenchmarkFairQueueEnabled();
  const freshQueue = fairEnabled
    ? benchmarkFairTieredQueue({
      tiers: unresolvedFirst ? [unresolved, memoryPriority] : [memoryPriority, unresolved],
      ...fairQueueOptions(),
    }).queue
    : (unresolvedFirst ? unresolved.concat(memoryPriority) : memoryPriority.concat(unresolved));
  const retryQueue = fairEnabled ? benchmarkFairQueue(failedRetries, fairQueueOptions()).queue : failedRetries;
  const recallQueue = fairEnabled ? benchmarkFairQueue(recallProbes, fairQueueOptions()).queue : recallProbes;
  let queue = freshQueue.length ? freshQueue.concat(recallQueue) : retryQueue.concat(recallQueue);
  let mode = FLEET_FRESH_COVERAGE ? (unresolvedFirst ? "fresh-coverage-unresolved-first" : "fresh-coverage") : "verified-memory";
  if (fairEnabled) mode += "+benchmark-fair";
  let globalSteals = [];
  if (FLEET_FRESH_COVERAGE && !queue.length && Array.isArray(globalItems) && globalItems.length) {
    const global = classifyFleetQueueItems(globalItems, freshStatus, retryFails, maxFailRows, verifiedKeys, artifactKeys);
    const globalFresh = fairEnabled
      ? benchmarkFairTieredQueue({
        tiers: unresolvedFirst ? [global.unresolved, global.memoryPriority] : [global.memoryPriority, global.unresolved],
        ...fairQueueOptions(),
      }).queue
      : (unresolvedFirst ? global.unresolved.concat(global.memoryPriority) : global.memoryPriority.concat(global.unresolved));
    const globalRetries = fairEnabled ? benchmarkFairQueue(global.failedRetries, fairQueueOptions()).queue : global.failedRetries;
    const stealPool = globalFresh.length ? globalFresh : globalRetries;
    const stealTeams = Math.max(1, Number(process.env.OMEGA_BENCH_TEAMS || NUM_TEAMS || 1));
    const stealTeamRaw = Number(process.env.OMEGA_BENCH_TEAM_ID);
    const stealTeamId = Number.isFinite(stealTeamRaw) ? stealTeamRaw : (TEAM_ID % stealTeams);
    const originalIndexByCoverageKey = new Map();
    try {
      for (let i = 0; i < globalItems.length; i++) {
        const key = taskCoverageKey(taskFromQueueItem(globalItems[i]));
        if (key) originalIndexByCoverageKey.set(key, i);
      }
    } catch {}
    const shardedStealPool = stealPool.filter((item, i) => {
      let idx = i;
      try {
        const key = taskCoverageKey(taskFromQueueItem(item));
        if (originalIndexByCoverageKey.has(key)) idx = originalIndexByCoverageKey.get(key);
      } catch {}
      return idx % stealTeams === stealTeamId;
    });
    const allowFullFallback = process.env.OMEGA_ORG_GLOBAL_STEAL_FALLBACK_ALL !== "0";
    const effectiveStealPool = shardedStealPool.length ? shardedStealPool : (allowFullFallback ? stealPool : []);
    const stealCount = Math.min(effectiveStealPool.length, Math.max(1, Number(process.env.OMEGA_ORG_GLOBAL_STEAL_BATCH || 2)));
    globalSteals = takeRotating(effectiveStealPool, stealCount, passNum + TEAM_ID);
    if (globalSteals.length) {
      queue = globalSteals;
      mode += shardedStealPool.length ? "+global-steal-original-shard" : "+global-steal";
    }
  }
  return { queue, unresolved: unresolved.length, memoryPriority: memoryPriority.length, verified: verified.length, failedRetries: failedRetries.length, recallProbes: recallProbes.length, globalSteals: globalSteals.length, benchmarkFair: fairEnabled, mode };
}
  return { buildCurrentTaskBatchPrompt, freshCoverageStatusCovered, freshCoverageStatusMap, freshCoveredTaskKeySet, rebuildFleetPersistQueue, releaseActiveTask, taskCoverageKey, taskFromQueueItem, taskRotationActiveFor, tryClaimActiveTask };
}

// Shared with the entry point: JSON-record reads must not add a source-worktree dist prerequisite.
const ownDataDescriptor = Object.getOwnPropertyDescriptor;
const ownDataHas = Object.hasOwn;
/** Own DATA fields only; inherited flags and accessors cannot decide JSON-record verification status. */
export function ownField(value, key) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  const descriptor = ownDataDescriptor(value, key);
  // The native descriptor is not caller-supplied; the captured own check proves value is its own data field.
  return descriptor !== undefined && ownDataHas(descriptor, "value") ? descriptor.value : undefined;
}
