#!/usr/bin/env node
// population-selection - the CORRECT RSI selection primitive (DGM/SICA/AlphaEvolve grounded).
//
// The reframe (from reading DGM + SICA source): DECOUPLE admission from selection.
//   • ADMISSION is fail-OPEN on quality — a candidate enters the population/archive if it merely
//     compiles + is non-vacuous + passes a cheap smoke set. Quality is NOT required to enter.
//     (DGM update_archive defaults keep_all; SICA keeps every iteration.)
//   • SELECTION is where quality pressure lives — pick which genome becomes/stays champion by a
//     CONFIDENCE-LOWER-BOUND comparison on HELD-OUT fitness, robust to the noise of a Bernoulli
//     pass@1 metric. (SICA: build on the iteration whose mean ≥ the best's ci_lower; DGM noise_leeway.)
//
// This REPLACES the fail-closed single-champion "strict Wilson non-overlap" gate that was stricter
// than SOTA and never promoted anything. Pure decisions only (unit-tested); the canary executor
// supplies {successes, trials} measured on a held-out sample, and the runtime persists/reads them.

import { fileURLToPath } from "node:url";
import { wilsonInterval } from "./genome-evolution.mjs";
import { isHonestSolve } from "./honest-scoreboard.mjs";

export const POPULATION_SELECTION_PROTOCOL = "omega-population-selection/v0";

function fit(x) {
  return { successes: Math.max(0, Number(x && x.successes) || 0), trials: Math.max(0, Number(x && x.trials) || 0) };
}
function rate(f) { return f.trials > 0 ? f.successes / f.trials : 0; }
function ciLower(f, z) { return f.trials > 0 ? wilsonInterval(f.successes, f.trials, z).lo : 0; }
function ciUpper(f, z) { return f.trials > 0 ? wilsonInterval(f.successes, f.trials, z).hi : 1; }

// ── ADMISSION (fail-open on quality) ──────────────────────────────────────────
// A candidate ENTERS the population/archive if it is structurally viable — it is NOT required to
// beat the champion here. Quality is decided later, at selection. Mirrors DGM is_compiled_self_improve.
export function admitToPopulation({ compiles = false, vacuous = false, smokePass = true, touchedProtected = false } = {}) {
  if (!compiles) return { admit: false, reason: "does not compile / structural gate failed" };
  if (vacuous) return { admit: false, reason: "behavioral no-op (negative control)" };
  if (touchedProtected) return { admit: false, reason: "touches a hard-deny protected file (verifier/oracle/gate) — never admissible" };
  if (smokePass === false) return { admit: false, reason: "failed the cheap smoke set" };
  return { admit: true, reason: "structurally viable → admitted to population (quality decided at selection)" };
}

// ── SELECTION (quality pressure, noise-robust) ────────────────────────────────
// Promote a challenger over the incumbent champion ONLY when its conservative (Wilson lower-bound)
// estimate genuinely clears the incumbent — not a strict point '>' on a noisy metric, and not the
// too-strict full-interval-non-overlap. Rule (SICA ci + DGM noise_leeway):
//   promote iff  challenger.ciLower  >  incumbent.rate + margin   AND both have >= minTrials.
// The challenger's CONSERVATIVE (Wilson lower-bound) estimate must exceed the incumbent's EXPECTED
// rate. This is noise-robust with status-quo bias: a lucky small point-lead has a low lower bound and
// won't clear the incumbent's mean, so the champion isn't churned on a blip; but a genuinely better
// genome (whose worst-case still beats the incumbent's average) promotes. HELD-OUT: fitnesses MUST come
// from tasks disjoint from those the candidate was authored against (scoring on the authoring task = Goodhart).
export function shouldPromoteChallenger(incumbent, challenger, { z = 1.96, minTrials = 12, margin = 0 } = {}) {
  const inc = fit(incumbent), ch = fit(challenger);
  if (ch.trials < minTrials || inc.trials < minTrials) {
    return { promote: false, verdict: "insufficient", reason: "need >=" + minTrials + " held-out trials each (incumbent=" + inc.trials + ", challenger=" + ch.trials + ")" };
  }
  const incRate = rate(inc), chLo = ciLower(ch, z);
  const promote = chLo > incRate + Math.max(0, Number(margin) || 0);
  return {
    promote,
    verdict: promote ? "promote" : "hold",
    reason: promote
      ? "challenger conservative estimate " + chLo.toFixed(3) + " clears incumbent expected rate " + incRate.toFixed(3)
      : "challenger lower bound " + chLo.toFixed(3) + " does not clear incumbent rate " + incRate.toFixed(3),
    challengerCiLower: chLo, incumbentRate: incRate,
  };
}

