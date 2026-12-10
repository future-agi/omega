// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// reasoning-frontier — a reusable "learned reasoning" control brick for the RSI society.
//
// PURE decision logic only: no fs, no env, no model, no network, no clock. The runner supplies task signals and acts
// on the returned frontier. The module does not solve tasks and does not grade itself; it chooses the next reasoning
// posture and the self-questions/checks that should expose the cheapest external truth-bit.
//
// RESEARCH:
//   • Predictive coding / active inference (Rao & Ballard; Friston): reasoning is a prediction loop. The useful move
//     is not "think more"; it is generate a model, predict observations, compare to evidence, and update on error.
//   • Complementary Learning Systems / working memory (Baddeley & Hitch; McClelland/O'Reilly): reasoning needs a
//     small active hypothesis set plus retrieval of prior episodes/procedures. Keep the frontier compact.
//   • Metacognition / self-correction limits (Huang et al. 2023): self-reflection without external feedback is weak.
//     Every self-question below ends in a falsifier or executable check.
//   • Curiosity as learning progress (Schmidhuber; Oudeyer/Kaplan): explore when expected information gain is high;
//     do not chase flat high error/noisy-TV regions.
//   • Entropy / anti-thrash (Shannon; Still et al.): repeated non-improving action has low information gain; force a
//     representation or technique change instead of spending more turns on the same dead end.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { antiThrashPenalty, curiosityControl } from "./evolution-drives.mjs";

export const OMEGA_REASONING_FRONTIER_PROTOCOL = "omega-reasoning-frontier/v0";

const clamp01 = (x) => {
  const n = Number(x);
  return !Number.isFinite(n) ? 0 : n < 0 ? 0 : n > 1 ? 1 : n;
};

const asText = (x, max = 500) => String(x == null ? "" : x).replace(/\s+/g, " ").trim().slice(0, max);
const uniq = (xs) => {
  const out = [], seen = new Set();
  for (const x of xs || []) {
    const s = asText(x, 180);
    if (!s || seen.has(s)) continue;
    seen.add(s); out.push(s);
  }
  return out;
};

function capList(items, max) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const n = Math.max(0, Number(max) || 0);
  return { kept: list.slice(0, n), dropped: Math.max(0, list.length - n) };
}

function normBenchmark(benchmark) {
  const b = String(benchmark || "").toLowerCase();
  if (b.includes("arc")) return "arc";
  if (b.includes("tb")) return "tb2";
  if (b.includes("swe")) return "swe";
  if (b.includes("gaia")) return "gaia";
  if (b.includes("finance")) return "finance";
  return b || "general";
}

function inferProgressHistory(input) {
  const explicit = Array.isArray(input && input.progressHistory)
    ? input.progressHistory.map(Number).filter(Number.isFinite).map(clamp01)
    : [];
  if (explicit.length >= 2) return explicit.slice(-8);

  const failures = Array.isArray(input && input.recentFailures) ? input.recentFailures.length : 0;
  const candidateCount = Math.max(0, Number(input && input.candidateCount) || 0);
  const hasVerifiedWin = !!(input && input.hasVerifiedWin);
  if (hasVerifiedWin) return [0.9, 0.4, 0.1, 0.02];
  if (candidateCount > 0 && failures === 0) return [0.7, 0.5, 0.35, 0.25];
  if (failures >= 3) return [0.9, 0.9, 0.9, 0.9];
  if (failures > 0) return [0.8, 0.75, 0.7, 0.65];
  return [0.7, 0.7, 0.65, 0.6];
}

function actionHistoryFromFailures(input) {
  if (Array.isArray(input && input.actionHistory) && input.actionHistory.length) return input.actionHistory;
  const out = [];
  for (const f of (input && input.recentFailures) || []) {
    const label = asText((f && (f.approachHash || f.approach || f.reason)) || "failed-approach", 160) || "failed-approach";
    const n = Math.max(1, Math.min(12, Number(f && f.count) || 1));
    for (let i = 0; i < n; i++) out.push({ action: label, success: false });
  }
  return out;
}

