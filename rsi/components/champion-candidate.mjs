#!/usr/bin/env node
// champion-candidate - fitness-aware promotion admission.
//
// A self-edit becomes the live runner ONLY if it beats the current champion on
// FRESH pass@1 (honest-scoreboard fitness), measured on a SHARED task sample so
// environment drift is common-mode and cancels — the mechanism four independent
// fields converge on (paired confidence sequence / Kayenta canary / frozen-ancestor
// replay / differential testing) and the witness-vs-champion blueprint (Gita 3.21:
// beat the established standard, not an absolute threshold).
//
// Pure decision + sampling here (unit-tested); the canary EXECUTION (running both
// runners on the sample) lives in the matrix runtime, which feeds the {successes,
// trials} pairs into championCandidateVerdict.

import { fileURLToPath } from "node:url";
import { promotionDecision } from "./matrix-evolution.mjs";
import { honestFitness, isHonestSolve } from "./honest-scoreboard.mjs";

export const CHAMPION_CANDIDATE_PROTOCOL = "omega-champion-candidate/v0";

// Pick a shared A/B task sample: distinct tasks the champion has ATTEMPTED
// (mix of solved + unsolved so the candidate can both hold gains and win new
// ones). Deterministic order (no RNG — resume-safe), most-recent first.
// NOTE ON SAMPLE SIZE: Wilson separation needs power. A real gap of ~2x pass-rate
// needs ~25-30 paired trials to clear 95%; n<15 will almost always read
// "insufficient" (honest — it refuses to promote on thin evidence). Default 24.
export function canarySampleTasks(championRows = [], benchmark, { n = 24 } = {}) {
  const seen = new Set();
  const solved = [];
  const unsolved = [];
  const rows = (Array.isArray(championRows) ? championRows : []).filter((r) => r && r.benchmark === benchmark && r.task);
  for (let i = rows.length - 1; i >= 0; i--) {           // most-recent first
    const r = rows[i];
    if (seen.has(r.task)) continue;
    seen.add(r.task);
    (isHonestSolve(r) ? solved : unsolved).push(r.task);
  }
  // Interleave solved/unsolved so the sample tests both regression and new wins.
  const out = [];
  let si = 0, ui = 0;
  while (out.length < n && (si < solved.length || ui < unsolved.length)) {
    if (si < solved.length) out.push(solved[si++]);
    if (out.length < n && ui < unsolved.length) out.push(unsolved[ui++]);
  }
  return out;
}

// The verdict. champion/candidate = { successes, trials } honest fitness on the
// SAME sample. Three-way (matches Wald SPRT): promote / reject / insufficient.
// - insufficient  → not enough evidence either way (hold, gather more; never promote)
// - reject        → candidate did not beat champion (Wilson lower not above upper)
// - promote       → candidate's Wilson lower bound clears champion's upper bound + margin
export function championCandidateVerdict({ champion = null, candidate = null, minTrials = 8, margin = 0 } = {}) {
  const c = candidate || { successes: 0, trials: 0 };
  const m = champion || { successes: 0, trials: 0 };
  if ((Number(c.trials) || 0) < minTrials || (Number(m.trials) || 0) < minTrials) {
    return {
      protocol: CHAMPION_CANDIDATE_PROTOCOL,
      verdict: "insufficient",
      promote: false,
      reason: "insufficient paired evidence (need >=" + minTrials + " trials each; have candidate=" + (c.trials || 0) + " champion=" + (m.trials || 0) + ")",
      champion: m, candidate: c,
    };
  }
  const decision = promotionDecision(c, m, { minTrials, margin });
  return {
    protocol: CHAMPION_CANDIDATE_PROTOCOL,
    verdict: decision.promote ? "promote" : "reject",
    promote: decision.promote === true,
    reason: decision.promote
      ? "candidate fresh-pass@1 beats champion on the shared sample (Wilson lower " + fmt(decision.challengerLo) + " > champion upper " + fmt(decision.championHi) + ")"
      : "candidate does not beat champion on the shared sample (" + decision.reason + ")",
    champion: m, candidate: c,
    challengerLo: decision.challengerLo, championHi: decision.championHi,
  };
}

