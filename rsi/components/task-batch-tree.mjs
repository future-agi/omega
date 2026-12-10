// task-batch-tree - n-task society batch DAG for Omega's RSI runner.
//
// RESEARCH:
// - Nature/organization: a society handles many simultaneous niches by assigning
//   semi-autonomous teams to cells, then sharing reusable adaptations across the
//   whole population. This matches the local single-society topology note:
//   one process, many logical lineage/task cells, shared memory/tools, isolated
//   certification.
// - Algorithm: AND-goal decomposition plus a DAG schedule. Each task cell is an
//   independent conjunctive goal; the optional synthesis node depends on every
//   cell. Kahn topological ordering gives a deterministic schedulable order.
// - Prior work spine: Nilsson AND/OR goal trees, Sacerdoti/NOAH and HTN planning,
//   Kahn topological sort, Hoare/Meyer contracts, and BSP/Pregel-style supersteps.
//   The component is pure: it does not execute, grade, read env, or mutate state.

import { artifactContractForProfile, taskBriefFromProfile, taskProfileId } from "./task-profile.mjs";

export const TASK_BATCH_TREE_PROTOCOL = "omega-task-batch-tree/v0";

const PROFILE_ROLES = {
  arc: "visual_program_solver",
  swe: "patch_engineer",
  tb2: "environment_solver",
  gaia: "research_answerer",
  finance: "numeric_fact_checker",
  labelled: "labelled_example_solver",
  prompt: "prompt_task_solver",
};

function cleanText(value, max = 100000) {
  if (value == null) return "";
  return String(value).replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim().slice(0, max);
}

function clampInt(value, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function stableHash(parts) {
  const s = (parts || []).map((p) => String(p)).join("|");
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function itemIdOf(item, fallback = "task") {
  if (!item || typeof item !== "object") return fallback;
  const direct = item.id || item.taskId || item.name;
  if (direct != null && String(direct).trim()) return cleanText(direct, 120);
  if (item._file != null && String(item._file).trim()) return cleanText(String(item._file).replace(/\.json$/i, ""), 120);
  return fallback;
}

export function taskBatchCellRef(item, ordinal = 1) {
  const profile = taskProfileId(item || "prompt");
  const benchmark = cleanText((item && item.benchmark) || profile, 80).toLowerCase() || profile;
  const taskId = itemIdOf(item, "task-" + ordinal);
  const contract = artifactContractForProfile(item || profile);
  return {
    profile,
    benchmark,
    taskId,
    key: benchmark + ":" + taskId,
    artifactKind: contract.artifactKind,
    deliverable: contract.description,
    readiness: contract.readiness,
    checker: contract.checker,
  };
}

function taskBriefOf(item, maxChars = 240) {
  try {
    return cleanText(taskBriefFromProfile(item, { maxChars }), maxChars);
  } catch {
    return cleanText((item && (item.prompt || item.objective || item.question || item.description || item.id || item._file)) || "", maxChars);
  }
}

function sameCell(a, b) {
  return !!a && !!b && a.benchmark === b.benchmark && a.taskId === b.taskId;
}

export function topoOrderTaskBatch(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const ids = nodes.map((n) => n && n.id).filter((id) => typeof id === "string" && id);
  if (ids.length !== nodes.length || new Set(ids).size !== ids.length) return [];
  const idSet = new Set(ids);
  const indeg = new Map(ids.map((id) => [id, 0]));
  const edges = new Map(ids.map((id) => [id, []]));
  for (const node of nodes) {
    const deps = Array.isArray(node.dependsOn) ? node.dependsOn : [];
    for (const dep of deps) {
      if (!idSet.has(dep) || dep === node.id) return [];
      indeg.set(node.id, indeg.get(node.id) + 1);
      edges.get(dep).push(node.id);
    }
  }
  const queue = ids.filter((id) => indeg.get(id) === 0);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const child of edges.get(id)) {
      indeg.set(child, indeg.get(child) - 1);
      if (indeg.get(child) === 0) queue.push(child);
    }
  }
  return order.length === nodes.length ? order : [];
}

export function validateTaskBatchTree(tree) {
  const errors = [];
  if (!tree || tree.protocol !== TASK_BATCH_TREE_PROTOCOL) errors.push("invalid protocol");
  if (!Array.isArray(tree && tree.cells) || tree.cells.length === 0) errors.push("batch must contain at least one cell");
  if (!Array.isArray(tree && tree.nodes) || tree.nodes.length === 0) errors.push("batch must contain nodes");
  const order = topoOrderTaskBatch(tree && tree.nodes);
  if (!order.length) errors.push("nodes must form a schedulable DAG");
  const currentCount = (tree && tree.cells || []).filter((c) => c.current).length;
  if (tree && tree.currentKey && currentCount !== 1) errors.push("current task must mark exactly one cell");
  const synthesis = tree && tree.nodes && tree.nodes.find((n) => n.kind === "batch-synthesis");
  if (synthesis) {
    const deps = new Set(synthesis.dependsOn || []);
    for (const cell of tree.cells || []) {
      if (!deps.has(cell.cellId)) errors.push("synthesis node must depend on every task cell");
    }
  }
  return { valid: errors.length === 0, errors, order };
}

