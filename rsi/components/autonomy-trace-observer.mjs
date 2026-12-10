// autonomy-trace-observer - pure sensor for Matrix self-improvement issues.
//
// This component does not solve tasks and does not patch code. It reduces the
// system's own traces/audit rows/log-derived events into small, Matrix-readable
// issue candidates. The runner decides where to persist them.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const AUTONOMY_TRACE_OBSERVER_PROTOCOL = "omega-autonomy-trace-observer/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function taskKeyOf(task) {
  const b = cleanText(task && task.benchmark, 80).toLowerCase();
  const id = cleanText(task && (task.id || task.taskId || task._file), 160).replace(/\.json$/i, "");
  return b || id ? (b || "task") + ":" + (id || "unknown") : "";
}

function issueId(seed) {
  return "autoissue-" + createHash("sha256").update(JSON.stringify(seed)).digest("hex").slice(0, 16);
}

function addIssue(out, seed) {
  const issue = {
    protocol: AUTONOMY_TRACE_OBSERVER_PROTOCOL,
    // Prefer a STABLE dedupKey when the caller supplies one, so recurring issues
    // whose text carries volatile counts (e.g. a plateau's fail count 41→39→…) map
    // to ONE goal per benchmark instead of spawning a new goal every cycle.
    id: issueId(seed.dedupKey != null ? { dedup: cleanText(seed.dedupKey, 200) } : { area: seed.area, taskKey: seed.taskKey, issue: seed.issue }),
    severity: cleanText(seed.severity || "normal", 60),
    area: cleanText(seed.area || "autonomy-loop", 80),
    issue: cleanText(seed.issue, 3000),
    action: cleanText(seed.action, 3000),
    evidence: seed.evidence || {},
  };
  // Carry through actuation intent when the detector sets it (e.g. a capability plateau MUST end in a
  // propose_source_patch attempt). matrixFeedbackActuationPolicy reads rec.classification / rec.actuationPolicy.
  if (seed.classification && typeof seed.classification === "object") issue.classification = seed.classification;
  if (seed.actuationPolicy && typeof seed.actuationPolicy === "object") issue.actuationPolicy = seed.actuationPolicy;
  if (!issue.issue) return;
  if (out.some((r) => r.id === issue.id)) return;
  out.push(issue);
}

function rowTaskKey(row) {
  const b = cleanText(row && row.benchmark, 80).toLowerCase();
  const id = cleanText(row && (row.task || row.taskId || row.id), 160).replace(/\.json$/i, "");
  return b || id ? (b || "task") + ":" + (id || "unknown") : "";
}

function relevantRows(rows, taskKey) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (!taskKey) return list;
  return list.filter((row) => {
    const rk = rowTaskKey(row);
    return !rk || rk === taskKey;
  });
}

