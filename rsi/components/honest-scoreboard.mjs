#!/usr/bin/env node
// honest-scoreboard - the ONE true measuring stick: distinct FRESH tasks solved
// at each benchmark's OFFICIAL protocol. No memory-seeded re-verifications, no
// pass@k inflation. This is (a) the SOTA number we report and (b) the fitness
// signal the champion-vs-candidate promotion gate consumes.
//
// Why it exists (2026-07-02): the raw ledger showed ARC "solved=1285" but only
// 99 fresh — 1186 were memory-seeded re-verifications of already-solved tasks,
// re-counted. And TB2 ran 4.31 candidates/solve = pass@k, while Terminal-Bench's
// official protocol is a single attempt. A self-edit that "improves" the seeded
// re-verification count is Goodhart; fitness must be measured on fresh, distinct,
// official-protocol solves or the whole promotion signal is corrupt at the source.

import { fileURLToPath } from "node:url";

export const HONEST_SCOREBOARD_PROTOCOL = "omega-honest-scoreboard/v0";

// Official attempt budget (k) per benchmark — the max submitted attempts the
// benchmark's own rules allow to still count as a solve. pass@1 is the default;
// ARC-AGI's public protocol allows 2. Override per deployment via opts.officialK.
export const OFFICIAL_K = { arc: 2, tb2: 1, swe: 1, gaia: 1, finance: 1 };
export const OFFICIAL_METRIC = {
  arc: "arc-agi-pass@2",
  tb2: "terminal-bench-pass@1",
  swe: "swe-bench-pro-resolved",
  gaia: "gaia-pass@1",
  finance: "finance-agent-v2",
};

// Normalize terminal ledger outcomes without allowing producer-side failures to
// masquerade as infrastructure skips. Historical readiness rows predate the
// explicit metric, so the reason prefix remains a compatibility signal.
export function ledgerOutcomeStatus(row = {}) {
  const benchmark = String(row.benchmark || "").toLowerCase();
  const oracle = String(row.oracle || "").toLowerCase();
  const metric = String(row.officialMetric || "").toLowerCase();
  const reason = String(row.reason || "").toLowerCase();
  if (metric === "pre-oracle-candidate-readiness-fail" || reason.startsWith("candidate-readiness blocked oracle:")) return "fail";
  if (benchmark === "finance" && row.officialMetric !== "finance-agent-v2-official-vals") return "skip";
  if (row.officialAligned === false) return "skip";
  if (oracle === "pass" || (row.solved === true && row.heldOutProven !== false)) return "pass";
  if (oracle === "skip" || row.infraSkipped === true || row.skip === true) return "skip";
  if (oracle === "fail" || row.solved === false) return "fail";
  return "unknown";
}

// Benchmarks whose "candidates" field = distinct GRADED attempts (each candidate
// is independently graded, best wins) → candidates IS the pass@k count. For ARC the
// oracle grades every candidate program and the first to pass wins.
// For container/patch benches (tb2/swe/gaia/finance) "candidates" = internal
// PROPOSALS; the oracle ranks them and grades ONLY the winning submission, so the
// pass@k count is the WINNING GRADED-ATTEMPT INDEX (gradedAttempt), not the proposal
// count. Using candidates there wrongly reads pass@1 solves as pass@k (the TB2 bug).
const CANDIDATES_ARE_GRADED_ATTEMPTS = { arc: true };

// The true attempts-to-solve for a row: prefer the winning graded-attempt index
// (gradedAttempt, parsed from the oracle's "graded X/Y"); else for benches where
// candidates are graded attempts use candidates; else it is a single graded
// submission → 1.
export function attemptsToSolve(row) {
  const g = Number(row && row.gradedAttempt);
  if (Number.isFinite(g) && g >= 1) return g;
  // Fallback: parse the winning attempt index from the oracle reason ("graded X/Y candidate(s)"). The container
  // (tb2) and patch (swe) oracles grade candidates in order and return on the FIRST pass, so X = the attempt the
  // win landed on = the real pass@k. This retroactively de-inflates historical rows that predate the gradedAttempt
  // field (without it, a pass@3 win was silently counted as pass@1 — the tb2 over-count).
  const reason = row && typeof row.reason === "string" ? row.reason : "";
  const m = reason.match(/graded\s+(\d+)\s*\/\s*(\d+)\s+candidate/i);
  if (m) return Math.max(1, Number(m[1]) || 1);
  if (CANDIDATES_ARE_GRADED_ATTEMPTS[row && row.benchmark]) {
    const cand = Number(row && row.candidates);
    return Number.isFinite(cand) && cand >= 1 ? cand : 1;
  }
  return 1; // container/patch grading = one graded submission (pass@1) unless gradedAttempt/reason says otherwise
}