export function buildTaskBatchTree({
  tasks = [],
  currentTask = null,
  width = tasks.length || 1,
  passNum = 0,
  generation = 0,
  lineageCount = 0,
  populationSlots = 1,
  priorResults = [],
  cellCapacity = null,
  perTaskCells = 1,
  includeSynthesis = true,
  executionMode = "task-isolated-pass@1",
  maxBriefChars = 240,
} = {}) {
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  const requestedWidth = clampInt(width, 1, Math.max(1, list.length || width || 1));
  const visible = list.slice(0, requestedWidth);
  const currentRef = currentTask ? taskBatchCellRef(currentTask, 1) : null;
  const capacityByKey = cellCapacity && cellCapacity.perTaskCellsByKey && typeof cellCapacity.perTaskCellsByKey === "object"
    ? cellCapacity.perTaskCellsByKey
    : {};
  const fallbackPerTaskCells = clampInt(perTaskCells, 1, 64);
  const cells = visible.map((item, i) => {
    const ref = taskBatchCellRef(item, i + 1);
    const cellId = "cell-" + (i + 1);
    const current = sameCell(ref, currentRef);
    const innerCellCount = clampInt(capacityByKey[ref.key] || fallbackPerTaskCells, 1, 64);
    return {
      ...ref,
      cellId,
      ordinal: i + 1,
      current,
      innerCellCount,
      logicalCellCount: innerCellCount,
      role: PROFILE_ROLES[ref.profile] || PROFILE_ROLES.prompt,
      passPolicy: "pass@1",
      brief: taskBriefOf(item, maxBriefChars),
      goal: "Solve task cell " + cellId + " (" + ref.key + ") and produce " + ref.deliverable + ".",
      verify: "Commit exactly one gradeable candidate, then let the " + ref.checker + " certify or reject it.",
    };
  });
  const nodes = cells.map((cell) => ({
    id: cell.cellId,
    kind: "task-cell",
    taskKey: cell.key,
    role: cell.role,
    dependsOn: [],
    goal: cell.goal,
    verify: cell.verify,
    passPolicy: cell.passPolicy,
  }));
  if (includeSynthesis && cells.length > 1) {
    nodes.push({
      id: "batch-synthesis",
      kind: "batch-synthesis",
      role: "society_integrator",
      dependsOn: cells.map((c) => c.cellId),
      goal: "Distill reusable methods, tools, and failure lessons across the task cells without copying answers.",
      verify: "Every task cell has its own oracle verdict; cross-cell learning is reusable method/tool/memory only.",
      passPolicy: "all-cells-certified",
    });
  }
  const order = topoOrderTaskBatch(nodes);
  const activeKeys = cells.map((c) => c.key);
  const dropped = list.slice(requestedWidth).map((item, i) => taskBatchCellRef(item, requestedWidth + i + 1));
  const currentCell = cells.find((c) => c.current) || null;
  const logicalCells = cells.reduce((sum, cell) => sum + Math.max(1, Number(cell.innerCellCount) || 1), 0);
  const minPerTaskCells = cells.length ? Math.min(...cells.map((cell) => Math.max(1, Number(cell.innerCellCount) || 1))) : 0;
  const maxPerTaskCells = cells.length ? Math.max(...cells.map((cell) => Math.max(1, Number(cell.innerCellCount) || 1))) : 0;
  return {
    protocol: TASK_BATCH_TREE_PROTOCOL,
    mode: "same-society-task-batch",
    executionMode,
    batchKey: "batch-" + stableHash([passNum, generation, ...activeKeys]),
    passNum: Number(passNum) || 0,
    generation: Number(generation) || 0,
    requestedWidth,
    width: cells.length,
    lineageCount: Math.max(0, Number(lineageCount) || 0),
    populationSlots: Math.max(1, Number(populationSlots) || 1),
    logicalCells,
    minPerTaskCells,
    maxPerTaskCells,
    cellCapacityProtocol: cellCapacity && cellCapacity.protocol || "",
    currentKey: currentCell ? currentCell.key : null,
    currentCellId: currentCell ? currentCell.cellId : null,
    activeKeys,
    cells,
    nodes,
    order,
    dropped,
    priorResults: (priorResults || []).slice(-8).map((r) => ({
      key: cleanText(r && r.key, 120),
      oracle: cleanText((r && r.oracle) || "unknown", 40),
      candidates: Number(r && r.candidates) || 0,
      lesson: cleanText(r && r.lesson, 240),
    })),
  };
}