function eventKind(row) {
  return cleanText(row && (row.kind || row.name || row.type), 120);
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toolName(row) {
  return cleanText(
    (row && row.name) ||
    (row && row.data && row.data.name) ||
    (row && row.data && row.data.toolCall && row.data.toolCall.name) ||
    (row && row.tool),
    120
  );
}

function isEmptyAssistantTextResponse(row) {
  if (!row || row.error) return false;
  if (!Object.prototype.hasOwnProperty.call(row, "response")) return false;
  if (cleanText(row.response, 20)) return false;
  const kind = cleanText(row.kind, 80).toLowerCase();
  const respChars = Number(row.respChars);
  // The provider log records stream/tool-call-only assistant turns with empty
  // text. Those are valid actions, not empty model failures; trace rows carry
  // the actual tool call.
  if (kind === "stream" && (!Number.isFinite(respChars) || respChars === 0)) return false;
  return true;
}

function providerErrorRow(row) {
  return !!(row && row.error);
}

// CAPABILITY-PLATEAU detector: turn "a benchmark keeps really-failing and its
// fresh-solve rate is flat" into a STRONG self-feedback goal so the Matrix aims a
// source improvement at that benchmark's tooling ITSELF, instead of waiting for
// the operator to notice. Distinguishes real fails (tests ran, not resolved) from
// infra skips (never blames the code for a broken Docker/quota). Emits at most one
// issue per benchmark. Pure — reads honest ledger rows the runner supplies.
export function detectCapabilityPlateaus(ledgerRows = [], opts = {}) {
  const out = [];
  const minRealFails = Math.max(4, Number(opts.minRealFails || 8));      // enough real fails to be a pattern, not noise
  const maxFreshSolves = Math.max(0, Number(opts.maxFreshSolves ?? 2));  // "flat/low" ceiling of distinct fresh solves
  const window = Math.max(20, Number(opts.plateauWindow || 60));         // recent rows per benchmark
  // Only flag ACTIVE benchmarks. A PAUSED benchmark (not in the fleet's scale.json) is permanently "flat" on its
  // stale ledger rows — flagging it spawns useless source-goals + endless plateau noise for a benchmark nobody
  // runs. When activeBenchmarks is provided (a Set/array), plateaus for anything outside it are skipped.
  const activeSet = opts.activeBenchmarks == null ? null
    : (opts.activeBenchmarks instanceof Set ? opts.activeBenchmarks : new Set(opts.activeBenchmarks));
  const byBench = {};
  for (const r of Array.isArray(ledgerRows) ? ledgerRows : []) {
    if (!r || !r.benchmark) continue;
    if (activeSet && !activeSet.has(r.benchmark)) continue;
    (byBench[r.benchmark] = byBench[r.benchmark] || []).push(r);
  }
  for (const [bench, allRows] of Object.entries(byBench)) {
    const rows = allRows.slice(-window);
    const realFails = rows.filter((r) => r.oracle === "fail").length;                 // patch ran, not resolved
    const infraSkips = rows.filter((r) => r.oracle === "skip").length;                // NOT the code's fault
    const freshSolved = new Set(rows.filter((r) => r.solved === true && r.fresh === true && r.memorySeeded !== true).map((r) => r.task)).size;
    // Plateau = many REAL fails, few/no fresh solves. Infra skips never trigger it.
    if (realFails >= minRealFails && freshSolved <= maxFreshSolves) {
      addIssue(out, {
        taskKey: bench + ":capability",
        dedupKey: "capability-plateau:" + bench,   // ONE goal per benchmark (fail count is volatile — don't spawn a new goal each cycle)
        severity: "high",
        area: "capability-plateau-" + bench,
        issue: "Capability plateau on " + bench + ": " + realFails + " real oracle fails (tests ran, not resolved) with only " + freshSolved + " fresh solve(s) in the last " + rows.length + " attempts. The society is producing gradeable work that does not resolve tasks — a TOOLING/approach gap, not infra (" + infraSkips + " infra skips excluded).",
        action: "Route through the society improvement organ. Inspect the " + bench + " agent's tool surface and workflow (repo navigation, its-own-test iteration/self-debug loop, edit ergonomics, decomposition) and propose a REUSABLE source patch to " + bench + "-relevant components that raises fresh pass@1 — do NOT hand-solve benchmark tasks, weaken the oracle, or expose held-out tests.",
        // FORCE actuation: a capability plateau MUST end in a propose_source_patch attempt (or an ask_matrix
        // with the blocker) — it cannot be closed by narration. Without this the goal reads as advisory and
        // the matrix grooms itself instead of authoring the benchmark-tooling patch (the starvation the
        // mission-first priority + this flag together fix).
        classification: { needsSourcePatch: true },
        actuationPolicy: { requiresSourceAttempt: true, targetOrgans: ["rsi/adapters", "rsi/components"], allowedActions: ["source-patch"] },
        evidence: { detector: "capability-plateau", benchmark: bench, realFails, infraSkips, freshSolved, window: rows.length },
      });
    }
  }
  return out;
}

// ── OPERATIONAL-PATHOLOGY detectors (added 2026-07-03) ────────────────────────
// Motivation: on 2026-07-02/03 a human fixed four fleet-killing bugs (tb2 OOM-discard,
// restart thrash, rotation state loss, turn-wall pre-propose starvation) whose signals all
// sat UNREAD in logs the observer already ingests. These detectors read those signals.

// 1) INFRA-SKIP STORM: the same infra-skip reason repeating on one benchmark is a grading-
//    infrastructure defect (adapter/container/env), invisible to the plateau detector which
//    rightly excludes skips. Live case: 6x "work container OOMKilled during oracle grading"
//    on tb2 while the oracle was discarding real reward=1 passes.
export function detectInfraSkipStorms(ledgerRows = [], opts = {}) {
  const out = [];
  const minRepeats = Math.max(2, Number(opts.minSkipStormRepeats || 3));
  const window = Math.max(20, Number(opts.skipStormWindow || 120));
  const rows = (Array.isArray(ledgerRows) ? ledgerRows : []).slice(-window).filter((r) => r && r.oracle === "skip");
  const groups = {};
  for (const r of rows) {
    let reason = String(r.reason || "");
    if (r.task) {
      reason = reason.replaceAll(r.task, "<task_id>");
    }
    reason = reason.replace(/[a-f0-9]{40}/gi, "<hash>");
    reason = reason.replace(/[a-f0-9]{8}/gi, "<hash>");
    const key = cleanText(r.benchmark, 40) + "|" + cleanText(reason, 400).toLowerCase();
    (groups[key] = groups[key] || []).push(r);
  }
  for (const [key, g] of Object.entries(groups)) {
    if (g.length < minRepeats) continue;
    const bench = cleanText(g[0].benchmark, 40);
    const tasks = [...new Set(g.map((r) => cleanText(r.task, 120)))];
    addIssue(out, {
      taskKey: bench + ":infra",
      dedupKey: "infra-skip-storm:" + key,
      severity: "critical",
      area: "grading-infrastructure-" + bench,
      issue: "Infra-skip storm on " + bench + ": the SAME skip reason repeated " + g.length + "x across " + tasks.length + " task(s): \"" + cleanText(g[0].reason, 200) + "\". Repeated identical infra skips are a grading-infrastructure defect (adapter/container/env), not model failure — and if one task dominates, the rotation may be livelocked on it.",
      action: "Diagnose the benchmark adapter's oracle/grading path for this exact reason (container limits, sticky health flags, discarded results, env). Propose a source patch to the infra component at fault; never weaken the oracle itself.",
      evidence: { detector: "infra-skip-storm", benchmark: bench, repeats: g.length, distinctTasks: tasks.length, tasks: tasks.slice(0, 6), reason: cleanText(g[0].reason, 240) },
    });
  }
  return out;
}

// 2) RESTART STORM: frequent fleet restarts terminate societies mid-task; in-flight work is
//    discarded before any oracle verdict. Live case: 10 hot-restarts in 77 min → 9 attempts
//    on one task, 0 verdicts.
export function detectRestartStorms(matrixEvents = [], opts = {}) {
  const out = [];
  const minRestarts = Math.max(2, Number(opts.minRestartStorm || 4));
  const windowMs = Math.max(10 * 60 * 1000, Number(opts.restartStormWindowMs || 2 * 60 * 60 * 1000));
  const restarts = (Array.isArray(matrixEvents) ? matrixEvents : [])
    .filter((e) => e && (eventKind(e) === "fleet-hot-restart" || eventKind(e) === "restart"))
    .map((e) => ({ ts: Date.parse(e.ts || "") || 0, benchmark: cleanText(e.benchmark, 40) }))
    .filter((e) => e.ts > 0)
    .sort((a, b) => a.ts - b.ts);
  for (let i = 0; i + minRestarts - 1 < restarts.length; i++) {
    const span = restarts[i + minRestarts - 1].ts - restarts[i].ts;
    if (span <= windowMs) {
      const inWindow = restarts.filter((r) => r.ts >= restarts[i].ts && r.ts <= restarts[i].ts + windowMs);
      addIssue(out, {
        taskKey: "fleet:restarts",
        dedupKey: "restart-storm",
        severity: "critical",
        area: "fleet-stability",
        issue: "Restart storm: " + inWindow.length + " fleet restart(s) within " + Math.round(windowMs / 60000) + " min. Every restart terminates societies mid-task and discards in-flight candidates before the oracle runs — sustained restarts make task completion impossible regardless of model quality.",
        action: "Identify the restart initiator (operator CLI, autopilot, keepalive) from matrix-events; add/raise a restart cooldown, drain-before-kill, or fix the underlying crash. Do not tune task policy while the storm persists.",
        evidence: { detector: "restart-storm", count: inWindow.length, windowMinutes: Math.round(windowMs / 60000), benchmarks: [...new Set(inWindow.map((r) => r.benchmark))].slice(0, 6) },
      });
      break;
    }
  }
  return out;
}

// 3) ROTATION RECYCLING: a task repeatedly ACTIVATED (committee staffed) but never reaching a
//    rotation verdict = work being started and thrown away (kills, wall exits, state loss).
export function detectRotationRecycling(auditRows = [], opts = {}) {
  const out = [];
  const minActivations = Math.max(2, Number(opts.minRecycleActivations || 3));
  const rows = Array.isArray(auditRows) ? auditRows : [];
  const staffedByTask = {};
  const verdictTasks = new Set();
  for (const r of rows) {
    const kind = eventKind(r);
    const key = rowTaskKey(r);
    if (!key) continue;
    if (kind === "cell-committee-staffed") (staffedByTask[key] = staffedByTask[key] || []).push(r);
    if (kind === "task-rotation") verdictTasks.add(key);
  }
  for (const [key, g] of Object.entries(staffedByTask)) {
    if (g.length < minActivations || verdictTasks.has(key)) continue;
    addIssue(out, {
      taskKey: key,
      dedupKey: "rotation-recycle:" + key,
      severity: "high",
      area: "scheduler-throughput",
      issue: "Rotation recycling on " + key + ": the task cell was staffed/activated " + g.length + "x without EVER reaching a rotation verdict — members' work is being started and discarded (process kills, wall exits, or rotation-state loss across restarts).",
      action: "Check whether attempts die to restarts/walls before the oracle, and whether rotation attempt state survives process restarts. Fix the scheduler/state path; do not re-tune the society.",
      evidence: { detector: "rotation-recycle", task: key, activations: g.length, threshold: minActivations },
    });
  }
  return out;
}

// 4) WALL-EXIT STARVATION: member wall/turn-cap exits where the run produced ZERO candidates —
//    productive work cut off before propose_solution. Distinguishes turn-caps from time-walls
//    when the reason says so. Live case: 8 swe roles cut at exactly turn 63, none proposed.
export function detectWallExitStarvation(auditRows = [], opts = {}) {
  const out = [];
  const minExits = Math.max(2, Number(opts.minWallExitStarvation || 3));
  const rows = (Array.isArray(auditRows) ? auditRows : []).filter((r) => eventKind(r) === "member-wall-exit");
  if (!rows.length) return out;
  const noArtifact = rows.filter((r) => {
    const cand = Number(r.candidates ?? (r.evidence && r.evidence.candidates));
    return Number.isFinite(cand) ? cand === 0 : true;
  });
  if (noArtifact.length < minExits) return out;
  const turnFlavored = noArtifact.filter((r) => /turn/i.test(cleanText(r.reason || r.message, 200))).length;
  addIssue(out, {
    taskKey: "fleet:walls",
    dedupKey: "wall-exit-starvation",
    severity: "high",
    area: "runtime-budget-policy",
    issue: "Wall-exit starvation: " + noArtifact.length + " member wall exit(s) with ZERO candidates produced (" + turnFlavored + " turn-cap-flavored). Members are doing real work and being cut off before proposing — the budget policy (turn yield caps / member walls) is discarding productive runs, not bounding waste.",
    action: "Compare wall/turn-cap settings against how long a productive member run actually needs on this benchmark (one docker build/test cycle can exceed a short wall). Raise the specific cap that fires pre-propose; keep walls that only bound idle runs.",
    evidence: { detector: "wall-exit-starvation", exits: noArtifact.length, turnFlavored, threshold: minExits, sampleReason: cleanText(noArtifact[0].reason || noArtifact[0].message, 200) },
  });
  return out;
}

// 5) CANDIDATE-READINESS GAP: the pre-oracle artifact gate can now distinguish
// verified producer artifacts from timeout/finalizer/repair-derived artifacts.
// Turn those warnings into society-owned improvement work so weak pass@1 inputs
// are repaired by the RSI loop, not just noticed by a human babysitter.
export function detectCandidateOracleReadinessGaps(auditRows = [], opts = {}) {
  const out = [];
  const minWarnings = Math.max(1, Number(opts.minCandidateReadinessWarnings || 1));
  const rows = (Array.isArray(auditRows) ? auditRows : [])
    .filter((r) => r && eventKind(r) === "candidate-oracle-readiness")
    .filter((r) => !r.protocol || r.protocol === "omega-candidate-oracle-readiness/v0")
    .filter((r) => {
      const action = cleanText(r.action, 60).toLowerCase();
      const status = cleanText(r.status, 120).toLowerCase();
      if (action && action !== "grade") return true;
      return /malformed|repair-from-timeout|timeout-unverified|unverified-heavy/.test(status);
    });
  const groups = {};
  for (const row of rows) {
    const bench = cleanText(row.benchmark || "unknown", 40).toLowerCase() || "unknown";
    const status = cleanText(row.status || "unknown", 120).toLowerCase() || "unknown";
    const key = bench + "|" + status;
    (groups[key] = groups[key] || []).push(row);
  }
  for (const group of Object.values(groups)) {
    if (group.length < minWarnings) continue;
    const latest = group[group.length - 1] || {};
    const bench = cleanText(latest.benchmark || "unknown", 40).toLowerCase() || "unknown";
    const task = cleanText(latest.task || latest.taskId || latest.id || "unknown", 160).replace(/\.json$/i, "") || "unknown";
    const status = cleanText(latest.status || "unknown", 120);
    const action = cleanText(latest.action || "unknown", 60);
    const selected = latest.selected && typeof latest.selected === "object" ? latest.selected : {};
    const all = latest.all && typeof latest.all === "object" ? latest.all : {};
    const selectedVerified = finiteNumber(selected.verified ?? latest.selectedVerified, 0);
    const selectedRepairDerived = finiteNumber(selected.repairDerived ?? latest.selectedRepairDerived, 0);
    const allVerified = finiteNumber(all.verified ?? latest.allVerified, 0);
    const allTimeoutDerived = finiteNumber(all.timeoutDerived ?? latest.allTimeoutDerived, 0);
    const targetOrgans = [
      "candidate-oracle-readiness",
      "candidate-submission-quality",
      "task-cell-evidence-quality",
      "delegate-discipline",
      "task-cell-scheduler",
    ];
    if (bench === "tb2") targetOrgans.push("tb2-adapter");
    if (bench === "swe") targetOrgans.push("swe-adapter");
    addIssue(out, {
      taskKey: bench + ":" + task,
      dedupKey: "candidate-readiness-gap:" + bench + ":" + status,
      severity: status === "malformed" ? "critical" : "high",
      area: "candidate-readiness-" + bench,
      issue: "Pre-oracle candidate readiness gap on " + bench + ":" + task + ": selected pass@1 candidate reached the oracle with status=" + status + ", action=" + action + ", selectedVerified=" + selectedVerified + ", allVerified=" + allVerified + ", allTimeoutDerived=" + allTimeoutDerived + ", selectedRepairDerived=" + selectedRepairDerived + ". The society produced a gradeable candidate, but the committed artifact lacks producer-side execution proof; repeated grading of timeout/finalizer/repair-derived artifacts can keep pass@1 flat even while the plumbing appears active.",
      action: "Route through the society improvement organ and create reusable source/tooling work for the producer-side artifact path: improve role completion discipline, task-cell evidence quality, candidate submission/readiness contracts, or benchmark-adapter-local smoke verification. Do not expose oracle-only tests, do not hand-solve this task, and do not weaken acceptance/oracle gates.",
      classification: { needsSourcePatch: true },
      actuationPolicy: {
        requiresSourceAttempt: true,
        targetOrgans,
        allowedActions: ["repair-existing-organ", "runtime-policy-update", "source-patch-if-runtime-gap"],
      },
      evidence: {
        detector: "candidate-oracle-readiness-gap",
        benchmark: bench,
        task,
        status,
        action,
        reason: cleanText(latest.reason, 300),
        feedback: cleanText(latest.feedback, 300),
        warnings: group.length,
        selectedVerified,
        selectedRepairDerived,
        allVerified,
        allTimeoutDerived,
        source: cleanText(latest.source, 120),
      },
    });
  }
  return out;
}

function oracleFailureRepairSignature(row = {}) {
  const reason = cleanText(row.reason, 800).toLowerCase();
  if (/failed to apply|patch failed to apply|candidate patch failed/.test(reason)) return "patch-apply-failed";
  const test = reason.match(/failed\s+[^\s;]*::([a-z0-9_:-]+)/i) || reason.match(/::([a-z0-9_:-]+)/i) || reason.match(/failed\s+([^\s:;]+)/i);
  if (test && test[1]) return cleanText(test[1], 120).toLowerCase().replace(/\d+/g, "#");
  if (/candidate-readiness blocked oracle/.test(reason)) return "candidate-readiness-blocked";
  if (/acceptance-gate/.test(reason)) return "acceptance-gate";
  if (/reward=0/.test(reason)) return "reward-zero";
  if (/not all fail_to_pass|not resolved/.test(reason)) return "swe-not-resolved";
  return reason.replace(/\d+/g, "#").slice(0, 120) || "oracle-fail";
}

// 6) POST-ORACLE REPAIR GAP: a real verifier ran, rejected a gradeable candidate,
// and the loop recorded the failure but did not yet evidence a repair round or
// source-feedback goal from that verifier output. This is the narrow gap between
// "the society reaches reality" and "the society learns from reality."
export function detectPostOracleRepairGaps(ledgerRows = [], auditRows = [], opts = {}) {
  const out = [];
  const maxIssues = Math.max(1, Number(opts.maxPostOracleRepairIssues || 4));
  const minCandidates = Math.max(1, Number(opts.minPostOracleRepairCandidates || 1));
  const rows = (Array.isArray(ledgerRows) ? ledgerRows : [])
    .filter((r) => r && r.oracle === "fail" && r.solved !== true)
    .filter((r) => Number(r.candidates || 0) >= minCandidates)
    .filter((r) => r.officialAligned !== false)
    .filter((r) => {
      const bench = cleanText(r.benchmark, 40).toLowerCase();
      return bench === "tb2" || bench === "swe";
    });
  if (!rows.length) return out;

  const repairedKeys = new Set();
  for (const row of Array.isArray(auditRows) ? auditRows : []) {
    const kind = eventKind(row);
    if (!/post-oracle-repair|oracle-failure-repair|matrix-feedback-auto|society-improvement-feedback/.test(kind)) continue;
    const key = rowTaskKey(row);
    if (key) repairedKeys.add(key);
  }

  const groups = new Map();
  for (const row of rows) {
    const bench = cleanText(row.benchmark, 40).toLowerCase();
    const task = cleanText(row.task || row.taskId || row.id || "unknown", 180).replace(/\.json$/i, "");
    const taskKey = bench + ":" + task;
    const signature = oracleFailureRepairSignature(row);
    // One repair feedback goal per benchmark task. A single verifier run can
    // mention multiple failing tests across retries; splitting those into
    // separate Matrix goals creates duplicate repair work instead of one
    // same-task feedback loop.
    const key = taskKey;
    const prev = groups.get(key);
    if (!prev || String(row.ts || "") > String(prev.ts || "")) groups.set(key, { ...row, bench, task, taskKey, signature });
  }

  const latestGroups = [...groups.values()]
    .sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")))
    .slice(0, maxIssues);
  for (const row of latestGroups) {
    const alreadySignaled = repairedKeys.has(row.taskKey);
    const targetOrgans = [
      "autonomy-trace-observer",
      "society-improvement-organ",
      "matrix-feedback-loop",
      "candidate-artifact-repair",
      "producer-proof-obligation",
      "producer-smoke-proof",
      "task-cell-evidence-quality",
      "delegate-discipline",
      "task-cell-scheduler",
      "task-profile",
      "acceptance-gate",
    ];
    if (row.bench === "tb2") targetOrgans.push("tb2-adapter");
    if (row.bench === "swe") targetOrgans.push("swe-adapter");
    addIssue(out, {
      taskKey: row.taskKey,
      dedupKey: "post-oracle-repair:" + row.taskKey,
      severity: "high",
      area: "post-oracle-repair-" + row.bench,
      issue: "Post-oracle repair gap on " + row.taskKey + ": a real execution oracle rejected a gradeable pass@1 candidate (candidates=" + Number(row.candidates || 0) + ", membersWorked=" + Number(row.membersWorked || 0) + ", meshDelivered=" + Number(row.meshDelivered || 0) + ") but the autonomous loop has not yet proven a follow-up repair/source-feedback round from that verifier output. Latest failure class=" + row.signature + ".",
      action: "Route through the society improvement organ. Convert the verifier output into reusable post-oracle repair work: feed the failure reason back into a same-task repair attempt or create a Matrix-gated source patch for the missing repair loop. Do not hand-solve the benchmark instance, expose hidden tests, replay memory as an answer, or weaken the oracle.",
      classification: { needsSourcePatch: true },
      actuationPolicy: {
        requiresSourceAttempt: true,
        targetOrgans,
        allowedActions: ["create-feedback-goal", "repair-existing-organ", "runtime-policy-update", "source-patch-if-runtime-gap"],
      },
      evidence: {
        detector: "post-oracle-repair-gap",
        benchmark: row.bench,
        task: row.task,
        signature: row.signature,
        ts: cleanText(row.ts, 80),
        candidates: Number(row.candidates || 0),
        membersWorked: Number(row.membersWorked || 0),
        meshDelivered: Number(row.meshDelivered || 0),
        verifierImmediate: row.verifierImmediate === true,
        alreadySignaled,
        reason: cleanText(row.reason, 500),
      },
    });
  }
  return out;
}

// 7) MATRIX SOURCE-ACTUATION STALL: a feedback/society-mutation goal explicitly
// requires propose_source_patch, but the maintenance lane reached its finalizer
// or idle observer without even creating a source-lineage row. This is different
// from rejected proposals: it means the actuation bridge itself is not forcing a
// first attempt.
export function detectMatrixSourceActuationStalls(rows = [], opts = {}) {
  const out = [];
  const minEvents = Math.max(1, Number(opts.minMatrixSourceActuationStalls || 1));
  const groups = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    const kind = eventKind(row);
    if (kind !== "matrix-source-required-finalizer-no-actuation" && kind !== "matrix-source-actuation-idle") continue;
    const goalId = cleanText(row.goalId || row.task || row.id, 180);
    if (!goalId) continue;
    const finalizer = row.finalizer && typeof row.finalizer === "object" ? row.finalizer : {};
    const sourceRows = finiteNumber(row.sourceProposalRows ?? row.sourceRows, 0) ||
      (row.sourceAttemptAfterFinalizer === true || finalizer.sourceAttemptAfterFinalizer === true ? 1 : 0);
    const sourceReady = row.sourceActuationReadyAfterFinalizer === true ||
      row.sourceActuationReady === true ||
      finalizer.sourceActuationReadyAfterFinalizer === true;
    if (sourceRows > 0 || sourceReady) continue;
    (groups[goalId] = groups[goalId] || []).push(row);
  }
  for (const [goalId, group] of Object.entries(groups)) {
    if (group.length < minEvents) continue;
    const latest = group[group.length - 1] || {};
    addIssue(out, {
      taskKey: "matrix:" + goalId,
      dedupKey: "matrix-source-actuation-stall:" + goalId,
      severity: "critical",
      area: "matrix-source-actuation",
      issue: "Source-required Matrix goal " + goalId + " reached the maintenance/finalizer path without creating any source-lineage proposal. The goal cannot be closed by policy, but it also has no child patch attempt to evaluate, so autonomous RSI is stalled at the actuation bridge.",
      action: "Repair the Matrix source-actuation bridge in reusable components: inspect matrix-mission-policy, matrix-feedback-loop, source edit context, source diff/preflight, and omega-org's matrix finalizer path. The fix must make source-required feedback either call propose_source_patch or ask_matrix with a concrete external blocker; do not hand-solve benchmarks or weaken promotion gates.",
      classification: { needsSourcePatch: true },
      actuationPolicy: {
        requiresSourceAttempt: true,
        targetOrgans: [
          "matrix-mission-policy",
          "matrix-feedback-loop",
          "society-improvement-organ",
          "autonomy-trace-observer",
          "source-diff-builder",
          "source-patch-preflight",
          "source-edit-contract-context",
          "source-rejection-repair-planner",
          "omega-org",
        ],
        allowedActions: ["repair-existing-organ", "source-patch-if-loop-gap", "source-patch-if-runtime-gap"],
      },
      evidence: {
        detector: "matrix-source-actuation-stall",
        goalId,
        events: group.length,
        latestKind: eventKind(latest),
        reason: cleanText(latest.reason || (latest.finalizer && latest.finalizer.sourceActuationReason), 400),
      },
    });
  }
  return out;
}