// A ledger row counts toward the honest score iff:
//  1. it is actually solved,
//  2. it is FRESH — not a memory-seeded / recalled re-verification of a known task,
//  3. it was solved within the benchmark's official attempt budget (attemptsToSolve <= k).
export function isHonestSolve(row, { officialK = OFFICIAL_K } = {}) {
  if (!row || row.solved !== true) return false;
  if (row.fresh !== true) return false;                       // exclude memory-seeded re-verifications
  if (row.recalled === true || row.memorySeeded === true) return false;
  const k = Number(officialK[row.benchmark] ?? 1);
  return attemptsToSolve(row) <= k;                           // winning graded attempt within official budget
}

// Full scoreboard over a set of ledger rows (optionally pre-filtered by runner/
// commit/time-window for a champion-vs-candidate comparison).
export function honestScoreboard(rows = [], opts = {}) {
  const officialK = { ...OFFICIAL_K, ...(opts.officialK || {}) };
  const acc = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || !r.benchmark) continue;
    const b = r.benchmark;
    acc[b] = acc[b] || { attempted: new Set(), honest: new Set(), rawSolvedRows: 0, offProtocolRows: 0, candSum: 0, candN: 0 };
    if (r.task) acc[b].attempted.add(r.task);
    if (Number.isFinite(Number(r.candidates))) { acc[b].candSum += Number(r.candidates); acc[b].candN++; }
    if (r.solved === true) {
      acc[b].rawSolvedRows++;
      if (isHonestSolve(r, { officialK })) acc[b].honest.add(r.task);
      else acc[b].offProtocolRows++;
    }
  }
  const byBenchmark = {};
  for (const [b, v] of Object.entries(acc)) {
    const distinctHonest = v.honest.size;
    const attempted = v.attempted.size;
    byBenchmark[b] = {
      officialMetric: OFFICIAL_METRIC[b] || (b + "-pass@1"),
      officialK: officialK[b] ?? 1,
      distinctHonestSolved: distinctHonest,
      distinctAttempted: attempted,
      honestRate: attempted ? distinctHonest / attempted : 0,
      rawSolvedRows: v.rawSolvedRows,
      inflatedBy: v.rawSolvedRows - distinctHonest,          // re-verifications + off-protocol + duplicates
      avgCandidatesPerRow: v.candN ? v.candSum / v.candN : 0,
    };
  }
  return { protocol: HONEST_SCOREBOARD_PROTOCOL, byBenchmark };
}

// Fitness for the champion-vs-candidate paired test: over rows already filtered
// to ONE runner on a task sample, return { successes, trials } counted honestly
// (distinct fresh tasks; a task attempted-but-not-honestly-solved is a trial=1/success=0).
export function honestFitness(rows = [], benchmark = null, opts = {}) {
  const officialK = { ...OFFICIAL_K, ...(opts.officialK || {}) };
  const attempted = new Set();
  const solved = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || (benchmark && r.benchmark !== benchmark) || !r.task) continue;
    attempted.add(r.task);
    if (isHonestSolve(r, { officialK })) solved.add(r.task);
  }
  return { successes: solved.size, trials: attempted.size };
}

export function renderScoreboard(board) {
  const bb = (board && board.byBenchmark) || {};
  const lines = ["HONEST SCOREBOARD (distinct FRESH solves at official protocol):"];
  for (const b of Object.keys(bb).sort()) {
    const s = bb[b];
    lines.push(
      "  " + b.padEnd(8) + s.distinctHonestSolved + "/" + s.distinctAttempted +
      " (" + s.officialMetric + ")" +
      "  [raw solved rows=" + s.rawSolvedRows + ", inflated-by=" + s.inflatedBy +
      ", avg-candidates=" + s.avgCandidatesPerRow.toFixed(2) + "]"
    );
  }
  return lines.join("\n");
}