export function taskBatchTreeStats(tree) {
  const cells = Array.isArray(tree && tree.cells) ? tree.cells : [];
  const nodes = Array.isArray(tree && tree.nodes) ? tree.nodes : [];
  const current = cells.find((c) => c.current) || null;
  const logicalCells = Number(tree && tree.logicalCells) || cells.reduce((sum, cell) => sum + Math.max(1, Number(cell && cell.innerCellCount) || 1), 0);
  return {
    protocol: TASK_BATCH_TREE_PROTOCOL,
    batchKey: tree && tree.batchKey || "",
    cells: cells.length,
    logicalCells,
    minPerTaskCells: Number(tree && tree.minPerTaskCells) || 0,
    maxPerTaskCells: Number(tree && tree.maxPerTaskCells) || 0,
    nodes: nodes.length,
    dropped: Array.isArray(tree && tree.dropped) ? tree.dropped.length : 0,
    currentKey: current ? current.key : null,
    executionMode: tree && tree.executionMode || "unknown",
    passPolicy: "pass@1-per-cell",
  };
}

export function renderTaskBatchTreePrompt(tree, currentTask) {
  if (!tree || !Array.isArray(tree.cells) || tree.cells.length <= 1) return "";
  const currentRef = currentTask ? taskBatchCellRef(currentTask, 1) : null;
  const cells = tree.cells.map((cell) => {
    const isCurrent = cell.current || sameCell(cell, currentRef);
    const mark = isCurrent ? "CURRENT" : "peer";
    const brief = cell.brief ? " brief=\"" + cell.brief.slice(0, 180).replace(/"/g, "'") + "\"" : "";
    return "- " + mark + " " + cell.cellId + " " + cell.key +
      " role=" + cell.role +
      " innerCells=" + Math.max(1, Number(cell.innerCellCount) || 1) +
      " deliverable=" + cell.artifactKind +
      " checker=\"" + cell.checker + "\"" +
      " policy=" + cell.passPolicy +
      brief;
  }).join("\n");
  const topology = "Topology order: " + (tree.order || []).join(" -> ");
  const results = (tree.priorResults || []).length
    ? "\nRecent cell verdicts in this society epoch:\n" + tree.priorResults.map((r) => "- " + r.key + " -> " + r.oracle + (r.lesson ? ": " + r.lesson : "")).join("\n")
    : "";
  const dropped = (tree.dropped || []).length
    ? "\nBounded window: " + tree.dropped.length + " queued task(s) are outside this active batch window."
    : "";
  return "\n\nTASK-BATCH TREE (" + TASK_BATCH_TREE_PROTOCOL + "):\n" +
    "This is the top-level n-task society tree for the active epoch. Each task cell is a verifiable sub-society node. " +
    "The current runner certifies one cell at a time with isolated oracle state, but the same society sees the active cells " +
    "so it can transfer reusable methods, tools, abstractions, and failure lessons. Do not copy an answer between cells.\n" +
    "Execution invariant: pass@1 per cell. Commit one gradeable candidate for the current cell, then yield to that cell's checker/oracle.\n" +
    "Logical cell capacity: " + cells.length + " active task cells x " + (tree.minPerTaskCells === tree.maxPerTaskCells ? tree.maxPerTaskCells : (tree.minPerTaskCells + "-" + tree.maxPerTaskCells)) + " inner cells per task = " + (tree.logicalCells || cells.length) + " logical cells.\n" +
    topology + "\n" +
    "Task cells:\n" + cells + results + dropped;
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass += 1; else { fail += 1; console.error("FAIL - " + name); } };
  const tree = buildTaskBatchTree({
    tasks: [
      { benchmark: "arc", _file: "abc123.json" },
      { profile: "prompt", id: "build-widget", prompt: "Build a small widget" },
      { profile: "labelled", id: "qa-1", expected: "42", prompt: "What is six times seven?" },
    ],
    currentTask: { benchmark: "arc", id: "abc123" },
    width: 3,
    passNum: 2,
    generation: 7,
    lineageCount: 5,
    populationSlots: 20,
    perTaskCells: 8,
  });
  const v = validateTaskBatchTree(tree);
  ok("valid DAG", v.valid && v.order.length === 4);
  ok("marks current ARC file cell", tree.currentKey === "arc:abc123" && tree.cells[0].current);
  ok("creates one node per task plus synthesis", tree.nodes.length === 4 && tree.nodes[3].id === "batch-synthesis");
  ok("tracks logical inner cells per task", tree.logicalCells === 24 && taskBatchTreeStats(tree).maxPerTaskCells === 8);
  ok("prompt is profile-neutral", renderTaskBatchTreePrompt(tree, { benchmark: "arc", id: "abc123" }).includes("pass@1 per cell"));
  ok("stats expose pass policy", taskBatchTreeStats(tree).passPolicy === "pass@1-per-cell");
  const capped = buildTaskBatchTree({ tasks: tree.cells, width: 2, currentTask: tree.cells[1] });
  ok("bounded window reports dropped tasks", capped.cells.length === 2 && capped.dropped.length === 1);
  const bad = validateTaskBatchTree({ protocol: TASK_BATCH_TREE_PROTOCOL, cells: [{ cellId: "cell-1" }], nodes: [{ id: "n1", dependsOn: ["missing"] }] });
  ok("rejects dangling DAG", !bad.valid);
  console.log("[task-batch-tree-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exit(1);
}

if (process.argv.includes("--selftest")) runSelftest();
