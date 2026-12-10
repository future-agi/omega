// elastic-task-tree - adaptive expansion hints for Omega's same-society task tree.
//
// This component stays pure: it decides which extra reasoning/verification
// branches a society should expose, but it does not execute tasks, mutate source,
// or grade answers. omega-org owns execution and oracle isolation.

export const ELASTIC_TASK_TREE_PROTOCOL = "omega-elastic-task-tree/v0";

const VALID_DECOMP_ROLES = new Set(["explore", "implement", "test", "fix", "package", "review"]);

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function clampInt(value, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function taskBenchmark(task) {
  return cleanText(task && task.benchmark, 80).toLowerCase();
}

function taskId(task) {
  return cleanText((task && (task.id || task.taskId || task.name || task._file)) || "task", 160).replace(/\.json$/i, "");
}

function taskKey(task) {
  const bench = taskBenchmark(task) || "unknown";
  return bench + ":" + taskId(task);
}

function node(id, role, goal, verify, dependsOn = [], specialty = "") {
  const safeRole = VALID_DECOMP_ROLES.has(role) ? role : "explore";
  return {
    id,
    role: safeRole,
    specialty: cleanText(specialty || role, 80),
    goal: cleanText(goal, 1000),
    verify: cleanText(verify, 1000),
    dependsOn: Array.isArray(dependsOn) ? dependsOn.filter(Boolean) : [],
  };
}

export function elasticPressureForTask({ task = null, priorResults = [] } = {}) {
  const key = task ? taskKey(task) : "";
  const rows = (Array.isArray(priorResults) ? priorResults : []).slice(-12);
  let failures = 0;
  let emptyCandidates = 0;
  for (const row of rows) {
    const rowKey = cleanText(row && row.key, 200);
    if (key && rowKey && rowKey !== key && !rowKey.startsWith(taskBenchmark(task) + ":")) continue;
    const oracle = cleanText(row && row.oracle, 40).toLowerCase();
    if (oracle === "fail" || oracle === "skip" || oracle === "unknown") failures += 1;
    if (Number(row && row.candidates) === 0) emptyCandidates += 1;
  }
  return {
    failures,
    emptyCandidates,
    pressure: Math.min(3, failures + emptyCandidates),
  };
}

export function elasticDecompositionForTask({
  task = null,
  brief = "",
  populationSlots = 1,
  lineageCount = 0,
  priorResults = [],
} = {}) {
  const bench = taskBenchmark(task);
  const pressure = elasticPressureForTask({ task, priorResults }).pressure;
  const capacity = Math.max(Number(populationSlots) || 1, Number(lineageCount) || 0);
  const grow = capacity >= 8 || pressure > 0;
  const briefText = cleanText(brief, 500).toLowerCase();

  if (bench === "tb2") {
    const order = grow ? ["n1", "n2", "n3", "n4", "n5", "n6"] : ["n1", "n2", "n3", "n4"];
    const subtasks = [
      node("n1", "explore", "Inspect the live Terminal-Bench work container, task statement, files, and runnable commands without reading oracle-only solution files.", "The workdir, relevant files, command surface, and concrete success criterion are stated from terminal evidence.", [], "environment-cartographer"),
      node("n2", "implement", "Make the smallest concrete file/command changes in the live work container that should satisfy the success criterion.", "The changed files or commands exist in the work container; this is not a prose-only done signal.", ["n1"], "container-builder"),
      node("n3", "test", "Run the official verifier or task tests against the same work container and capture the real reward/output.", "The verifier/test output is present and tied to the current work container.", ["n2"], "verifier"),
      node("n4", "fix", "Use verifier output to repair the container, rerun the verifier, and preserve the smallest working change.", "A verifier failure is converted into a concrete repair attempt and rerun, or the passing result is preserved.", ["n2", "n3"], "repair-loop"),
    ];
    if (grow) {
      subtasks.push(
        node("n5", "package", "Extract the reusable recreate script, command sequence, or patch from the live container so the oracle can grade the actual work.", "The candidate artifact references the real work container state and is replayable by the TB2 checker.", ["n3", "n4"], "artifact-packager"),
        node("n6", "review", "Review the packaged artifact against the task and submit exactly one gradeable candidate through propose_solution.", "One candidate is submitted only after live work and verifier feedback.", ["n4", "n5"], "submit-reviewer"),
      );
    }
    const hardTaskHint = /javascript|js|html|filter|server|daemon|docker|package|install|compile|binary/.test(briefText);
    return {
      mode: "society",
      elastic: true,
      rationale: "Elastic TB2 tree: inspect live environment, modify it, verify, repair, package, and review. " +
        (grow ? "Capacity/pressure allows support branches." : "Low capacity keeps the tree compact.") +
        (hardTaskHint ? " Brief indicates a code/environment task, so verifier and packaging branches stay explicit." : ""),
      order,
      subtasks: grow ? subtasks : subtasks,
    };
  }

  if (bench === "swe") {
    const order = grow ? ["n1", "n2", "n3", "n4", "n5", "n6"] : ["n1", "n2", "n3", "n4", "n5"];
    const subtasks = [
      node("n1", "explore", "Localize the bug from the issue statement and repository with grep/read/list evidence; name the smallest plausible fix site.", "A specific file/function/code path is identified with evidence.", [], "bug-localizer"),
      node("n2", "implement", "Write the minimal unified diff that changes only source needed for the root cause.", "A complete unified diff exists with valid paths and hunks.", ["n1"], "patch-surgeon"),
      node("n3", "test", "Apply the patch in the real SWE environment, reproduce or target the bug, and run relevant tests with run_command.", "The patch has been tested in the environment and test output is captured.", ["n2"], "test-runner"),
      node("n4", "fix", "If tests fail or the reproduction is weak, repair the patch and rerun targeted tests until the evidence is meaningful.", "Verifier/test feedback is converted into a better patch or a concrete blocker.", ["n2", "n3"], "repair-loop"),
      node("n5", "review", "Review the final patch for scope, regression risk, and issue fit; submit exactly one patch candidate.", "One minimal, test-evidenced patch is submitted through propose_solution.", ["n3", "n4"], "reviewer"),
    ];
    if (grow) {
      subtasks.splice(4, 0,
        node("n5", "package", "Normalize the final diff, remove exploratory files, and ensure no test-only or unrelated changes are included.", "The final diff is minimal, applies cleanly, and excludes unrelated work.", ["n3", "n4"], "diff-packager"),
      );
      subtasks[subtasks.length - 1].id = "n6";
      subtasks[subtasks.length - 1].dependsOn = ["n4", "n5"];
    }
    return {
      mode: "society",
      elastic: true,
      rationale: "Elastic SWE tree: localize, patch, verify, repair, package when capacity allows, and review before submit.",
      order,
      subtasks,
    };
  }

  if (bench === "arc") {
    return {
      mode: "society",
      elastic: true,
      rationale: "Elastic ARC tree: keep compact but split hypothesis, implementation, alternate derivation, stress test, and review.",
      order: ["n1", "n2", "n3", "n4", "n5"],
      subtasks: [
        node("n1", "explore", "Analyze train pairs for object, color, size, symmetry, crop, count, and movement rules.", "A concrete transformation hypothesis is stated."),
        node("n2", "implement", "Write and run_python-test a complete def solve(grid) for the main hypothesis.", "The candidate is executed against all train pairs and submitted if it passes.", ["n1"]),
        node("n3", "fix", "Independently derive or repair with a different rule if any train pair fails.", "A repaired or alternate candidate is tested and submitted.", ["n1"]),
        node("n4", "test", "Stress-test candidates for overfit, output shape, and color edge cases.", "Specific failures are reported or the strongest candidate is identified.", ["n2", "n3"]),
        node("n5", "review", "Submit exactly one final solver for oracle grading.", "One executable def solve(grid) is queued.", ["n2", "n3", "n4"]),
      ],
    };
  }

  return null;
}

export function buildElasticTaskTree({
  batchTree = null,
  workboard = null,
  task = null,
  populationSlots = 1,
  lineageCount = 0,
  priorResults = [],
  env = process.env,
} = {}) {
  if (env && env.OMEGA_ORG_ELASTIC_TASK_TREE === "0") {
    return { protocol: ELASTIC_TASK_TREE_PROTOCOL, enabled: false, reason: "disabled" };
  }
  const cells = Array.isArray(batchTree && batchTree.cells) ? batchTree.cells : [];
  const active = Array.isArray(workboard && workboard.active) ? workboard.active : [];
  const pressure = elasticPressureForTask({ task, priorResults });
  const capacity = Math.max(1, Number(populationSlots) || 1, Number(lineageCount) || 0);
  const requestedMax = env && env.OMEGA_ORG_ELASTIC_TASK_MAX;
  const maxExpansion = requestedMax == null || requestedMax === ""
    ? Math.min(6, Math.max(1, capacity))
    : clampInt(requestedMax, 1, Math.max(1, capacity));
  const support = [];
  const bench = taskBenchmark(task);
  if (bench === "tb2" || bench === "swe") support.push("verification", "repair");
  if (pressure.pressure > 0) support.push("failure-analysis");
  if (capacity >= 8) support.push("tool-or-organ-proposal", "memory-transfer");
  const expansionCells = [...new Set(support)].slice(0, maxExpansion);
  return {
    protocol: ELASTIC_TASK_TREE_PROTOCOL,
    enabled: cells.length > 1 || expansionCells.length > 0,
    mode: "elastic-same-society-tree",
    currentKey: task ? taskKey(task) : "",
    capacity,
    populationSlots: Math.max(1, Number(populationSlots) || 1),
    lineageCount: Math.max(0, Number(lineageCount) || 0),
    pressure,
    activeTaskCells: active.length || cells.length,
    expansionCells,
    collapseRule: "collapse branches that produce no candidate/evidence after one pass; preserve oracle isolation per task cell",
    reason: expansionCells.length
      ? "capacity/pressure opened support branches"
      : "no support branches needed",
  };
}

export function renderElasticTaskTreePrompt(plan = {}) {
  if (!plan || !plan.enabled) return "";
  const expansions = (plan.expansionCells || []).length
    ? (plan.expansionCells || []).map((cell) => "- support " + cell).join("\n")
    : "- no extra support branches this pass";
  return "\n\nELASTIC TASK TREE (" + ELASTIC_TASK_TREE_PROTOCOL + "):\n" +
    "The task tree is allowed to grow or shrink inside the same society. Gradeable task cells remain oracle-isolated, " +
    "but the society may spawn temporary support branches for verification, repair, tool/organ proposals, and reusable memory. " +
    "Use these branches only when they help the current pass@1 cell produce evidence; collapse branches that do not produce a candidate or verifier signal.\n" +
    "Current cell: " + cleanText(plan.currentKey, 200) + "\n" +
    "Capacity: populationSlots=" + plan.populationSlots + " lineageCount=" + plan.lineageCount + " activeTaskCells=" + plan.activeTaskCells + "\n" +
    "Pressure: failures=" + (plan.pressure && plan.pressure.failures || 0) + " emptyCandidates=" + (plan.pressure && plan.pressure.emptyCandidates || 0) + "\n" +
    "Expansion cells:\n" + expansions + "\n" +
    "Collapse rule: " + plan.collapseRule;
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass += 1; else { fail += 1; console.error("FAIL - " + name); } };
  const tb2 = elasticDecompositionForTask({ task: { benchmark: "tb2", id: "x" }, populationSlots: 16 });
  ok("tb2 grows to package/review", tb2 && tb2.subtasks.length === 6 && tb2.subtasks.some((n) => n.role === "package"));
  const swe = elasticDecompositionForTask({ task: { benchmark: "swe", id: "y" }, populationSlots: 2 });
  ok("swe compact tree remains valid", swe && swe.subtasks.length === 5 && swe.subtasks.every((n) => VALID_DECOMP_ROLES.has(n.role)));
  const plan = buildElasticTaskTree({
    batchTree: { cells: [{ key: "tb2:x" }, { key: "swe:y" }] },
    workboard: { active: [{ key: "tb2:x" }, { key: "swe:y" }] },
    task: { benchmark: "tb2", id: "x" },
    populationSlots: 16,
    lineageCount: 6,
    priorResults: [{ key: "tb2:x", oracle: "fail", candidates: 0 }],
  });
  ok("plan opens support branches under pressure", plan.enabled && plan.expansionCells.includes("failure-analysis"));
  ok("prompt renders protocol", renderElasticTaskTreePrompt(plan).includes(ELASTIC_TASK_TREE_PROTOCOL));
  console.log("[elastic-task-tree-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exit(1);
}

if (process.argv.includes("--selftest")) runSelftest();
