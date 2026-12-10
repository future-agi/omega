// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// tool-lifecycle — forged-tool lifecycle manager for the RSI matrix (Tier D1+D2 — forge / tool lifecycle).
//
// PURE domain logic only (no I/O, no globals, no env, no LLM, no network) so it is reusable + unit-testable in
// isolation. The runner (omega-org.mjs / the forge store) owns the I/O — it persists the per-tool sufficient
// statistics (successes / failures / calls / lastUsedTurn) and the self-test results, then calls these to decide:
// may a forged tool SHIP, how much do we TRUST it, should we REPAIR it, and which tools do we LOAD into a turn.
//
// A tool RECORD: { name, version, successes, failures, lastError, retired, calls, lastUsedTurn, tokensDesc }.
//   successes/failures = EXECUTED outcomes (the tool ran against reality and the result was verified), NOT opinions.
//   tokensDesc = the token COST of carrying this tool's interface in the context window (a count, not text).
//
//   • admissionVerdict(testResults)        — TEST-BEFORE-SHIP: a tool ships only if ALL its required self-tests are
//                                            green; fail-closed when no tests ran (absence of tests ≠ correctness).
//   • reliabilityScore(tool)               — execution-grounded TRUST = the Wilson LOWER bound of the success rate, so a
//                                            1/1 tool is not trusted like a 90/100 tool, nor like a well-sampled 50/100.
//   • shouldRepair(tool, opts)             — RELIABILITY-GROWTH: flag a tool to improve-over-time once REPEATED failures
//                                            drag its trust below a floor — with newborn grace (infant-mortality).
//   • selectToolsForContext(tools, q, b)   — DYNAMIC load/unload: pick the MINIMAL high-value toolset within a token
//                                            budget (relevance × reliability, greedy by relevance-density), reporting
//                                            everything it unloaded — no silent truncation of the action space.
//
// ── RESEARCH: grounding ──────────────────────────────────────────────────────────────────────────────────────────
// How humans build/maintain tools + the software-reliability literature, applied to a self-forging tool population:
//   • TEST-BEFORE-SHIP / admission gating (Beck, Test-Driven Development 2002): you do not ship code that fails its own
//     tests; with NO tests you have no evidence of correctness, so the safe default is fail-closed (don't ship). This is
//     the engineering form of "absence of evidence is not evidence of absence" — admissionVerdict refuses the un-tested.
//   • SOFTWARE RELIABILITY GROWTH (Jelinski–Moranda 1972; Musa, Software Reliability Engineering 1987; Goel–Okumoto NHPP
//     1979): reliability is a quantity ESTIMATED from observed failure data and GROWN by repair — each detected-and-fixed
//     defect lowers the failure intensity. shouldRepair is the "detect" half; the forge's improve-over-time is "fix".
//   • The BATHTUB FAILURE CURVE (reliability engineering): infant mortality (early, high, noisy failure of new units) →
//     useful life (low constant rate) → wear-out (rising rate from decay). A NEWBORN tool (small n) is in the noisy
//     infant region → we grant grace and do NOT trust OR condemn it on one data point; a tool whose failures pile up has
//     moved past useful-life → repair candidate. reliabilityScore (wide interval at small n) IS this curve in trust-space.
//   • WILSON score interval (E.B. Wilson 1927): the right small-sample confidence bound for a binomial rate — wide when
//     evidence is thin, tight when it is rich; its LOWER bound is the conservative, Goodhart-resistant trust estimate.
//   • LAPLACE rule of succession (1814) / Bayesian posterior MEAN with a uniform prior: the right estimate for SELECTION
//     (expected value), so a relevant-but-unproven newborn tool is explored (0/0 → 0.5) rather than starved to zero. The
//     split is exploration-vs-exploitation: SELECT on the posterior MEAN, TRUST/REPAIR on the conservative LOWER bound.
//   • TECHNICAL DEBT & SOFTWARE DECAY (Cunningham 1992; Lehman's Laws of software evolution: continuing change +
//     increasing complexity ⇒ progressive deterioration): a tool that used to pass rots as its world drifts — the
//     wear-out arm of the bathtub — which is exactly what the repeated-failure repair signal catches over time.
//   • TOOL REUSE ECONOMICS / capability amplification (the economic case for reuse libraries): a forged tool amortizes
//     its build cost only if it is re-loaded and re-used — but context is a SCARCE resource, so we load the MINIMAL set
//     that maximizes value per token (the dynamic load/unload, framed as a 0/1 knapsack).
//   • INFORMATION-THEORETIC RELEVANCE (Shannon self-information −log p; Spärck Jones 1972 IDF): a query term's relevance
//     weight is its informativeness — rare terms discriminate, ubiquitous terms do not. selectToolsForContext scores a
//     tool by how much of the QUERY's information its interface covers (smoothed IDF, so common terms still count > 0).
//   • GREEDY DENSITY KNAPSACK (Dantzig 1957): the value/weight-ordered greedy is the standard bounded-resource selection
//     heuristic — here value = relevance×reliability, weight = tokensDesc, so we fill the budget by relevance-DENSITY.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

