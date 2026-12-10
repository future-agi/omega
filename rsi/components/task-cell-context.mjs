// task-cell-context - per-branch state contract for elastic society execution.
//
// omega-org still has legacy process globals today, but a true elastic task tree
// needs each active task branch to own candidates, oracle state, committee state,
// worked members, and growth metadata independently. This component defines that
// boundary without doing I/O, model calls, grading, or source mutation.

import { fileURLToPath } from "node:url";

export const TASK_CELL_CONTEXT_PROTOCOL = "omega-task-cell-context/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanId(value, fallback = "cell") {
  return cleanText(value || fallback, 200).toLowerCase().replace(/[^a-z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "") || fallback;
}

function clampInt(value, min, max, fallback = min) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function taskCellKey(task) {
  const bench = cleanId(task && task.benchmark || "task", "task");
  const id = cleanText(task && (task.id || task.taskId || task.name || task._file) || "task", 200).replace(/\.json$/i, "");
  return bench + ":" + cleanId(id, "task");
}

export function createTaskCellContext({
  task = null,
  cell = null,
  epochId = "",
  branchIndex = 0,
  innerCellCount = 1,
  lineageIds = [],
} = {}) {
  const key = (cell && cell.key) || taskCellKey(task);
  const benchmark = cleanId((cell && cell.benchmark) || (task && task.benchmark) || "task", "task");
  const id = cleanText((cell && cell.taskId) || (task && (task.id || task.taskId || task.name || task._file)) || "task", 200).replace(/\.json$/i, "");
  const branch = clampInt(branchIndex, 0, 100000, 0);
  return {
    protocol: TASK_CELL_CONTEXT_PROTOCOL,
    key,
    benchmark,
    taskId: cleanId(id, "task"),
    epochId: cleanText(epochId, 160),
    branchIndex: branch,
    cellId: cleanText(cell && cell.cellId || ("cell-" + (branch + 1)), 80),
    current: !!(cell && cell.current),
    innerCellCount: clampInt((cell && (cell.innerCellCount || cell.logicalCellCount)) || innerCellCount, 1, 64, 1),
    status: "planned",
    candidates: [],
    oracle: null,
    committee: null,
    workedMembers: [],
    emergedRoles: [],
    lineageIds: (lineageIds || []).map((x) => cleanText(x, 160)).filter(Boolean).slice(0, 64),
    growth: {
      canGrowRoles: true,
      canGrowMembers: true,
      canGrowTools: true,
      collapseWhenNoEvidence: true,
    },
    isolation: {
      candidates: "cell-local",
      oracle: "cell-local",
      committee: "cell-local",
      memory: "shared-filtered",
      tools: "shared",
      mesh: "shared",
    },
  };
}

export function createTaskCellContexts({
  tasks = [],
  tree = null,
  epochId = "",
  lineageIds = [],
} = {}) {
  const cells = Array.isArray(tree && tree.cells) ? tree.cells : [];
  if (cells.length) {
    return cells.map((cell, index) => createTaskCellContext({
      task: (tasks || [])[index] || null,
      cell,
      epochId: epochId || (tree && tree.batchKey) || "",
      branchIndex: index,
      lineageIds,
    }));
  }
  return (Array.isArray(tasks) ? tasks : []).filter(Boolean).map((task, index) => createTaskCellContext({
    task,
    epochId,
    branchIndex: index,
    lineageIds,
  }));
}

export function activateTaskCellContext(context = {}, runtime = {}) {
  return {
    ...context,
    status: "active",
    startedAt: cleanText(runtime.startedAt || "", 80),
    runtime: {
      candidates: clampInt(runtime.candidates, 0, 100000, 0),
      workedMembers: clampInt(runtime.workedMembers, 0, 100000, 0),
      oracle: cleanText(runtime.oracle || "pending", 80),
    },
  };
}

export function completeTaskCellContext(context = {}, outcome = {}) {
  const oracle = cleanText(outcome.oracle || (outcome.pass ? "pass" : (outcome.skipped ? "skip" : "fail")), 80);
  return {
    ...context,
    status: oracle === "pass" ? "proven" : (oracle === "skip" ? "skipped" : "attempted"),
    oracle,
    candidates: Array.isArray(outcome.candidates) ? outcome.candidates.slice() : (context.candidates || []),
    workedMembers: Array.isArray(outcome.workedMembers) ? outcome.workedMembers.slice() : (context.workedMembers || []),
  };
}

export function renderTaskCellContextPrompt(contexts = [], currentKey = "") {
  const list = (Array.isArray(contexts) ? contexts : []).filter(Boolean);
  if (list.length <= 1) return "";
  const current = cleanText(currentKey, 240);
  const rows = list.map((ctx) => {
    const mark = ctx.key === current || ctx.current ? "CURRENT" : "peer";
    return "- " + mark + " " + ctx.cellId + " " + ctx.key +
      " innerCells=" + String(ctx.innerCellCount || 1) +
      " status=" + String(ctx.status || "planned") +
      " isolation=candidates/oracle/committee cell-local; memory/tools/mesh shared";
  }).join("\n");
  return "\n\nTASK-CELL CONTEXTS (" + TASK_CELL_CONTEXT_PROTOCOL + "):\n" +
    "Each active task branch owns its candidates, oracle verdict, committee, and worked-member evidence independently. " +
    "The society shares filtered memory, tools, mesh, and reusable lessons across branches. Branches may grow roles/members/tools when they produce evidence.\n" +
    rows;
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[task-cell-context-selftest] FAIL " + name);
    }
  };
  const contexts = createTaskCellContexts({
    tasks: [{ benchmark: "tb2", id: "a" }, { benchmark: "swe", id: "b" }],
    tree: {
      batchKey: "batch-1",
      cells: [
        { key: "tb2:a", benchmark: "tb2", taskId: "a", cellId: "cell-1", current: true, innerCellCount: 8 },
        { key: "swe:b", benchmark: "swe", taskId: "b", cellId: "cell-2", innerCellCount: 8 },
      ],
    },
    lineageIds: ["agent-tb2-deep", "agent-swe-broad"],
  });
  ok("creates one context per task cell", contexts.length === 2 && contexts[0].key === "tb2:a" && contexts[1].key === "swe:b");
  ok("context carries cell-local isolation", contexts[0].isolation.candidates === "cell-local" && contexts[0].isolation.memory === "shared-filtered");
  ok("context supports growth", contexts[0].growth.canGrowRoles && contexts[0].growth.canGrowMembers);
  const active = activateTaskCellContext(contexts[0], { candidates: 1, workedMembers: 3, oracle: "pending" });
  ok("activation records runtime counters", active.status === "active" && active.runtime.candidates === 1);
  const done = completeTaskCellContext(active, { pass: true, candidates: [{ by: "tester" }], workedMembers: ["tester"] });
  ok("completion records oracle outcome", done.status === "proven" && done.oracle === "pass" && done.candidates.length === 1);
  ok("prompt names cell contexts", renderTaskCellContextPrompt(contexts, "tb2:a").includes("TASK-CELL CONTEXTS"));
  console.log("[task-cell-context-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
