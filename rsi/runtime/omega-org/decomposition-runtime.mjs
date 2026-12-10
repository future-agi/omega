export function createDecompositionRuntime(dependencies, state) {
  const {
    ADAPTERS,
    DECOMP_DIRECTIVE,
    MATRIX_LINEAGE_ROSTER,
    MODEL,
    NUM_TEAMS,
    ORG_DECOMPOSE,
    TEAM_ID,
    appendOrgAudit,
    arcVisibleTaskPrompt,
    decompMemory,
    decomposeTree,
    elasticDecompositionForTask,
    goalKeyOf,
    provider,
    withTimeout,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("decomposition runtime state is required");

const DECOMP_CACHE = new Map();
// Build the concrete-task STRING + brief the same way goalText/the workerExecutor do (decomposeTree requires a string task).
function concreteTaskText(task) {
  return task.benchmark === "arc"
    ? "ARC-AGI-2 task " + task.id + ". Solve it by producing a `def solve(grid)` an execution oracle will run."
    : (ADAPTERS[task.benchmark] ? ADAPTERS[task.benchmark].brief(task) : task.id);
}
function briefText(task) {
  try { return ADAPTERS[task.benchmark] ? ADAPTERS[task.benchmark].brief(task) : (task.benchmark === "arc" ? arcVisibleTaskPrompt(task) : ""); } catch { return ""; }
}
// Format an ordered verifiable-node tree into a RECOMMENDED PLAN block (injected IN PLACE OF DECOMP_DIRECTIVE).
function planBlockFrom(decomp) {
  const byId = new Map(decomp.subtasks.map((n) => [n.id, n]));
  const lines = decomp.order.map((id) => {
    const n = byId.get(id);
    if (!n) return "";
    const deps = (n.dependsOn && n.dependsOn.length) ? " (after its dependsOn: " + n.dependsOn.join(", ") + ")" : "";
    return "  [" + n.role + "] " + n.goal + "\n    VERIFY: " + n.verify + deps;
  }).filter(Boolean);
  return "\n\nRECOMMENDED PLAN — an EXPLICIT tree of VERIFIABLE NODES (work them in this order; each node's VERIFY is the falsifiable postcondition an EXECUTION oracle checks, so each node composes with verify-by-execution):\n" +
    lines.join("\n") +
    (decomp.rationale ? "\n\nWHY: " + decomp.rationale : "") +
    "\n\nEach node is owned by a DISTINCT member performing its OWN role; they coordinate on the shared mesh." +
    "\n\nOMEGA_SOCIETY_DECOMPOSITION_JSON:\n" + JSON.stringify(schedulerDecompositionFrom(decomp)) +
    "\nEND_OMEGA_SOCIETY_DECOMPOSITION_JSON";
}

function schedulerDecompositionFrom(decomp) {
  const byId = new Map((decomp.subtasks || []).map((n) => [n.id, n]));
  const ordered = (Array.isArray(decomp.order) && decomp.order.length ? decomp.order : (decomp.subtasks || []).map((n) => n.id))
    .map((id) => byId.get(id))
    .filter(Boolean);
  const idMap = new Map(ordered.map((n, i) => [n.id, "subtask-" + (i + 1)]));
  return {
    mode: "society",
    rationale: decomp.rationale || "Execution pipeline requires distinct explore, implement, verify, and review work.",
    subtasks: ordered.map((n, i) => ({
      id: idMap.get(n.id) || ("subtask-" + (i + 1)),
      objective: String(n.goal || n.objective || n.id || "").trim(),
      role: n.role,
      dependsOn: (Array.isArray(n.dependsOn) ? n.dependsOn : []).map((d) => idMap.get(d)).filter(Boolean),
      successCriterion: String(n.verify || n.successCriterion || (n.id + " completed")).trim(),
    })).filter((n) => n.objective && n.successCriterion),
  };
}

function node(id, role, goal, verify, dependsOn = []) {
  return { id, role, goal, verify, dependsOn };
}

function containsAny(text, patterns) {
  return patterns.some((re) => re.test(text));
}

function fallbackDecompositionFor(task) {
  const bench = task && task.benchmark;
  const brief = String(briefText(task) || "");
  const text = brief.toLowerCase();
  const elastic = elasticDecompositionForTask({
    task,
    brief,
    populationSlots: Math.max(1, Number(process.env.OMEGA_MATRIX_POPULATION_SLOTS || NUM_TEAMS || 1)),
    lineageCount: MATRIX_LINEAGE_ROSTER.length,
    priorResults: [],
  });
  if (elastic && elastic.mode === "society" && Array.isArray(elastic.subtasks) && elastic.subtasks.length) return elastic;

  if (bench === "swe") {
    return {
      mode: "society",
      rationale: "SWE-bench is a repo repair pipeline: localize the bug, patch source, then VERIFY the fix by running the repo's tests in-image via run_command (iterate until they pass) — submit only a run_command-verified patch, not one that merely applies.",
      order: ["n1", "n2", "n3", "n4"],
      subtasks: [
        node("n1", "explore", "Inspect the issue statement and repository to identify the concrete failing behavior, relevant files, and smallest plausible fix site.", "A specific file/function or code path is identified with evidence from list_dir/grep/read_file."),
        node("n2", "implement", "Write the minimal unified diff that changes only the source needed for the root cause.", "A complete unified diff exists with valid a/ and b/ paths and @@ hunks.", ["n1"]),
        node("n3", "test", "VERIFY the fix with run_command: reproduce the bug in the real image, then run the repo's relevant tests / your reproduction WITH the patch applied, and iterate on the patch until they PASS (exit 0). (check_patch_applies only proves the diff is well-formed — it is NOT verification.)", "run_command returns exitCode 0 with the patch applied — the bug reproduction / repo tests pass on the patched code.", ["n2"]),
        node("n4", "review", "Review the run_command-VERIFIED patch against the original issue and submit exactly one best candidate via propose_solution.", "The submitted patch is minimal, run_command-verified (tests pass), and directly addresses the issue without test-only changes.", ["n2", "n3"]),
      ],
    };
  }

  if (bench === "tb2") {
    return {
      mode: "society",
      rationale: "Terminal-Bench tasks require live environment work: inspect, modify the container, run a public smoke proof, then submit the same work container for the hidden oracle.",
      order: ["n1", "n2", "n3", "n4"],
      subtasks: [
        node("n1", "explore", "Use terminal_exec to inspect the task environment, current files, and the required output/behavior without reading oracle-only solution files.", "The workdir, relevant files, and success criterion are stated from real terminal observations."),
        node("n2", "implement", "Create or edit the files/commands in the live work container needed to satisfy the task.", "Concrete changes exist in the work container, not just prose or a done signal.", ["n1"]),
        node("n3", "test", "Run run_task_smoke against the same work container with a public task-local check. Do not read hidden tests or oracle-only files.", "A public smoke proof passed in the live work container and queued the container as producer-verified.", ["n2"]),
        node("n4", "fix", "If the public smoke proof fails, diagnose its output, patch the live container, rerun the smoke proof, and submit the best working container/script/patch.", "A candidate is proposed only after concrete live work and producer-side execution proof, with no refusal or done-only fallback.", ["n2", "n3"]),
      ],
    };
  }

  if (bench === "arc") {
    return {
      mode: "society",
      rationale: "ARC tasks are a compact build-verify loop: inspect train pairs, implement a candidate, independently re-derive, then test and review before the execution oracle.",
      order: ["n1", "n2", "n3", "n4", "n5"],
      subtasks: [
        node("n1", "explore", "Briefly analyze the train pairs for size changes, colors, connected components, symmetries, cropping, tiling, counting, and object movement; then write and run_python-test a first `def solve(grid)`. If it reproduces every train output, submit it immediately via propose_solution.", "A concrete transformation hypothesis exists, and when a train-passing first solver is found it is submitted via propose_solution instead of waiting for later nodes."),
        node("n2", "implement", "Write a complete `def solve(grid)` for the hypothesized rule and test it with run_python against every train pair.", "The candidate program reproduces all train outputs when possible, and is submitted via propose_solution.", ["n1"]),
        node("n3", "fix", "Independently derive a different candidate rule or repair the first one if a train pair fails.", "A second or repaired `def solve(grid)` candidate is submitted via propose_solution.", ["n1"]),
        node("n4", "test", "Stress-test the candidates for overfitting, multiple test inputs, output shape, and color-map edge cases.", "Specific failure modes are reported, or the strongest train-passing candidate is identified.", ["n2", "n3"]),
        node("n5", "review", "Integrate the best candidate and submit the final `def solve(grid)` through propose_solution for execution-oracle grading.", "One final candidate is queued for the oracle with no prose-only done claim.", ["n2", "n3", "n4"]),
      ],
    };
  }

  if (bench === "finance") {
    const needs = containsAny(text, [
      /\b(10-k|10-q|8-k|sec|edgar|filing|annual report|quarterly report)\b/,
      /\b(compare|versus|vs\.?|change|growth|ratio|margin|yield|revenue|ebitda|eps|cash flow|debt)\b/,
      /\b(calculate|compute|derive|table|spreadsheet|csv|json|html)\b/,
      /\b(multiple|two|three|several)\s+(companies|quarters|years|periods|filings|sources)\b/,
    ]);
    if (!needs) return null;
    return {
      mode: "society",
      rationale: "Finance tasks that cite filings or calculations need separate retrieval, extraction, computation, and numeric verification.",
      order: ["n1", "n2", "n3", "n4"],
      subtasks: [
        node("n1", "explore", "Identify the exact company, period, metric, and authoritative source(s) needed for the question.", "The required entities, dates, metric definitions, and source documents are named."),
        node("n2", "implement", "Retrieve the relevant filings/pages/data and extract the raw numeric facts with units and dates.", "Each raw number has a source, period, and unit; no hidden assumption is left implicit.", ["n1"]),
        node("n3", "test", "Compute the requested metric or comparison using run_python and check units/rounding.", "The calculation is reproducible from the extracted raw facts.", ["n2"]),
        node("n4", "review", "Cross-check the answer against the question wording and submit the concise final numeric/text answer.", "The final answer matches the requested format and cites the verified computation/source trail.", ["n2", "n3"]),
      ],
    };
  }

  if (bench === "gaia") {
    const needs = containsAny(text, [
      /\b(who|what|when|where|which|how many)\b[\s\S]{80,}/,
      /\b(download|file|image|audio|video|pdf|csv|spreadsheet|table|dataset)\b/,
      /\b(compare|before|after|earliest|latest|first|last|sum|count|calculate|compute|convert)\b/,
      /\b(two|three|multiple|several)\s+(sources|documents|pages|files|people|events|items)\b/,
    ]);
    if (!needs) return null;
    return {
      mode: "society",
      rationale: "GAIA research tasks often need source discovery, evidence extraction, computation, and exact-answer verification.",
      order: ["n1", "n2", "n3", "n4"],
      subtasks: [
        node("n1", "explore", "Break down the question into entities, constraints, and likely source types; choose search/file tools accordingly.", "A precise evidence plan exists with entities, constraints, and source targets."),
        node("n2", "implement", "Gather primary evidence from web/file/tool sources and extract the facts needed for the answer.", "The necessary facts are extracted with source provenance or file locations.", ["n1"]),
        node("n3", "test", "Perform any counting, conversion, date comparison, or cross-source reconciliation in run_python or explicit reasoning.", "The intermediate computation/check is reproducible and resolves conflicts.", ["n2"]),
        node("n4", "review", "Verify the exact answer format requested by the question and submit only the final answer via propose_solution.", "The final answer is concise, format-compliant, and supported by the gathered evidence.", ["n2", "n3"]),
      ],
    };
  }

  return null;
}

function decompositionSubgoals(decomp) {
  return (decomp && Array.isArray(decomp.subtasks) ? decomp.subtasks : [])
    .map((s) => typeof s === "string" ? s : String((s && (s.goal || s.objective || s.id)) || ""))
    .filter(Boolean);
}

function persistDecompositionFor(key, decomp) {
  try {
    const subgoals = decompositionSubgoals(decomp);
    if (subgoals.length) decompMemory.saveDecomposition(goalKeyOf(key), subgoals);
  } catch {}
}

function auditDecompositionForTask(task, decomp, source) {
  try {
    const subtasks = Array.isArray(decomp && decomp.subtasks) ? decomp.subtasks : [];
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "decompose-tree",
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: TEAM_ID,
      source,
      mode: decomp && decomp.mode || "single",
      nodeCount: subtasks.length,
      order: Array.isArray(decomp && decomp.order) ? decomp.order : subtasks.map((n) => n && n.id).filter(Boolean),
      elastic: !!(decomp && decomp.elastic),
      nodes: subtasks.map((n) => ({
        id: String(n && n.id || "").slice(0, 80),
        role: String(n && n.role || "").slice(0, 40),
        dependsOn: Array.isArray(n && n.dependsOn) ? n.dependsOn.map((d) => String(d).slice(0, 80)) : [],
        verify: String(n && (n.verify || n.successCriterion) || "").slice(0, 240),
      })).slice(0, 12),
    });
  } catch {}
}

