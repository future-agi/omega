#!/usr/bin/env node
// dynamic-priority - goal attention as an EMERGENT function of the live capability landscape, NOT a
// hand-tuned per-benchmark constant.
//
// The anti-pattern this replaces: hardcoded priorities ("swe=300000", "arc=295000", "benchmark=190000-i",
// "mission benchmark gets +30000"). Every one of those is a human rule that (a) does not scale to 100s of
// benchmarks (you cannot hand-rank 100s) and (b) freezes the matrix's attention to what a human typed
// instead of to where the real gap is.
//
// The principle: a goal's priority = how far its benchmark is from its target (the GAP) modulated by how
// stuck it is (SEVERITY, from the real plateau detector). No benchmark names, no tiers. swe rises to the
// top because it sits at 2% vs a 75% target (gap .73), not because a human called it "the mission". As the
// matrix CLOSES a gap, that goal's priority DECAYS and attention shifts on its own — self-organizing
// allocation. The ONE structural prior: a goal tied to a live capability gap outranks untethered
// self-maintenance (which has no gap to measure and is valued only by urgency) — otherwise the matrix
// drowns in maintenance autoissues while the benchmarks it exists to move sit starved (the live pathology
// that motivated this: 35 maintenance goals at 300k, the swe capability goal at 189998).
//
// Pure decisions only (unit-tested). The runtime supplies live rates (honestScoreboard), targets, and
// per-goal severity; this decides the number. Recomputed every matrix cycle, so priority tracks reality.

import { fileURLToPath } from "node:url";

export const DYNAMIC_PRIORITY_PROTOCOL = "omega-dynamic-priority/v0";

const SEV_RANK = { critical: 3, high: 2, normal: 1, low: 0 };
export function severityRank(sev) { const r = SEV_RANK[String(sev || "normal").toLowerCase()]; return r == null ? 1 : r; }

// The scale weights are GENERAL (framework-level), not per-benchmark: gap dominates, severity modulates.
const GAP_SPAN = 100000;   // full gap-to-target spans this much priority (the dominant, dynamic term)
const SEV_SPAN = 5000;     // severity only breaks ties among similar-gap capability goals
const CAP_FLOOR = 200000;  // any live capability gap floors above all self-maintenance
const MAINT_FLOOR = 50000; // untethered self-maintenance: urgency-only, always below capability work

// currentRate/targetRate in [0,1]. isCapability defaults to "has a real benchmark gap signal".
export function dynamicGoalPriority({ currentRate = null, targetRate = null, severity = "normal", isCapability = null } = {}) {
  const hasSignal = currentRate != null && targetRate != null && Number.isFinite(Number(currentRate)) && Number.isFinite(Number(targetRate));
  const gap = hasSignal ? Math.max(0, Math.min(1, Number(targetRate) - Number(currentRate))) : 0;
  const sev = severityRank(severity);
  const capability = isCapability == null ? hasSignal : !!isCapability;
  if (!capability) return Math.round(MAINT_FLOOR + sev * (SEV_SPAN * 2)); // 50k..80k, always below capability work
  return Math.round(CAP_FLOOR + gap * GAP_SPAN + sev * SEV_SPAN);          // gap-dominant; furthest-from-target leads
}

const BENCH_RE = /\b(arc|tb2|swe|gaia|finance)\b/i;
// A goal's benchmark: explicit field (not the generic "matrix"), else parsed from its text ("target area swe").
export function goalBenchmark(goal = {}) {
  const b = String(goal.benchmark || "").toLowerCase();
  if (b && b !== "matrix") return b;
  const hay = String(goal.text || goal.issue || goal.title || goal.summary || "");
  const m = hay.match(BENCH_RE);
  return m ? m[1].toLowerCase() : null;
}