function controlDecision(input, curiosity, thrash) {
  if (input && input.hasVerifiedWin) {
    return { action: "certify", mode: "exploit", reason: "execution already proved this task; stop exploring and preserve the verified win" };
  }
  if (thrash && thrash.penalty > 0 && thrash.action !== "continue") {
    return { action: thrash.action, mode: "change-route", reason: thrash.reason };
  }
  if (curiosity && curiosity.action === "explore") {
    return { action: "explore-frontier", mode: "explore", reason: curiosity.reason };
  }
  if (Number(input && input.candidateCount) > 0) {
    return { action: "verify-candidate", mode: "exploit", reason: "a candidate exists; spend the next step on the cheapest falsifier before more search" };
  }
  return { action: "form-falsifiable-hypothesis", mode: "understand", reason: "no proven candidate yet; form a compact hypothesis before tool spend" };
}

function baseQuestions() {
  return [
    {
      id: "hypothesis",
      kind: "model",
      question: "What exact hypothesis would predict the observed inputs from the outputs?",
      action: "State the hypothesis in one sentence before acting.",
    },
    {
      id: "falsifier",
      kind: "metacognition",
      question: "What observation or train case would prove this hypothesis wrong?",
      action: "Run or inspect that falsifier before trusting the answer.",
    },
    {
      id: "minimal-check",
      kind: "execution",
      question: "What is the cheapest external check that can return a truth-bit now?",
      action: "Use the smallest executable/verifiable check before more speculation.",
    },
    {
      id: "alternative-representation",
      kind: "anti-thrash",
      question: "If this fails, which representation changes: objects, relations, code path, data source, or role?",
      action: "Switch representation instead of repeating the same failed action.",
    },
  ];
}

function arcQuestions(role) {
  const q = [
    {
      id: "arc-invariant",
      kind: "arc",
      question: "Across every train pair, what invariant survives: object count, color mapping, geometry, symmetry, topology, crop, or background?",
      action: "Name the invariant and the exception pattern before coding solve(grid).",
    },
    {
      id: "arc-all-pairs",
      kind: "execution",
      question: "Does one rule reproduce all train outputs, not just the easiest pair?",
      action: "Run def solve(grid) on every train pair and inspect the first diff.",
    },
    {
      id: "arc-test-generalization",
      kind: "generalization",
      question: "What part of the rule depends on relations rather than absolute color or position?",
      action: "Prefer relational code; if all train pairs pass, propose_solution immediately.",
    },
  ];
  if (String(role || "").includes("red")) {
    q.unshift({
      id: "arc-red-team",
      kind: "refutation",
      question: "Which train pair or artificial perturbation breaks the current rule first?",
      action: "Report the counterexample and the exact failed cell pattern.",
    });
  }
  return q;
}

function softwareQuestions() {
  return [
    {
      id: "acceptance",
      kind: "spec",
      question: "What command or hidden-style behavior is the acceptance criterion really checking?",
      action: "Turn it into one local reproducer or smoke command.",
    },
    {
      id: "smallest-repro",
      kind: "execution",
      question: "What is the smallest failing command/input before editing?",
      action: "Run it, patch one cause, rerun the same command.",
    },
  ];
}

function sourceQuestions() {
  return [
    {
      id: "source-truth",
      kind: "evidence",
      question: "Which primary source, date, unit, or exact file anchors the answer?",
      action: "Check the source and carry the date/unit into the final answer.",
    },
    {
      id: "conflict",
      kind: "evidence",
      question: "What conflicting source or stale memory could make this wrong?",
      action: "Resolve the conflict before proposing an answer.",
    },
  ];
}

function benchmarkQuestions(benchmark, role) {
  if (benchmark === "arc") return arcQuestions(role);
  if (benchmark === "tb2" || benchmark === "swe") return softwareQuestions();
  if (benchmark === "gaia" || benchmark === "finance") return sourceQuestions();
  return [];
}

