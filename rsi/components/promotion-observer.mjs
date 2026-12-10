#!/usr/bin/env node
// promotion-observer - post-promotion fitness observation for the RSI loop.
//
// Closes the promote -> OBSERVE -> demote/climb loop with the statistics the
// research sidecars demanded (Wilson bounds via matrix-evolution, fail-closed):
//   - REGRESSION: after a source promotion, compare executed fresh-solve fitness
//     BEFORE vs AFTER the promotion. Demote only on a statistically CONFIRMED
//     regression (before's Wilson lower bound clears after's upper bound with an
//     evidence floor) - a noisy dip never rolls back, insufficient evidence holds.
//   - GENERATION (A8): the genome generation climbs only when the measured
//     fresh-solve rate beats the recorded best - kills "generation 0 theater"
//     without faking progress.
// Pure decisions only: callers load ledger rows and persist results.

import { fileURLToPath } from "node:url";
import { promotionDecision, nextGeneration } from "./matrix-evolution.mjs";
import { isHonestSolve } from "./honest-scoreboard.mjs";

export const PROMOTION_OBSERVER_PROTOCOL = "omega-promotion-observer/v0";

function ts(value) {
  const t = Date.parse(String(value || ""));
  return Number.isFinite(t) ? t : NaN;
}

// Counts DISTINCT tasks (not rows) and a "success" is an HONEST solve (fresh + official-k budget) —
// the SAME definition the scoreboard and selection use, so the observer/genome can't be fooled by the
// pass@k inflation the scoreboard was built to kill (QC A1). Dedups per task within the window.
export function windowedFitness(rows = [], { sinceMs = -Infinity, untilMs = Infinity, freshOnly = true } = {}) {
  const key = (r) => String(r.benchmark || "?") + ":" + String(r.task || "");
  const attemptedAll = new Set(), solvedAll = new Set();
  const byBench = {}; // bench -> {attempted:Set, solved:Set}
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    const t = ts(row.ts);
    if (!Number.isFinite(t) || t < sinceMs || t >= untilMs) continue;
    if (freshOnly && row.fresh !== true) continue;
    if (!row.task) continue;
    const bench = String(row.benchmark || "?");
    byBench[bench] = byBench[bench] || { attempted: new Set(), solved: new Set() };
    const k = key(row);
    attemptedAll.add(k); byBench[bench].attempted.add(k);
    if (isHonestSolve(row)) { solvedAll.add(k); byBench[bench].solved.add(k); }
  }
  const byBenchmark = {};
  for (const [b, v] of Object.entries(byBench)) byBenchmark[b] = { successes: v.solved.size, trials: v.attempted.size };
  return { successes: solvedAll.size, trials: attemptedAll.size, byBenchmark };
}