// Recompute priorities for a batch of goals from the live signal. Mission-umbrella goals keep a sentinel
// above worked goals (they are decomposed, not executed directly). Returns new goal objects (pure) stamped
// dynamicPriority:true so it is visible in the ledger that attention is emergent, not hand-set.
// missionSentinel sits JUST BELOW the capability floor: activeGoal() picks purely by priority and does NOT
// skip mission-kind, so a concrete benchmark goal with any live gap (>= CAP_FLOOR) must always be chosen
// over the mission umbrella; the umbrella is only selected when no capability work is pending (idle re-plan).
export function repriorizeGoals(goals = [], { rateByBenchmark = {}, targetByBenchmark = {}, severityByGoalId = {}, missionSentinel = CAP_FLOOR - 1 } = {}) {
  return (Array.isArray(goals) ? goals : []).map((g) => {
    if (!g || typeof g !== "object") return g;
    if (g.kind === "mission") return { ...g, priority: missionSentinel, dynamicPriority: true };
    const bench = goalBenchmark(g);
    const currentRate = bench != null && bench in rateByBenchmark ? rateByBenchmark[bench] : null;
    const targetRate = bench != null && bench in targetByBenchmark ? targetByBenchmark[bench] : null;
    const severity = severityByGoalId[g.id] || g.severity || "normal";
    const priority = dynamicGoalPriority({ currentRate, targetRate, severity, isCapability: bench != null && targetRate != null });
    return { ...g, priority, dynamicPriority: true, priorityBenchmark: bench, priorityGap: (currentRate != null && targetRate != null) ? Math.max(0, targetRate - currentRate) : null };
  });
}

export function runDynamicPrioritySelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[dynamic-priority] FAIL " + n); } };

  // gap dominates: a benchmark far from target outranks one near target, regardless of name
  const swe = dynamicGoalPriority({ currentRate: 0.02, targetRate: 0.75, severity: "high" });   // gap .73
  const arc = dynamicGoalPriority({ currentRate: 0.79, targetRate: 0.90, severity: "high" });   // gap .11
  ok("bigger gap => higher priority (swe far-from-target beats arc near-target)", swe > arc);
  ok("gap is the dominant term (swe leads arc by ~gap difference)", (swe - arc) > 50000);

  // capability work always outranks untethered self-maintenance
  const maint = dynamicGoalPriority({ severity: "critical" });                                   // no gap signal
  ok("capability gap outranks even a CRITICAL maintenance goal", arc > maint && swe > maint);
  ok("maintenance is urgency-only, in its own band", maint >= 50000 && maint <= 80000);

  // closing the gap DECAYS priority (attention self-shifts)
  const sweProgressed = dynamicGoalPriority({ currentRate: 0.60, targetRate: 0.75, severity: "high" }); // gap .15
  ok("closing the gap lowers priority (self-organizing shift)", sweProgressed < swe);

  // a benchmark AT target needs no work
  const done = dynamicGoalPriority({ currentRate: 0.95, targetRate: 0.75, severity: "normal" });  // gap 0
  ok("benchmark past target ~ floor (no wasted attention)", done <= CAP_FLOOR + SEV_SPAN * 1 + 1);

  // repriorize a mixed live goal set: swe autoissue (parsed from text) should top the maintenance goals
  const goals = [
    { id: "g-swe", kind: "feedback", benchmark: "matrix", text: "Close Matrix feedback loop for target area swe. plateau", severity: "high" },
    { id: "g-arc", kind: "feedback", benchmark: "matrix", text: "target area arc plateau", severity: "high" },
    { id: "g-maint", kind: "feedback", benchmark: "matrix", text: "refactor internal logging", severity: "critical" },
    { id: "matrix-v2-mission", kind: "mission", benchmark: "matrix", text: "mission" },
  ];
  const rep = repriorizeGoals(goals, {
    rateByBenchmark: { swe: 0.02, arc: 0.79 },
    targetByBenchmark: { swe: 0.75, arc: 0.90 },
  });
  const byId = Object.fromEntries(rep.map((g) => [g.id, g]));
  ok("repriorize: swe autoissue parsed from text gets the swe gap", byId["g-swe"].priorityBenchmark === "swe" && byId["g-swe"].priority > byId["g-arc"].priority);
  ok("repriorize: capability goals outrank the critical maintenance goal", byId["g-arc"].priority > byId["g-maint"].priority);
  ok("repriorize: active capability work with a gap outranks the mission umbrella", byId["g-swe"].priority > byId["matrix-v2-mission"].priority && byId["g-arc"].priority > byId["matrix-v2-mission"].priority);
  ok("repriorize: mission umbrella sits above idle maintenance", byId["matrix-v2-mission"].priority > byId["g-maint"].priority);
  ok("repriorize: every goal stamped dynamicPriority", rep.every((g) => g.dynamicPriority === true));

  console.log("[dynamic-priority-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runDynamicPrioritySelftest() ? 0 : 1;
}
