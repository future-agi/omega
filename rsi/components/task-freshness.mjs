// Task identity/freshness helpers for async worker cleanup.
// Workers can outlive the task that spawned them; post-return mutation must only
// happen when the task context is still the same benchmark/id.

export const TASK_FRESHNESS_PROTOCOL = "omega-task-freshness/v0";

export function taskIdentity(task) {
  const benchmark = String((task && task.benchmark) || "").trim();
  const id = String((task && task.id) || (task && task._file) || "").trim();
  return benchmark && id ? benchmark + ":" + id : "";
}

export function sameTaskIdentity(a, b) {
  const ak = taskIdentity(a);
  const bk = taskIdentity(b);
  return !!ak && ak === bk;
}

export function taskFreshness(expectedTask, currentTask) {
  const expected = taskIdentity(expectedTask);
  const current = taskIdentity(currentTask);
  return {
    fresh: !!expected && expected === current,
    stale: !!expected && !!current && expected !== current,
    expected,
    current,
  };
}

export function taskFreshnessRuntimeSummary({ expectedTask, currentTask, previousTaskKey = "", source = "task-start" } = {}) {
  const freshness = taskFreshness(expectedTask, currentTask);
  const previous = String(previousTaskKey || "").trim();
  return {
    protocol: TASK_FRESHNESS_PROTOCOL,
    source: String(source || "task-start"),
    expectedTaskKey: freshness.expected,
    currentTaskKey: freshness.current,
    previousTaskKey: previous,
    fresh: freshness.fresh,
    stale: freshness.stale,
    rotatedSincePrevious: !!previous && !!freshness.current && previous !== freshness.current,
  };
}

export function runTaskFreshnessSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass++;
    else {
      fail++;
      console.error("FAIL " + name);
    }
  };
  const a = { benchmark: "arc", id: "a" };
  const a2 = { benchmark: "arc", id: "a" };
  const b = { benchmark: "arc", id: "b" };
  ok("identity", taskIdentity(a) === "arc:a");
  ok("same task", sameTaskIdentity(a, a2) === true);
  ok("different id", sameTaskIdentity(a, b) === false);
  ok("missing task is never fresh", sameTaskIdentity(a, null) === false);
  ok("freshness fresh", taskFreshness(a, a2).fresh === true);
  ok("freshness stale", taskFreshness(a, b).stale === true);
  ok("runtime summary records previous rotation", (() => {
    const s = taskFreshnessRuntimeSummary({ expectedTask: b, currentTask: b, previousTaskKey: "arc:a" });
    return s.protocol === TASK_FRESHNESS_PROTOCOL && s.fresh === true && s.rotatedSincePrevious === true && s.previousTaskKey === "arc:a";
  })());
  ok("runtime summary reports stale worker identity", (() => {
    const s = taskFreshnessRuntimeSummary({ expectedTask: a, currentTask: b, previousTaskKey: "arc:a" });
    return s.stale === true && s.expectedTaskKey === "arc:a" && s.currentTaskKey === "arc:b";
  })());
  console.log("task-freshness selftest: " + pass + " passed, " + fail + " failed");
  return fail === 0;
}

if (import.meta.url === "file://" + process.argv[1] && process.argv.includes("--selftest")) {
  process.exit(runTaskFreshnessSelftest() ? 0 : 1);
}
