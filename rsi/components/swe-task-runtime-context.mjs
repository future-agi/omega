#!/usr/bin/env node
// swe-task-runtime-context - bind SWE tools to the active task and rehydrate hidden runtime fields.
//
// Member prompts can mention an optional instance_id, but inside a bound task cell the current task is
// authoritative. This component prevents a model-supplied instance_id from detaching run_command from
// the task being solved, and restores adapter-only runtime fields when an org path has stripped them.

import { fileURLToPath } from "node:url";

export const SWE_TASK_RUNTIME_CONTEXT_PROTOCOL = "omega-swe-task-runtime-context/v0";

export const SWE_TASK_RUNTIME_FIELDS = Object.freeze([
  "id",
  "repo",
  "base",
  "_image",
]);

export const SWE_TASK_HIDDEN_RUNTIME_FIELDS = Object.freeze([
  "_f2p",
  "_p2p",
  "_image",
  "_setup",
  "_tests",
  "_gold",
]);

function clean(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function unique(values = []) {
  return [...new Set((Array.isArray(values) ? values : []).map((x) => clean(x, 200)).filter(Boolean))];
}

function hasOwnObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function missingFields(task, fields = SWE_TASK_RUNTIME_FIELDS) {
  if (!hasOwnObject(task)) return unique(fields);
  return unique(fields).filter((field) => task[field] == null || task[field] === "");
}

function loadCatalog(loadTasks) {
  if (typeof loadTasks !== "function") return { rows: [], error: "" };
  try {
    const rows = loadTasks();
    return { rows: Array.isArray(rows) ? rows.filter(hasOwnObject) : [], error: "" };
  } catch (e) {
    return { rows: [], error: clean(e && e.message ? e.message : e, 240) };
  }
}

function findCatalogTask(rows, id) {
  const needle = clean(id, 240);
  if (!needle || !Array.isArray(rows) || !rows.length) return null;
  const exact = rows.find((row) => clean(row && row.id, 240) === needle);
  if (exact) return exact;
  if (needle.length < 12) return null;
  const matches = rows.filter((row) => {
    const rowId = clean(row && row.id, 240);
    return rowId.includes(needle) || needle.includes(rowId);
  });
  return matches.length === 1 ? matches[0] : null;
}

function mergeTask(catalogTask, currentTask) {
  if (!hasOwnObject(catalogTask)) return hasOwnObject(currentTask) ? { ...currentTask } : null;
  if (!hasOwnObject(currentTask)) return { ...catalogTask };
  const merged = { ...catalogTask, ...currentTask };
  for (const field of SWE_TASK_HIDDEN_RUNTIME_FIELDS) {
    if ((merged[field] == null || merged[field] === "") && catalogTask[field] != null) {
      merged[field] = catalogTask[field];
    }
  }
  for (const field of ["repo", "base", "benchmark"]) {
    if ((merged[field] == null || merged[field] === "") && catalogTask[field] != null) {
      merged[field] = catalogTask[field];
    }
  }
  return merged;
}

export function selectSweTaskRuntimeContext({
  currentTask = null,
  instanceId = "",
  loadTasks = null,
  preferCurrentTask = true,
  requiredFields = SWE_TASK_RUNTIME_FIELDS,
} = {}) {
  const requestedInstanceId = clean(instanceId, 240);
  const currentTaskId = clean(currentTask && currentTask.id, 240);
  const required = unique(requiredFields && requiredFields.length ? requiredFields : SWE_TASK_RUNTIME_FIELDS);
  const selectedByCurrent = !!(preferCurrentTask && currentTaskId);
  const selectedId = selectedByCurrent ? currentTaskId : requestedInstanceId;
  let selected = selectedByCurrent ? currentTask : null;
  let catalogRows = [];
  let catalogError = "";
  let catalogMatch = null;
  let rehydrated = false;

  if ((!selected && selectedId) || missingFields(selected, required).length) {
    const catalog = loadCatalog(loadTasks);
    catalogRows = catalog.rows;
    catalogError = catalog.error;
    catalogMatch = findCatalogTask(catalogRows, selectedId);
    if (catalogMatch) {
      selected = selected ? mergeTask(catalogMatch, selected) : { ...catalogMatch };
      rehydrated = true;
    }
  }

  const missing = missingFields(selected, required);
  const taskId = clean(selected && selected.id, 240);
  const ignoredInstanceId = !!(selectedByCurrent && requestedInstanceId && requestedInstanceId !== currentTaskId);
  const runtimeContextReady = !!(taskId && missing.length === 0);
  return {
    protocol: SWE_TASK_RUNTIME_CONTEXT_PROTOCOL,
    ok: runtimeContextReady,
    runtimeContextReady,
    task: selected || null,
    taskId,
    requestedInstanceId,
    currentTaskId,
    ignoredInstanceId,
    rehydrated,
    catalogRows: catalogRows.length,
    catalogError,
    missing,
    requiredFields: required,
    reason: runtimeContextReady
      ? (rehydrated ? "runtime-context-rehydrated" : "runtime-context-ready")
      : (!taskId ? "no-swe-task-context" : "missing-swe-runtime-fields"),
  };
}

export function runSweTaskRuntimeContextSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[swe-task-runtime-context-selftest] FAIL " + name);
    }
  };

  const full = {
    id: "repo__project-abcdef1234567890",
    benchmark: "swe",
    repo: "repo/project",
    base: "abc123",
    problem: "fix issue",
    _image: "project:abcdef",
    _setup: "setup",
    _tests: "[]",
    _f2p: "[]",
    _p2p: "[]",
    _gold: "diff --git a/x b/x\n",
  };
  const loadTasks = () => [full];
  const stripped = { id: full.id, benchmark: "swe", repo: full.repo, base: full.base, problem: full.problem };

  const direct = selectSweTaskRuntimeContext({ currentTask: full, instanceId: "", loadTasks });
  ok("complete current task is ready without rehydrate", direct.runtimeContextReady && !direct.rehydrated && direct.task._image === full._image);

  const rehydrated = selectSweTaskRuntimeContext({ currentTask: stripped, loadTasks });
  ok("stripped current task rehydrates hidden runtime fields", rehydrated.runtimeContextReady && rehydrated.rehydrated && rehydrated.task._image === full._image);

  const mismatch = selectSweTaskRuntimeContext({ currentTask: stripped, instanceId: "different-task-id", loadTasks });
  ok("bound current task wins over mismatched instance_id", mismatch.runtimeContextReady && mismatch.ignoredInstanceId && mismatch.task.id === full.id);

  const requested = selectSweTaskRuntimeContext({ currentTask: null, instanceId: full.id, loadTasks });
  ok("requested instance id loads task without current task", requested.runtimeContextReady && requested.rehydrated && requested.task.repo === full.repo);

  const partial = selectSweTaskRuntimeContext({ currentTask: null, instanceId: "abcdef1234567890", loadTasks });
  ok("unique long substring can resolve catalog task", partial.runtimeContextReady && partial.task.id === full.id);

  const missing = selectSweTaskRuntimeContext({ currentTask: stripped, loadTasks: null });
  ok("missing loader fails closed when runtime fields are absent", !missing.runtimeContextReady && missing.missing.includes("_image"));

  const repoOnly = selectSweTaskRuntimeContext({ currentTask: stripped, loadTasks: null, requiredFields: ["id", "repo", "base"] });
  ok("repo-only context can be ready without docker image", repoOnly.runtimeContextReady && repoOnly.reason === "runtime-context-ready");

  console.log("[swe-task-runtime-context-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSweTaskRuntimeContextSelftest() ? 0 : 1;
}