function checksFor(benchmark, input, decision) {
  const common = [
    {
      id: "claim-check",
      kind: "falsifier",
      check: "Write the claim you are about to rely on, then name the check that could disprove it.",
      success: "The check either passes or forces a changed hypothesis.",
    },
  ];
  if (benchmark === "arc") {
    return [
      {
        id: "arc-train-exec",
        kind: "execution",
        check: "Define def solve(grid) and run it against every train pair before ending the turn.",
        success: "Every train output matches exactly; then call propose_solution with that solve code.",
      },
      {
        id: "arc-first-diff",
        kind: "debug",
        check: "If any train pair fails, print the first differing cell and switch representation around that diff.",
        success: "The next attempt changes representation, not only constants.",
      },
      ...common,
    ];
  }
  if (benchmark === "tb2" || benchmark === "swe") {
    return [
      {
        id: "local-repro",
        kind: "execution",
        check: "Run one local command that exercises the acceptance path before and after the edit.",
        success: "The same reproducer moves from fail to pass.",
      },
      ...common,
    ];
  }
  if (benchmark === "gaia" || benchmark === "finance") {
    return [
      {
        id: "primary-source-check",
        kind: "evidence",
        check: "Verify the answer against a primary source and preserve date, unit, and calculation.",
        success: "A later verifier can reproduce the answer without trusting the model.",
      },
      ...common,
    ];
  }
  if (decision && decision.action === "research") {
    return [
      {
        id: "step-back",
        kind: "research",
        check: "Stop repeating the failed action; inspect the spec/source/task examples and return with a new representation.",
        success: "The next action's approach label is different from the failed cluster.",
      },
      ...common,
    ];
  }
  return common;
}

function routeHintsFor(benchmark, input, decision) {
  const hints = [];
  if (decision.action === "research") hints.push("Step back and inspect evidence/spec/examples before another solve attempt.");
  if (decision.action === "decompose") hints.push("Split the problem into verifiable nodes; do not certify the parent until children compose.");
  if (decision.action === "switch-technique") hints.push("Use a different technique or representation from the recent failed cluster.");
  if (benchmark === "arc" && Number(input && input.candidateCount) === 0) hints.push("For ARC, a train-tested def solve(grid) is the unit of learning; produce one even if imperfect.");
  if (input && Array.isArray(input.activeRoles) && input.activeRoles.length) {
    hints.push("Route uncertainty to a role that matches it: " + input.activeRoles.slice(0, 8).join(", ") + ".");
  }
  return uniq(hints);
}

export function buildReasoningFrontier(input = {}, opts = {}) {
  const benchmark = normBenchmark(input.benchmark);
  const role = asText(input.role || "member", 80) || "member";
  const progressHistory = inferProgressHistory(input);
  const curiosity = curiosityControl(
    { errorHistory: progressHistory, visitCount: Number(input.visitCount ?? input.turnCount ?? 0), ...(input.novelty != null ? { novelty: input.novelty } : {}) },
    opts.curiosity || {},
  );
  const actionHistory = actionHistoryFromFailures(input);
  const thrash = actionHistory.length >= 3 ? antiThrashPenalty(actionHistory, opts.antiThrash || {}) : null;
  const decision = controlDecision(input, curiosity, thrash);

  const questionsRaw = [
    ...benchmarkQuestions(benchmark, role),
    ...baseQuestions(),
  ];
  if (input.curiosityHint) {
    questionsRaw.unshift({
      id: "curiosity-hint",
      kind: "curiosity",
      question: "What learnable gap is the curiosity organ pointing at?",
      action: asText(input.curiosityHint, 240),
    });
  }
  if (thrash && thrash.penalty > 0) {
    questionsRaw.unshift({
      id: "anti-thrash",
      kind: "entropy",
      question: "What is the different route required by low-entropy repeated failure?",
      action: thrash.reason,
    });
  }

  const maxQuestions = Math.max(1, Number(opts.maxQuestions ?? 5));
  const maxChecks = Math.max(1, Number(opts.maxChecks ?? 3));
  const qCap = capList(questionsRaw, maxQuestions);
  const cCap = capList(checksFor(benchmark, input, decision), maxChecks);

  return {
    protocol: OMEGA_REASONING_FRONTIER_PROTOCOL,
    benchmark,
    role,
    control: {
      action: decision.action,
      mode: decision.mode,
      reason: decision.reason,
      curiosity,
      antiThrash: thrash,
      score: Math.max(Number(curiosity.score) || 0, thrash ? Number(thrash.score) || 0 : 0),
    },
    selfQuestions: qCap.kept,
    checks: cCap.kept,
    routeHints: routeHintsFor(benchmark, input, decision),
    dropped: { questions: qCap.dropped, checks: cCap.dropped },
  };
}

