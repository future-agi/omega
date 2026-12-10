// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// matrix-evolution — the RSI LOOP logic for the agent-branch population (genome = a branch of code).
//
// PURE decision logic only (no git, no I/O, no env). The matrix substrate (rsi-git-matrix.mjs) owns the git
// materialization + manifests; the controller (omega-matrix.mjs) drives the loop; this module owns the DECISIONS:
//
//   A8 nextGeneration       — the genome generation CLIMBS only when measured fitness beats the prior best (couple the
//                             object-loop's executed gains into the meta-loop; no more "gen0 theater").
//   A4 promotionDecision    — promote a challenger on its EXECUTED in-society fitness, NOT a gold oracle. The owner:
//                             "in real world we will not have answers" → decide on what the society can MEASURE by
//                             execution, sample-aware (Wilson), oracle kept only as a calibration canary.
//   A5 recombineLineages    — "merge 2 lineages to create better - not true always though": assemble a CHILD
//                             population by taking the fitter variant per role across two PROVEN parents (a PROPOSAL;
//                             the gate still disposes).
//   A6 evolutionSchedule    — "scheduler / shared upgrade time / when population evolves": a synchronized cadence that
//                             fires an upgrade once enough fresh executed evidence has accrued.
//   A11 convergenceVerdict  — "what will it stop btw?": a principled STOP rule — the loop has converged when the best
//                             fitness has plateaued (slope below ε) for `patience` rounds, OR the population has
//                             collapsed onto one genome (selection entropy → 0).
//
// RESEARCH: Fisher's fundamental theorem (mean fitness rises with its variance → a climb signal); sample-aware
// selection / sequential testing (Wald) so a noisy lead can't promote; recombination as crossover of proven demes
// (island models); optimization stop rules (plateau detection — improvement-slope below tolerance for a patience
// window, the classic early-stopping criterion); and Shannon entropy of the selection distribution as a diversity/
// convergence gauge (entropy 0 = fixation = converged).
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";
import { wilsonInterval } from "./genome-evolution.mjs";

// ── A8 — generation climbs ONLY on a measured improvement ──────────────────────────────────────────────────────
// state = { generation, bestScore }. observedScore = the genome/population's CURRENT executed fitness (e.g. solve
// rate). Returns the next state + `climbed`. minDelta is a drift barrier (don't ratchet on within-noise wiggle).
export function nextGeneration(state, observedScore, { minDelta = 0 } = {}) {
  const generation = Math.max(0, Math.floor(Number(state && state.generation) || 0));
  const bestScore = Number(state && state.bestScore);
  const score = Number(observedScore);
  if (!Number.isFinite(score)) return { generation, bestScore: Number.isFinite(bestScore) ? bestScore : 0, climbed: false };
  if (!Number.isFinite(bestScore) || score > bestScore + Math.max(0, Number(minDelta) || 0)) {
    return { generation: generation + 1, bestScore: score, climbed: true };
  }
  return { generation, bestScore, climbed: false };
}

// ── A4 — promote on EXECUTED in-society fitness (oracle = calibration only) ─────────────────────────────────────
// challenger/champion = { successes, trials } from the A9 executed-grade ledger (NOT the gold oracle). Promote only
// when the challenger's Wilson LOWER bound clears the champion's Wilson UPPER bound by `margin` (a real, sample-aware
// separation — a noisy lead never promotes), with a minimum evidence floor. Fail-closed: insufficient evidence → HOLD.
export function promotionDecision(challenger, champion, { z = 1.96, minTrials = 8, margin = 0, oracleCalibration = null } = {}) {
  const cs = Math.max(0, Math.floor(Number(challenger && challenger.successes) || 0));
  const ct = Math.max(0, Math.floor(Number(challenger && challenger.trials) || 0));
  const ms = Math.max(0, Math.floor(Number(champion && champion.successes) || 0));
  const mt = Math.max(0, Math.floor(Number(champion && champion.trials) || 0));
  if (ct < minTrials || mt < minTrials) {
    return { promote: false, reason: "insufficient executed evidence (need >=" + minTrials + " trials each)", challengerLo: null, championHi: null };
  }
  const chLo = wilsonInterval(cs, ct, z).lo;
  const chHi = wilsonInterval(ms, mt, z).hi;
  const promote = chLo > chHi + Math.max(0, Number(margin) || 0);
  // The oracle, when supplied, is ONLY a calibration signal — it never gates promotion. Flag a divergence so a drift
  // between the in-society verdict and the (rare) ground truth is observable, not authoritative.
  let calibration = null;
  if (oracleCalibration && Number.isFinite(Number(oracleCalibration.rate))) {
    const insocietyRate = cs / Math.max(1, ct);
    calibration = { oracleRate: Number(oracleCalibration.rate), insocietyRate, divergence: Math.abs(Number(oracleCalibration.rate) - insocietyRate) };
  }
  return {
    promote,
    reason: promote ? "challenger executed-fitness lower bound clears champion upper bound" : "no sample-aware separation",
    challengerLo: chLo, championHi: chHi, calibration,
  };
}

