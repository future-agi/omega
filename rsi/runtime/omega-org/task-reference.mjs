// task-reference - reference data leaves the task object at load time (C3b step 2a).
//
// A task's reference data is what a grade compares against:
//   arc      the test outputs (test[i].output); the train pairs stay on the task (members must see them), and a copy
//            goes with the reference so the train check uses the service's copy, not one a module could edit
//   gaia     _gold
//   finance  _gold and _rubric
// referenceFreeTask(task) removes those fields from the task object IN PLACE (so every holder of the object sees the
// same reference-free task), registers them with the grading service (grading-client.mjs register) and sets
// task.referenceHandle, the only thing the runner keeps. The runner calls it where tasks enter the process: the adapter
// load() (referenceStrippingAdapter), every ARC task file read (loadArcTaskFile), and every CURRENT_TASK setter. So the
// task object that workers and every editable module receive (society-genome-runtime.mjs included) carries no
// reference field. When grading is unavailable the fields are still removed and the handle is null: the oracle router
// then reports a skip for that task, never a pass or a fail.
// SWE-bench and Terminal-Bench (C3b 2b2) lose their reference fields the same way: SWE the hidden test ids (_f2p, _p2p),
// the test files to run (_tests), the setup command (_setup) and the gold patch (_gold); TB2 the tests directory and its
// file digests (_tests, _testFiles), the solution directory (_gold) and the task directory (_taskDir). Their grade needs
// docker, so the runner's grading service does not hold them: register(reference, location) hands them to the grading
// client's reference holder (grading-client.mjs), which gives them back only to the oracle router's swe and tb2 branches
// (harnessTaskView), for the adapters' oracles. The visible fields (repo, base commit, image, workdir, limits) stay: the
// member tools need them.
// The runner still READS the dataset files at load (the adapters' load(), loadArcTaskFile below) and hands the reference
// to the grading service here; the promote gate builds the same reference from the same files with taskReference()
// (rsi/runtime/gate-grading.mjs) and never takes the runner's.

import { readFileSync } from "node:fs";
import { sweReference, tb2Reference } from "../harness-tasks.mjs";

export const TASK_REFERENCE_PROTOCOL = "omega-task-reference/v1";
export const REFERENCE_FIELDS = Object.freeze({
  arc: Object.freeze(["test[].output"]),
  gaia: Object.freeze(["_gold"]),
  finance: Object.freeze(["_gold", "_rubric"]),
  swe: Object.freeze(["_f2p", "_p2p", "_tests", "_setup", "_gold"]),
  tb2: Object.freeze(["_tests", "_testFiles", "_gold", "_taskDir"]),
});
const COVERED = Object.freeze(["arc", "gaia", "finance", "swe", "tb2"]);

// Captured when the runner imports this module (second, before any editable module), and the benchmark id is matched
// exactly as the oracle router routes it (ORACLES[task.benchmark]), with no string method a module could replace.
const HAS_OWN = Object.hasOwn;
const IS_ARRAY = Array.isArray;
const own = (object, key) => HAS_OWN(object, key);
const benchmarkOf = (task) => (task && typeof task.benchmark === "string" ? task.benchmark : "");

/** The reference fields a task object still carries (empty for a reference-free task or an uncovered benchmark). */
export function taskReferenceFields(task) {
  if (!task || typeof task !== "object") return [];
  const benchmark = benchmarkOf(task);
  if (benchmark === "arc") {
    const tests = IS_ARRAY(task.test) ? task.test : [];
    return tests.some((pair) => pair && typeof pair === "object" && own(pair, "output")) ? ["test[].output"] : [];
  }
  if (benchmark === "gaia" || benchmark === "finance") return ["_gold", "_rubric"].filter((key) => own(task, key));
  if (benchmark === "swe" || benchmark === "tb2") return REFERENCE_FIELDS[benchmark].filter((key) => own(task, key));
  return [];
}

/** The reference data of a task object that still carries it (null for a benchmark this module does not cover). */
export function taskReference(task) {
  const benchmark = benchmarkOf(task);
  if (benchmark === "arc") {
    const tests = IS_ARRAY(task.test) ? task.test : [];
    return {
      benchmark: "arc",
      id: String(task.id),
      train: IS_ARRAY(task.train) ? task.train.map((pair) => ({ input: pair && pair.input, output: pair && pair.output })) : [],
      testOutputs: tests.map((pair) => (pair && own(pair, "output") ? pair.output : null)),
    };
  }
  if (benchmark === "gaia") return { benchmark: "gaia", id: String(task.id), gold: task._gold == null ? null : task._gold };
  if (benchmark === "finance") {
    return {
      benchmark: "finance",
      id: String(task.id),
      gold: task._gold == null ? null : task._gold,
      rubric: task._rubric == null ? null : task._rubric,
    };
  }
  if (benchmark === "swe") return sweReference(task);
  if (benchmark === "tb2") return tb2Reference(task);
  return null;
}

/** Where a harness reference's files are (not part of the reference or its handle): TB2's tests directory. */
export function taskReferenceLocation(task) {
  if (benchmarkOf(task) === "tb2") return { testsDir: typeof task._tests === "string" ? task._tests : null };
  return null;
}

/**
 * register(reference, location) -> handle | null (the grading client). Returns the helpers the runner wires in at its
 * load sites.
 */
export function createTaskReferences({ register } = {}) {
  if (typeof register !== "function") throw new TypeError("task references need the grading client's register()");

  function referenceFreeTask(task) {
    if (!task || typeof task !== "object") return task;
    const benchmark = benchmarkOf(task);
    if (!COVERED.includes(benchmark)) return task;
    if (own(task, "referenceHandle") && !taskReferenceFields(task).length) return task;
    const reference = taskReference(task);
    const location = taskReferenceLocation(task);
    let handle = null;
    try { handle = register(reference, location) || null; } catch { handle = null; }
    if (benchmark === "arc") {
      if (IS_ARRAY(task.test)) task.test = task.test.map((pair) => ({ input: pair && pair.input }));
    } else {
      for (const key of REFERENCE_FIELDS[benchmark === "gaia" ? "finance" : benchmark]) delete task[key];
    }
    task.referenceHandle = handle;
    return task;
  }

  function referenceFreeTasks(list) {
    if (!IS_ARRAY(list)) return list;
    for (const task of list) referenceFreeTask(task);
    return list;
  }

  /** The ARC task object the runner has always built from a task file, without its test outputs. */
  function loadArcTaskFile(arcDir, file) {
    const raw = JSON.parse(readFileSync(arcDir + "/" + file, "utf8"));
    return referenceFreeTask({ benchmark: "arc", id: String(file).replace(".json", ""), train: raw.train, test: raw.test });
  }

  /** The adapter with load() returning reference-free tasks (every other export unchanged). */
  function referenceStrippingAdapter(adapter) {
    if (!adapter || typeof adapter.load !== "function") return adapter;
    const load = adapter.load;
    return Object.freeze({ ...adapter, load: (...args) => referenceFreeTasks(load(...args)) });
  }

  return { referenceFreeTask, referenceFreeTasks, loadArcTaskFile, referenceStrippingAdapter };
}
