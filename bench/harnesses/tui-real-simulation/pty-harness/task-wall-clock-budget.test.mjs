import assert from "node:assert/strict";
import test from "node:test";
import {
  ENVIRONMENT_PROVISIONING_BUDGET_MS,
  LONG_RUNNING_FLOOR_MS,
  declaresProvisionedEnvironment,
  familyDefaultBudgets,
  resolveTaskTimeoutMs,
  workShapeBudgetMs,
} from "./task-wall-clock-budget.mjs";

// The historical flat ladder this module replaces, kept verbatim so every
// assertion below is a real before/after and not a restatement of the new code.
function flatLadderMs(task) {
  if (task.timeout || task.timeoutMs) return Number(task.timeout ?? task.timeoutMs);
  if (task.longRunning) return 230_000;
  if (task.category === "render") return 90_000;
  if (task.category === "tool-call") return 150_000;
  return 180_000;
}

const repoFix = {
  id: "swebench-django__django-16657",
  family: "swe-bench",
  category: "coding",
  longRunning: true,
  swebench: { instanceId: "django__django-16657", repo: "django/django", baseCommit: "a4bac15d" },
};
const webSearch = { id: "browsecomp-26", family: "browsecomp", category: "research", longRunning: true, timeout: 230_000 };
const verifiedRepoFix = {
  id: "swe-bench-verified-sympy__sympy-20590",
  family: "swe-bench-verified",
  category: "coding",
  longRunning: true,
  timeout: 230_000,
  swebench: { repo: "sympy/sympy", baseCommit: "cffd4e0f8" },
};

test("a declared execution environment is detected structurally, not by family", () => {
  assert.equal(declaresProvisionedEnvironment(repoFix), true);
  assert.equal(declaresProvisionedEnvironment(webSearch), false);
  // Any task carrying the same declared contract qualifies, whatever produced it.
  assert.equal(declaresProvisionedEnvironment({ evaluator: { dockerImage: "ghcr.io/x/y:1" } }), true);
  assert.equal(declaresProvisionedEnvironment({ meta: { base_commit: "abc123" } }), true);
  assert.equal(declaresProvisionedEnvironment({ meta: { repo: "   " } }), false);
  assert.equal(declaresProvisionedEnvironment(null), false);
});

test("a repository fix is not budgeted like a web search", () => {
  assert.equal(workShapeBudgetMs(repoFix), 540_000);
  assert.equal(workShapeBudgetMs(webSearch), 300_000);
  assert.ok(workShapeBudgetMs(repoFix) > workShapeBudgetMs(webSearch));
  // The flat ladder gave both the identical number. That was the defect.
  assert.equal(flatLadderMs({ ...repoFix, timeout: undefined }), 230_000);
});

test("longRunning is a floor, never a cap", () => {
  const shortCategory = { family: "tau2-telecom", category: "tool-call", longRunning: true };
  assert.equal(workShapeBudgetMs(shortCategory), LONG_RUNNING_FLOOR_MS);
  assert.equal(workShapeBudgetMs({ family: "x", category: "tool-call" }), 150_000);
  assert.equal(workShapeBudgetMs({ family: "x", category: "render" }), 90_000);
  assert.equal(workShapeBudgetMs({ family: "x", category: "not-a-category" }), 180_000);
  assert.equal(
    workShapeBudgetMs({ category: "terminal", evaluator: { dockerImage: "i" } }),
    600_000 + ENVIRONMENT_PROVISIONING_BUDGET_MS,
  );
});

test("a family-wide default is a harness default and may be raised; a per-task budget is a contract and wins", () => {
  // Uniform across the family => harness default.
  const uniformFamily = [webSearch, { ...webSearch, id: "browsecomp-27" }, { ...webSearch, id: "browsecomp-28" }];
  // Varies across the family => each value came from that task's own source material.
  const perTaskFamily = [
    { id: "tb-1", family: "terminal-bench", category: "terminal", longRunning: true, timeout: 300_000 },
    { id: "tb-2", family: "terminal-bench", category: "terminal", longRunning: true, timeout: 3_600_000 },
  ];
  const defaults = familyDefaultBudgets([...uniformFamily, ...perTaskFamily, verifiedRepoFix]);

  assert.equal(defaults.get("browsecomp"), 230_000);
  assert.equal(defaults.has("terminal-bench"), false);

  // Raised to its work shape…
  assert.equal(resolveTaskTimeoutMs(webSearch, defaults), 300_000);
  assert.equal(resolveTaskTimeoutMs(verifiedRepoFix, defaults), 540_000);
  // …but a per-task contract is never touched, in EITHER direction.
  assert.equal(resolveTaskTimeoutMs(perTaskFamily[0], defaults), 300_000);
  assert.equal(resolveTaskTimeoutMs(perTaskFamily[1], defaults), 3_600_000);
});

test("no task can ever lose clock relative to the flat ladder", () => {
  const corpus = [
    repoFix,
    webSearch,
    verifiedRepoFix,
    { id: "bfcl-1", family: "bfcl", category: "tool-call", timeout: 120_000 },
    { id: "bfcl-2", family: "bfcl", category: "tool-call", timeout: 120_000 },
    { id: "tool-1", family: "toolathlon", category: "tool-use", longRunning: true, timeout: 1_800_000 },
    { id: "tool-2", family: "toolathlon", category: "tool-use", longRunning: true, timeout: 1_800_000 },
    { id: "tb-1", family: "terminal-bench", category: "terminal", longRunning: true, timeout: 300_000 },
    { id: "tb-2", family: "terminal-bench", category: "terminal", longRunning: true, timeout: 3_600_000 },
    { id: "render-1", family: "r", category: "render" },
  ];
  const defaults = familyDefaultBudgets(corpus);
  for (const task of corpus) {
    assert.ok(
      resolveTaskTimeoutMs(task, defaults) >= flatLadderMs(task),
      `${task.id} lost clock: ${resolveTaskTimeoutMs(task, defaults)} < ${flatLadderMs(task)}`,
    );
  }
  // A generous per-task contract is preserved exactly.
  assert.equal(resolveTaskTimeoutMs(corpus[5], defaults), 1_800_000);
});

test("with no corpus context every declared budget is treated as a contract", () => {
  // Degrades to the pre-existing "declared wins" behaviour rather than guessing.
  assert.equal(resolveTaskTimeoutMs(webSearch), 230_000);
  assert.equal(resolveTaskTimeoutMs(repoFix), 540_000);
  assert.equal(resolveTaskTimeoutMs({ category: "coding", timeout: 0 }), 240_000);
  assert.equal(resolveTaskTimeoutMs({ category: "coding", timeout: -5 }), 240_000);
});