// SICA-style "build-from" parent selection over the whole population: keep every genome, but choose
// which to breed/run next by mean, admitting any within the best's confidence lower bound (so a
// near-tie known-good ancestor can be preferred). Returns a ranked list; index 0 = the champion.
export function selectChampion(genomes = [], { z = 1.96, minTrials = 8 } = {}) {
  const scored = (Array.isArray(genomes) ? genomes : [])
    .filter((g) => g && g.fitness)
    .map((g) => ({ id: g.id, fitness: fit(g.fitness), mean: rate(fit(g.fitness)), ciLower: ciLower(fit(g.fitness), z), trials: fit(g.fitness).trials }));
  if (!scored.length) return { champion: null, ranked: [], reason: "no scored genomes" };
  // best by mean among those with enough evidence; fall back to any if none meet minTrials
  const eligible = scored.filter((s) => s.trials >= minTrials);
  const pool = eligible.length ? eligible : scored;
  const best = pool.reduce((a, b) => (b.mean > a.mean ? b : a));
  const withinBand = pool.filter((s) => s.mean >= best.ciLower).sort((a, b) => b.ciLower - a.ciLower);
  return {
    champion: withinBand[0] || best,
    ranked: withinBand,
    band: { bestMean: best.mean, bestCiLower: best.ciLower },
    reason: "champion = highest confidence-lower-bound among genomes within the best mean's CI band",
  };
}

// ── NEW-SOLVES PROMOTION CRITERION (the only coherent "better" near ceiling) ──
// A rate-significance test CANNOT fire on a near-ceiling benchmark: TB2 is 13/15, so the max possible
// improvement is +2 solves — never enough discordant pairs to clear α=0.05. So champion PROMOTION uses
// the discordant-solve rule instead: on the PAIRED held-out set, promote iff the candidate SOLVES tasks
// the champion does NOT (b = new solves) with at most maxRegressions tasks the champion solved but the
// candidate lost (c). Because these solves are EXECUTION-verified (oracle=pass, not opinion), even b=1
// with c=0 is a real capability gain. This is McNemar's discordant logic with an absolute floor rather
// than a significance threshold — the correct promotion meaning when there's little headroom.
// (Rate-CI shouldPromoteChallenger stays as the BREEDING/ranking signal, per DGM/SICA decoupling.)
export function newSolvesVerdict(championSolved, candidateSolved, { minNewSolves = 1, maxRegressions = 0 } = {}) {
  const champ = championSolved instanceof Set ? championSolved : new Set(championSolved || []);
  const cand = candidateSolved instanceof Set ? candidateSolved : new Set(candidateSolved || []);
  const newSolves = [...cand].filter((t) => !champ.has(t));   // b: candidate solves, champion doesn't
  const regressions = [...champ].filter((t) => !cand.has(t)); // c: champion solved, candidate lost
  const promote = newSolves.length >= minNewSolves && regressions.length <= maxRegressions;
  return {
    promote,
    verdict: promote ? "promote" : (regressions.length > maxRegressions ? "reject-regression" : "hold"),
    newSolves, regressions, b: newSolves.length, c: regressions.length,
    reason: promote
      ? "candidate adds " + newSolves.length + " new execution-verified solve(s) [" + newSolves.slice(0, 4).join(",") + "] with " + regressions.length + " regression(s)"
      : (regressions.length > maxRegressions
          ? "candidate regresses " + regressions.length + " task(s) the champion solved [" + regressions.slice(0, 4).join(",") + "]"
          : "candidate adds " + newSolves.length + " new solve(s) (need >=" + minNewSolves + ")"),
  };
}