export function renderReasoningFrontierPrompt(frontier, opts = {}) {
  if (!frontier || frontier.protocol !== OMEGA_REASONING_FRONTIER_PROTOCOL) return "";
  const maxChars = Math.max(400, Number(opts.maxChars ?? 1800));
  const lines = [];
  lines.push("[REASONING-FRONTIER] control=" + frontier.control.action + " mode=" + frontier.control.mode + " — " + asText(frontier.control.reason, 240));
  lines.push("Ask and answer these SELF-QUESTIONS internally before acting; do not use ask_matrix for them:");
  frontier.selfQuestions.forEach((q, i) => {
    lines.push((i + 1) + ". " + q.question + " ACTION: " + q.action);
  });
  lines.push("Minimal checks:");
  frontier.checks.forEach((c, i) => {
    lines.push((i + 1) + ". " + c.check + " SUCCESS: " + c.success);
  });
  if (frontier.routeHints.length) lines.push("Routing: " + frontier.routeHints.join(" "));
  return lines.join("\n").slice(0, maxChars);
}

export function runReasoningFrontierSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("ok - " + name); } else { fail++; log.push("FAIL - " + name); } };

  const arc = buildReasoningFrontier({ benchmark: "arc", role: "visual_spatial_reasoner", candidateCount: 0, trainPairCount: 3, activeRoles: ["visual_spatial_reasoner", "object_tracker"] });
  ok("arc: includes train execution check", arc.checks.some((c) => c.id === "arc-train-exec"));
  ok("arc: asks invariant question", arc.selfQuestions.some((q) => q.id === "arc-invariant"));
  ok("arc: render tells member not to ask matrix for self-questions", /do not use ask_matrix/.test(renderReasoningFrontierPrompt(arc)));

  const noisy = buildReasoningFrontier({ benchmark: "arc", progressHistory: [0.9, 0.9, 0.9, 0.9], visitCount: 50, candidateCount: 1 });
  ok("curiosity: flat high error is not explored as learning progress", noisy.control.curiosity.action === "exploit" && noisy.control.curiosity.learningProgress === 0);
  ok("candidate: existing candidate routes to verification", noisy.control.action === "verify-candidate");

  const thrash = buildReasoningFrontier({
    benchmark: "arc",
    recentFailures: [{ approachHash: "same-rule", approach: "same bad rule", count: 5, reason: "oracle refuted" }],
  });
  ok("anti-thrash: repeated failure forces a route change", ["research", "decompose", "switch-technique"].includes(thrash.control.action));
  ok("anti-thrash: self-question names entropy route", thrash.selfQuestions.some((q) => q.id === "anti-thrash"));

  const capped = buildReasoningFrontier({ benchmark: "arc", curiosityHint: "try object view" }, { maxQuestions: 2, maxChecks: 1 });
  ok("caps: dropped counts are reported", capped.selfQuestions.length === 2 && capped.checks.length === 1 && capped.dropped.questions > 0 && capped.dropped.checks > 0);

  console.log("[reasoning-frontier-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = String(process.argv[2] || "");
  if (command === "--selftest" || process.argv.includes("--selftest")) {
    process.exitCode = runReasoningFrontierSelftest() ? 0 : 1;
  } else {
    console.log("usage: node reasoning-frontier.mjs --selftest");
  }
}
