// matrix-goal-state - pure lifecycle helpers for Matrix goals.
//
// The runtime/controller owns file IO. This component only rewrites goal state
// objects so stale high-priority goals can be retired without hand-editing JSON.

import { fileURLToPath } from "node:url";

export const MATRIX_GOAL_STATE_PROTOCOL = "omega-matrix-goal-state/v0";

const TERMINAL_STATUSES = new Set(["completed", "superseded", "cancelled", "failed"]);
export const MATRIX_GOAL_WAITING_STATUS = "waiting-for-matrix-answer";
export const MATRIX_GOAL_HOLDABLE_KINDS = new Set(["feedback", "society-mutation"]);

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function normalizeIds(ids) {
  const list = Array.isArray(ids) ? ids : String(ids || "").split(/[,;\s]+/);
  return [...new Set(list.map((x) => cleanText(x, 180)).filter(Boolean))];
}

export function normalizeGoalState(state = {}) {
  return {
    ...state,
    goals: Array.isArray(state.goals) ? state.goals.filter(Boolean) : [],
  };
}

export function isMatrixGoalTerminalStatus(status = "") {
  return TERMINAL_STATUSES.has(cleanText(status || "active", 80).toLowerCase());
}

export function canHoldMatrixGoalForQuestion(goal = {}) {
  const kind = cleanText(goal && goal.kind, 80).toLowerCase();
  const status = cleanText(goal && goal.status || "active", 80).toLowerCase() || "active";
  if (isMatrixGoalTerminalStatus(status)) {
    return { ok: false, reason: "goal is terminal: " + status, kind, status };
  }
  if (kind === "mission" || kind === "benchmark") {
    return { ok: false, reason: "standing " + kind + " goal must remain schedulable", kind, status };
  }
  if (!MATRIX_GOAL_HOLDABLE_KINDS.has(kind)) {
    return { ok: false, reason: "goal kind is not holdable: " + (kind || "unknown"), kind, status };
  }
  return { ok: true, reason: "", kind, status };
}

export function closeMatrixGoals(state = {}, {
  ids = [],
  status = "completed",
  reason = "",
  now = new Date().toISOString(),
  actor = "matrix",
} = {}) {
  const normalized = normalizeGoalState(state);
  const targetIds = normalizeIds(ids);
  const targetSet = new Set(targetIds);
  const finalStatus = cleanText(status || "completed", 80).toLowerCase();
  if (!targetIds.length) {
    return { ok: false, reason: "no goal ids supplied", state: normalized, closed: [], missing: [] };
  }
  if (!isMatrixGoalTerminalStatus(finalStatus)) {
    return { ok: false, reason: "invalid terminal status: " + finalStatus, state: normalized, closed: [], missing: targetIds };
  }
  const closed = [];
  const goals = normalized.goals.map((goal) => {
    const id = cleanText(goal && goal.id, 180);
    if (!targetSet.has(id)) return goal;
    const prevStatus = cleanText(goal.status || "active", 80) || "active";
    const next = {
      ...goal,
      status: finalStatus,
      closedAt: now,
      closedBy: cleanText(actor || "matrix", 120),
      closeReason: cleanText(reason || "closed by Matrix goal lifecycle", 2000),
      updatedAt: now,
    };
    if (prevStatus !== finalStatus) next.previousStatus = prevStatus;
    closed.push({ id, previousStatus: prevStatus, status: finalStatus });
    return next;
  });
  const found = new Set(closed.map((g) => g.id));
  const missing = targetIds.filter((id) => !found.has(id));
  return {
    ok: closed.length > 0,
    reason: closed.length ? "" : "no matching goals found",
    state: { ...normalized, goals },
    closed,
    missing,
  };
}

export function holdMatrixGoalForQuestion(state = {}, {
  goalId = "",
  questionId = "",
  now = new Date().toISOString(),
  actor = "matrix",
} = {}) {
  const normalized = normalizeGoalState(state);
  const gid = cleanText(goalId, 180);
  const qid = cleanText(questionId, 180);
  if (!gid || !qid) return { ok: false, reason: "goalId and questionId are required", state: normalized };
  let held = null;
  const goals = normalized.goals.map((goal) => {
    const id = cleanText(goal && goal.id, 180);
    if (id !== gid) return goal;
    const prevStatus = cleanText(goal.status || "active", 80) || "active";
    if (isMatrixGoalTerminalStatus(prevStatus)) {
      held = { id, previousStatus: prevStatus, status: prevStatus, terminal: true };
      return goal;
    }
    const holdPolicy = canHoldMatrixGoalForQuestion(goal);
    if (!holdPolicy.ok) {
      held = { id, previousStatus: prevStatus, status: prevStatus, holdable: false, reason: holdPolicy.reason };
      return goal;
    }
    const next = {
      ...goal,
      status: MATRIX_GOAL_WAITING_STATUS,
      waitingQuestionId: qid,
      waitingSince: now,
      waitingBy: cleanText(actor || "matrix", 120),
      previousStatus: prevStatus === MATRIX_GOAL_WAITING_STATUS ? (goal.previousStatus || "active") : prevStatus,
      updatedAt: now,
    };
    held = { id, previousStatus: prevStatus, status: MATRIX_GOAL_WAITING_STATUS, questionId: qid };
    return next;
  });
  if (!held) return { ok: false, reason: "no matching goal found", state: normalized, missing: [gid] };
  if (held.terminal) return { ok: false, reason: "goal is terminal: " + held.previousStatus, state: normalized, held };
  if (held.holdable === false) return { ok: false, reason: held.reason || "goal is not holdable", state: normalized, held };
  return { ok: true, state: { ...normalized, goals }, held };
}