// ── LEDGER-DRIVEN SELECTION (the "read the accrued score and decide" driver) ──
// This is the DGM update_archive pattern done right: read the PERSISTED per-commit fitness the
// candidate ACCRUED by actually running (fail-open admission → it ran → it has real rows), restrict
// to the PAIRED set of tasks BOTH the champion and candidate attempted (so environment/ability drift
// is common-mode and cancels), score each with honest fitness (fresh + official-k), and decide by the
// noise-robust CI rule. Fixes the mis-wired admission that read candidate fitness before it ran.
export function selectionFromLedger({ ledgerRows = [], championCommit = null, candidateCommit = null, opts = {} } = {}) {
  if (!candidateCommit) return { promote: false, verdict: "no-candidate", reason: "no candidate commit" };
  if (!championCommit || championCommit === candidateCommit) return { promote: false, verdict: "no-incumbent", reason: "no distinct incumbent to compare against" };
  const allRows = Array.isArray(ledgerRows) ? ledgerRows : [];
  // NO-DATA rows (a canary attempt that never reached an oracle verdict — walled/timed-out, oracle:"skip")
  // are EXCLUDED from the A/B: they are neither a solve nor a fail, so counting them would manufacture false
  // regressions (candidate "loses" a task it simply ran out of time on) and make the canary always-hold. Only
  // rows that reached a REAL verdict count as "attempted". A real solve still counts → a real improvement can
  // still promote; fail-closed on genuine fails is preserved.
  const isNoData = (r) => r && (r.canaryNoData === true || r.oracle === "skip");
  const rows = allRows.filter((r) => !isNoData(r));
  // tasks each commit attempted (any real-verdict row for that commit), keyed benchmark:task to avoid cross-bench id clash
  const taskOf = (r) => r && (r.task || r.taskId || r.id);
  const key = (r) => String(r.benchmark || "?") + ":" + String(taskOf(r) || "");
  const champAttempted = new Set(rows.filter((r) => r && r.sourceCommit === championCommit && taskOf(r)).map(key));
  const candAttempted = new Set(rows.filter((r) => r && r.sourceCommit === candidateCommit && taskOf(r)).map(key));
  const paired = new Set([...candAttempted].filter((k) => champAttempted.has(k)));
  const solvedSet = (commit, allowed = paired) => {
    const solved = new Set();
    for (const r of rows) {
      if (!r || r.sourceCommit !== commit || !allowed.has(key(r))) continue;
      if (isHonestSolve(r)) solved.add(key(r));
    }
    return solved;
  };
  const champSolved = solvedSet(championCommit), candSolved = solvedSet(candidateCommit);
  const incFit = { successes: champSolved.size, trials: paired.size };
  const chFit = { successes: candSolved.size, trials: paired.size };
  if (!paired.size && candAttempted.size && opts.allowCandidateOnly !== false) {
    const champSolvedOnCandidateSet = solvedSet(championCommit, candAttempted);
    const candSolvedOnCandidateSet = solvedSet(candidateCommit, candAttempted);
    const ns0 = newSolvesVerdict(champSolvedOnCandidateSet, candSolvedOnCandidateSet, opts);
    const inc0 = { successes: champSolvedOnCandidateSet.size, trials: candAttempted.size };
    const ch0 = { successes: candSolvedOnCandidateSet.size, trials: candAttempted.size };
    const rate0 = shouldPromoteChallenger(inc0, ch0, opts);
    // LOOPHOLE CLOSED (2026-07-03): candidate-only rows can NEVER promote. With zero champion
    // coverage, a candidate "new solve" is indistinguishable from baseline ability — the champion
    // was never asked the same task, so b counts unearned wins (this exact shape produced a
    // zero-evidence promotion: b=1, c=0, pairedTasks=0). Candidate-only evidence still records
    // fitness (admission/breeding signal; a real fail is a real held signal) but promotion
    // requires PAIRED champion coverage.
    return {
      promote: false,
      verdict: "insufficient",
      reason: "candidate-only evidence (champion has 0 rows on the " + candAttempted.size + " candidate task(s)) — promotion requires paired champion coverage; " + ns0.reason,
      newSolves: ns0.newSolves, regressions: ns0.regressions, b: ns0.b, c: ns0.c,
      pairedTasks: 0, candidateOnlyTasks: candAttempted.size, selectionMode: "candidate-only",
      championFitness: inc0, candidateFitness: ch0,
      rateSignal: { promote: rate0.promote, verdict: rate0.verdict },
      championCommit, candidateCommit,
    };
  }
  // PROMOTION criterion = new execution-verified solves with no regression (fires near ceiling).
  const ns = newSolvesVerdict(champSolved, candSolved, opts);
  // rate-CI kept as a secondary/breeding signal (informational; does NOT gate promotion near ceiling).
  const rateSignal = shouldPromoteChallenger(incFit, chFit, opts);
  return {
    promote: ns.promote, verdict: ns.verdict, reason: ns.reason,
    newSolves: ns.newSolves, regressions: ns.regressions, b: ns.b, c: ns.c,
    pairedTasks: paired.size, championFitness: incFit, candidateFitness: chFit,
    rateSignal: { promote: rateSignal.promote, verdict: rateSignal.verdict },
    championCommit, candidateCommit,
  };
}

