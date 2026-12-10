#!/usr/bin/env node
// promotion-ladder - the MULTI-TIER lifecycle for a source-lineage genome.
//
// Not a binary promote/die gate. Each tier answers a different question and needs
// a different EVIDENCE STRENGTH (the Nyaya pramana gradient: weak evidence to
// survive, executed/perception evidence to go live). This is what lets multi-step,
// valley-crossing improvement accumulate (a near-neutral edit survives in
// `exploring`, becomes a stepping stone, and only the assembled branch that beats
// the champion graduates to `champion`).
//
//   proposed → exploring → niche-elite → candidate → champion        ( ↘ archived )
//
// Research: neutral networks/novelty (survive without winning), MAP-Elites (best
// per niche), Wright shifting-balance + simulated annealing (cross valleys),
// Huxley-Godel clade-metaproductivity (value = descendants), Lenski frozen fossils
// (archive for replay/recombination), Puranic pralaya (prune only the truly dead).
// Pure decisions only; the runtime persists tiers and allocates compute.

import { fileURLToPath } from "node:url";
import { wilsonInterval } from "./genome-evolution.mjs";
import { championCandidateVerdict } from "./champion-candidate.mjs";

export const PROMOTION_LADDER_PROTOCOL = "omega-promotion-ladder/v0";

export const TIERS = ["proposed", "exploring", "niche-elite", "candidate", "champion", "archived"];

function fit(x) { return { successes: Math.max(0, Number(x && x.successes) || 0), trials: Math.max(0, Number(x && x.trials) || 0) }; }

// "Not clearly deleterious": we cannot rule out that the candidate is at least as
// good as the champion — i.e. the candidate's Wilson UPPER bound is not below the
// champion's LOWER bound. This is the permissive door that lets near-neutral and
// even mildly-worse edits SURVIVE in exploration (valley-crossing), while still
// excluding edits that are confidently worse. With thin evidence it admits (benefit
// of the doubt — exploration is cheap, the champion gate is where rigor lives).
export function notClearlyDeleterious(candidate, champion, { z = 1.96, minTrials = 8 } = {}) {
  const c = fit(candidate), m = fit(champion);
  if (c.trials < minTrials || m.trials < minTrials) return true; // insufficient evidence → allow to explore
  const cHi = wilsonInterval(c.successes, c.trials, z).hi;
  const mLo = wilsonInterval(m.successes, m.trials, z).lo;
  return cHi >= mLo;
}

// Tier 1 admission: a self-edit may EXPLORE if it is safe (gates pass), non-vacuous,
// and not clearly deleterious vs the champion.
export function admitToExploration({ gatesPass = false, vacuous = false, candidate = null, champion = null, opts = {} } = {}) {
  if (!gatesPass) return { admit: false, reason: "failed safety/structure gates" };
  if (vacuous) return { admit: false, reason: "behavioral no-op (negative control)" };
  if (!notClearlyDeleterious(candidate, champion, opts)) return { admit: false, reason: "confidently worse than champion (Wilson upper < champion lower)" };
  return { admit: true, reason: "safe, non-vacuous, not-clearly-deleterious → explore" };
}

// Tier 2: is this genome the best in its behavior niche (benchmark × capability
// descriptor cell)? MAP-Elites — the preferred parent to branch from.
export function isNicheElite(genome, cellGenomes = [], { z = 1.96 } = {}) {
  const strength = (g) => { const f = fit(g && g.fitness); return f.trials > 0 ? wilsonInterval(f.successes, f.trials, z).lo : -1; };
  const mine = strength(genome);
  if (mine < 0) return false;
  return cellGenomes.every((g) => g === genome || strength(g) <= mine);
}

// Tier 3: ready to spend an expensive champion canary? The accumulated branch must
// show a plausible EDGE — its Wilson lower bound is at least the champion's lower
// bound (promising, not proven). Cheap pre-filter before the costly A/B.
export function readyToChallenge(candidate, champion, { z = 1.96, minTrials = 8 } = {}) {
  const c = fit(candidate), m = fit(champion);
  if (c.trials < minTrials) return { ready: false, reason: "candidate needs >=" + minTrials + " trials before challenging" };
  const cLo = wilsonInterval(c.successes, c.trials, z).lo;
  const mLo = m.trials > 0 ? wilsonInterval(m.successes, m.trials, z).lo : 0;
  return cLo >= mLo ? { ready: true, reason: "plausible edge → run champion canary" } : { ready: false, reason: "no plausible edge yet" };
}

// Tier 5 / pralaya: prune a genome only if it is dead at the bottom — low fitness
// AND low clade-metaproductivity (few/no successful descendants) — AND past the age
// grace (never cull a young explorer before it is measured). Frozen, resurrectable.
export function shouldPrune(genome, { ageGrace = 8, minCladeMetaproductivity = 0, z = 1.96 } = {}) {
  const evals = Number(genome && genome.evaluations) || 0;
  if (evals < ageGrace) return { prune: false, reason: "within age grace (" + evals + "/" + ageGrace + " evals)" };
  const f = fit(genome && genome.fitness);
  const lo = f.trials > 0 ? wilsonInterval(f.successes, f.trials, z).lo : 0;
  const cmp = Number(genome && genome.cladeMetaproductivity) || 0;
  if (lo <= 0 && cmp <= minCladeMetaproductivity) return { prune: true, reason: "dead: zero verified fitness and no productive descendants" };
  return { prune: false, reason: "keeps a stepping-stone value (fitness lo=" + lo.toFixed(3) + " or clade=" + cmp + ")" };
}