export function resumeMatrixGoalForAnswer(state = {}, {
  questionId = "",
  goalId = "",
  escalationRows = [],
  now = new Date().toISOString(),
  actor = "matrix",
} = {}) {
  const normalized = normalizeGoalState(state);
  const qid = cleanText(questionId, 180);
  let gid = cleanText(goalId, 180);
  if (!gid && qid) {
    const question = (Array.isArray(escalationRows) ? escalationRows : [])
      .slice()
      .reverse()
      .find((row) => row && row.id === qid && row.kind !== "answer");
    gid = cleanText(question && question.goalId, 180);
  }
  if (!gid || !qid) return { ok: false, reason: "goalId could not be resolved for answer", state: normalized };
  let resumed = null;
  const goals = normalized.goals.map((goal) => {
    const id = cleanText(goal && goal.id, 180);
    if (id !== gid) return goal;
    const prevStatus = cleanText(goal.status || "active", 80) || "active";
    if (isMatrixGoalTerminalStatus(prevStatus)) {
      resumed = { id, previousStatus: prevStatus, status: prevStatus, terminal: true };
      return goal;
    }
    if (prevStatus !== MATRIX_GOAL_WAITING_STATUS) {
      resumed = { id, previousStatus: prevStatus, status: prevStatus, alreadyActive: prevStatus === "active" };
      return goal;
    }
    const waitingQuestionId = cleanText(goal.waitingQuestionId, 180);
    if (waitingQuestionId && waitingQuestionId !== qid) {
      resumed = { id, previousStatus: prevStatus, status: prevStatus, waitingQuestionId };
      return goal;
    }
    const next = {
      ...goal,
      status: "active",
      resumedAt: now,
      resumedBy: cleanText(actor || "matrix", 120),
      lastMatrixAnswerId: qid,
      updatedAt: now,
    };
    delete next.waitingQuestionId;
    delete next.waitingSince;
    delete next.waitingBy;
    resumed = { id, previousStatus: prevStatus, status: "active", questionId: qid };
    return next;
  });
  if (!resumed) return { ok: false, reason: "no matching goal found", state: normalized, missing: [gid] };
  if (resumed.terminal) return { ok: false, reason: "goal is terminal: " + resumed.previousStatus, state: normalized, resumed };
  if (resumed.waitingQuestionId) return { ok: false, reason: "goal is waiting on a different question: " + resumed.waitingQuestionId, state: normalized, resumed };
  return { ok: resumed.status === "active", state: { ...normalized, goals }, resumed };
}

export function activeMatrixGoals(state = {}) {
  return normalizeGoalState(state).goals
    .filter((g) => g && String(g.status || "active") === "active")
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));
}

export function compactMatrixGoals(state = {}, {
  maxOpen = 512,
  maxTerminal = 512,
  now = new Date().toISOString(),
} = {}) {
  const normalized = normalizeGoalState(state);
  const seen = new Set();
  const unique = normalized.goals.filter((goal) => {
    const id = cleanText(goal && goal.id, 180);
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const open = unique.filter((goal) => !isMatrixGoalTerminalStatus(goal && goal.status));
  const terminal = unique.filter((goal) => isMatrixGoalTerminalStatus(goal && goal.status));
  const byPriority = (a, b) => (Number(b && b.priority) || 0) - (Number(a && a.priority) || 0)
    || cleanText(b && (b.updatedAt || b.createdAt), 80).localeCompare(cleanText(a && (a.updatedAt || a.createdAt), 80));
  const pinned = open.filter((goal) => ["mission", "benchmark"].includes(cleanText(goal && goal.kind, 80).toLowerCase())).sort(byPriority);
  const ordinary = open.filter((goal) => !["mission", "benchmark"].includes(cleanText(goal && goal.kind, 80).toLowerCase())).sort(byPriority);
  const openLimit = Math.max(pinned.length, Math.max(1, Number(maxOpen) | 0));
  const keptOpen = [...pinned, ...ordinary.slice(0, Math.max(0, openLimit - pinned.length))];
  const overflow = ordinary.slice(Math.max(0, openLimit - pinned.length)).map((goal) => ({
    ...goal,
    status: "superseded",
    previousStatus: cleanText(goal.status || "active", 80) || "active",
    closedAt: now,
    closedBy: "goal-store-backpressure",
    closeReason: "open-goal capacity exceeded; lower-priority goal superseded",
    updatedAt: now,
  }));
  const terminalLimit = Math.max(1, Number(maxTerminal) | 0);
  const keptTerminal = [...overflow, ...terminal]
    .sort((a, b) => cleanText(b && (b.closedAt || b.updatedAt || b.createdAt), 80).localeCompare(cleanText(a && (a.closedAt || a.updatedAt || a.createdAt), 80)))
    .slice(0, terminalLimit);
  return {
    state: {
      ...normalized,
      goals: [...keptOpen, ...keptTerminal],
      goalStore: {
        protocol: MATRIX_GOAL_STATE_PROTOCOL,
        compactedAt: now,
        maxOpen: openLimit,
        maxTerminal: terminalLimit,
        supersededByBackpressure: overflow.length,
        droppedTerminal: Math.max(0, terminal.length + overflow.length - keptTerminal.length),
      },
    },
    openBefore: open.length,
    openAfter: keptOpen.length,
    terminalBefore: terminal.length,
    terminalAfter: keptTerminal.length,
    superseded: overflow.length,
  };
}

export function summarizeMatrixGoals(state = {}) {
  const goals = normalizeGoalState(state).goals;
  const byStatus = {};
  const active = [];
  for (const g of goals) {
    const status = cleanText(g && g.status || "active", 80) || "active";
    byStatus[status] = (byStatus[status] || 0) + 1;
    if (status === "active") active.push(g);
  }
  active.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));
  return {
    total: goals.length,
    active: active.length,
    byStatus,
    topActive: active.slice(0, 5).map((g) => ({
      id: g.id,
      priority: Number(g.priority) || 0,
      kind: g.kind || "",
      benchmark: g.benchmark || "",
      owner: g.owner || "",
    })),
  };
}

