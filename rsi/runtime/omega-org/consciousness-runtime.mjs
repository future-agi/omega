export function createConsciousnessRuntime(dependencies, state) {
  const {
    ARC_DIR,
    BRAIN,
    CONSCIOUSNESS_FILE,
    INSIGHTS,
    M1_TOOLS,
    ORG_LEDGER,
    TASK_OVERRIDE,
    TEAM_ID,
    TEAM_ROOMS_ENABLED,
    TEAM_ROOM_DIR,
    appendFileSync,
    consciousnessSchema,
    currentFleetRunStartedAtIso,
    failedMemory,
    forgeStore,
    isMatrixMissionBenchmark,
    loadJSON,
    loadSpecialists,
    matrixMissionGoalActuationPolicy,
    matrixMissionGoalReservedForMatrixLane,
    memoryStats,
    mkdirSync,
    readFileSync,
    readdirSync,
    stampOmegaSchemaVersion,
    verifiedMemory,
    withBrainFileLock,
    writeJSONAtomic,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("consciousness runtime state is required");

const BENCHMARK_TARGET_HINTS = (() => {
  try {
    const raw = process.env.OMEGA_ORG_BENCHMARK_TARGETS || "";
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {}
  return { gaia: 165, finance: 27, swe: 731, tb2: 89 };
})();
function benchmarkTargetCounts() {
  const out = {};
  try { out.arc = readdirSync(ARC_DIR).filter((f) => f.endsWith(".json")).filter((f) => !TASK_OVERRIDE || f.replace(".json", "") === TASK_OVERRIDE).length; } catch {}
  for (const [b, n] of Object.entries(BENCHMARK_TARGET_HINTS)) {
    const v = Number(n);
    if (Number.isFinite(v) && v > 0) out[b] = v;
  }
  return out;
}
function ledgerOracleForProgress(r) {
  let oracle = r.oracle || (r.solved ? "pass" : "fail");
  if (!{ skip: 1, fail: 1, pass: 1 }[oracle]) oracle = r.solved ? "pass" : "fail";
  const b = String(r.benchmark || "").toLowerCase();
  // Finance Agent v2 official scoring is gated behind Vals. Old rows and local
  // numeric proxy rows must not inflate official progress or suppress retries.
  if (b === "finance" && r.officialMetric !== "finance-agent-v2-official-vals") return "skip";
  if (r.officialAligned === false) return "skip";
  return oracle;
}

function lineageDepthEstimate() {
  let total = 0;
  try {
    for (const f of readdirSync(BRAIN)) {
      if (!/^lineage-(ledger|dag)(-team\d+)?\.json$/.test(f)) continue;
      try {
        const j = JSON.parse(readFileSync(BRAIN + "/" + f, "utf8"));
        if (Array.isArray(j)) total += j.length;
        else if (Array.isArray(j.nodes)) total += j.nodes.length;
        else if (Array.isArray(j.generations)) total += j.generations.length;
        else if (j && typeof j === "object") total += Object.keys(j).length ? 1 : 0;
      } catch {}
    }
  } catch {}
  return total;
}

function updateSharedConsciousness(extra = {}) {
  try {
    const prior = loadJSON(CONSCIOUSNESS_FILE, {});
    const migrated = consciousnessSchema ? consciousnessSchema.migrate(prior).value : prior;
    const { _manualWriteProbe, ...migratedClean } = migrated || {};
    const phaseExtra = extra && extra.phase === "stop" && Number(process.env.NUM_TEAMS || 1) > 1
      ? { ...extra, phase: "team-stop", stoppedTeam: TEAM_ID }
      : extra;
    const mem = (() => { try { return memoryStats(); } catch { return { entries: INSIGHTS.length, byBenchmark: {}, tools: M1_TOOLS.length }; } })();
    const verified = (() => { try { return verifiedMemory.snapshot().verified.length; } catch { return 0; } })();
    const failed = (() => { try { return failedMemory.snapshot().verified.length; } catch { return 0; } })();
    const runStartedAt = currentFleetRunStartedAtIso();
    const targets = benchmarkTargetCounts();
    const targetTotal = Object.values(targets).reduce((a, n) => a + (Number.isFinite(Number(n)) ? Number(n) : 0), 0);
    const summarizeFreshProgress = (since = null) => {
      const out = { rows: 0, rawRows: 0, pass: 0, fail: 0, skip: 0, byBenchmark: {} };
      try {
        const raw = readFileSync(ORG_LEDGER, "utf8").trim();
        if (!raw) return out;
        const rank = { skip: 1, fail: 2, pass: 3 };
        const taskStatus = new Map();
        const rawByBenchmark = {};
        for (const line of raw.split(/\n/).filter(Boolean)) {
          let r; try { r = JSON.parse(line); } catch { continue; }
          if (!r || r.kind || r.recalled || r.fresh === false || r.memorySeeded === true) continue;
          if (since && (!r.ts || r.ts < since)) continue;
          const oracle = ledgerOracleForProgress(r);
          if (!rank[oracle]) continue;
          const b = String(r.benchmark || "unknown").toLowerCase();
          const id = String(r.task || r.id || "");
          if (!id) continue;
          out.rawRows += 1;
          rawByBenchmark[b] = (rawByBenchmark[b] || 0) + 1;
          const key = b + ":" + id;
          const prev = taskStatus.get(key);
          if (!prev || rank[oracle] > rank[prev.oracle]) taskStatus.set(key, { benchmark: b, oracle });
        }
        for (const item of taskStatus.values()) {
          const b = item.benchmark;
          const oracle = item.oracle;
          out.rows += 1;
          out[oracle] = (out[oracle] || 0) + 1;
          const bb = (out.byBenchmark[b] ||= { rows: 0, rawRows: 0, pass: 0, fail: 0, skip: 0, ...(targets[b] ? { target: targets[b] } : {}) });
          bb.rows += 1;
          bb[oracle] = (bb[oracle] || 0) + 1;
        }
        for (const [b, n] of Object.entries(rawByBenchmark)) {
          const bb = (out.byBenchmark[b] ||= { rows: 0, rawRows: 0, pass: 0, fail: 0, skip: 0, ...(targets[b] ? { target: targets[b] } : {}) });
          bb.rawRows = n;
        }
      } catch {}
      for (const [b, target] of Object.entries(targets)) {
        const bb = (out.byBenchmark[b] ||= { rows: 0, rawRows: 0, pass: 0, fail: 0, skip: 0, target });
        bb.target = target;
        bb.coverage = target ? bb.rows / target : null;
        bb.passCoverage = target ? bb.pass / target : null;
      }
      out.targetTotal = targetTotal;
      out.coveredAccuracy = (out.pass + out.fail) ? out.pass / (out.pass + out.fail) : null;
      out.fullQueuePassCoverage = targetTotal ? out.pass / targetTotal : null;
      return out;
    };
    const freshProgress = summarizeFreshProgress();
    const currentRunFreshProgress = summarizeFreshProgress(runStartedAt);
    const goal = state.activeGoal();
    const goalPolicy = goal ? matrixMissionGoalActuationPolicy(goal) : null;
    writeJSONAtomic(CONSCIOUSNESS_FILE, stampOmegaSchemaVersion({
      ...migratedClean,
      protocol: "omega-shared-consciousness/v1",
      identity: "Omega-RSI",
      generation: state.CURRENT_GENERATION,
      branchRef: state.CURRENT_BRANCH_REF,
      updatedAt: new Date().toISOString(),
      updatedByTeam: TEAM_ID,
      mission: state.MISSION,
      memory: [
        "freshVerifiedWins=" + freshProgress.pass,
        "currentRunFreshVerifiedWins=" + currentRunFreshProgress.pass,
        "currentRunFreshUniqueTasks=" + currentRunFreshProgress.rows,
        "currentRunFreshRawRows=" + currentRunFreshProgress.rawRows,
        "currentRunFullQueuePassCoverage=" + (currentRunFreshProgress.fullQueuePassCoverage == null ? "?" : currentRunFreshProgress.fullQueuePassCoverage.toFixed(4)),
        "currentRunCoveredAccuracy=" + (currentRunFreshProgress.coveredAccuracy == null ? "?" : currentRunFreshProgress.coveredAccuracy.toFixed(4)),
        "memoryVerifiedWins=" + verified,
        "failureMemories=" + failed,
        "insights=" + (mem.entries || 0),
        "forgedTools=" + (() => { try { return forgeStore.load().length; } catch { return 0; } })(),
      ],
      learnings: Array.isArray(migrated.learnings) ? migrated.learnings.slice(-200) : [],
      totalSolved: freshProgress.pass,
      verifiedWins: freshProgress.pass,
      freshVerifiedWins: freshProgress.pass,
      memoryVerifiedWins: verified,
      freshLedgerRows: freshProgress.rows,
      freshRawLedgerRows: freshProgress.rawRows,
      freshTargetTotal: freshProgress.targetTotal,
      freshCoveredAccuracy: freshProgress.coveredAccuracy,
      freshFullQueuePassCoverage: freshProgress.fullQueuePassCoverage,
      freshProgressByBenchmark: freshProgress.byBenchmark,
      currentRunStartedAt: runStartedAt,
      currentRunFreshVerifiedWins: currentRunFreshProgress.pass,
      currentRunFreshLedgerRows: currentRunFreshProgress.rows,
      currentRunFreshRawLedgerRows: currentRunFreshProgress.rawRows,
      currentRunFreshTargetTotal: currentRunFreshProgress.targetTotal,
      currentRunFreshCoveredAccuracy: currentRunFreshProgress.coveredAccuracy,
      currentRunFreshFullQueuePassCoverage: currentRunFreshProgress.fullQueuePassCoverage,
      currentRunFreshProgressByBenchmark: currentRunFreshProgress.byBenchmark,
      failureMemories: failed,
      insights: mem.entries || 0,
      benchmarkInsights: mem.byBenchmark || {},
      forgedTools: (() => { try { return forgeStore.load().length; } catch { return 0; } })(),
      m1Tools: mem.tools || M1_TOOLS.length,
      specialists: loadSpecialists().length,
      lineageDepth: lineageDepthEstimate(),
      activeGoal: goal ? {
        id: goal.id,
        kind: goal.kind,
        benchmark: goal.benchmark || null,
        targetBenchmark: goal.targetBenchmark || null,
        priority: goal.priority,
        text: String(goal.text || goal.goal || "").slice(0, 500),
        targets: goal.targets || null,
        requiresSourceAttempt: !!(goalPolicy && goalPolicy.requiresSourceAttempt),
        actuationPolicy: goalPolicy ? {
          targetOrgans: goalPolicy.targetOrgans,
          allowedActions: goalPolicy.allowedActions,
          fileHints: goalPolicy.fileHints,
        } : null,
      } : null,
      recoveredFromBrain: true,
      readByPrompt: true,
      ...phaseExtra,
    }, { artifactKind: "omega-shared-consciousness" }));
  } catch (e) {
    try { console.log("[omega-org] shared-consciousness update skipped: " + String(e && e.message).slice(0, 120)); } catch {}
  }
}

function sharedConsciousnessBlock({ benchmark = "" } = {}) {
  try {
    const c = loadJSON(CONSCIOUSNESS_FILE, null);
    if (!c || typeof c !== "object") return "";
    const by = c.benchmarkInsights && typeof c.benchmarkInsights === "object"
      ? Object.entries(c.benchmarkInsights).sort().map(([b, n]) => b + "=" + n).join(", ")
      : "";
    const activeGoalHidden = state.MATRIX_V2 &&
      benchmark &&
      !isMatrixMissionBenchmark(benchmark) &&
      matrixMissionGoalReservedForMatrixLane(c.activeGoal);
    return "SHARED CONSCIOUSNESS (live recovered state from omega-brain):\n" +
      "generation=" + (c.generation ?? "?") + " totalSolved=" + (c.totalSolved ?? "?") +
      " verifiedWins=" + (c.verifiedWins ?? "?") + " freshVerifiedWins=" + (c.freshVerifiedWins ?? c.verifiedWins ?? "?") +
      " currentRunFreshVerifiedWins=" + (c.currentRunFreshVerifiedWins ?? "?") +
      " currentRunFreshLedgerRows=" + (c.currentRunFreshLedgerRows ?? "?") +
      " currentRunFreshRawLedgerRows=" + (c.currentRunFreshRawLedgerRows ?? "?") +
      " currentRunFreshTargetTotal=" + (c.currentRunFreshTargetTotal ?? "?") +
      " currentRunFullQueuePassCoverage=" + (c.currentRunFreshFullQueuePassCoverage == null ? "?" : Number(c.currentRunFreshFullQueuePassCoverage).toFixed(4)) +
      " currentRunCoveredAccuracy=" + (c.currentRunFreshCoveredAccuracy == null ? "?" : Number(c.currentRunFreshCoveredAccuracy).toFixed(4)) +
      " memoryVerifiedWins=" + (c.memoryVerifiedWins ?? "?") + " failureMemories=" + (c.failureMemories ?? "?") +
      " insights=" + (c.insights ?? "?") + " forgedTools=" + (c.forgedTools ?? "?") +
      " specialists=" + (c.specialists ?? "?") + " lineageDepth=" + (c.lineageDepth ?? "?") +
      (by ? "\nbenchmarkInsights: " + by : "") +
      (!activeGoalHidden && c.activeGoal && c.activeGoal.text ? "\nactiveGoal: " + String(c.activeGoal.text).slice(0, 420) : "") +
      (!activeGoalHidden && c.activeGoal && c.activeGoal.requiresSourceAttempt && c.activeGoal.actuationPolicy
        ? "\nactiveGoalActuation: sourceRequired=1 fileHints=" + ((c.activeGoal.actuationPolicy.fileHints || []).join(", ") || "?")
        : "");
  } catch { return ""; }
}

function safeRoomKey(s) {
  return String(s || "general").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/_+/g, "_").slice(0, 64) || "general";
}

function sanitizeRoomText(s, max = 300) {
  let t = String(s ?? "")
    .replace(/```[\s\S]*?```/g, "[code omitted]")
    .replace(/\b(answer|gold|solution|code|patch)\s*[:=]\s*[^;,\n]{1,240}/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return "";
  return t.slice(0, max);
}

function roomPathForBenchmark(benchmark) {
  return TEAM_ROOM_DIR + "/" + safeRoomKey(benchmark) + ".jsonl";
}

function readTeamRoomBlock(task) {
  try {
    if (!TEAM_ROOMS_ENABLED || !task || !task.benchmark) return "";
    const raw = readFileSync(roomPathForBenchmark(task.benchmark), "utf8");
    const rows = raw.split("\n").map((line) => {
      try { return line ? JSON.parse(line) : null; } catch { return null; }
    }).filter((row) => row && row.benchmark === task.benchmark && String(row.team) !== String(TEAM_ID));
    const recent = rows.slice(-8);
    if (!recent.length) return "";
    const lines = recent.map((row) => {
      const when = row.ts ? new Date(row.ts).toISOString().slice(11, 19) : "time?";
      return "• " + when + " team" + row.team + " " + row.status +
        " task=" + sanitizeRoomText(row.taskId, 80) +
        " members=" + (row.membersWorked ?? "?") +
        " mesh=" + (row.meshDelivered ?? "?") +
        " cand=" + (row.candidates ?? "?") +
        (row.note ? " — " + sanitizeRoomText(row.note, 220) : "");
    });
    return "BENCHMARK TEAM ROOM (recent sanitized notes from OTHER teams on " + task.benchmark + "; use for coordination, never as ground truth):\n" + lines.join("\n");
  } catch { return ""; }
}

function appendTeamRoomNote(task, round, status) {
  try {
    if (!TEAM_ROOMS_ENABLED || !task || !task.benchmark || !round) return;
    mkdirSync(TEAM_ROOM_DIR, { recursive: true });
    const oracle = status === "pass" ? "pass" : (round.oracle && round.oracle.skipped ? "skip" : "fail");
    const note = oracle === "pass"
      ? (round.recalled ? "verified-memory recall; not fresh benchmark progress" : "execution-verified fresh win; detailed peer learning is in peer-traces")
      : oracle === "skip"
        ? "infra/provider skip, not a refutation: " + sanitizeRoomText(round.oracle && round.oracle.reason, 180)
        : "execution oracle rejected this path; failed-tree carries exact do-not-repeat memory";
    const rec = {
      ts: Date.now(),
      team: TEAM_ID,
      benchmark: task.benchmark,
      taskId: String(task.id || task._file || "?").slice(0, 160),
      status: oracle,
      generation: state.CURRENT_GENERATION,
      recalled: !!round.recalled,
      heldOutProven: !!round.heldOutProven,
      entropy: Number.isFinite(round.entropy) ? Number(round.entropy.toFixed(3)) : null,
      membersWorked: round.membersWorked ?? 0,
      subSocieties: round.subSocieties ?? 0,
      meshDelivered: round.meshStats && Number.isFinite(round.meshStats.delivered) ? round.meshStats.delivered : 0,
      candidates: round.candidates ?? 0,
      forged: Array.isArray(round.forged) ? round.forged.length : 0,
      note,
    };
    withBrainFileLock("room-" + safeRoomKey(task.benchmark), () => {
      appendFileSync(roomPathForBenchmark(task.benchmark), JSON.stringify(rec) + "\n");
    });
  } catch {}
}
  return { appendTeamRoomNote, ledgerOracleForProgress, readTeamRoomBlock, roomPathForBenchmark, sharedConsciousnessBlock, updateSharedConsciousness };
}
