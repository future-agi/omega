#!/usr/bin/env node
// imagination-runtime - live adapter for the pure imagineConjectures drive.
//
// The evolution drive is symbolic and benchmark-neutral. This adapter turns
// task-cell state into a compact conjecture block members can actually test.

import { fileURLToPath } from "node:url";
import { imagineConjectures } from "./evolution-drives.mjs";

export const IMAGINATION_RUNTIME_PROTOCOL = "omega-imagination-runtime/v0";

function cleanToken(value, fallback = "") {
  return String(value ?? fallback)
    .replace(/[^a-zA-Z0-9_.:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function unique(values = []) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const token = cleanToken(value);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function failureToken(row, index) {
  const raw = row && (row.approachHash || row.approach || row.reason || row.error || row.id);
  return cleanToken(raw, "failure-" + index);
}

export function buildImaginationRuntimePlan(input = {}, opts = {}) {
  const benchmark = cleanToken(input.benchmark, "task");
  const task = cleanToken(input.task || input.taskId, "unknown");
  const role = cleanToken(input.role || input.member, "member");
  const activeRoles = unique(input.activeRoles || []).slice(0, 6);
  const recentFailures = Array.isArray(input.recentFailures) ? input.recentFailures : [];
  const failureAtoms = unique(recentFailures.map(failureToken)).slice(0, 5);
  const atoms = unique([
    benchmark,
    role,
    "acceptance-contract",
    "smallest-repro",
    "producer-proof",
    "counterexample",
    ...activeRoles,
    ...failureAtoms,
  ]).slice(0, Math.max(6, Number(opts.maxAtoms) || 12));
  const operators = [
    { name: "falsify", arity: 2, commutative: false },
    { name: "combine", arity: 2, commutative: true },
    { name: "probe", arity: 2, commutative: false },
  ];
  const known = failureAtoms.flatMap((atom) => [
    { op: "probe", args: [atom, "acceptance-contract"] },
    { op: "falsify", args: [atom, "counterexample"] },
  ]);
  const roleSet = new Set(activeRoles.concat(role));
  const constraints = [
    (candidate) => Array.isArray(candidate.args) && new Set(candidate.args).size === candidate.args.length,
    (candidate) => !candidate.args.every((arg) => roleSet.has(String(arg))),
  ];
  const conjectures = imagineConjectures(
    { atoms, operators, known, constraints },
    {
      maxCandidates: Math.max(1, Number(opts.maxConjectures) || 4),
      plausibilityFloor: Number(opts.plausibilityFloor ?? 0.5),
    }
  );
  return {
    protocol: IMAGINATION_RUNTIME_PROTOCOL,
    benchmark,
    task,
    role,
    active: conjectures.length > 0,
    atomCount: atoms.length,
    recentFailureCount: recentFailures.length,
    conjectures,
  };
}

function explainConjecture(conjecture) {
  const args = Array.isArray(conjecture.args) ? conjecture.args : [];
  if (conjecture.op === "falsify") return "try to break " + args[0] + " using " + args[1];
  if (conjecture.op === "combine") return "combine " + args.join(" with ") + " into one concrete testable tactic";
  if (conjecture.op === "probe") return "probe " + args[0] + " through " + args[1] + " before repeating older work";
  return String(conjecture.expr || conjecture.op || "conjecture");
}

export function renderImaginationRuntimePrompt(plan = {}, opts = {}) {
  const conjectures = Array.isArray(plan.conjectures) ? plan.conjectures : [];
  if (!conjectures.length) return "";
  const maxChars = Math.max(200, Number(opts.maxChars) || 900);
  const lines = conjectures.slice(0, Math.max(1, Number(opts.maxLines) || 4)).map((conjecture, index) =>
    (index + 1) + ". " + String(conjecture.expr || "").slice(0, 90) +
    " -> " + explainConjecture(conjecture).slice(0, 180)
  );
  return (
    "[IMAGINATION] Bold conjectures to test, not answers to trust. Pick one and turn it into a falsifiable check before repeating a known approach:\n" +
    lines.join("\n")
  ).slice(0, maxChars);
}

export function imaginationRuntimeAuditRow(plan = {}, meta = {}) {
  const conjectures = Array.isArray(plan.conjectures) ? plan.conjectures : [];
  return {
    ts: meta.ts || new Date().toISOString(),
    kind: "imagination-conjectures",
    protocol: IMAGINATION_RUNTIME_PROTOCOL,
    benchmark: meta.benchmark || plan.benchmark,
    task: meta.task || plan.task,
    team: meta.team,
    member: meta.member || plan.role,
    subtaskId: meta.subtaskId,
    active: conjectures.length > 0,
    conjectureCount: conjectures.length,
    recentFailureCount: plan.recentFailureCount || 0,
    atomCount: plan.atomCount || 0,
    top: conjectures.slice(0, 4).map((conjecture) => ({
      expr: conjecture.expr,
      op: conjecture.op,
      score: conjecture.score,
      novelty: conjecture.novelty,
      plausibility: conjecture.plausibility,
    })),
  };
}

export function runImaginationRuntimeSelftest() {
  const plan = buildImaginationRuntimePlan({
    benchmark: "tb2",
    task: "path-tracing-reverse",
    role: "red_teamer",
    activeRoles: ["engineer", "reviewer"],
    recentFailures: [{ approach: "repeat shader compile guess", reason: "oracle failed image compile" }],
  });
  const prompt = renderImaginationRuntimePrompt(plan);
  const row = imaginationRuntimeAuditRow(plan, { team: 0, subtaskId: "n1" });
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[imagination-runtime-selftest] FAIL " + name);
    }
  };
  ok("builds conjectures", plan.conjectures.length > 0 && plan.active === true);
  ok("prompt is falsifiable", /falsifiable check/.test(prompt) && /IMAGINATION/.test(prompt));
  ok("audit row carries top conjectures", row.kind === "imagination-conjectures" && row.conjectureCount === plan.conjectures.length && row.top.length > 0);
  console.log("[imagination-runtime-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runImaginationRuntimeSelftest() ? 0 : 1;
}