// ── small pure statistics primitives ─────────────────────────────────────────────────────────────────────────────

/** Wilson score LOWER bound for a binomial success rate. Wide (low) at small n, tight at large n; n≤0 → 0 (no evidence,
 *  fail-closed). z≈1.96 → ~95%. This is the conservative TRUST estimate: it refuses to be fooled by a lucky small run. */
export function wilsonLowerBound(successes, n, z = 1.96) {
  const s = Math.max(0, Number(successes) || 0), N = Math.max(0, Number(n) || 0);
  if (N <= 0) return 0;
  const p = Math.min(1, s / N), z2 = z * z, denom = 1 + z2 / N;
  const center = (p + z2 / (2 * N)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * N)) / N)) / denom;
  return Math.max(0, center - half);
}

/** Laplace rule-of-succession / posterior MEAN with a symmetric prior (alpha each side). 0/0 → 0.5 (uninformed). This is
 *  the EXPECTED-value estimate used for SELECTION, so a relevant newborn tool is explored rather than starved to zero. */
export function laplaceRate(successes, failures, alpha = 1) {
  const s = Math.max(0, Number(successes) || 0), f = Math.max(0, Number(failures) || 0);
  const a = Math.max(0, Number(alpha) || 0), n = s + f;
  if (n + 2 * a <= 0) return 0;
  return (s + a) / (n + 2 * a);
}

const round6 = (x) => Math.round((Number(x) || 0) * 1e6) / 1e6;

const STOPWORDS = new Set(["a", "an", "the", "of", "to", "for", "and", "or", "in", "on", "at", "by", "is", "it", "as", "be", "with"]);

/** Tokenize an identifier or phrase: split snake_case / kebab-case / camelCase / non-alphanumerics, lowercase, drop
 *  trivially-short tokens and stopwords. Works on a tool's NAME alone (the only text the runner is guaranteed to wire). */
