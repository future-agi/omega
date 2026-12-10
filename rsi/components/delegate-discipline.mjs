// delegate-discipline - pure role-turn contract for same-society delegates.
//
// Reasoning only compounds when a member leaves a benchmark-gradeable artifact:
// a solver, patch/container, sourced answer, calculation, or concrete refutation.
// This component is benchmark-neutral. ARC is one profile, not the architecture.
// The component does not execute, grade, persist, or mutate runtime state.

import { fileURLToPath } from "node:url";

export const DELEGATE_DISCIPLINE_PROTOCOL = "omega-delegate-discipline/v0";

const FINALIZER_CONTEXT_LIMITS = {
  arc: { taskBrief: 4500, priorWork: 1200, instruction: 800 },
  tb2: { taskBrief: 6000, priorWork: 2000, instruction: 1000 },
  swe: { taskBrief: 6000, priorWork: 2000, instruction: 1000 },
  gaia: { taskBrief: 5000, priorWork: 2000, instruction: 1000 },
  finance: { taskBrief: 5000, priorWork: 2000, instruction: 1000 },
  general: { taskBrief: 5000, priorWork: 1500, instruction: 1000 },
};

const ROLE_GROUPS = {
  arc: {
    solver: new Set(["engineer", "re_performer"]),
    verifier: new Set(["red_teamer", "reviewer"]),
    explorer: new Set(["analyst", "visual_spatial_reasoner", "object_tracker", "symmetry_geometer", "color_algebraist", "grid_topologist"]),
  },
  tb2: {
    builder: new Set(["engineer", "patch_surgeon", "environment_operator"]),
    verifier: new Set(["red_teamer", "reviewer", "test_runner"]),
    explorer: new Set(["problem_framer", "code_localizer", "dependency_mechanic"]),
  },
  swe: {
    builder: new Set(["engineer", "patch_surgeon"]),
    verifier: new Set(["red_teamer", "reviewer", "test_runner"]),
    explorer: new Set(["problem_framer", "code_localizer", "dependency_mechanic"]),
  },
  gaia: {
    evidence: new Set(["source_researcher", "evidence_librarian", "document_parser", "timeline_chronologist", "multimodal_inspector"]),
    calculator: new Set(["numeric_auditor"]),
    verifier: new Set(["reviewer", "red_teamer"]),
  },
  finance: {
    evidence: new Set(["filing_analyst", "table_extractor", "evidence_librarian", "document_parser"]),
    calculator: new Set(["numeric_auditor"]),
    verifier: new Set(["reviewer", "red_teamer"]),
  },
};

const SYNTHESIS_ROLE_KINDS = new Set(["solver", "builder", "calculator", "generalist"]);

function safeText(value, fallback = "") {
  const s = String(value == null ? "" : value).trim();
  return s || fallback;
}