export function observePromotionHealth({ ledgerRows = [], promotionTs = "", now = "" } = {}, opts = {}) {
  const promoMs = ts(promotionTs);
  const nowMs = ts(now) || Date.now();
  if (!Number.isFinite(promoMs)) {
    return { protocol: PROMOTION_OBSERVER_PROTOCOL, verdict: "no-promotion", reason: "no promotion timestamp supplied", shouldDemote: false };
  }
  const afterSpanMs = Math.max(0, nowMs - promoMs);
  const minObserveMs = Math.max(0, Number(opts.minObserveMs ?? 15 * 60 * 1000));
  if (afterSpanMs < minObserveMs) {
    return { protocol: PROMOTION_OBSERVER_PROTOCOL, verdict: "observing", reason: "only " + Math.round(afterSpanMs / 60000) + "min since promotion (need " + Math.round(minObserveMs / 60000) + "min)", shouldDemote: false };
  }
  const windowMs = Math.min(afterSpanMs, Math.max(1, Number(opts.maxWindowMs ?? 6 * 60 * 60 * 1000)));
  const after = windowedFitness(ledgerRows, { sinceMs: nowMs - windowMs, untilMs: nowMs });
  const before = windowedFitness(ledgerRows, { sinceMs: promoMs - windowMs, untilMs: promoMs });
  const minTrials = Math.max(1, Number(opts.minTrials ?? 8));
  // ENVIRONMENT CONTROL (Price-equation lesson: observed decline is not
  // necessarily caused by the promoted change — lanes die, eval infra breaks,
  // benchmark mixes shift between windows). A regression is only attributable
  // to the promotion when the SAME benchmark carries enough evidence on BOTH
  // sides and shows a Wilson-separated decline there. Aggregate cross-window
  // comparisons are reported but never demote on their own.
  const margin = Math.max(0, Number(opts.margin ?? 0));
  const perBenchmark = {};
  let regressedBenchmarks = [];
  for (const bench of new Set([...Object.keys(before.byBenchmark || {}), ...Object.keys(after.byBenchmark || {})])) {
    const b = (before.byBenchmark || {})[bench] || { successes: 0, trials: 0 };
    const a = (after.byBenchmark || {})[bench] || { successes: 0, trials: 0 };
    const d = promotionDecision({ successes: b.successes, trials: b.trials }, { successes: a.successes, trials: a.trials }, { minTrials, margin });
    perBenchmark[bench] = { before: b, after: a, regressed: d.promote === true, decision: d };
    if (d.promote === true) regressedBenchmarks.push(bench);
  }
  const aggregate = promotionDecision(
    { successes: before.successes, trials: before.trials },
    { successes: after.successes, trials: after.trials },
    { minTrials, margin }
  );
  const anyComparable = Object.values(perBenchmark).some((p) => p.before.trials >= minTrials && p.after.trials >= minTrials);
  const verdict = regressedBenchmarks.length ? "regressed" : (anyComparable ? "healthy" : "insufficient-evidence");
  const worst = regressedBenchmarks[0] ? perBenchmark[regressedBenchmarks[0]].decision : null;
  return {
    protocol: PROMOTION_OBSERVER_PROTOCOL,
    verdict,
    shouldDemote: verdict === "regressed",
    reason: verdict === "regressed"
      ? "CONFIRMED regression in " + regressedBenchmarks.join(",") + ": pre-promotion Wilson lower bound (" + (worst && worst.challengerLo != null ? worst.challengerLo.toFixed(3) : "?") + ") clears post-promotion upper bound (" + (worst && worst.championHi != null ? worst.championHi.toFixed(3) : "?") + ") within the same benchmark"
      : (anyComparable ? "no same-benchmark Wilson separation" : "no benchmark has enough evidence on both sides of the promotion"),
    regressedBenchmarks,
    perBenchmark,
    before,
    after,
    windowMs,
    decision: aggregate,
  };
}

export function updateGenomeFromObservation(genomeState = {}, observation = {}, { minDelta = 0.01 } = {}) {
  const bestScores = { ...(genomeState && genomeState.bestScores || {}) };
  const fit = observation && observation.after ? observation.after : observation;
  const trials = Math.max(0, Number(fit && fit.trials) || 0);
  const successes = Math.max(0, Number(fit && fit.successes) || 0);
  if (!trials) {
    return { ...genomeState, bestScores, climbed: false, reason: "no fresh executed trials in window" };
  }
  const overall = successes / trials;
  const prior = { generation: Number(genomeState && genomeState.generation) || 0, bestScore: Number(bestScores.overall) };
  const next = nextGeneration(prior, overall, { minDelta });
  if (next.climbed) bestScores.overall = next.bestScore;
  for (const [bench, f] of Object.entries(fit.byBenchmark || {})) {
    if (!f || !f.trials) continue;
    const rate = f.successes / f.trials;
    if (!Number.isFinite(Number(bestScores[bench])) || rate > Number(bestScores[bench]) + minDelta) bestScores[bench] = rate;
  }
  return {
    ...genomeState,
    generation: next.generation,
    bestScores,
    climbed: next.climbed,
    observedScore: overall,
    reason: next.climbed ? "fresh-solve rate " + overall.toFixed(3) + " beats best " + (Number.isFinite(prior.bestScore) ? prior.bestScore.toFixed(3) : "none") : "no improvement over best",
  };
}