// Compute (or recall) the decomposition for a task ONCE. Returns the directive string to inject into goalText:
// the RECOMMENDED PLAN block when mode==='society' with nodes, else the original DECOMP_DIRECTIVE (atomic / fail-safe).
async function decompositionDirectiveFor(task) {
  if (!ORG_DECOMPOSE) return DECOMP_DIRECTIVE;
  const key = task.benchmark + ":" + task.id;
  if (DECOMP_CACHE.has(key)) return DECOMP_CACHE.get(key);
  let directive = DECOMP_DIRECTIVE;
  try {
    const defaultDecompMs = task && task.benchmark === "arc" ? 12000 : 60000;
    const decompMs = Math.max(5000, Number(process.env.OMEGA_ORG_DECOMP_MS || defaultDecompMs));
    const decomp = await withTimeout(decomposeTree({ task: concreteTaskText(task), brief: briefText(task), provider, model: MODEL, maxNodes: 6 }), decompMs, "DECOMPOSE-TREE planner");
    if (decomp && decomp.mode === "society" && Array.isArray(decomp.subtasks) && decomp.subtasks.length) {
      directive = planBlockFrom(decomp);
      // PERSIST the split into the linked decomposition tree (SEPARATE file — never touches the wins). Records
      // goalKey→subgoals with a reuse counter, populating the previously-empty decomposition tree. Fail-closed.
      persistDecompositionFor(key, decomp);
      auditDecompositionForTask(task, decomp, "planner");
      console.log("[omega-org] DECOMPOSE-TREE (organ #9): " + task.benchmark + " " + task.id + " → " + decomp.subtasks.length + " verifiable nodes [" + decomp.order.join("→") + "].");
    } else {
      const fallback = process.env.OMEGA_ORG_DECOMP_FALLBACK === "0" ? null : fallbackDecompositionFor(task);
      if (fallback && fallback.mode === "society" && Array.isArray(fallback.subtasks) && fallback.subtasks.length) {
        directive = planBlockFrom(fallback);
        persistDecompositionFor(key, fallback);
        auditDecompositionForTask(task, fallback, "fallback");
        console.log("[omega-org] DECOMPOSE-TREE " + (fallback.elastic ? "ELASTIC-FALLBACK" : "FALLBACK") + ": " + task.benchmark + " " + task.id + " → " + fallback.subtasks.length + " " + (fallback.elastic ? "elastic" : "deterministic") + " verifiable nodes [" + fallback.order.join("→") + "].");
      } else {
        auditDecompositionForTask(task, { mode: "single", subtasks: [], order: [] }, "single");
        console.log("[omega-org] DECOMPOSE-TREE: " + task.benchmark + " " + task.id + " → mode:single (atomic) — keeping the standard directive.");
      }
    }
  } catch (e) {
    const fallback = process.env.OMEGA_ORG_DECOMP_FALLBACK === "0" ? null : fallbackDecompositionFor(task);
    if (fallback && fallback.mode === "society" && Array.isArray(fallback.subtasks) && fallback.subtasks.length) {
      directive = planBlockFrom(fallback);
      persistDecompositionFor(key, fallback);
      auditDecompositionForTask(task, fallback, "error-fallback");
      console.log("[omega-org] DECOMPOSE-TREE " + (fallback.elastic ? "ELASTIC-FALLBACK" : "FALLBACK") + " after planner error: " + task.benchmark + " " + task.id + " → " + fallback.subtasks.length + " " + (fallback.elastic ? "elastic" : "deterministic") + " verifiable nodes [" + fallback.order.join("→") + "].");
    } else {
      auditDecompositionForTask(task, { mode: "single", subtasks: [], order: [] }, "error-single");
      console.log("[omega-org] DECOMPOSE-TREE failed (fail-safe to standard directive): " + String(e && e.message).slice(0, 80));
    }
  }
  DECOMP_CACHE.set(key, directive);
  return directive;
}
  return { briefText, decompositionDirectiveFor, node };
}