export function runHonestScoreboardSelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[honest-scoreboard] FAIL " + n); } };
  const rows = [
    // ARC: 2 distinct fresh solves, then the SAME two re-verified from memory 5x each (must NOT recount)
    { benchmark: "arc", task: "a1", solved: true, fresh: true, memorySeeded: false, candidates: 1 },
    { benchmark: "arc", task: "a2", solved: true, fresh: true, memorySeeded: false, candidates: 1 },
    ...Array.from({ length: 5 }, () => ({ benchmark: "arc", task: "a1", solved: true, fresh: false, memorySeeded: true, candidates: 1 })),
    ...Array.from({ length: 5 }, () => ({ benchmark: "arc", task: "a2", solved: true, fresh: false, memorySeeded: true, candidates: 1 })),
    { benchmark: "arc", task: "a3", solved: false, fresh: true, candidates: 1 },       // attempted, not solved
    // TB2: proposals>1 but the oracle grades only the WINNING submission (graded 1/N = pass@1).
    // t1: 1 proposal. t2: 4 proposals but no gradedAttempt → container grading = pass@1 (counts).
    // t3: gradedAttempt=3 → genuinely needed 3 graded attempts = pass@3 (excluded at k=1).
    { benchmark: "tb2", task: "t1", solved: true, fresh: true, candidates: 1 },
    { benchmark: "tb2", task: "t2", solved: true, fresh: true, candidates: 4 },
    { benchmark: "tb2", task: "t3", solved: true, fresh: true, candidates: 4, gradedAttempt: 3 },
    // ARC pass@k: candidates ARE graded attempts. a4 won on graded attempt 1 (counts at k=2);
    // a5 needed 4 graded candidates (pass@4 > k=2, excluded).
    { benchmark: "arc", task: "a4", solved: true, fresh: true, candidates: 4, gradedAttempt: 1 },
    { benchmark: "arc", task: "a5", solved: true, fresh: true, candidates: 4 },
    // SWE: one clean resolved
    { benchmark: "swe", task: "s1", solved: true, fresh: true, candidates: 1 },
  ];
  const board = honestScoreboard(rows).byBenchmark;
  ok("ARC counts distinct fresh (a1,a2,a4), not 12 re-verifs", board.arc.distinctHonestSolved === 3);
  ok("ARC a5 pass@4 excluded (candidates are graded attempts)", isHonestSolve({ benchmark: "arc", solved: true, fresh: true, candidates: 4 }) === false);
  ok("ARC a4 winning-attempt-1 counts despite 4 proposals", isHonestSolve({ benchmark: "arc", solved: true, fresh: true, candidates: 4, gradedAttempt: 1 }) === true);
  ok("TB2 proposals>1 graded-once = pass@1 (t1,t2 count)", board.tb2.distinctHonestSolved === 2);
  ok("TB2 gradedAttempt=3 excluded at k=1", isHonestSolve({ benchmark: "tb2", solved: true, fresh: true, candidates: 4, gradedAttempt: 3 }) === false);
  ok("TB2 official metric is pass@1", board.tb2.officialMetric === "terminal-bench-pass@1");
  ok("SWE clean resolved counts", board.swe.distinctHonestSolved === 1);
  ok("attemptsToSolve: tb2 proposals ignored → 1", attemptsToSolve({ benchmark: "tb2", candidates: 8 }) === 1);
  ok("attemptsToSolve: arc uses candidates → 4", attemptsToSolve({ benchmark: "arc", candidates: 4 }) === 4);
  ok("attemptsToSolve: gradedAttempt wins → 2", attemptsToSolve({ benchmark: "arc", candidates: 9, gradedAttempt: 2 }) === 2);

  // honestFitness for champion-vs-candidate: arc attempted {a1,a2,a3,a4,a5}=5, honest {a1,a2,a4}=3.
  const fit = honestFitness(rows, "arc");
  ok("honestFitness arc = 3/5", fit.successes === 3 && fit.trials === 5);

  // isHonestSolve unit cases
  ok("seeded solve is not honest", isHonestSolve({ benchmark: "arc", solved: true, fresh: false, memorySeeded: true }) === false);
  ok("fresh in-budget solve is honest", isHonestSolve({ benchmark: "tb2", solved: true, fresh: true, candidates: 1 }) === true);
  ok("tb2 proposals>1 graded-once is honest (pass@1)", isHonestSolve({ benchmark: "tb2", solved: true, fresh: true, candidates: 8 }) === true);
  ok("genuine pass@k (gradedAttempt) over budget not honest", isHonestSolve({ benchmark: "tb2", solved: true, fresh: true, candidates: 2, gradedAttempt: 2 }) === false);
  ok("unknown candidates assumed in-budget", isHonestSolve({ benchmark: "swe", solved: true, fresh: true }) === true);
  ok("historical candidate-readiness skip normalizes to fail", ledgerOutcomeStatus({ benchmark: "tb2", oracle: "skip", solved: false, reason: "candidate-readiness blocked oracle: heavy-benchmark-candidate-has-no-producer-execution-proof" }) === "fail");
  ok("explicit candidate-readiness metric overrides unaligned flag", ledgerOutcomeStatus({ benchmark: "tb2", oracle: "fail", solved: false, officialAligned: false, officialMetric: "pre-oracle-candidate-readiness-fail" }) === "fail");
  ok("genuine unaligned infrastructure outcome remains skip", ledgerOutcomeStatus({ benchmark: "tb2", oracle: "skip", solved: false, officialAligned: false, reason: "TB2 harness unavailable" }) === "skip");
  ok("official executed rejection remains fail", ledgerOutcomeStatus({ benchmark: "tb2", oracle: "fail", solved: false, officialAligned: true }) === "fail");

  console.log("[honest-scoreboard-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

function optVal(name) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : ""; }

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--selftest")) {
    process.exitCode = runHonestScoreboardSelftest() ? 0 : 1;
  } else if (process.argv.includes("--ledger")) {
    // Print the honest scoreboard for a real ledger file: --ledger <path>
    const { readFileSync } = await import("node:fs");
    const path = optVal("--ledger");
    const rows = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    console.log(renderScoreboard(honestScoreboard(rows)));
  }
}