export function runPromotionObserverSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[promotion-observer] FAIL " + name); } };
  const mk = (minOffset, solved, fresh = true, benchmark = "arc") => ({
    ts: new Date(Date.parse("2026-01-01T12:00:00Z") + minOffset * 60000).toISOString(),
    benchmark, solved, fresh, task: benchmark + "_t" + minOffset, // distinct task per row (correct per-task counting)
  });
  const promoTs = "2026-01-01T12:00:00Z";
  const now = "2026-01-01T14:00:00Z";

  // Healthy: similar before/after rates
  const healthyRows = [
    ...Array.from({ length: 10 }, (_, i) => mk(-110 + i * 10, i % 2 === 0)),
    ...Array.from({ length: 10 }, (_, i) => mk(5 + i * 10, i % 2 === 0)),
  ];
  const healthy = observePromotionHealth({ ledgerRows: healthyRows, promotionTs: promoTs, now });
  ok("similar rates -> healthy, no demote", healthy.verdict === "healthy" && healthy.shouldDemote === false);

  // Confirmed regression: before 9/10, after 1/10
  const regressedRows = [
    ...Array.from({ length: 10 }, (_, i) => mk(-110 + i * 10, i !== 0)),
    ...Array.from({ length: 10 }, (_, i) => mk(5 + i * 10, i === 0)),
  ];
  const regressed = observePromotionHealth({ ledgerRows: regressedRows, promotionTs: promoTs, now });
  ok("collapse after promotion -> regressed + demote", regressed.verdict === "regressed" && regressed.shouldDemote === true);
  ok("regression reason cites Wilson bounds", /Wilson lower bound/.test(regressed.reason));

  // Insufficient evidence holds (3 rows each)
  const thinRows = [mk(-30, true), mk(-20, false), mk(-10, true), mk(10, false), mk(20, false), mk(30, false)];
  const thin = observePromotionHealth({ ledgerRows: thinRows, promotionTs: promoTs, now });
  ok("thin evidence -> hold, never demote", thin.verdict === "insufficient-evidence" && thin.shouldDemote === false);

  // Too-early observation
  const early = observePromotionHealth({ ledgerRows: healthyRows, promotionTs: "2026-01-01T13:55:00Z", now });
  ok("early window -> observing", early.verdict === "observing" && early.shouldDemote === false);

  // Memory-seeded rows never count
  const seededRows = Array.from({ length: 20 }, (_, i) => mk(-110 + i * 11, true, false));
  const seeded = observePromotionHealth({ ledgerRows: seededRows, promotionTs: promoTs, now });
  ok("non-fresh rows excluded", seeded.before.trials === 0 && seeded.after.trials === 0);

  // ENVIRONMENT DRIFT is NOT a regression: before = healthy arc grind, after =
  // arc lane nearly dead (2 rows) + a different benchmark (swe) failing on infra.
  // No single benchmark has evidence on both sides -> hold, never demote.
  const driftRows = [
    ...Array.from({ length: 12 }, (_, i) => mk(-115 + i * 9, i % 3 !== 0, true, "arc")),
    mk(10, false, true, "arc"), mk(30, false, true, "arc"),
    ...Array.from({ length: 10 }, (_, i) => mk(5 + i * 11, false, true, "swe")),
  ];
  const drift = observePromotionHealth({ ledgerRows: driftRows, promotionTs: promoTs, now });
  ok("environment drift (lane died + new bench) does NOT demote", drift.shouldDemote === false && drift.verdict === "insufficient-evidence");

  // Same-benchmark confirmed regression still demotes.
  const sameBenchRows = [
    ...Array.from({ length: 10 }, (_, i) => mk(-110 + i * 10, i !== 0, true, "arc")),
    ...Array.from({ length: 10 }, (_, i) => mk(5 + i * 10, i === 0, true, "arc")),
    ...Array.from({ length: 10 }, (_, i) => mk(5 + i * 10, false, true, "swe")),
  ];
  const sameBench = observePromotionHealth({ ledgerRows: sameBenchRows, promotionTs: promoTs, now });
  ok("same-benchmark regression still demotes and names the benchmark", sameBench.shouldDemote === true && sameBench.regressedBenchmarks.includes("arc") && /within the same benchmark/.test(sameBench.reason));

  // Generation climbs only on improvement
  const g0 = { generation: 0, bestScores: {} };
  const g1 = updateGenomeFromObservation(g0, { after: { successes: 6, trials: 10, byBenchmark: { arc: { successes: 6, trials: 10 } } } });
  ok("first observation climbs generation", g1.generation === 1 && g1.climbed === true && g1.bestScores.overall === 0.6);
  const g2 = updateGenomeFromObservation(g1, { after: { successes: 5, trials: 10, byBenchmark: {} } });
  ok("worse observation does not climb", g2.generation === 1 && g2.climbed === false);
  const g3 = updateGenomeFromObservation(g2, { after: { successes: 8, trials: 10, byBenchmark: {} } });
  ok("better observation climbs again", g3.generation === 2 && g3.bestScores.overall === 0.8);
  const gEmpty = updateGenomeFromObservation(g3, { after: { successes: 0, trials: 0, byBenchmark: {} } });
  ok("no trials -> no change", gEmpty.generation === 2 && gEmpty.climbed === false);

  console.log("[promotion-observer-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runPromotionObserverSelftest() ? 0 : 1;
}