function cleanFinalizerPriorWork(value) {
  const text = String(value == null ? "" : value);
  if (!text.trim()) return "";
  return text
    .replace(/‹[^›]{0,600}›/g, "")
    .split(/\r?\n/)
    .filter((line) => {
      const s = line.trim();
      if (!s) return true;
      if (/^\{".*"(?:traceId|runId|kind|timestamp)/.test(s)) return false;
      if (/\b(model\.stream|tool\.started|tool\.finished|tool_call|agent\.contract|run\.failed|context\.assembled)\b/i.test(s)) return false;
      if (/^\[(?:omega-org|toolset)\]\s+(?:LIVE|adapter|SHARED|brain-memory|CONTINUOUS|BENCHMARK|===== PASS)/.test(s)) return false;
      return true;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function safeRole(value) {
  return safeText(value, "member").toLowerCase().replace(/[^a-z0-9_]+/g, "_") || "member";
}

function normBenchmark(value) {
  const b = safeText(value, "general").toLowerCase();
  if (b.includes("arc")) return "arc";
  if (b.includes("tb")) return "tb2";
  if (b.includes("swe")) return "swe";
  if (b.includes("gaia")) return "gaia";
  if (b.includes("finance")) return "finance";
  return b || "general";
}

function clampInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
}

export function delegateRoleKind(role, benchmark = "general") {
  const b = normBenchmark(benchmark);
  const id = safeRole(role);
  const groups = ROLE_GROUPS[b] || {};
  for (const [kind, ids] of Object.entries(groups)) {
    if (ids.has(id)) return kind;
  }
  return "generalist";
}

export function isSynthesisDelegateRoleKind(roleKind) {
  return SYNTHESIS_ROLE_KINDS.has(safeText(roleKind).toLowerCase());
}

function artifactNameFor(benchmark) {
  if (benchmark === "arc") return "Python program containing def solve(grid)";
  if (benchmark === "tb2") return "working container/files plus a proposed answer or patch";
  if (benchmark === "swe") return "minimal patch that addresses the reproduced failure";
  if (benchmark === "gaia") return "sourced final answer with provenance";
  if (benchmark === "finance") return "numeric answer with source facts, units, and calculation";
  return "verifiable candidate, finding, or refutation";
}

function incompleteTextFor(benchmark) {
  if (benchmark === "arc") return "only analyzes the grids";
  if (benchmark === "tb2") return "only describes what to build";
  if (benchmark === "swe") return "only discusses the bug without a patch or reproducer";
  if (benchmark === "gaia") return "only guesses without source evidence";
  if (benchmark === "finance") return "only quotes numbers without source, unit, or calculation";
  return "only narrates without a verifiable artifact";
}

function maxInspectionOnlyRunsFor(benchmark, roleKind) {
  if (benchmark === "arc") return roleKind === "explorer" ? 1 : 0;
  if (benchmark === "tb2" || benchmark === "swe") return roleKind === "explorer" ? 2 : 1;
  if (benchmark === "gaia" || benchmark === "finance") return roleKind === "evidence" ? 3 : 1;
  return 1;
}

function roleDirective({ benchmark, roleKind, hasCandidate }) {
  if (benchmark === "arc") {
    if (roleKind === "solver") return "Your first run_python cell should contain a complete def solve(grid), train checks, and printed diffs for failures.";
    if (roleKind === "verifier") return hasCandidate
      ? "Verify or break the strongest solver; if you find a correction, submit the corrected def solve(grid)."
      : "No solver exists yet, so switch from verification to synthesis and submit a conservative def solve(grid).";
    if (roleKind === "explorer") return "You may spend one short inspection step, then convert the invariant into a concrete def solve(grid) before ending.";
    return "Leave at least one executable def solve(grid) candidate or a concrete fix/refutation of an existing candidate.";
  }
  if (benchmark === "tb2") {
    if (roleKind === "builder") return "Operate the shared container/files and leave a working deliverable that the oracle can grade.";
    if (roleKind === "verifier") return "Run the deliverable or tests; report the exact failing command, or fix and propose the corrected state.";
    if (roleKind === "explorer") return "Localize the path and acceptance criterion, then hand a concrete build/test step to the builder.";
  }
  if (benchmark === "swe") {
    if (roleKind === "builder") return "Patch the smallest root cause and keep the diff reviewable.";
    if (roleKind === "verifier") return "Run the reproducer or tests and turn any failure into a concrete patch instruction.";
    if (roleKind === "explorer") return "Inspect the repository and identify the exact failing path before edits.";
  }
  if (benchmark === "gaia" || benchmark === "finance") {
    if (roleKind === "evidence") return "Preserve source, date, unit, and extracted fact so another role can verify it.";
    if (roleKind === "calculator") return "Compute from extracted facts and show the formula, unit conversion, and rounding.";
    if (roleKind === "verifier") return "Check the final answer against the source trail and reject unsupported claims.";
  }
  return "Leave a compact artifact that another member or oracle can independently check.";
}

function benchmarkObligations({ benchmark, roleKind, hasCandidate, trainPairCount }) {
  if (benchmark === "arc") {
    return [
      "Artifact: a gradeable Python program containing def solve(grid).",
      "Before ending, either propose a train-passing solver or submit the best current solver for oracle feedback.",
      "Test the solver on every visible train pair" + (trainPairCount ? " (" + trainPairCount + ")" : "") + " and inspect the first diff.",
      "Do not create/import local solution.py as the submission path; keep solver code in run_python or propose_solution.",
      roleDirective({ benchmark, roleKind, hasCandidate }),
    ];
  }
  if (benchmark === "tb2") {
    return [
      "Artifact: a working shared-container state, answer, or patch that the TB2 oracle can grade.",
      "Use terminal/file tools to change the real task environment, not only describe changes.",
      "Run run_task_smoke with a public task-local check once the deliverable exists; if it exits 0 it queues the verified container.",
      roleDirective({ benchmark, roleKind, hasCandidate }),
    ];
  }
  if (benchmark === "swe") {
    return [
      "Artifact: a minimal patch tied to a reproduced failure or acceptance path.",
      "Inspect the relevant files before editing and avoid unrelated rewrites.",
      "Run the smallest local command that exercises the changed behavior.",
      roleDirective({ benchmark, roleKind, hasCandidate }),
    ];
  }
  if (benchmark === "gaia") {
    return [
      "Artifact: a final answer backed by source facts, provenance, and date-sensitive context.",
      "Prefer primary sources; preserve enough detail for a reviewer to reproduce the answer.",
      "Resolve conflicting/stale evidence before proposing the final answer.",
      roleDirective({ benchmark, roleKind, hasCandidate }),
    ];
  }
  if (benchmark === "finance") {
    return [
      "Artifact: numeric answer with source facts, unit, period, calculation, and rounding.",
      "Extract facts from the cited filing/table/source before calculation.",
      "Run or spell out the arithmetic so the reviewer can recompute it.",
      roleDirective({ benchmark, roleKind, hasCandidate }),
    ];
  }
  return [
    "Artifact: a verifiable candidate, finding, or refutation.",
    "Name the check that would prove the artifact wrong.",
    roleDirective({ benchmark, roleKind, hasCandidate }),
  ];
}

export function buildDelegateDiscipline(input = {}) {
  const benchmark = normBenchmark(input.benchmark);
  const role = safeRole(input.role);
  const roleKind = delegateRoleKind(role, benchmark);
  const candidateCount = clampInt(input.candidateCount, 0);
  const trainPairCount = clampInt(input.trainPairCount, 0);
  const runCount = clampInt(input.runCount ?? input.runPythonRuns ?? input.toolRuns, 0);
  const artifactSeen = clampInt(input.artifactSeen ?? input.solveSeen ?? input.candidateSeen, 0);
  const hasCandidate = !!input.hasCandidate || candidateCount > 0;
  const requiresReadyCandidate = !!input.requiresReadyCandidate;
  const hasReadyCandidate = !!input.hasReadyCandidate;
  const maxInspectionOnlyRuns = clampInt(input.maxInspectionOnlyRuns, maxInspectionOnlyRunsFor(benchmark, roleKind));
  const artifactName = artifactNameFor(benchmark);

  const obligations = benchmarkObligations({ benchmark, roleKind, hasCandidate, trainPairCount });
  const recovery = [];
  if (runCount > maxInspectionOnlyRuns && artifactSeen === 0) {
    recovery.push("You have exceeded the inspection-only allowance; the next action must produce or improve the artifact: " + artifactName + ".");
  }
  if (!hasCandidate && ["arc", "tb2", "swe"].includes(benchmark)) {
    recovery.push("There is no gradeable candidate yet; prioritize producing one over additional commentary.");
  }
  if (requiresReadyCandidate && hasCandidate && !hasReadyCandidate) {
    recovery.push("A candidate exists, but this task profile still needs a readiness-passing artifact before certification.");
  }
  if (!hasCandidate && (benchmark === "gaia" || benchmark === "finance")) {
    recovery.push("There is no answer artifact yet; preserve evidence/calculation and propose the best checkable answer.");
  }

  return {
    protocol: DELEGATE_DISCIPLINE_PROTOCOL,
    benchmark,
    role,
    roleKind,
    artifactName,
    incompleteIf: incompleteTextFor(benchmark),
    requiresArtifactAttempt: true,
    requiresReadyCandidate,
    hasReadyCandidate,
    maxInspectionOnlyRuns,
    hasCandidate,
    runCount,
    artifactSeen,
    obligations,
    recovery,
  };
}

export function renderDelegateDisciplinePrompt(plan, opts = {}) {
  if (!plan || plan.protocol !== DELEGATE_DISCIPLINE_PROTOCOL) return "";
  const maxChars = Math.max(500, Number(opts.maxChars ?? 1400));
  const lines = [
    "[DELEGATE-DISCIPLINE] benchmark=" + plan.benchmark + " role=" + plan.role + " kind=" + plan.roleKind,
    "Your turn is incomplete if it " + plan.incompleteIf + ".",
    "Obligations:",
    ...plan.obligations.map((x, i) => (i + 1) + ". " + x),
  ];
  const completion = renderDelegateCompletionContract(plan, opts);
  if (completion) lines.push("Completion contract:", completion);
  if (plan.recovery.length) {
    lines.push("Recovery:");
    plan.recovery.forEach((x, i) => lines.push((i + 1) + ". " + x));
  }
  return lines.join("\n").slice(0, maxChars);
}

export function renderDelegateCompletionContract(plan, opts = {}) {
  if (!plan || plan.protocol !== DELEGATE_DISCIPLINE_PROTOCOL) return "";
  const maxTurns = clampInt(opts.maxTurns, 0);
  const wallMs = clampInt(opts.wallMs, 0);
  const seconds = wallMs ? Math.max(1, Math.round(wallMs / 1000)) : 0;
  const inspectionLimit = Math.max(1, Math.min(4, plan.maxInspectionOnlyRuns + 1));
  const synthTurn = maxTurns ? Math.max(1, Math.ceil(maxTurns * 0.6)) : 0;
  const parts = [];
  if (maxTurns || seconds) {
    parts.push("Budget: " + [maxTurns ? maxTurns + " turns" : "", seconds ? seconds + "s" : ""].filter(Boolean).join(" / ") + ".");
  }
  parts.push("Use at most " + inspectionLimit + " inspection-only tool calls before producing or improving the artifact.");
  if (synthTurn) parts.push("By about turn " + synthTurn + ", stop exploring and synthesize the best gradeable handoff.");
  if (plan.benchmark === "tb2") {
    parts.push("For TB2, prefer a concrete file/container edit plus run_task_smoke({command:\"<public check>\",submit:true}); if a recreate script/diff is clearer, call propose_solution with it before more inspection.");
  } else if (plan.benchmark === "swe") {
    parts.push("For SWE, prefer a minimal diff plus the smallest test command; call propose_solution with the patch before more inspection.");
  } else if (plan.benchmark === "arc") {
    parts.push("For ARC, submit def solve(grid) early; oracle feedback is better than analysis-only timeout.");
  } else {
    parts.push("If still uncertain, submit the best checkable artifact and name the command/check that should judge it.");
  }
  parts.push("Do not spend the final turn on another inspection command unless it directly runs the verifier for the artifact you already produced.");
  return parts.join(" ");
}

export function delegateMissingArtifactFeedback(input = {}) {
  const plan = buildDelegateDiscipline({
    benchmark: input.benchmark,
    role: input.role,
    runCount: input.runs ?? input.runCount,
    artifactSeen: input.artifactSeen ?? input.solveSeen,
    candidateCount: input.candidateCount,
    trainPairCount: input.trainPairCount,
  });
  const hard = plan.runCount > plan.maxInspectionOnlyRuns;
  if (plan.benchmark === "arc") {
    return [
      "ARC requires a concrete solver, not analysis-only Python.",
      plan.roleKind === "solver" ? "Solver roles must put def solve(grid) in the first run_python call." : "",
      plan.roleKind === "explorer" ? "Explorer roles get at most one inspection cell before solver code." : "",
      hard ? "Your next run_python call must define def solve(grid), run it on every train pair, and print any first diff." : "Convert this inspection into def solve(grid) before ending.",
      "If unsure, submit the simplest relational best-effort solver; oracle feedback is the learning signal.",
    ].filter(Boolean).join(" ");
  }
  return [
    "This turn needs a gradeable artifact: " + plan.artifactName + ".",
    hard ? "Stop inspection-only work and produce or improve that artifact next." : "Convert the current finding into a checkable artifact before ending.",
    "External verification is the learning signal.",
  ].join(" ");
}

export function shouldForceDelegateArtifactFinalizer(plan, outcome = {}) {
  if (!plan || plan.protocol !== DELEGATE_DISCIPLINE_PROTOCOL) return false;
  if (outcome.infraFailure) return false;
  if (outcome.producedArtifact) return false;
  if (outcome.hasReadyCandidate) return false;
  const requiresReadyCandidate = !!(outcome.requiresReadyCandidate ?? plan.requiresReadyCandidate);
  if (requiresReadyCandidate && plan.hasCandidate) return true;
  return !plan.hasCandidate;
}

export function shouldCountDelegateTimeout(plan, outcome = {}) {
  if (!plan || plan.protocol !== DELEGATE_DISCIPLINE_PROTOCOL) return true;
  if (outcome.infraFailure) return false;
  if (outcome.hasRemainingSynthesisRole && !isSynthesisDelegateRoleKind(plan.roleKind)) return false;
  return true;
}

export function delegateFinalizerSpec(plan, ctx = {}) {
  if (!plan || plan.protocol !== DELEGATE_DISCIPLINE_PROTOCOL) return { instructions: "", prompt: "" };
  const limits = FINALIZER_CONTEXT_LIMITS[plan.benchmark] || FINALIZER_CONTEXT_LIMITS.general;
  const taskBrief = safeText(ctx.taskBrief).slice(0, limits.taskBrief);
  const priorWork = cleanFinalizerPriorWork(ctx.priorWork).slice(-limits.priorWork);
  const instruction = safeText(ctx.instruction).slice(0, limits.instruction);
  const header = [
    "Role: " + plan.role + " (" + plan.roleKind + ")",
    "Benchmark: " + plan.benchmark,
    "Required artifact: " + plan.artifactName,
    instruction ? "Delegated instruction: " + instruction : "",
  ].filter(Boolean).join("\n");

  if (plan.benchmark === "arc") {
    return {
      instructions: "Output ONLY one python code block containing a complete def solve(grid). No prose. No tool calls. Keep it concise.",
      prompt: [
        header,
        "The delegate turn ended without a useful solver artifact from this role.",
        "Write one best-effort ARC solver now. It may be imperfect; the execution oracle will grade it and feed learning back to the society.",
        "Return exactly one ```python code block with def solve(grid). Aim for <=120 lines.",
        "",
        "TASK:",
        taskBrief,
        priorWork ? "\nPRIOR WORK / TOOL FEEDBACK:\n" + priorWork : "",
      ].filter(Boolean).join("\n"),
    };
  }
  if (plan.benchmark === "swe") {
    return {
      instructions: "Output ONLY one unified diff patch inside a diff code block. No prose.",
      prompt: [header, "Produce the smallest patch artifact now.", taskBrief, priorWork ? "\nPRIOR WORK:\n" + priorWork : ""].filter(Boolean).join("\n"),
    };
  }
  if (plan.benchmark === "tb2") {
    return {
      instructions: "Output ONLY one complete bash recreate script inside a ```bash``` code block OR one unified diff patch inside a ```diff``` code block. No prose. Never output terminal transcript markers, tool-call text, search traces, or commands outside the fenced code block.",
      prompt: [
        header,
        "Produce the best gradeable TB2 artifact now.",
        "Your first characters must be ```bash or ```diff. Do not copy PRIOR WORK lines; convert them into the script or diff.",
        "If the shared container already contains the deliverable, emit a bash script that recreates the same deliverable from the task workdir.",
        "If the task is best represented as source edits, emit a unified diff patch.",
        taskBrief,
        priorWork ? "\nPRIOR WORK:\n" + priorWork : "",
      ].filter(Boolean).join("\n"),
    };
  }
  return {
    instructions: "Output ONLY one line: FINAL ANSWER: <answer>. No prose.",
    prompt: [header, "Produce the best checkable answer artifact now.", taskBrief, priorWork ? "\nPRIOR WORK:\n" + priorWork : ""].filter(Boolean).join("\n"),
  };
}

export function runDelegateDisciplineSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[delegate-discipline-selftest] FAIL " + name); } };

  const arcEngineer = buildDelegateDiscipline({ benchmark: "arc", role: "engineer", candidateCount: 0, trainPairCount: 3, requiresReadyCandidate: true });
  ok("arc engineer is solver", arcEngineer.roleKind === "solver");
  ok("arc engineer has no inspection-only allowance", arcEngineer.maxInspectionOnlyRuns === 0);
  ok("arc render requires def solve", /def solve\(grid\)/.test(renderDelegateDisciplinePrompt(arcEngineer)));

  const arcVisual = buildDelegateDiscipline({ benchmark: "arc", role: "visual_spatial_reasoner", runCount: 2, artifactSeen: 0 });
  ok("arc visual is explorer", arcVisual.roleKind === "explorer");
  ok("arc visual recovery fires after repeated inspection", arcVisual.recovery.some((x) => /next action/.test(x)));

  const tb2Builder = buildDelegateDiscipline({ benchmark: "tb2", role: "environment_operator" });
  ok("tb2 uses container artifact", /container/.test(tb2Builder.artifactName));
  ok("tb2 render is not ARC-named", !/ARC-DELEGATE/.test(renderDelegateDisciplinePrompt(tb2Builder)));
  ok("tb2 render includes completion budget", /120s/.test(renderDelegateDisciplinePrompt(tb2Builder, { wallMs: 120000, maxTurns: 16 })) && /propose_solution/.test(renderDelegateDisciplinePrompt(tb2Builder, { wallMs: 120000, maxTurns: 16 })));
  const tb2Spec = delegateFinalizerSpec(tb2Builder, { taskBrief: "task" });
  ok("tb2 finalizer asks for script or diff", /bash/.test(tb2Spec.instructions) && /diff/.test(tb2Spec.instructions));
  ok("tb2 finalizer forbids transcript markers", /Never output terminal transcript markers/.test(tb2Spec.instructions) && /first characters/.test(tb2Spec.prompt));
  ok("finalizer prior work strips tool markers", !/exec_command/.test(delegateFinalizerSpec(tb2Builder, { taskBrief: "task", priorWork: "‹exec_command: ls -la /app›\nreal observation" }).prompt) && /real observation/.test(delegateFinalizerSpec(tb2Builder, { taskBrief: "task", priorWork: "‹exec_command: ls -la /app›\nreal observation" }).prompt));

  const financeCalc = buildDelegateDiscipline({ benchmark: "finance", role: "numeric_auditor" });
  ok("finance calculator kind", financeCalc.roleKind === "calculator");
  ok("finance includes units", financeCalc.obligations.some((x) => /unit/.test(x)));

  ok("missing artifact feedback is concrete", /next run_python call must define def solve/.test(delegateMissingArtifactFeedback({ benchmark: "arc", role: "engineer", runs: 1 })));
  ok("finalizer policy forces missing artifact", shouldForceDelegateArtifactFinalizer(arcEngineer, { producedArtifact: false, hasReadyCandidate: false }) === true);
  const genericReadinessProfile = buildDelegateDiscipline({ benchmark: "general", role: "researcher", candidateCount: 1, requiresReadyCandidate: true });
  ok("generic readiness recovery is profile-neutral", genericReadinessProfile.recovery.some((x) => /task profile/.test(x)));
  ok("finalizer policy keeps non-ready profile active", shouldForceDelegateArtifactFinalizer(genericReadinessProfile, { producedArtifact: false, hasReadyCandidate: false }) === true);
  ok("finalizer policy skips once profile candidate is ready", shouldForceDelegateArtifactFinalizer(genericReadinessProfile, { producedArtifact: false, hasReadyCandidate: true }) === false);
  ok("finalizer policy skips non-ready candidate when profile has no readiness gate", shouldForceDelegateArtifactFinalizer(buildDelegateDiscipline({ benchmark: "general", role: "researcher", candidateCount: 1 }), { producedArtifact: false, hasReadyCandidate: false }) === false);
  ok("timeout policy does not count explorer while solver remains", shouldCountDelegateTimeout(arcVisual, { hasRemainingSynthesisRole: true }) === false);
  ok("timeout policy counts solver timeout", shouldCountDelegateTimeout(arcEngineer, { hasRemainingSynthesisRole: true }) === true);
  ok("finalizer prompt is profile-specific", /def solve\(grid\)/.test(delegateFinalizerSpec(arcEngineer, { taskBrief: "task" }).prompt));
  ok("finalizer prompt is compact", delegateFinalizerSpec(arcEngineer, { taskBrief: "x".repeat(7000), priorWork: "y".repeat(5000) }).prompt.length < 6500);

  console.log("[delegate-discipline-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runDelegateDisciplineSelftest() ? 0 : 1;
}