// 8) AUTONOMY-THROUGHPUT STALL: the society is visibly doing work (tools, patches,
// proof attempts, finalizers) but the run does not produce a ledgerable benchmark
// outcome. This is the scalable replacement for manual babysitting: repeated
// proof-budget/submit-required loops, dummy/no-op candidate churn, or "NO_TESTS_FOUND"
// smoke paths become Matrix source-improvement work instead of operator patches.
export function detectAutonomyThroughputStalls(auditRows = [], ledgerRows = [], opts = {}) {
  const out = [];
  const minToolProgress = Math.max(8, Number(opts.minAutonomyStallToolProgress || 24));
  const minTerminalBlocks = Math.max(1, Number(opts.minAutonomyStallTerminalBlocks || 2));
  const minRejected = Math.max(2, Number(opts.minAutonomyStallRejected || 8));
  const minFinalizers = Math.max(1, Number(opts.minAutonomyStallFinalizers || 2));
  const rows = Array.isArray(auditRows) ? auditRows.filter(Boolean) : [];
  const ledgers = Array.isArray(ledgerRows) ? ledgerRows.filter(Boolean) : [];
  const latestLedgerMs = new Map();
  for (const row of ledgers) {
    const key = rowTaskKey(row);
    if (!key) continue;
    const ts = Date.parse(String(row.ts || row.timestamp || ""));
    if (!Number.isFinite(ts)) continue;
    latestLedgerMs.set(key, Math.max(latestLedgerMs.get(key) || 0, ts));
  }

  const groups = new Map();
  const relevantKind = (kind) => (
    kind === "swe-tool-backed-artifact-progress" ||
    kind === "swe-tool-backed-artifact-terminal-block" ||
    kind === "swe-tool-backed-artifact-finalizer" ||
    kind === "candidate-admission-rejected" ||
    kind === "producer-proof-obligation" ||
    kind === "candidate-oracle-readiness"
  );
  for (const row of rows) {
    const kind = eventKind(row);
    if (!relevantKind(kind)) continue;
    const key = rowTaskKey(row);
    if (!key) continue;
    const bench = cleanText(row.benchmark || key.split(":")[0], 40).toLowerCase();
    if (bench !== "swe" && bench !== "tb2") continue;
    const group = groups.get(key) || {
      key,
      bench,
      task: cleanText(key.slice(key.indexOf(":") + 1), 180),
      firstMs: Infinity,
      latestMs: 0,
      toolProgress: 0,
      terminalBlocks: 0,
      proofBudgetBlocks: 0,
      rejected: 0,
      dummyRejected: 0,
      finalizers: 0,
      producerProofFailures: 0,
      noTestsFound: 0,
      reasons: [],
    };
    const ts = Date.parse(String(row.ts || row.timestamp || ""));
    if (Number.isFinite(ts)) {
      group.firstMs = Math.min(group.firstMs, ts);
      group.latestMs = Math.max(group.latestMs, ts);
    }
    const text = cleanText(JSON.stringify(row), 1800).toLowerCase();
    if (kind === "swe-tool-backed-artifact-progress") {
      group.toolProgress += 1;
      if (/proof-budget-before-submit|post-proof-submit-required/.test(text)) {
        group.terminalBlocks += 1;
        if (/proof-budget-before-submit/.test(text)) group.proofBudgetBlocks += 1;
      }
    } else if (kind === "swe-tool-backed-artifact-terminal-block") {
      group.terminalBlocks += 1;
      if (/proof-budget-before-submit/.test(text)) group.proofBudgetBlocks += 1;
    } else if (kind === "swe-tool-backed-artifact-finalizer") {
      group.finalizers += 1;
      if (/no-clean-swe-patch|queued-but-unverified|patch-builder-without-run-command|tool-backed-artifact-error/.test(text)) {
        group.producerProofFailures += 1;
      }
    } else if (kind === "candidate-admission-rejected") {
      group.rejected += 1;
      if (/dummy|no-op|comment-only|docstring-only|placeholder|nonvacuity failed/.test(text)) group.dummyRejected += 1;
    } else if (kind === "producer-proof-obligation") {
      if (/proof-delegate-did-not-queue-verified-candidate|runok\":false|verified\":false/.test(text)) group.producerProofFailures += 1;
      if (/no_tests_found/.test(text)) group.noTestsFound += 1;
    } else if (kind === "candidate-oracle-readiness") {
      if (/heavy-benchmark-candidate-has-no-producer-execution-proof|unverified-heavy|repair-from-timeout/.test(text)) {
        group.producerProofFailures += 1;
      }
    }
    const reason = cleanText(row.reason || (row.result && (row.result.error || row.result.reason)) || (row.outcome && row.outcome.reason) || "", 200);
    if (reason && !group.reasons.includes(reason)) group.reasons.push(reason);
    groups.set(key, group);
  }

  const classSeen = new Set();
  for (const group of groups.values()) {
    const ledgerAfterStart = Number.isFinite(group.firstMs) && (latestLedgerMs.get(group.key) || 0) >= group.firstMs;
    let stallClass = "";
    if (group.terminalBlocks >= minTerminalBlocks) stallClass = "terminal-submit-loop";
    else if (group.dummyRejected >= minRejected) stallClass = "dummy-candidate-churn";
    else if (group.noTestsFound > 0 && group.producerProofFailures > 0) stallClass = "producer-proof-no-tests-found";
    else if (!ledgerAfterStart && group.toolProgress >= minToolProgress && group.finalizers >= minFinalizers) stallClass = "no-ledger-after-tool-work";
    if (!stallClass) continue;
    const dedup = "autonomy-throughput-stall:" + group.bench + ":" + stallClass;
    if (classSeen.has(dedup)) continue;
    classSeen.add(dedup);
    const targetOrgans = [
      "autonomy-trace-observer",
      "society-improvement-organ",
      "matrix-feedback-loop",
      "task-cell-scheduler",
      "delegate-discipline",
      "candidate-submission-quality",
      "candidate-patch-nonvacuity",
      "candidate-oracle-readiness",
      "producer-proof-obligation",
      "task-cell-evidence-quality",
      "task-profile",
      "acceptance-gate",
    ];
    if (group.bench === "swe") targetOrgans.push("swe-tool-backed-artifact", "swe-tool-backed-repair", "swe-adapter");
    if (group.bench === "tb2") targetOrgans.push("tb2-adapter", "producer-smoke-proof");
    addIssue(out, {
      taskKey: group.key,
      dedupKey: dedup,
      severity: stallClass === "no-ledger-after-tool-work" ? "critical" : "high",
      area: "autonomy-throughput-" + group.bench,
      issue: "Autonomy throughput stall on " + group.bench + " (" + stallClass + "): sample task " + group.task + " produced toolProgress=" + group.toolProgress + ", terminalBlocks=" + group.terminalBlocks + ", candidateRejections=" + group.rejected + " (dummy/no-op=" + group.dummyRejected + "), finalizers=" + group.finalizers + ", producerProofFailures=" + group.producerProofFailures + ", noTestsFound=" + group.noTestsFound + ", ledgerAfterStart=" + ledgerAfterStart + ". The society is spending real turns/tools but not converting that work into a verified ledgerable result; this must become a reusable source-level repair, not a human babysitting task.",
      action: "Create Matrix source-improvement work for the autonomy conversion path: force submit/yield after terminal proof budget, improve candidate nonvacuity feedback, make producer proof find real public tests or report a concrete blocker, and ensure tool-heavy runs end in either a ledger row or a durable repair goal. Do not hand-solve benchmark instances, weaken oracles, or add benchmark-specific keywords.",
      classification: { needsSourcePatch: true },
      actuationPolicy: {
        requiresSourceAttempt: true,
        targetOrgans,
        allowedActions: ["create-feedback-goal", "repair-existing-organ", "runtime-policy-update", "source-patch-if-runtime-gap"],
      },
      evidence: {
        detector: "autonomy-throughput-stall",
        benchmark: group.bench,
        task: group.task,
        stallClass,
        toolProgress: group.toolProgress,
        terminalBlocks: group.terminalBlocks,
        proofBudgetBlocks: group.proofBudgetBlocks,
        rejected: group.rejected,
        dummyRejected: group.dummyRejected,
        finalizers: group.finalizers,
        producerProofFailures: group.producerProofFailures,
        noTestsFound: group.noTestsFound,
        ledgerAfterStart,
        sampleReasons: group.reasons.slice(0, 4),
      },
    });
  }
  return out;
}

export function observeAutonomyTraceIssues({
  task = null,
  auditRows = [],
  traceRows = [],
  matrixEvents = [],
  sourceRows = [],
  llmRows = [],
  ledgerRows = [],
  signals = [],
  context = {},
} = {}, opts = {}) {
  const issues = [];
  const taskKey = taskKeyOf(task);
  const rows = relevantRows([...auditRows, ...traceRows, ...matrixEvents, ...signals], taskKey);
  const maxRunPythonWithoutCandidate = Math.max(2, Number(opts.maxRunPythonWithoutCandidate || 6));
  const maxEmptyModelResponses = Math.max(2, Number(opts.maxEmptyModelResponses || 3));
  const maxProviderErrors = Math.max(2, Number(opts.maxProviderErrors || 3));
  const maxMatrixNoActuation = Math.max(1, Number(opts.maxMatrixNoActuation || 2));
  const maxRejectedSourceProposals = Math.max(2, Number(opts.maxRejectedSourceProposals || 3));
  const candidates = Number(context.candidates);
  const knownCandidates = Number.isFinite(candidates) ? candidates : Math.max(0, ...rows.map((r) => Number(r && (r.candidates || (r.evidence && r.evidence.candidates))) || 0));

  for (const row of rows) {
    const kind = eventKind(row);
    if (kind === "single-pass-verify-defer" || (kind === "matrix-autonomy-signal" && row.signal === "certification-deferred-no-ready-artifact")) {
      addIssue(issues, {
        taskKey,
        severity: "high",
        area: "autonomy-loop",
        issue: "Certification is blocked because the society has no ready artifact after work began.",
        action: "Diagnose the trace and propose a reusable Matrix source patch only if runtime, routing, artifact handoff, or policy wiring is at fault. Do not hand-solve the benchmark task or weaken certification.",
        evidence: { detector: "certification-defer", rowKind: kind, candidates: knownCandidates, source: row.source || row.signal || null },
      });
    }
    if (kind === "member-wall-exit" || kind === "finalizer-timeout-exit" || kind === "lineage-worker-unhandled" || kind === "source-patch-proposal-error") {
      addIssue(issues, {
        taskKey,
        severity: kind === "source-patch-proposal-error" ? "critical" : "high",
        area: "runtime-autonomy",
        issue: "Runtime trace contains " + kind + ", which may block autonomous self-improvement.",
        action: "Inspect the related trace/audit rows, then let Matrix propose a reusable source patch with syntax/selftest/smoke evidence if the runtime path is faulty.",
        evidence: { detector: "runtime-audit-kind", rowKind: kind, reason: cleanText(row.reason || row.message || row.error, 300) },
      });
    }
    if (kind === "witness" && Number(row.flagged) > 0) {
      addIssue(issues, {
        taskKey,
        severity: "normal",
        area: "witness-health",
        issue: "The read-only witness flagged " + Number(row.flagged) + " component(s) as not wired or not working.",
        action: "Treat witness findings as Matrix maintenance input. Repair only through reusable component/source-patch paths and keep the witness read-only.",
        evidence: { detector: "witness", flagged: Number(row.flagged), components: Number(row.components) || null },
      });
    }
  }

  const toolEvents = rows.filter((row) => /tool/.test(eventKind(row)));
  const runPythonCount = toolEvents.filter((row) => toolName(row) === "run_python").length;
  const proposeCount = toolEvents.filter((row) => toolName(row) === "propose_solution").length;
  if (runPythonCount >= maxRunPythonWithoutCandidate && proposeCount === 0 && knownCandidates === 0) {
    addIssue(issues, {
      taskKey,
      severity: "high",
      area: "artifact-handoff",
      issue: "Trace shows repeated run_python use without a proposed gradeable artifact.",
      action: "Let Matrix diagnose artifact handoff and role discipline from the trace. Any fix should be profile-neutral unless the task adapter owns the contract.",
      evidence: { detector: "tool-trace", runPythonCount, proposeSolutionCount: proposeCount, candidates: knownCandidates, threshold: maxRunPythonWithoutCandidate },
    });
  }

  const matrixNoActuationRows = rows.filter((row) => eventKind(row) === "matrix-mission-no-actuation");
  if (matrixNoActuationRows.length >= maxMatrixNoActuation) {
    const latest = matrixNoActuationRows[matrixNoActuationRows.length - 1] || {};
    addIssue(issues, {
      taskKey,
      severity: "high",
      area: "society-improvement-loop",
      issue: "Matrix society maintenance repeated inspection-only passes without creating a concrete improvement goal, source patch, or durable no-code verdict.",
      action: "Route this through the society improvement organ: classify whether the root cause is an organ, memory, tool, role, scheduler, or runtime-source gap. Create a reusable feedback/source-improvement goal if needed; otherwise close with a no-code verdict.",
      evidence: {
        detector: "matrix-no-actuation",
        count: matrixNoActuationRows.length,
        threshold: maxMatrixNoActuation,
        suppressed: matrixNoActuationRows.filter((row) => row && row.suppressedQuestion).length,
        latestTask: cleanText(latest.task || latest.goalId, 160),
        latestTools: Array.isArray(latest.toolNames) ? latest.toolNames.slice(-12) : [],
      },
    });
  }

  const sourceProposalRows = relevantRows(sourceRows, taskKey)
    .filter((row) => row && (row.protocol === "omega-rsi-source-proposal/v0" || eventKind(row) === "source-patch-proposal"));
  const idleSignals = rows.filter((row) =>
    eventKind(row) === "matrix-mission-idle" ||
    eventKind(row) === "matrix-source-actuation-idle" ||
    eventKind(row) === "matrix-source-required-finalizer-no-actuation"
  );
  const sourceRowMatchesGoal = (row, goalId) => {
    if (!goalId) return true;
    return cleanText(row && row.task, 180) === goalId ||
      cleanText(row && row.goalId, 180) === goalId ||
      cleanText(row && row.id, 180) === goalId;
  };
  const isRejectedSource = (row) => {
    const decision = cleanText(row.decision, 80).toLowerCase();
    if (decision === "rejected") return true;
    if (row.applyOk === false || row.syntaxOk === false || row.commitOk === false) return true;
    return false;
  };
  const isReadySource = (row) => {
    const decision = cleanText(row.decision, 80).toLowerCase();
    return (decision === "candidate-ready" || decision === "amendment-ready") &&
      row.applyOk === true &&
      row.syntaxOk === true &&
      row.commitOk === true &&
      !!row.childCommit;
  };
  const sourceLoopGroups = new Map();
  for (const signal of idleSignals) {
    const goalId = cleanText(signal.goalId || signal.task || signal.id, 180);
    const key = goalId || "__all__";
    if (!sourceLoopGroups.has(key)) sourceLoopGroups.set(key, []);
    sourceLoopGroups.get(key).push(signal);
  }
  for (const [goalId, signalGroup] of sourceLoopGroups.entries()) {
    const rowsForGoal = sourceProposalRows.filter((row) => sourceRowMatchesGoal(row, goalId === "__all__" ? "" : goalId));
    const rejectedSourceRows = rowsForGoal.filter(isRejectedSource);
    const readySourceRows = rowsForGoal.filter(isReadySource);
    if (rejectedSourceRows.length < maxRejectedSourceProposals || readySourceRows.length !== 0) continue;
    const latest = rejectedSourceRows[rejectedSourceRows.length - 1] || {};
    const touched = [...new Set(rejectedSourceRows.flatMap((row) => Array.isArray(row.touchedFiles) ? row.touchedFiles : []))]
      .map((file) => cleanText(file, 220))
      .filter(Boolean)
      .slice(0, 12);
    addIssue(issues, {
      taskKey: goalId && goalId !== "__all__" ? "matrix:" + goalId : taskKey,
      dedupKey: goalId && goalId !== "__all__" ? "matrix-source-rejection-idle:" + goalId : undefined,
      severity: "critical",
      area: "matrix-source-actuation-loop",
      issue: "Matrix self-improvement is stuck: repeated source patch proposals were rejected or failed source gates, no promotable child source commit exists, and the Matrix lane became idle instead of creating a repair goal.",
      action: "Route this through the society improvement organ. Inspect source-lineage feedback, source gate errors, source-diff construction, finalizer prompting, and feedback-goal policy; then create a reusable source patch that teaches Matrix to repair the exact gate failure instead of repeating rejected proposals.",
      evidence: {
        detector: "matrix-source-rejection-idle",
        goalId: goalId === "__all__" ? "" : goalId,
        signalCount: signalGroup.length,
        rejectedCount: rejectedSourceRows.length,
        threshold: maxRejectedSourceProposals,
        latestProposalId: cleanText(latest.proposalId, 160),
        latestDecision: cleanText(latest.decision, 80),
        latestApplyOk: latest.applyOk === true,
        latestSyntaxOk: latest.syntaxOk === true,
        latestCommitOk: latest.commitOk === true,
        touchedFiles: touched,
      },
    });
  }

  const llm = Array.isArray(llmRows) ? llmRows.filter(Boolean) : [];
  const providerErrors = llm.filter(providerErrorRow).length;
  const emptyResponses = llm.filter(isEmptyAssistantTextResponse).length;
  if (providerErrors >= maxProviderErrors) {
    addIssue(issues, {
      taskKey,
      severity: "high",
      area: "provider-runtime",
      issue: "Recent LLM call log contains repeated provider errors.",
      action: "Diagnose provider wrapper, timeout, retry, or fallback behavior before changing task policy.",
      evidence: { detector: "llm-log", providerErrors, threshold: maxProviderErrors },
    });
  }
  if (emptyResponses >= maxEmptyModelResponses) {
    addIssue(issues, {
      taskKey,
      severity: "high",
      area: "provider-runtime",
      issue: "Recent LLM call log contains repeated empty model responses.",
      action: "Diagnose model output caps, reasoning settings, streaming parsing, or response normalization before changing task policy.",
      evidence: { detector: "llm-log", emptyResponses, threshold: maxEmptyModelResponses },
    });
  }

  // CAPABILITY PLATEAU: benchmark-level "keeps really-failing, not improving" →
  // strong self-feedback goal (the Matrix aims a tooling improvement itself).
  for (const plateau of detectCapabilityPlateaus(ledgerRows, opts)) addIssue(issues, plateau);

  // OPERATIONAL PATHOLOGIES (fleet-level, unfiltered inputs — like the plateau detector):
  // infra-skip storms, restart storms, rotation recycling, wall-exit starvation.
  for (const i of detectInfraSkipStorms(ledgerRows, opts)) addIssue(issues, i);
  for (const i of detectRestartStorms(matrixEvents, opts)) addIssue(issues, i);
  for (const i of detectRotationRecycling(auditRows, opts)) addIssue(issues, i);
  for (const i of detectWallExitStarvation(auditRows, opts)) addIssue(issues, i);
  for (const i of detectCandidateOracleReadinessGaps(rows, opts)) addIssue(issues, i);
  for (const i of detectPostOracleRepairGaps(ledgerRows, auditRows, opts)) addIssue(issues, i);
  for (const i of detectMatrixSourceActuationStalls(rows, opts)) addIssue(issues, i);
  for (const i of detectAutonomyThroughputStalls(auditRows, ledgerRows, opts)) addIssue(issues, i);

  return issues;
}

export function runAutonomyTraceObserverSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[autonomy-trace-observer] FAIL " + name); } };
  const task = { benchmark: "arc", id: "t1" };
  const issues = observeAutonomyTraceIssues({
    task,
    signals: [{ kind: "single-pass-verify-defer", benchmark: "arc", task: "t1", candidates: 0 }],
    traceRows: Array.from({ length: 6 }, () => ({ kind: "tool.started", data: { name: "run_python" }, benchmark: "arc", task: "t1" })),
    llmRows: [{ response: "" }, { response: "" }, { response: "" }],
    context: { candidates: 0 },
  });
  ok("detects certification defer", issues.some((i) => /Certification is blocked/.test(i.issue)));
  ok("detects repeated tool use", issues.some((i) => /repeated run_python/.test(i.issue)));
  ok("detects empty model responses", issues.some((i) => /empty model responses/.test(i.issue)));
  const matrixNoActuation = observeAutonomyTraceIssues({
    task: { benchmark: "matrix", id: "matrix-v2-mission" },
    auditRows: [
      { kind: "matrix-mission-no-actuation", benchmark: "matrix", task: "matrix-v2-mission", suppressedQuestion: true },
      { kind: "matrix-mission-no-actuation", benchmark: "matrix", task: "matrix-v2-mission", suppressedQuestion: true },
    ],
  });
  ok("detects repeated matrix no-actuation", matrixNoActuation.some((i) => /inspection-only passes/.test(i.issue)));
  const sourceRejectedIdle = observeAutonomyTraceIssues({
    task: { benchmark: "matrix", id: "matrix-feedback-x" },
    sourceRows: [
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-1", decision: "rejected", syntaxOk: false, touchedFiles: ["rsi/components/society-improvement-organ.mjs"] },
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-2", decision: "rejected", syntaxOk: false, touchedFiles: ["rsi/components/society-improvement-organ.mjs"] },
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-3", decision: "rejected", syntaxOk: false, touchedFiles: ["rsi/components/society-improvement-organ.mjs"] },
    ],
    signals: [{ kind: "matrix-mission-idle", benchmark: "matrix", task: "matrix-feedback-x" }],
  });
  ok("detects idle after repeated rejected source proposals", sourceRejectedIdle.some((i) => /repeated source patch proposals/.test(i.issue)));
  const sourceRejectedFinalizer = observeAutonomyTraceIssues({
    task: { benchmark: "matrix", id: "matrix-feedback-x" },
    sourceRows: [
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-4", decision: "rejected", syntaxOk: false, touchedFiles: ["rsi/components/society-improvement-organ.mjs"] },
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-5", decision: "rejected", syntaxOk: false, touchedFiles: ["rsi/components/society-improvement-organ.mjs"] },
      { protocol: "omega-rsi-source-proposal/v0", benchmark: "matrix", task: "matrix-feedback-x", proposalId: "src-6", decision: "rejected", syntaxOk: false, touchedFiles: ["rsi/components/society-improvement-organ.mjs"] },
    ],
    auditRows: [{ kind: "matrix-source-required-finalizer-no-actuation", benchmark: "matrix", task: "matrix-feedback-x", goalId: "matrix-feedback-x", finalizer: { sourceAttemptAfterFinalizer: true, sourceActuationReadyAfterFinalizer: false } }],
  });
  ok("detects finalizer no-ready after repeated rejected source proposals", sourceRejectedFinalizer.some((i) => /repeated source patch proposals/.test(i.issue)));

  // CAPABILITY PLATEAU: many real fails + few fresh solves → self-feedback goal.
  const plateauRows = [
    ...Array.from({ length: 12 }, (_, i) => ({ benchmark: "swe", task: "s" + i, oracle: "fail", solved: false, fresh: true })),
    { benchmark: "swe", task: "s0win", oracle: "pass", solved: true, fresh: true },
  ];
  const plateau = detectCapabilityPlateaus(plateauRows);
  ok("plateau: many real fails + few fresh solves → issue", plateau.some((i) => /Capability plateau on swe/.test(i.issue)));
  ok("plateau action targets tooling not hand-solving", plateau.some((i) => /do NOT hand-solve/.test(i.action) && /tool surface/.test(i.action)));
  // Infra skips must NOT trigger a plateau (not the code's fault).
  const infraOnly = detectCapabilityPlateaus(Array.from({ length: 12 }, (_, i) => ({ benchmark: "swe", task: "s" + i, oracle: "skip", solved: false, fresh: true })));
  ok("plateau: infra skips do NOT trigger", infraOnly.length === 0);
  // Healthy benchmark (many fresh solves) must NOT trigger.
  const healthy = detectCapabilityPlateaus([
    ...Array.from({ length: 12 }, (_, i) => ({ benchmark: "arc", task: "a" + i, oracle: "fail", solved: false, fresh: true })),
    ...Array.from({ length: 8 }, (_, i) => ({ benchmark: "arc", task: "aw" + i, oracle: "pass", solved: true, fresh: true })),
  ]);
  ok("plateau: healthy bench (8 fresh solves) does NOT trigger", healthy.length === 0);
  // Wired into the main observer via ledgerRows.
  const wired = observeAutonomyTraceIssues({ task: { benchmark: "swe" }, ledgerRows: plateauRows });
  ok("plateau wired through observeAutonomyTraceIssues", wired.some((i) => /Capability plateau on swe/.test(i.issue)));
  const toolOnly = observeAutonomyTraceIssues({
    llmRows: [{ kind: "stream", response: "", respChars: 0 }, { kind: "stream", response: "", respChars: 0 }, { kind: "stream", response: "", respChars: 0 }],
  });
  ok("ignores stream tool-call-only empty text", !toolOnly.some((i) => /empty model responses/.test(i.issue)));
  const unrelated = observeAutonomyTraceIssues({
    task,
    auditRows: [{ kind: "member-wall-exit", benchmark: "arc", task: "other", reason: "x" }],
  });
  ok("filters unrelated task rows", unrelated.length === 0);

  // ── operational-pathology detectors (the four 2026-07-03 bug classes) ──
  const oomSkips = Array.from({ length: 4 }, (_, i) => ({ benchmark: "tb2", task: "filter-js", oracle: "skip", reason: "TB2 harness unavailable (NOT a fail): tb2 infra unavailable: tb2 work container OOMKilled during oracle grading" }));
  const skipStorm = detectInfraSkipStorms(oomSkips);
  ok("infra-skip storm: same reason 4x fires", skipStorm.some((i) => /Infra-skip storm on tb2/.test(i.issue)));
  ok("infra-skip storm: varied reasons do NOT fire", detectInfraSkipStorms([
    { benchmark: "tb2", task: "a", oracle: "skip", reason: "reason one" },
    { benchmark: "tb2", task: "b", oracle: "skip", reason: "reason two" },
    { benchmark: "tb2", task: "c", oracle: "skip", reason: "reason three" },
  ]).length === 0);
  ok("infra-skip storm: fails do NOT fire it", detectInfraSkipStorms(Array.from({ length: 5 }, () => ({ benchmark: "tb2", task: "x", oracle: "fail", reason: "same fail" }))).length === 0);

  const t0 = Date.parse("2026-07-02T22:00:00Z");
  const stormEvents = Array.from({ length: 5 }, (_, i) => ({ kind: "fleet-hot-restart", benchmark: "all", ts: new Date(t0 + i * 10 * 60 * 1000).toISOString() }));
  ok("restart storm: 5 restarts in 40min fires", detectRestartStorms(stormEvents).some((i) => /Restart storm/.test(i.issue)));
  ok("restart storm: 3 restarts spread over a day does NOT fire", detectRestartStorms([
    { kind: "fleet-hot-restart", ts: "2026-07-02T01:00:00Z" },
    { kind: "fleet-hot-restart", ts: "2026-07-02T09:00:00Z" },
    { kind: "fleet-hot-restart", ts: "2026-07-02T20:00:00Z" },
  ]).length === 0);

  const recycled = detectRotationRecycling([
    { kind: "cell-committee-staffed", benchmark: "swe", task: "ansible-1" },
    { kind: "cell-committee-staffed", benchmark: "swe", task: "ansible-1" },
    { kind: "cell-committee-staffed", benchmark: "swe", task: "ansible-1" },
  ]);
  ok("rotation recycle: 3 activations 0 verdicts fires", recycled.some((i) => /Rotation recycling on swe:ansible-1/.test(i.issue)));
  ok("rotation recycle: a verdict clears it", detectRotationRecycling([
    { kind: "cell-committee-staffed", benchmark: "swe", task: "ansible-1" },
    { kind: "cell-committee-staffed", benchmark: "swe", task: "ansible-1" },
    { kind: "cell-committee-staffed", benchmark: "swe", task: "ansible-1" },
    { kind: "task-rotation", benchmark: "swe", task: "ansible-1" },
  ]).length === 0);

  const starvation = detectWallExitStarvation([
    { kind: "member-wall-exit", benchmark: "swe", task: "a", reason: "member turn yield cap 64", candidates: 0 },
    { kind: "member-wall-exit", benchmark: "swe", task: "b", reason: "member wall 600000ms", candidates: 0 },
    { kind: "member-wall-exit", benchmark: "swe", task: "c", reason: "member turn yield cap 64", candidates: 0 },
  ]);
  ok("wall-exit starvation: 3 zero-candidate exits fire", starvation.some((i) => /Wall-exit starvation/.test(i.issue)));
  ok("wall-exit starvation counts turn-flavored exits", starvation.some((i) => i.evidence && i.evidence.turnFlavored === 2));
  ok("wall-exit starvation: exits WITH candidates do NOT fire", detectWallExitStarvation([
    { kind: "member-wall-exit", benchmark: "swe", task: "a", reason: "member wall", candidates: 3 },
    { kind: "member-wall-exit", benchmark: "swe", task: "b", reason: "member wall", candidates: 2 },
    { kind: "member-wall-exit", benchmark: "swe", task: "c", reason: "member wall", candidates: 1 },
  ]).length === 0);
  const wiredPathologies = observeAutonomyTraceIssues({ ledgerRows: oomSkips, matrixEvents: stormEvents });
  ok("pathology detectors wired through observeAutonomyTraceIssues", wiredPathologies.some((i) => /Infra-skip storm/.test(i.issue)) && wiredPathologies.some((i) => /Restart storm/.test(i.issue)));
  const readinessRows = [{
    kind: "candidate-oracle-readiness",
    protocol: "omega-candidate-oracle-readiness/v0",
    benchmark: "tb2",
    task: "filter-js-from-html",
    action: "warn",
    status: "repair-from-timeout-artifacts",
    reason: "selected-repair-derived-from-unverified-timeout-artifacts",
    feedback: "Before relying on repair/finalizer artifacts, produce verification evidence.",
    selected: { verified: 0, repairDerived: 1 },
    all: { verified: 0, timeoutDerived: 8 },
  }];
  const readinessGap = detectCandidateOracleReadinessGaps(readinessRows);
  ok("candidate readiness gap: warning row becomes issue", readinessGap.some((i) => /Pre-oracle candidate readiness gap on tb2:filter-js-from-html/.test(i.issue)));
  ok("candidate readiness gap: requires source attempt", readinessGap.some((i) => i.actuationPolicy && i.actuationPolicy.requiresSourceAttempt === true && i.actuationPolicy.targetOrgans.includes("candidate-oracle-readiness")));
  const wiredReadiness = observeAutonomyTraceIssues({ auditRows: readinessRows });
  ok("candidate readiness gap wired through observeAutonomyTraceIssues", wiredReadiness.some((i) => /producer-side execution proof/.test(i.issue)));

  const oracleFailRows = [{
    benchmark: "tb2",
    task: "filter-js-from-html",
    oracle: "fail",
    solved: false,
    fresh: true,
    candidates: 9,
    membersWorked: 9,
    meshDelivered: 271,
    verifierImmediate: true,
    reason: "pass@1 FAIL: executed-reality FAIL (reward=0, work-container); FAILED ../tests/test_outputs.py::test_filter_blocks_xss - AssertionError",
    officialAligned: true,
  }];
  const repairGap = detectPostOracleRepairGaps(oracleFailRows);
  ok("post-oracle repair gap: real gradeable fail becomes issue", repairGap.some((i) => /Post-oracle repair gap on tb2:filter-js-from-html/.test(i.issue)));
  ok("post-oracle repair gap: signature names failing test when available", repairGap.some((i) => i.evidence && i.evidence.signature === "test_filter_blocks_xss"));
  ok("post-oracle repair gap: requires source feedback", repairGap.some((i) => i.actuationPolicy && i.actuationPolicy.requiresSourceAttempt === true && i.actuationPolicy.targetOrgans.includes("candidate-artifact-repair")));
  ok("post-oracle repair gap: targets producer proof organs", repairGap.some((i) => i.actuationPolicy && i.actuationPolicy.targetOrgans.includes("producer-proof-obligation") && i.actuationPolicy.targetOrgans.includes("producer-smoke-proof")));
  ok("post-oracle repair gap: skips infra/non-gradeable/non-target rows", detectPostOracleRepairGaps([{ benchmark: "tb2", task: "x", oracle: "skip", candidates: 9, reason: "infra" }]).length === 0 && detectPostOracleRepairGaps([{ benchmark: "tb2", task: "x", oracle: "fail", candidates: 0, reason: "no candidate" }]).length === 0 && detectPostOracleRepairGaps([{ benchmark: "arc", task: "x", oracle: "fail", candidates: 1, reason: "wrong" }]).length === 0);
  const duplicateTaskFailures = detectPostOracleRepairGaps([
    { ...oracleFailRows[0], ts: "2026-01-01T00:00:00.000Z", reason: "FAILED ../tests/test_outputs.py::test_first" },
    { ...oracleFailRows[0], ts: "2026-01-01T00:01:00.000Z", reason: "FAILED ../tests/test_outputs.py::test_second" },
  ]);
  ok("post-oracle repair gap: dedupes multiple failing tests for same task", duplicateTaskFailures.length === 1 && duplicateTaskFailures[0].evidence.signature === "test_second");
  const wiredRepairGap = observeAutonomyTraceIssues({ ledgerRows: oracleFailRows });
  ok("post-oracle repair gap wired through observeAutonomyTraceIssues", wiredRepairGap.some((i) => /verifier output into reusable post-oracle repair work/.test(i.action)));
  const autonomyStallRows = [
    ...Array.from({ length: 10 }, (_, i) => ({
      ts: "2026-01-01T00:00:" + String(i).padStart(2, "0") + ".000Z",
      kind: "swe-tool-backed-artifact-progress",
      benchmark: "swe",
      task: "instance_ansible",
      result: i < 4 ? { ok: false, blocked: true, error: "proof-budget-before-submit" } : { ok: true },
      progress: { counts: { proof: 4, patchBuilder: 2 } },
    })),
    ...Array.from({ length: 8 }, (_, i) => ({
      ts: "2026-01-01T00:01:" + String(i).padStart(2, "0") + ".000Z",
      kind: "candidate-admission-rejected",
      benchmark: "swe",
      task: "instance_ansible",
      reason: "swe patch quality failed: swe patch nonvacuity failed: dummy/comment-only SWE patch",
    })),
    { ts: "2026-01-01T00:02:00.000Z", kind: "swe-tool-backed-artifact-finalizer", benchmark: "swe", task: "instance_ansible", outcome: { reason: "no-clean-swe-patch" } },
    { ts: "2026-01-01T00:02:01.000Z", kind: "swe-tool-backed-artifact-finalizer", benchmark: "swe", task: "instance_ansible", outcome: { reason: "queued-but-unverified" } },
  ];
  const throughputStalls = detectAutonomyThroughputStalls(autonomyStallRows, []);
  ok("autonomy throughput stall: terminal proof loop becomes issue", throughputStalls.some((i) => /terminal-submit-loop/.test(i.issue)));
  ok("autonomy throughput stall: requires source attempt", throughputStalls.some((i) => i.actuationPolicy && i.actuationPolicy.requiresSourceAttempt === true && i.actuationPolicy.targetOrgans.includes("swe-tool-backed-artifact")));
  const wiredThroughputStall = observeAutonomyTraceIssues({ auditRows: autonomyStallRows, ledgerRows: [] });
  ok("autonomy throughput stall wired through observeAutonomyTraceIssues", wiredThroughputStall.some((i) => /Autonomy throughput stall/.test(i.issue)));
  const sourceStall = detectMatrixSourceActuationStalls([
    { kind: "matrix-source-required-finalizer-no-actuation", benchmark: "matrix", task: "matrix-autoissue-x", goalId: "matrix-autoissue-x", finalizer: { sourceActuationReason: "no source-lineage proposal for this goal" } },
  ]);
  ok("matrix source actuation stall: source-required no-proposal path becomes issue", sourceStall.some((i) => /Source-required Matrix goal matrix-autoissue-x/.test(i.issue)));
  ok("matrix source actuation stall: requires source attempt", sourceStall.some((i) => i.actuationPolicy && i.actuationPolicy.requiresSourceAttempt === true && i.actuationPolicy.targetOrgans.includes("matrix-mission-policy")));
  ok("matrix source actuation stall: ignores rows that already have source attempts", detectMatrixSourceActuationStalls([{ kind: "matrix-source-actuation-idle", goalId: "g", sourceProposalRows: 1 }]).length === 0);
  ok("matrix source actuation stall: ignores nested finalizer source attempts", detectMatrixSourceActuationStalls([{ kind: "matrix-source-required-finalizer-no-actuation", goalId: "g", finalizer: { sourceAttemptAfterFinalizer: true, sourceActuationReadyAfterFinalizer: false } }]).length === 0);
  const wiredSourceStall = observeAutonomyTraceIssues({ auditRows: [{ kind: "matrix-source-actuation-idle", benchmark: "matrix", task: "matrix-autoissue-y", goalId: "matrix-autoissue-y", sourceProposalRows: 0 }] });
  ok("matrix source actuation stall wired through observeAutonomyTraceIssues", wiredSourceStall.some((i) => /autonomous RSI is stalled/.test(i.issue)));

  console.log("[autonomy-trace-observer-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runAutonomyTraceObserverSelftest() ? 0 : 1;
}