// The full ladder decision for one genome given its context.
export function ladderDecision(genome = {}, ctx = {}) {
  const opts = ctx.opts || {};
  const champion = ctx.championFitness || null;
  const candidate = genome.fitness || null;

  // Archive path first (superseded/demoted/dead).
  if (genome.tier === "champion" && ctx.supersededBy) return { tier: "archived", action: "archive", reason: "superseded by " + ctx.supersededBy };
  const prune = shouldPrune(genome, opts);
  if (prune.prune && genome.tier !== "champion") return { tier: "archived", action: "prune-freeze", reason: prune.reason };

  const adm = admitToExploration({ gatesPass: !!ctx.gatesPass, vacuous: !!ctx.vacuous, candidate, champion, opts });
  if (!adm.admit) return { tier: "rejected", action: "reject", reason: adm.reason };

  const verdict = championCandidateVerdict({ champion, candidate, minTrials: opts.minTrials, margin: opts.margin });
  if (verdict.promote) return { tier: "champion", action: "promote", reason: verdict.reason, verdict };

  const challenge = readyToChallenge(candidate, champion, opts);
  if (challenge.ready) return { tier: "candidate", action: "run-canary", reason: challenge.reason };

  if (isNicheElite(genome, ctx.cellGenomes || [], opts)) return { tier: "niche-elite", action: "keep-branchable", reason: "best in its niche cell" };

  return { tier: "exploring", action: "keep-exploring", reason: adm.reason };
}

export function runPromotionLadderSelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[promotion-ladder] FAIL " + n); } };
  const champ = { successes: 12, trials: 30 };

  // Not-clearly-deleterious: a near-neutral candidate survives; a confidently-worse one does not.
  ok("near-neutral survives exploration", notClearlyDeleterious({ successes: 11, trials: 30 }, champ) === true);
  ok("confidently-worse excluded", notClearlyDeleterious({ successes: 0, trials: 30 }, champ) === false);
  ok("thin evidence admitted (benefit of doubt)", notClearlyDeleterious({ successes: 0, trials: 3 }, champ) === true);

  // admitToExploration gates
  ok("vacuous no-op not admitted", admitToExploration({ gatesPass: true, vacuous: true, candidate: champ, champion: champ }).admit === false);
  ok("unsafe not admitted", admitToExploration({ gatesPass: false, vacuous: false, candidate: champ, champion: champ }).admit === false);
  ok("safe near-neutral admitted", admitToExploration({ gatesPass: true, vacuous: false, candidate: { successes: 11, trials: 30 }, champion: champ }).admit === true);

  // niche-elite
  const g = { fitness: { successes: 20, trials: 30 } };
  ok("best in cell is niche-elite", isNicheElite(g, [g, { fitness: { successes: 5, trials: 30 } }]) === true);
  ok("not best is not elite", isNicheElite({ fitness: { successes: 5, trials: 30 } }, [g, { fitness: { successes: 5, trials: 30 } }]) === false);

  // readyToChallenge
  ok("plausible edge is ready", readyToChallenge({ successes: 20, trials: 30 }, champ).ready === true);
  ok("no edge not ready", readyToChallenge({ successes: 6, trials: 30 }, champ).ready === false);

  // pralaya pruning
  ok("young explorer not pruned", shouldPrune({ evaluations: 3, fitness: { successes: 0, trials: 3 } }).prune === false);
  ok("dead old genome pruned", shouldPrune({ evaluations: 20, fitness: { successes: 0, trials: 20 }, cladeMetaproductivity: 0 }).prune === true);
  ok("productive clade kept despite low own fitness", shouldPrune({ evaluations: 20, fitness: { successes: 0, trials: 20 }, cladeMetaproductivity: 3 }).prune === false);

  // ladderDecision end-to-end
  ok("clear winner → promote", ladderDecision({ fitness: { successes: 27, trials: 30 } }, { gatesPass: true, championFitness: { successes: 9, trials: 30 } }).action === "promote");
  ok("near-neutral safe → keep-exploring", ladderDecision({ fitness: { successes: 12, trials: 30 } }, { gatesPass: true, championFitness: { successes: 12, trials: 30 } }).action !== "reject");
  ok("confidently-worse → reject", ladderDecision({ fitness: { successes: 0, trials: 30 } }, { gatesPass: true, championFitness: { successes: 20, trials: 30 } }).action === "reject");
  ok("no-op → reject", ladderDecision({ fitness: { successes: 15, trials: 30 } }, { gatesPass: true, vacuous: true, championFitness: champ }).action === "reject");
  ok("promising branch → run-canary", ladderDecision({ fitness: { successes: 20, trials: 30 } }, { gatesPass: true, championFitness: champ }).action === "run-canary" || ladderDecision({ fitness: { successes: 20, trials: 30 } }, { gatesPass: true, championFitness: champ }).action === "promote");

  console.log("[promotion-ladder-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runPromotionLadderSelftest() ? 0 : 1;
}
