// Per-task wall-clock budget policy for the PTY benchmark selection layer.
//
// ONE concern: how much clock a task gets, given the work shape it declares and
// the corpus it came from. No selection, no I/O, no benchmark names — pure
// policy, so it can be audited across a whole corpus without running anything.
//
// ---------------------------------------------------------------------------
// Wall-clock ladder.
//
// DEFECT this replaces. `longRunning` — one boolean — collapsed every task that
// is not a one-shot render into a single flat 230 000 ms. A repository-scale
// code fix (clone, check out a historical base commit, build an environment,
// edit, run the project's own test suite) was therefore budgeted exactly like a
// web search. Measured on the corpus-10k campaign: `swebench-django-16657`
// produced a 2 824-byte patch that the OFFICIAL SWE-bench hidden tests PASSED
// (29 tests, status 0) and was scored `timeout`; `swebench-django-12556` the
// same; nineteen attempts in total ended on the clock.
//
// The ladder below is keyed on the WORK SHAPE the task declares — its category,
// and whether it must materialise an execution environment before any task work
// can begin. There is no family, benchmark or task id in this function, and a
// future corpus that declares the same shape gets the same budget.
//
// `longRunning` is now a FLOOR, not a value: it can only raise a budget, never
// cap one. No task can lose clock relative to the flat ladder.
export const CATEGORY_BUDGET_MS = Object.freeze({
  render: 90_000,
  "tool-call": 150_000,
  "tool-use": 300_000,
  research: 300_000,
  browser: 300_000,
  coding: 240_000,
  terminal: 600_000,
});
export const DEFAULT_BUDGET_MS = 180_000;
// A task that must MATERIALISE an execution environment before it can do any
// task work spends a fixed share of its clock before the first useful tool call.
// That provisioning cost is a property of the task's own declared contract.
export const ENVIRONMENT_PROVISIONING_BUDGET_MS = 300_000;
// The historical flat value, kept only as the `longRunning` floor.
export const LONG_RUNNING_FLOOR_MS = 230_000;

// Declared-contract keys that mean "before the agent can act, something must be
// checked out, pulled or built". Structural, not nominal: any task object (or
// any single task-declared metadata object one level down) carrying one of these
// is provisioned, whatever benchmark produced it.
const ENVIRONMENT_PROVISIONING_KEYS = Object.freeze([
  "repo",
  "repository",
  "baseCommit",
  "base_commit",
  "environmentSetupCommit",
  "environment_setup_commit",
  "dockerImage",
  "docker_image",
]);

export function declaresProvisionedEnvironment(task) {
  if (task === null || typeof task !== "object") return false;
  const scopes = [task, ...Object.values(task).filter(
    (value) => value !== null && typeof value === "object" && !Array.isArray(value),
  )];
  return scopes.some((scope) => ENVIRONMENT_PROVISIONING_KEYS.some(
    (key) => typeof scope?.[key] === "string" && scope[key].trim().length > 0,
  ));
}

export function workShapeBudgetMs(task) {
  const base = CATEGORY_BUDGET_MS[String(task?.category ?? "")] ?? DEFAULT_BUDGET_MS;
  const budget = base + (declaresProvisionedEnvironment(task) ? ENVIRONMENT_PROVISIONING_BUDGET_MS : 0);
  return task?.longRunning === true ? Math.max(budget, LONG_RUNNING_FLOOR_MS) : budget;
}

/**
 * Which declared budgets are a HARNESS DEFAULT rather than a benchmark contract.
 *
 * The corpus persists a RESOLVED wall clock per task, so the ladder above is not actually a policy
 * for most families — it is a number frozen at corpus-build time, and the corpus cannot be rebuilt to
 * change it (the durable-attempt fingerprint binds `sourceCorpusSha256`, so a rebuild orphans every
 * completed attempt). Two of those frozen numbers say in their own source comments where they came
 * from: `browsecomp-corpus.mjs` — "Matches select-batch timeoutFor(longRunning)" — and
 * `swe-bench-verified-corpus.mjs` — "Matches select-batch timeoutFor(longRunning) so scheduling
 * parity … is explicit rather than implied". They are copies of the flat ladder, not published limits.
 *
 * The discriminator is structural and needs no rebuild: a budget declared IDENTICALLY by every task
 * in a family is one number somebody typed for the whole family; a budget that VARIES across a family
 * came from each task's own source material and is a contract. On corpus-10k that separates cleanly —
 * `terminal-bench` carries nine distinct budgets (each task's `agentTimeoutSec`) and every other
 * family carries exactly one. A per-task contract therefore still wins outright and Terminal-Bench's
 * graded agent timeout is untouched; a family default may only be RAISED to the work-shape floor,
 * never lowered, so no task loses clock either.
 */
export function familyDefaultBudgets(allTasks) {
  const byFamily = new Map();
  for (const task of allTasks) {
    const family = String(task?.family ?? "");
    const declared = Number(task?.timeout ?? task?.timeoutMs);
    if (!byFamily.has(family)) byFamily.set(family, new Set());
    byFamily.get(family).add(Number.isFinite(declared) && declared > 0 ? declared : 0);
  }
  const defaults = new Map();
  for (const [family, values] of byFamily) {
    if (values.size !== 1) continue;
    const [only] = [...values];
    if (only > 0) defaults.set(family, only);
  }
  return defaults;
}

/**
 * Resolve one task's wall clock against the corpus it came from.
 *
 * `familyDefaults` is the map from `familyDefaultBudgets(corpusTasks)`. Omitting it degrades to
 * "every declared budget is a per-task contract", i.e. the pre-existing declared-wins behaviour.
 */
export function resolveTaskTimeoutMs(task, familyDefaults = new Map()) {
  const declared = Number(task?.timeout ?? task?.timeoutMs);
  const shapeMs = workShapeBudgetMs(task);
  if (!Number.isFinite(declared) || declared <= 0) return shapeMs;
  const familyDefault = familyDefaults.get(String(task?.family ?? ""));
  // A per-task benchmark contract wins outright; a family-wide default is floored by work shape.
  return familyDefault === declared ? Math.max(declared, shapeMs) : declared;
}