// ── A5 — recombine two PROVEN lineages into a child population (a proposal) ──────────────────────────────────────
// parents = two arrays of genome entries (role/variant/agentId/populationQuota + fitness{successes,trials}). For each
// role, keep the fitter variant (higher Wilson lower bound of executed fitness) across BOTH parents. The child is a
// PROPOSAL — the matrix gate must still prove it before adoption (owner: "not true always though").
export function recombineLineages(parentA, parentB, { z = 1.96 } = {}) {
  const strength = (g) => {
    const s = Math.max(0, Math.floor(Number(g && g.fitness && g.fitness.successes) || 0));
    const n = Math.max(0, Math.floor(Number(g && g.fitness && g.fitness.trials) || 0));
    return n > 0 ? wilsonInterval(s, n, z).lo : -1; // unproven (no trials) loses to any proven variant
  };
  const best = new Map(); // role -> winning genome entry
  for (const g of [...(parentA || []), ...(parentB || [])]) {
    if (!g || g.role == null) continue;
    const cur = best.get(g.role);
    if (!cur || strength(g) > strength(cur)) best.set(g.role, g);
  }
  const child = [...best.values()].map((g, i) => ({
    // A selected manifest entry must retain its executable lineage and policy.
    ...g,
    agentId: g.agentId, role: g.role, variant: g.variant, slotId: i,
    populationQuota: Math.max(1, Number(g.populationQuota) || 1),
    recombinedFrom: g.agentId,
  }));
  return { agents: child, roles: [...best.keys()] };
}

// ── A6 — evolution scheduler / shared upgrade time ──────────────────────────────────────────────────────────────
// Fire an upgrade (restage/promote) on a SYNCHRONIZED cadence: once `minTasksPerCycle` tasks have been graded since
// the last upgrade AND every genome has at least `minEvidencePerGenome` executed trials (so the restage decides on
// real signal, not noise). Returns { upgrade, reason }.
export function evolutionSchedule({ tasksSinceUpgrade = 0, trialsByAgent = {}, agentIds = [] } = {}, { minTasksPerCycle = 12, minEvidencePerGenome = 4 } = {}) {
  if (tasksSinceUpgrade < minTasksPerCycle) {
    return { upgrade: false, reason: "cycle not elapsed (" + tasksSinceUpgrade + "/" + minTasksPerCycle + " tasks)" };
  }
  const thin = (agentIds || []).filter((id) => (Number(trialsByAgent[id]) || 0) < minEvidencePerGenome);
  if (thin.length) {
    return { upgrade: false, reason: thin.length + " genome(s) below evidence floor", thin };
  }
  return { upgrade: true, reason: "cycle elapsed + all genomes have >=" + minEvidencePerGenome + " trials" };
}

// ── A11 — RSI stop / convergence criterion ──────────────────────────────────────────────────────────────────────
// history = chronological best-fitness per generation. Converged when EITHER the recent improvement slope is below
// `epsilon` for `patience` consecutive rounds (plateau / early-stopping), OR the selection distribution has collapsed
// onto one genome (entropy of `quotas` below `entropyFloor` = fixation). Returns { converged, reason, recentGain }.
export function convergenceVerdict(history, { epsilon = 1e-3, patience = 3, quotas = null, entropyFloor = 0.05 } = {}) {
  const h = (history || []).map(Number).filter(Number.isFinite);
  // fixation check (population collapsed onto one genome)
  if (Array.isArray(quotas) && quotas.length > 1) {
    const total = quotas.reduce((s, q) => s + Math.max(0, Number(q) || 0), 0);
    if (total > 0) {
      let H = 0;
      for (const q of quotas) { const p = Math.max(0, Number(q) || 0) / total; if (p > 0) H -= p * Math.log2(p); }
      const Hnorm = H / Math.log2(quotas.length);
      if (Hnorm <= entropyFloor) return { converged: true, reason: "population fixated (selection entropy " + Hnorm.toFixed(3) + " <= " + entropyFloor + ")", recentGain: null, entropy: Hnorm };
    }
  }
  // plateau check (no meaningful improvement for `patience` rounds)
  if (h.length < patience + 1) return { converged: false, reason: "insufficient history (" + h.length + " rounds)", recentGain: null };
  const window = h.slice(-(patience + 1));
  let maxGain = 0;
  for (let i = 1; i < window.length; i++) maxGain = Math.max(maxGain, window[i] - window[i - 1]);
  if (maxGain < epsilon) return { converged: true, reason: "plateau (max gain " + maxGain.toExponential(2) + " < " + epsilon + " over " + patience + " rounds)", recentGain: maxGain };
  return { converged: false, reason: "still improving (recent gain " + maxGain.toExponential(2) + ")", recentGain: maxGain };
}