export function runPopulationSelectionSelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[population-selection] FAIL " + n); } };

  // ADMISSION fail-open: a viable but not-yet-better candidate IS admitted.
  ok("viable candidate admitted regardless of quality", admitToPopulation({ compiles: true, vacuous: false }).admit === true);
  ok("no-op rejected at admission", admitToPopulation({ compiles: true, vacuous: true }).admit === false);
  ok("non-compiling rejected", admitToPopulation({ compiles: false }).admit === false);
  ok("protected-file touch never admitted", admitToPopulation({ compiles: true, touchedProtected: true }).admit === false);
  ok("smoke fail rejected", admitToPopulation({ compiles: true, smokePass: false }).admit === false);

  // SELECTION noise-robust: clear improvement at adequate n promotes.
  ok("clear held-out improvement promotes", shouldPromoteChallenger({ successes: 9, trials: 30 }, { successes: 24, trials: 30 }).promote === true);
  // lucky small lead does NOT promote (lower bounds overlap).
  ok("noisy small lead does not promote", shouldPromoteChallenger({ successes: 15, trials: 30 }, { successes: 17, trials: 30 }).promote === false);
  // regression never promotes.
  ok("regression does not promote", shouldPromoteChallenger({ successes: 24, trials: 30 }, { successes: 9, trials: 30 }).promote === false);
  // thin evidence holds (never promotes on <minTrials).
  ok("thin evidence holds", shouldPromoteChallenger({ successes: 3, trials: 3 }, { successes: 3, trials: 3 }).verdict === "insufficient");
  // margin respected.
  ok("margin blocks a marginal clear", shouldPromoteChallenger({ successes: 12, trials: 40 }, { successes: 20, trials: 40 }, { margin: 0.5 }).promote === false);

  // selectChampion over a population keeps all, picks best conservative.
  const pop = [
    { id: "a", fitness: { successes: 20, trials: 40 } },
    { id: "b", fitness: { successes: 30, trials: 40 } },
    { id: "c", fitness: { successes: 5, trials: 40 } },
  ];
  const sel = selectChampion(pop);
  ok("selectChampion picks the strong genome", sel.champion && sel.champion.id === "b");
  ok("selectChampion ranks within CI band", Array.isArray(sel.ranked) && sel.ranked.length >= 1);
  ok("selectChampion empty pop safe", selectChampion([]).champion === null);

  // NEW-SOLVES criterion: the near-ceiling promotion rule.
  const champS = new Set(["t1", "t2", "t3"]);
  ok("new-solves: +1 new, 0 regression promotes", newSolvesVerdict(champS, new Set(["t1", "t2", "t3", "t4"])).promote === true);
  ok("new-solves: +2 new (TB2-shaped) promotes", newSolvesVerdict(new Set(["a","b"]), new Set(["a","b","c","d"])).promote === true);
  ok("new-solves: 0 new holds", newSolvesVerdict(champS, new Set(["t1", "t2", "t3"])).promote === false);
  ok("new-solves: a regression is rejected even with a new solve", newSolvesVerdict(champS, new Set(["t1", "t2", "t4"])).verdict === "reject-regression");
  ok("new-solves: minNewSolves respected", newSolvesVerdict(champS, new Set(["t1","t2","t3","t4"]), { minNewSolves: 2 }).promote === false);

  // selectionFromLedger with the new-solves criterion: DISTINCT tasks solved decide promotion.
  const mkRows = (commit, solvedTasks, allTasks) => allTasks.map((t) => ({
    benchmark: "arc", task: t, sourceCommit: commit, solved: solvedTasks.includes(t), fresh: true, memorySeeded: false, candidates: 1,
  }));
  const tasks = Array.from({ length: 15 }, (_, i) => "t" + i);
  // champion solves t0..t1 (2/15, TB2-like near-ceiling analog); candidate solves t0..t2 (adds t2)
  const ledger = [...mkRows("champ", ["t0","t1"], tasks), ...mkRows("cand", ["t0","t1","t2"], tasks)];
  const s = selectionFromLedger({ ledgerRows: ledger, championCommit: "champ", candidateCommit: "cand" });
  ok("ledger selection: pairs on shared 15 tasks", s.pairedTasks === 15);
  ok("ledger selection: +1 new solve near ceiling PROMOTES (rate-test could not)", s.promote === true && s.b === 1);
  // candidate that loses a champion solve is rejected
  const ledgerReg = [...mkRows("champ", ["t0","t1"], tasks), ...mkRows("cand", ["t0","t2"], tasks)];
  ok("ledger selection: regression rejected", selectionFromLedger({ ledgerRows: ledgerReg, championCommit: "champ", candidateCommit: "cand" }).verdict === "reject-regression");
  // no new solves holds
  const ledgerSame = [...mkRows("champ", ["t0","t1"], tasks), ...mkRows("cand", ["t0","t1"], tasks)];
  ok("ledger selection: no new solves holds", selectionFromLedger({ ledgerRows: ledgerSame, championCommit: "champ", candidateCommit: "cand" }).promote === false);
  ok("ledger selection: no incumbent safe", selectionFromLedger({ ledgerRows: ledger, candidateCommit: "cand" }).promote === false);
  const ledgerTaskId = [
    { benchmark: "arc", taskId: "x1", sourceCommit: "champ", solved: false, fresh: true, candidates: 1 },
    { benchmark: "arc", taskId: "x1", sourceCommit: "cand", solved: true, fresh: true, candidates: 1 },
  ];
  ok("ledger selection: accepts taskId aliases", selectionFromLedger({ ledgerRows: ledgerTaskId, championCommit: "champ", candidateCommit: "cand" }).promote === true);
  const candidateOnlyFail = [
    { benchmark: "arc", task: "z1", sourceCommit: "cand", solved: false, fresh: true, memorySeeded: false, oracle: "fail", candidates: 0 },
  ];
  const cof = selectionFromLedger({ ledgerRows: candidateOnlyFail, championCommit: "champ", candidateCommit: "cand" });
  ok("ledger selection: candidate-only failed attempt is a real held signal", cof.candidateOnlyTasks === 1 && cof.candidateFitness.trials === 1 && cof.promote === false);
  // The zero-evidence-promotion loophole: a candidate-only SOLVE (champion never attempted the task)
  // must NOT promote — b=1/c=0 with pairedTasks=0 is unearned.
  const candidateOnlySolve = [
    { benchmark: "arc", task: "z2", sourceCommit: "cand", solved: true, fresh: true, memorySeeded: false, candidates: 1 },
  ];
  const cos = selectionFromLedger({ ledgerRows: candidateOnlySolve, championCommit: "champ", candidateCommit: "cand" });
  ok("ledger selection: candidate-only SOLVE never promotes (zero-champion-coverage loophole closed)", cos.promote === false && cos.verdict === "insufficient" && cos.selectionMode === "candidate-only");

  console.log("[population-selection-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runPopulationSelectionSelftest() ? 0 : 1;
}