export function tokenize(text) {
  const spaced = String(text == null ? "" : text).replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

// ── D1: admission (test-before-ship) ─────────────────────────────────────────────────────────────────────────────

/**
 * TEST-BEFORE-SHIP admission gate. A forged tool may SHIP only if every REQUIRED self-test is green. Fail-closed: if no
 * tests ran (or only optional ones), it does NOT ship — un-tested code is not trusted code. Optional failures become
 * non-blocking warnings (so a flaky perf check can't veto a correct tool).
 *
 *   testResults: [{ name, passed, required=true }]   OR   { tests: [...] }
 * → { ship, reasons[], required, passedRequired, failedRequired, warnings[] }
 */
export function admissionVerdict(testResults) {
  const tests = Array.isArray(testResults) ? testResults
    : (testResults && Array.isArray(testResults.tests)) ? testResults.tests : null;
  if (!tests || tests.length === 0) {
    return { ship: false, reasons: ["no self-tests ran — fail-closed (absence of tests is not evidence of correctness)"], required: 0, passedRequired: 0, failedRequired: 0, warnings: [] };
  }
  const reasons = [], warnings = [];
  let required = 0, passedRequired = 0, failedRequired = 0;
  for (const t of tests) {
    const name = (t && t.name) || "(unnamed)";
    const isRequired = !(t && t.required === false);   // required BY DEFAULT — opting out must be explicit
    const passed = !!(t && t.passed);
    if (isRequired) {
      required++;
      if (passed) passedRequired++;
      else { failedRequired++; reasons.push("required test failed: " + name); }
    } else if (!passed) {
      warnings.push("optional test failed: " + name);
    }
  }
  if (required === 0) {   // only optional tests present → nothing actually gates correctness → fail-closed
    return { ship: false, reasons: ["no REQUIRED self-tests — fail-closed"], required, passedRequired, failedRequired, warnings };
  }
  const ship = failedRequired === 0;
  return { ship, reasons, required, passedRequired, failedRequired, warnings };
}

// ── D1: execution-grounded reliability + repair (reliability growth) ──────────────────────────────────────────────

/** Execution-grounded TRUST for a tool = Wilson LOWER bound of its verified success rate. So 1/1 < 50/100 < 90/100
 *  (an under-sampled perfect score is NOT trusted like a well-sampled one), and 0/0 → 0 (fail-closed, no evidence). */
export function reliabilityScore(tool, opts = {}) {
  const z = Number(opts.z) || 1.96;
  const s = Math.max(0, Number(tool && tool.successes) || 0);
  const f = Math.max(0, Number(tool && tool.failures) || 0);
  return wilsonLowerBound(s, s + f, z);
}

/**
 * RELIABILITY-GROWTH repair signal. Flag a tool to improve-over-time once it has accumulated REPEATED failures
 * (the evidence bar — a single failure is infant-mortality noise) AND its conservative trust has fallen below a floor.
 * Retired tools and newborns (failures < minFailures) get grace. Returns { repair:true, reason } or literal false.
 *
 *   opts: { floor=0.5, minFailures=2, z=1.96 }
 */
export function shouldRepair(tool, opts = {}) {
  if (!tool || tool.retired) return false;
  const floor = Number.isFinite(opts.floor) ? opts.floor : 0.5;
  const minFailures = Number.isFinite(opts.minFailures) ? opts.minFailures : 2;
  const z = Number(opts.z) || 1.96;
  const f = Math.max(0, Number(tool.failures) || 0);
  if (f < minFailures) return false;                       // newborn / infant-mortality grace: need REPEATED failures
  const rel = reliabilityScore(tool, { z });
  if (rel >= floor) return false;                          // still trustworthy → no repair
  const s = Math.max(0, Number(tool.successes) || 0);
  const reason = "reliability " + rel.toFixed(3) + " < floor " + floor + " over " + (s + f) + " calls (" + f + " failures)"
    + (tool.lastError ? ", lastError=" + String(tool.lastError).slice(0, 48) : "");
  return { repair: true, reason };
}

// ── D2: dynamic load/unload (minimal high-value toolset within a token budget) ─────────────────────────────────────

/**
 * DYNAMIC LOAD/UNLOAD. Pick the minimal, highest-value set of tools to mount into a turn, within a token budget.
 *   value(tool)   = relevance(query → tool) × reliability(tool)
 *   relevance     = information-theoretic (smoothed-IDF) coverage of the query by the tool's name/description, in [0,1]
 *   reliability   = Laplace posterior MEAN (expected value → newborns explored, not starved)   [SELECT on the mean;
 *                   note reliabilityScore() — the conservative Wilson LOWER bound — is the TRUST signal used elsewhere]
 *   selection     = greedy by relevance-DENSITY (value / tokensDesc) — the standard bounded-resource (knapsack) fill.
 *
 * Irrelevant tools (relevance 0) and retired tools are never loaded but ARE reported, and anything that did not fit the
 * budget is reported with reason "budget": loaded.length + unloaded.length === tools.length (NO silent truncation).
 *
 *   opts: { alpha=1 }   → { loaded[], unloaded[], usedTokens, budgetTokens }
 */
export function selectToolsForContext(tools, query, budgetTokens, opts = {}) {
  const alpha = Number.isFinite(opts.alpha) ? opts.alpha : 1;
  const budget = Math.max(0, Number(budgetTokens) || 0);
  const all = Array.isArray(tools) ? tools.filter(Boolean) : [];
  const loaded = [], unloaded = [];

  // retired tools are reported, never loaded.
  const active = [];
  for (const t of all) {
    if (t.retired) unloaded.push({ name: t.name, reason: "retired", relevance: 0 });
    else active.push(t);
  }

  // information-theoretic lexical relevance (TF-IDF / Shannon self-information) over the ACTIVE candidate corpus.
  const qTerms = [...new Set(tokenize(query))];
  const docTerms = active.map((t) => new Set(tokenize([t.name, t.description, ...(Array.isArray(t.keywords) ? t.keywords : [])].filter(Boolean).join(" "))));
  const N = active.length;
  const df = new Map();
  for (const ds of docTerms) for (const term of ds) df.set(term, (df.get(term) || 0) + 1);
  const idf = (term) => Math.log((N + 1) / ((df.get(term) || 0) + 1)) + 1;   // smoothed: a term in EVERY doc still scores > 0
  let totalQueryIdf = 0;
  for (const term of qTerms) totalQueryIdf += idf(term);

  const scored = active.map((t, i) => {
    const ds = docTerms[i];
    let matched = 0;
    for (const term of qTerms) if (ds.has(term)) matched += idf(term);
    const relevance = totalQueryIdf > 0 ? matched / totalQueryIdf : 0;   // fraction of the query's information covered, [0,1]
    const reliability = laplaceRate(t.successes, t.failures, alpha);
    const tokens = Math.max(1, Number(t.tokensDesc) || 1);
    const weighted = relevance * reliability;
    return { name: t.name, relevance, reliability, weighted, tokens, density: weighted / tokens };
  });

  // irrelevant tools are reported, never loaded (keeps the mounted toolset MINIMAL).
  const relevant = [];
  for (const c of scored) {
    if (c.relevance <= 0) unloaded.push({ name: c.name, reason: "irrelevant", relevance: 0 });
    else relevant.push(c);
  }

  // greedy 0/1-knapsack by relevance-DENSITY; deterministic tie-break so the selftest is stable.
  relevant.sort((a, b) => b.density - a.density || b.weighted - a.weighted || String(a.name).localeCompare(String(b.name)));
  let usedTokens = 0;
  for (const c of relevant) {
    if (usedTokens + c.tokens <= budget) {
      usedTokens += c.tokens;
      loaded.push({ name: c.name, relevance: round6(c.relevance), reliability: round6(c.reliability), tokens: c.tokens, density: round6(c.density) });
    } else {
      unloaded.push({ name: c.name, reason: "budget", relevance: round6(c.relevance), tokens: c.tokens });
    }
  }
  return { loaded, unloaded, usedTokens, budgetTokens: budget };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// SELFTEST — deterministic, no-spend (no LLM / no network / no benchmark). Proves the lifecycle contracts.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

export function runToolLifecycleSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  // ── admissionVerdict (test-before-ship, fail-closed) ──
  const aGreen = admissionVerdict([{ name: "t1", passed: true }, { name: "t2", passed: true }]);
  ok("admission: all-green required → ships", aGreen.ship === true && aGreen.reasons.length === 0);
  const aRedReq = admissionVerdict([{ name: "t1", passed: true }, { name: "parses_header", passed: false }]);
  ok("admission: a failing required test → blocked, reason names it", aRedReq.ship === false && aRedReq.reasons.some((r) => r.includes("parses_header")));
  ok("admission: missing `required` defaults to required (failing → block)", admissionVerdict([{ name: "x", passed: false }]).ship === false);
  ok("admission: empty test list → fail-closed", admissionVerdict([]).ship === false);
  ok("admission: null → fail-closed", admissionVerdict(null).ship === false);
  const aOpt = admissionVerdict([{ name: "t1", passed: true }, { name: "perf", passed: false, required: false }]);
  ok("admission: optional failure ships with a warning, not a block", aOpt.ship === true && aOpt.warnings.some((w) => w.includes("perf")) && aOpt.reasons.length === 0);
  ok("admission: only-optional tests → fail-closed (nothing gates correctness)", admissionVerdict([{ name: "perf", passed: true, required: false }]).ship === false);
  ok("admission: accepts { tests:[...] } shape", admissionVerdict({ tests: [{ name: "t1", passed: true }] }).ship === true);

  // ── reliabilityScore (Wilson lower bound ordering) ──
  const r90 = reliabilityScore({ successes: 90, failures: 10 });
  const r11 = reliabilityScore({ successes: 1, failures: 0 });
  const r595 = reliabilityScore({ successes: 5, failures: 95 });
  ok("reliability: 90/100 > 1/1 > 5/95", r90 > r11 && r11 > r595);
  ok("reliability: well-sampled 50/100 > under-sampled 1/1 (distrusts thin evidence)", reliabilityScore({ successes: 50, failures: 50 }) > r11);
  ok("reliability: 0/0 → 0 (no evidence, fail-closed)", reliabilityScore({ successes: 0, failures: 0 }) === 0);

  // ── shouldRepair (reliability-growth: repeated failures with low trust) ──
  ok("repair: many-failure tool (3/20) fires", shouldRepair({ name: "rot", successes: 3, failures: 20 }).repair === true);
  ok("repair: all-failure modest-n tool (0/3) fires (repeated-failure signal)", shouldRepair({ name: "broken", successes: 0, failures: 3 }).repair === true);
  ok("repair: fired result carries a string reason", typeof (shouldRepair({ name: "rot", successes: 3, failures: 20 }) || {}).reason === "string");
  ok("repair: healthy tool (90/5) does NOT fire", shouldRepair({ name: "good", successes: 90, failures: 5 }) === false);
  ok("repair: newborn 1/1 does NOT fire (infant-mortality grace) → literal false", shouldRepair({ name: "new", successes: 1, failures: 1 }) === false);
  ok("repair: 0/0 does NOT fire", shouldRepair({ name: "fresh", successes: 0, failures: 0 }) === false);
  ok("repair: retired tool does NOT fire", shouldRepair({ name: "dead", successes: 0, failures: 99, retired: true }) === false);

  // ── selectToolsForContext (dynamic load/unload within a token budget) ──
  const tools = [
    { name: "csv_parser", description: "parse csv tabular rows columns", tokensDesc: 100, successes: 90, failures: 10 },
    { name: "tabular_data_loader", tokensDesc: 100, successes: 50, failures: 50 },                 // NAME-ONLY (no description) — must still match
    { name: "image_resize", description: "resize crop png jpeg", tokensDesc: 100, successes: 80, failures: 1 },   // irrelevant to the query
    { name: "csv_export", description: "write csv file rows", tokensDesc: 800, successes: 5, failures: 0 },       // relevant but too big for the budget
    { name: "old_parser", tokensDesc: 50, successes: 9, failures: 0, retired: true },               // retired → reported, never loaded
  ];
  const sel = selectToolsForContext(tools, "parse csv tabular data", 250);
  const lnames = sel.loaded.map((x) => x.name);
  ok("select: respects the token budget (usedTokens ≤ budget)", sel.usedTokens <= 250);
  ok("select: loads the relevant tools (csv_parser + tabular_data_loader)", lnames.includes("csv_parser") && lnames.includes("tabular_data_loader"));
  ok("select: NAME-ONLY tool matched (relevance works without a description)", lnames.includes("tabular_data_loader"));
  ok("select: drops the irrelevant tool (image_resize not loaded)", !lnames.includes("image_resize"));
  ok("select: over-budget tool reported as 'budget' (no silent truncation)", sel.unloaded.some((u) => u.name === "csv_export" && u.reason === "budget"));
  ok("select: irrelevant tool reported as 'irrelevant'", sel.unloaded.some((u) => u.name === "image_resize" && u.reason === "irrelevant"));
  ok("select: retired tool reported as 'retired'", sel.unloaded.some((u) => u.name === "old_parser" && u.reason === "retired"));
  ok("select: loaded + unloaded covers EVERY input (no silent drop)", sel.loaded.length + sel.unloaded.length === tools.length);

  // isolate the reliability preference: identical relevance + identical tokens, only history differs, budget fits ONE.
  const relTools = [
    { name: "alpha_tool", tokensDesc: 100, successes: 9, failures: 1 },
    { name: "alpha_helper", tokensDesc: 100, successes: 1, failures: 9 },
  ];
  const relSel = selectToolsForContext(relTools, "alpha", 100);
  ok("select: with equal relevance+tokens, the higher-reliability tool wins the single slot", relSel.loaded.length === 1 && relSel.loaded[0].name === "alpha_tool" && relSel.unloaded.some((u) => u.name === "alpha_helper" && u.reason === "budget"));

  // budget = 0 → nothing loads, everything accounted for.
  const zero = selectToolsForContext(relTools, "alpha", 0);
  ok("select: zero budget → nothing loaded, all reported", zero.loaded.length === 0 && zero.usedTokens === 0 && zero.unloaded.length === relTools.length);

  console.log("[tool-lifecycle-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────────────────────
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--selftest") || process.argv[2] === "selftest") {
    process.exitCode = runToolLifecycleSelftest() ? 0 : 1;
  } else {
    console.log("usage: node tool-lifecycle.mjs --selftest");
  }
}