function fmt(x) { return x == null ? "?" : Number(x).toFixed(3); }

// Convenience: compute both fitnesses from already-collected canary ledger rows
// (rows tagged to each runner) restricted to the shared sample, then decide.
export function verdictFromCanaryRows({ championRows = [], candidateRows = [], benchmark, sampleTasks = null, minTrials = 8, margin = 0 } = {}) {
  const restrict = (rows) => sampleTasks && sampleTasks.length
    ? rows.filter((r) => r && sampleTasks.includes(r.task))
    : rows;
  const champion = honestFitness(restrict(championRows), benchmark);
  const candidate = honestFitness(restrict(candidateRows), benchmark);
  return championCandidateVerdict({ champion, candidate, minTrials, margin });
}

export function runChampionCandidateSelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[champion-candidate] FAIL " + n); } };

  // Clear win at adequate n: candidate 27/30, champion 9/30 → Wilson intervals separate.
  const win = championCandidateVerdict({ candidate: { successes: 27, trials: 30 }, champion: { successes: 9, trials: 30 } });
  ok("clear improvement at adequate n promotes", win.verdict === "promote" && win.promote === true);

  // Honest conservatism: a real-looking 9/10 vs 3/10 does NOT clear 95% Wilson at n=10 → not promote.
  const smallGap = championCandidateVerdict({ candidate: { successes: 9, trials: 10 }, champion: { successes: 3, trials: 10 } });
  ok("small-sample gap does not promote (honest power)", smallGap.promote === false);

  // No improvement: both 15/30 → reject.
  const tie = championCandidateVerdict({ candidate: { successes: 15, trials: 30 }, champion: { successes: 15, trials: 30 } });
  ok("no separation rejects", tie.verdict === "reject" && tie.promote === false);

  // Regression: candidate worse → reject.
  const worse = championCandidateVerdict({ candidate: { successes: 6, trials: 30 }, champion: { successes: 24, trials: 30 } });
  ok("regression rejects", worse.promote === false);

  // Thin evidence: 3 trials → insufficient, never promote.
  const thin = championCandidateVerdict({ candidate: { successes: 3, trials: 3 }, champion: { successes: 0, trials: 3 } });
  ok("thin evidence is insufficient, holds", thin.verdict === "insufficient" && thin.promote === false);

  // Sampling: interleaves solved + unsolved, dedups, caps at n.
  const rows = [
    ...Array.from({ length: 6 }, (_, i) => ({ benchmark: "arc", task: "s" + i, solved: true, fresh: true, candidates: 1 })),
    ...Array.from({ length: 6 }, (_, i) => ({ benchmark: "arc", task: "u" + i, solved: false, fresh: true, candidates: 1 })),
    { benchmark: "arc", task: "s0", solved: true, fresh: true, candidates: 1 }, // dup
    { benchmark: "tb2", task: "x0", solved: true, fresh: true, candidates: 1 }, // other bench
  ];
  const sample = canarySampleTasks(rows, "arc", { n: 6 });
  ok("sample size capped", sample.length === 6);
  ok("sample dedups + only arc", new Set(sample).size === 6 && !sample.includes("x0"));
  ok("sample mixes solved + unsolved", sample.some((t) => t.startsWith("s")) && sample.some((t) => t.startsWith("u")));

  // verdictFromCanaryRows: candidate solves the unsolved ones the champion missed (n=30 for power).
  const championRows = [
    ...Array.from({ length: 30 }, (_, i) => ({ benchmark: "arc", task: "t" + i, solved: i < 9, fresh: true, candidates: 1 })),
  ];
  const candidateRows = [
    ...Array.from({ length: 30 }, (_, i) => ({ benchmark: "arc", task: "t" + i, solved: i < 24, fresh: true, candidates: 1 })),
  ];
  const v = verdictFromCanaryRows({ championRows, candidateRows, benchmark: "arc", sampleTasks: championRows.map((r) => r.task) });
  ok("canary rows → candidate beats champion", v.promote === true && v.candidate.successes === 24 && v.champion.successes === 9);

  console.log("[champion-candidate-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runChampionCandidateSelftest() ? 0 : 1;
}