export function runMatrixGoalStateSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[matrix-goal-state-selftest] FAIL " + name); } };
  ok("terminal status helper detects completed", isMatrixGoalTerminalStatus("completed") === true);
  ok("terminal status helper rejects active", isMatrixGoalTerminalStatus("active") === false);
  const state = {
    goals: [
      { id: "g1", kind: "society-mutation", status: "active", priority: 20 },
      { id: "g2", status: "active", priority: 10 },
      { id: "g3", status: "completed", priority: 30 },
    ],
  };
  const result = closeMatrixGoals(state, { ids: "g1,g2,missing", status: "superseded", reason: "new run", now: "2026-01-01T00:00:00.000Z", actor: "test" });
  ok("closes matching goals", result.ok && result.closed.length === 2);
  ok("records missing ids", result.missing.length === 1 && result.missing[0] === "missing");
  ok("keeps unrelated completed goal", result.state.goals.find((g) => g.id === "g3").status === "completed");
  ok("records close metadata", result.state.goals.find((g) => g.id === "g1").closeReason === "new run");
  ok("invalid status rejected", closeMatrixGoals(state, { ids: ["g1"], status: "active" }).ok === false);
  const summary = summarizeMatrixGoals(result.state);
  ok("summary counts active", summary.active === 0 && summary.byStatus.superseded === 2 && summary.byStatus.completed === 1);
  const held = holdMatrixGoalForQuestion(state, { goalId: "g1", questionId: "q1", now: "2026-01-01T00:00:00.000Z", actor: "lead" });
  ok("hold moves active goal to waiting", held.ok && held.state.goals.find((g) => g.id === "g1").status === MATRIX_GOAL_WAITING_STATUS);
  ok("waiting goal is not active", activeMatrixGoals(held.state).map((g) => g.id).join(",") === "g2");
  const resumed = resumeMatrixGoalForAnswer(held.state, { questionId: "q1", escalationRows: [{ kind: "question", id: "q1", goalId: "g1" }], now: "2026-01-01T00:01:00.000Z", actor: "operator" });
  ok("answer resumes waiting goal", resumed.ok && resumed.state.goals.find((g) => g.id === "g1").status === "active");
  ok("feedback goals may wait", canHoldMatrixGoalForQuestion({ kind: "feedback", status: "active" }).ok === true);
  ok("mission goals keep scheduling", holdMatrixGoalForQuestion({ goals: [{ id: "mission", kind: "mission", status: "active" }] }, { goalId: "mission", questionId: "q2" }).ok === false);
  ok("benchmark goals keep scheduling", holdMatrixGoalForQuestion({ goals: [{ id: "bench", kind: "benchmark", status: "active" }] }, { goalId: "bench", questionId: "q3" }).ok === false);
  const compacted = compactMatrixGoals({ goals: [
    { id: "mission", kind: "mission", status: "active", priority: 1 },
    { id: "a", kind: "feedback", status: "active", priority: 30 },
    { id: "b", kind: "feedback", status: "active", priority: 20 },
    { id: "c", kind: "feedback", status: "active", priority: 10 },
  ] }, { maxOpen: 2, maxTerminal: 5, now: "2026-01-01T00:00:00.000Z" });
  ok("compaction always preserves standing goals", compacted.state.goals.some((g) => g.id === "mission" && g.status === "active"));
  ok("compaction supersedes low-priority overflow", compacted.openAfter === 2 && compacted.superseded === 2 && compacted.state.goals.filter((g) => g.status === "superseded").length === 2);
  console.log("[matrix-goal-state-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runMatrixGoalStateSelftest() ? 0 : 1;
}