export function runMatrixEvolutionSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  // A8 nextGeneration
  ok("A8: climbs on improvement", (() => { const r = nextGeneration({ generation: 0, bestScore: 0.5 }, 0.7); return r.generation === 1 && r.bestScore === 0.7 && r.climbed; })());
  ok("A8: holds when not better", (() => { const r = nextGeneration({ generation: 3, bestScore: 0.7 }, 0.6); return r.generation === 3 && r.bestScore === 0.7 && !r.climbed; })());
  ok("A8: drift barrier (within minDelta holds)", (() => { const r = nextGeneration({ generation: 1, bestScore: 0.70 }, 0.705, { minDelta: 0.02 }); return !r.climbed && r.generation === 1; })());
  ok("A8: first score sets the bar", nextGeneration({ generation: 0, bestScore: NaN }, 0.4).climbed === true);

  // A4 promotionDecision
  ok("A4: clear executed winner promotes", promotionDecision({ successes: 90, trials: 100 }, { successes: 40, trials: 100 }).promote === true);
  ok("A4: noisy small lead does NOT promote", promotionDecision({ successes: 6, trials: 10 }, { successes: 5, trials: 10 }).promote === false);
  ok("A4: insufficient evidence -> HOLD (fail-closed)", promotionDecision({ successes: 3, trials: 3 }, { successes: 1, trials: 3 }).promote === false);
  ok("A4: oracle is calibration-ONLY (never gates)", (() => { const d = promotionDecision({ successes: 90, trials: 100 }, { successes: 40, trials: 100 }, { oracleCalibration: { rate: 0.1 } }); return d.promote === true && d.calibration && d.calibration.divergence > 0.5; })());

  // A5 recombineLineages
  const pa = [{ agentId: "a-gaia-deep", role: "gaia", variant: "deep", fitness: { successes: 9, trials: 10 } }, { agentId: "a-arc-broad", role: "arc", variant: "broad", fitness: { successes: 2, trials: 10 } }];
  const pb = [{ agentId: "b-gaia-broad", role: "gaia", variant: "broad", fitness: { successes: 3, trials: 10 } }, { agentId: "b-arc-deep", role: "arc", variant: "deep", fitness: { successes: 8, trials: 10 } }];
  const child = recombineLineages(pa, pb);
  ok("A5: child takes fitter variant per role (gaia<-A.deep, arc<-B.deep)", child.agents.find((g) => g.role === "gaia").agentId === "a-gaia-deep" && child.agents.find((g) => g.role === "arc").agentId === "b-arc-deep");
  ok("A5: child has one genome per role + contiguous slots", child.agents.length === 2 && child.agents.map((g) => g.slotId).join(",") === "0,1");

  // A6 evolutionSchedule
  ok("A6: holds before cycle elapses", evolutionSchedule({ tasksSinceUpgrade: 5, agentIds: ["x"], trialsByAgent: { x: 9 } }, { minTasksPerCycle: 12 }).upgrade === false);
  ok("A6: holds if a genome is below evidence floor", evolutionSchedule({ tasksSinceUpgrade: 20, agentIds: ["x", "y"], trialsByAgent: { x: 9, y: 1 } }).upgrade === false);
  ok("A6: fires when cycle elapsed + evidence sufficient", evolutionSchedule({ tasksSinceUpgrade: 20, agentIds: ["x", "y"], trialsByAgent: { x: 9, y: 6 } }).upgrade === true);

  // A11 convergenceVerdict
  ok("A11: plateau -> converged", convergenceVerdict([0.80, 0.801, 0.8012, 0.8013], { epsilon: 1e-2, patience: 3 }).converged === true);
  ok("A11: still climbing -> not converged", convergenceVerdict([0.5, 0.6, 0.7, 0.82], { epsilon: 1e-2, patience: 3 }).converged === false);
  ok("A11: fixation (entropy collapse) -> converged", convergenceVerdict([0.7, 0.71], { quotas: [12, 0, 0], entropyFloor: 0.05 }).converged === true);
  ok("A11: diverse population not fixated", convergenceVerdict([0.5, 0.62], { quotas: [4, 4, 4], epsilon: 1e-3, patience: 3 }).converged === false);

  console.log("[matrix-evolution-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runMatrixEvolutionSelftest() ? 0 : 1;
}
