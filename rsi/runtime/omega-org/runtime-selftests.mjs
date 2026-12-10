export function createRuntimeSelftests(dependencies, state) {
  const {
    ARC_DIR,
    InMemoryForgedToolStore,
    SMOKE,
    allocateReplicas,
    betaBinomialOneSidedBF,
    commitForGrading,
    consolidateLibrary,
    core,
    forgeStore,
    freshCoverageStatusCovered,
    freshCoverageStatusMap,
    freshCoveredTaskKeySet,
    libraryBaseRate,
    mcnemarPromote,
    readdirSync,
    recombineGenomes,
    runPromotionGate,
    selectVersionForTeam,
    tool,
    toolContribution,
    traceFile,
    upsertVersion,
    wilsonInterval,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("runtime selftests state is required");

function runPromotionGateCases() {   // the 8 canonical paired-result shapes (shared by the McNemar + Bayes-gate selftests)
  return [
    { name: "clear differential (challenger +4 discordant, 0 against)", champ: { a: 0, b: 0, c: 0, d: 0, e: 1 }, chall: { a: 1, b: 1, c: 1, d: 1, e: 1 }, expect: true },
    { name: "noise (challenger +1 discordant)", champ: { a: 1, b: 1, c: 0, d: 1 }, chall: { a: 1, b: 1, c: 1, d: 1 }, expect: false },
    { name: "tie", champ: { a: 1, b: 0, c: 1 }, chall: { a: 1, b: 0, c: 1 }, expect: false },
    { name: "champion better", champ: { a: 1, b: 1, c: 1, d: 1 }, chall: { a: 1, b: 0, c: 0, d: 0 }, expect: false },
    { name: "small-sample 2 discordant all challenger (p=0.25, within chance)", champ: { a: 0, b: 0 }, chall: { a: 1, b: 1 }, expect: false },
    { name: "3 discordant all challenger (p=0.125, still within chance)", champ: { a: 0, b: 0, c: 0 }, chall: { a: 1, b: 1, c: 1 }, expect: false },
    { name: "4 discordant all challenger (p=0.0625, beyond chance)", champ: { a: 0, b: 0, c: 0, d: 0 }, chall: { a: 1, b: 1, c: 1, d: 1 }, expect: true },
    { name: "mixed 5c/1b (p≈0.109, just HOLD at 0.1)", champ: { a: 0, b: 0, c: 0, d: 0, e: 0, f: 1 }, chall: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 0 }, expect: false },
  ];
}
async function runPromotionGateSelftest() {
  const cases = runPromotionGateCases();
  const _bg = process.env.OMEGA_ORG_BAYES_GATE;
  process.env.OMEGA_ORG_BAYES_GATE = "0";   // this selftest asserts the PLAIN-McNemar layer (D2 is exercised by --bayes-gate-selftest); organs are now default-ON
  let allPass = true;
  for (const cs of cases) {
    const v = mcnemarPromote(cs.champ, cs.chall, 0.1);
    const pass = v.promote === cs.expect; allPass = allPass && pass;
    console.log((pass ? "PASS" : "FAIL") + " — " + cs.name + " → promote=" + v.promote + " (b=" + v.b + " c=" + v.c + " p=" + v.p.toFixed(4) + ") expected " + cs.expect);
  }
  if (_bg === undefined) delete process.env.OMEGA_ORG_BAYES_GATE; else process.env.OMEGA_ORG_BAYES_GATE = _bg;
  console.log("[gate-selftest] " + (allPass ? "ALL PASS" : "FAILURES PRESENT"));
  return allPass;
}
// D2 proof (no spend): the Occam/Bayes-factor + drift-barrier gate is a STRICT conjunction onto McNemar — for EVERY
// gate case, turning D2 ON must never create a promotion McNemar would HOLD (ON.promote ⊆ OFF.promote), AND a strong
// enough edge must still promote (not vacuously always-HOLD), AND the drift barrier must HOLD when nd < nMin. This is
// the "never weaken the oracle" invariant, proven empirically across the same cases the McNemar selftest uses.
function runBayesGateSelftest() {
  const cases = runPromotionGateCases();   // shared with the McNemar selftest (the 8 canonical paired-result shapes)
  let allPass = true;
  const save = { g: process.env.OMEGA_ORG_BAYES_GATE, k: process.env.OMEGA_ORG_BAYES_K, n: process.env.OMEGA_ORG_GATE_MIN_DISCORDANT };
  // (1) ON ⊆ OFF across every case (with the default strong bar K=10, no drift barrier).
  for (const cs of cases) {
    process.env.OMEGA_ORG_BAYES_GATE = "0";   // explicit OFF (organs are now default-ON, so a delete would read as ON)
    const off = mcnemarPromote(cs.champ, cs.chall, 0.1).promote;
    process.env.OMEGA_ORG_BAYES_GATE = "1"; process.env.OMEGA_ORG_BAYES_K = "10"; delete process.env.OMEGA_ORG_GATE_MIN_DISCORDANT;
    const on = mcnemarPromote(cs.champ, cs.chall, 0.1).promote;
    const subset = !(on && !off);   // ON true ⇒ OFF true (never a NEW promote)
    allPass = allPass && subset;
    console.log((subset ? "PASS" : "FAIL") + " — subset[" + cs.name + "] off=" + off + " on=" + on);
  }
  // (2) The Bayes factor itself: weak edge (4-0) is below the strong bar, a clear edge (7-0) clears it, champion-better (0-4) is tiny.
  const bf4 = betaBinomialOneSidedBF(4, 0).bf10, bf7 = betaBinomialOneSidedBF(7, 0).bf10, bf04 = betaBinomialOneSidedBF(0, 4).bf10;
  const bfOk = bf4 > 3 && bf4 < 10 && bf7 >= 10 && bf04 < 1;
  allPass = allPass && bfOk;
  console.log((bfOk ? "PASS" : "FAIL") + " — bayes-factor monotonic: bf(4,0)=" + bf4.toFixed(2) + " (∈(3,10)), bf(7,0)=" + bf7.toFixed(2) + " (≥10), bf(0,4)=" + bf04.toFixed(3) + " (<1)");
  // (2b) GRID ROBUSTNESS (review finding #6): no grid value — negative, zero, NaN, or absurdly huge (int32-overflow) —
  // may produce a non-finite or NEGATIVE Bayes factor (a BF is a likelihood ratio ≥ 0) or hang. Bounded M guarantees it.
  const gridOk = [-1, 0, NaN, 7, 2147483648, 1e308].every((grid) => { const r = betaBinomialOneSidedBF(4, 0, { grid }); return Number.isFinite(r.bf10) && r.bf10 >= 0; });
  allPass = allPass && gridOk;
  console.log((gridOk ? "PASS" : "FAIL") + " — bayes-factor finite & ≥0 for pathological grids (neg/0/NaN/2^31/1e308)");
  // (3) D2 still PROMOTES on a clear, resolvable edge (7 challenger-wins, 0 against) — not vacuously always-HOLD.
  process.env.OMEGA_ORG_BAYES_GATE = "1"; process.env.OMEGA_ORG_BAYES_K = "10"; delete process.env.OMEGA_ORG_GATE_MIN_DISCORDANT;
  const strong = mcnemarPromote({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0 }, { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1 }, 0.1).promote;
  allPass = allPass && strong;
  console.log((strong ? "PASS" : "FAIL") + " — strong edge (7c/0b) still PROMOTES under D2 (not always-HOLD)");
  // (4) Drift barrier: the SAME strong edge HOLDs when nMin=10 > nd=7.
  process.env.OMEGA_ORG_GATE_MIN_DISCORDANT = "10";
  const barred = mcnemarPromote({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0 }, { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1 }, 0.1).promote;
  allPass = allPass && !barred;
  console.log((!barred ? "PASS" : "FAIL") + " — drift barrier nMin=10 > nd=7 → HOLD");
  if (save.g === undefined) delete process.env.OMEGA_ORG_BAYES_GATE; else process.env.OMEGA_ORG_BAYES_GATE = save.g;
  if (save.k === undefined) delete process.env.OMEGA_ORG_BAYES_K; else process.env.OMEGA_ORG_BAYES_K = save.k;
  if (save.n === undefined) delete process.env.OMEGA_ORG_GATE_MIN_DISCORDANT; else process.env.OMEGA_ORG_GATE_MIN_DISCORDANT = save.n;
  console.log("[bayes-gate-selftest] " + (allPass ? "ALL PASS" : "FAILURES PRESENT"));
  return allPass;
}
// D1 proof (no spend): the contribution organ classifies a proven contributor as KEEP, a below-base tool (with enough
// evidence) as DROP/apoptosis, and a newborn / within-noise tool as AMBIGUOUS (caller defers to reuse). Pure logic —
// the runner wiring is a 3-branch fallback over these verdicts.
function runContribPruneSelftest() {
  // Library: A strong contributor, B clear below-base, C newborn (no data), D right at the mean. Pooled base ≈ 0.467.
  const store = [
    { name: "A", successes: 8, failures: 2 },   // pHat 0.80, n 10 → Wilson lo ≈ 0.49 > base → KEEP
    { name: "B", successes: 1, failures: 9 },   // pHat 0.10, n 10 → Wilson hi ≈ 0.40 < base → DROP (apoptosis)
    { name: "C", successes: 0, failures: 0 },   // n 0 < nMin → AMBIGUOUS (newborn never culled for lack of data)
    { name: "D", successes: 5, failures: 5 },   // pHat 0.50, n 10 → straddles base → AMBIGUOUS
  ];
  const base = libraryBaseRate(store);
  const v = Object.fromEntries(store.map((r) => [r.name, toolContribution(r, base, { z: 1.96, nMin: 4 })]));
  const checks = [
    ["base rate ≈ 0.467", Math.abs(base - 14 / 30) < 1e-9],
    ["A proven contributor → KEEP", v.A.keep && !v.A.drop && !v.A.ambiguous],
    ["B below base w/ evidence → DROP (apoptosis)", v.B.drop && !v.B.keep && !v.B.ambiguous],
    ["C newborn (n=0) → AMBIGUOUS (defer)", v.C.ambiguous && !v.C.keep && !v.C.drop],
    ["D at the mean → AMBIGUOUS (within noise)", v.D.ambiguous && !v.D.keep && !v.D.drop],
    ["Wilson interval narrows with n (same p=0.8)", (() => { const w = (s, n) => { const i = wilsonInterval(s, n); return i.hi - i.lo; }; return w(4, 5) > w(8, 10) && w(8, 10) > w(80, 100); })()],
    ["empty library base rate = 0 (no evidence)", libraryBaseRate([]) === 0],
  ];
  let allPass = true;
  for (const [name, ok] of checks) { allPass = allPass && ok; console.log((ok ? "PASS" : "FAIL") + " — " + name); }
  console.log("[contrib-prune-selftest] " + (allPass ? "ALL PASS" : "FAILURES PRESENT") + " (base=" + base.toFixed(3) + ")");
  return allPass;
}
// D1 WIRING proof (no spend; review finding #7): exercises consolidateLibrary itself (not just the pure fns) via the
// test-only store/health injection — proves the OFF path is byte-identical (reuse-count keep, no contrib fields) and
// the ON path applies apoptosis (drops a below-base tool DESPITE reuse), keeps a proven contributor, and defers a
// newborn to reuseKeep. A is a proven contributor (9/1, reused), B a poison/passenger (1/9, reused → must apoptose),
// C a newborn (0/0, unused), D a near-mean reused tool (4/1 → deferred-kept). Distinct code ⇒ each is its own dedup-rep.
function runConsolidateWiringSelftest() {
  const store = [
    { name: "A", code: "fnA", successes: 9, failures: 1 },
    { name: "B", code: "fnB", successes: 1, failures: 9 },
    { name: "C", code: "fnC", successes: 0, failures: 0 },
    { name: "D", code: "fnD", successes: 4, failures: 1 },
  ];
  const health = new Map([["A", { calls: 5 }], ["B", { calls: 5 }], ["C", { calls: 0 }], ["D", { calls: 3 }]]);
  const save = process.env.OMEGA_ORG_CONTRIB_PRUNE;
  process.env.OMEGA_ORG_CONTRIB_PRUNE = "0";   // explicit OFF (organs are now default-ON)
  const off = consolidateLibrary(store, health);
  process.env.OMEGA_ORG_CONTRIB_PRUNE = "1";
  const on = consolidateLibrary(store, health);
  if (save === undefined) delete process.env.OMEGA_ORG_CONTRIB_PRUNE; else process.env.OMEGA_ORG_CONTRIB_PRUNE = save;
  const offSet = new Set(off.kept), onSet = new Set(on.kept);
  const checks = [
    ["OFF keeps ALL (reuse-count: calls>0 or dedup-rep)", off.kept.length === 4],
    ["OFF returns NO contribution fields (byte-identical shape)", !("contribDropped" in off) && !("contribKept" in off) && !("baseRate" in off)],
    ["ON DROPS B — apoptosis despite reuse (calls=5)", !onSet.has("B")],
    ["ON KEEPS A — proven contributor (Wilson lo > base)", onSet.has("A")],
    ["ON KEEPS C — newborn deferred to reuseKeep (never culled)", onSet.has("C")],
    ["ON KEEPS D — within-noise deferred to reuseKeep", onSet.has("D")],
    ["ON reports contribDropped≥1 (B) and contribKept≥1 (A)", on.contribDropped >= 1 && on.contribKept >= 1],
    ["ON prune is STRICTER than OFF (onKept ⊆ offKept)", [...onSet].every((n) => offSet.has(n)) && onSet.size < offSet.size],
  ];
  let allPass = true;
  for (const [name, ok] of checks) { allPass = allPass && ok; console.log((ok ? "PASS" : "FAIL") + " — " + name); }
  console.log("[consolidate-wiring-selftest] " + (allPass ? "ALL PASS" : "FAILURES PRESENT") + " | OFF kept=" + off.kept.join(",") + " ON kept=" + on.kept.join(",") + " (base=" + (on.baseRate || 0).toFixed(3) + ")");
  return allPass;
}
// Deterministic proof (no spend) of the PASS@1 commit: OFF = identity (byte-identical); ON = exactly ONE candidate,
// chosen oracle-free by memberReliability with a later-index tiebreak (= the society's FINAL submission when no
// calibration). This is what makes the RSI fitness honest pass@1 instead of pass@k.
function runPassAtOneSelftest() {
  const cs = [{ by: "alpha" }, { by: "beta" }, { by: "gamma" }];
  process.env.OMEGA_ORG_PASS_AT_1 = "0";   // explicit OFF (organs are now default-ON)
  const off = commitForGrading(cs);
  const offOk = off === cs && off.length === 3;                                  // OFF → same array, untouched
  process.env.OMEGA_ORG_PASS_AT_1 = "1";
  const on = commitForGrading(cs);
  const onOneOk = Array.isArray(on) && on.length === 1;                          // ON → commit exactly ONE
  const onFinalOk = on.length === 1 && on[0] && on[0].by === "gamma";           // no calibration → later-index = final submission
  const single = commitForGrading([{ by: "solo" }]);
  const singleOk = single.length === 1 && single[0].by === "solo";              // 1 candidate → pass-through
  const empty = commitForGrading([]);
  const emptyOk = Array.isArray(empty) && empty.length === 0;                    // empty → pass-through
  // tb2/swe artifact shapes: candidates carry code/patch, not just an answer. commitForGrading is artifact-AGNOSTIC,
  // so pass@1 commits exactly ONE (the final submission) for tb2 patches/code exactly as for ARC/gaia answers.
  process.env.OMEGA_ORG_PASS_AT_1 = "1";
  const tb2 = commitForGrading([{ by: "coder", patch: "diff-A" }, { by: "fixer", patch: "diff-B-final" }]);
  const tb2Ok = tb2.length === 1 && tb2[0].patch === "diff-B-final";            // tb2 patch → commit the FINAL one
  const swe = commitForGrading([{ by: "m1", code: "v1" }, { by: "m2", code: "v2" }, { by: "m3", code: "v3-final" }]);
  const sweOk = swe.length === 1 && swe[0].code === "v3-final";                 // swe code → commit the FINAL one
  // EXECUTION-VERIFIED outranks position AND reputation: an earlier sweVerified/tb2Verified candidate
  // (a real check passed with it) must be the graded one — not the unverified final submission.
  const ver = commitForGrading([{ by: "m1", patch: "early-VERIFIED", sweVerified: true }, { by: "m2", patch: "late-unverified" }]);
  const verOk = ver.length === 1 && ver[0].patch === "early-VERIFIED";
  const verTb2 = commitForGrading([{ by: "m1", patch: "p1" }, { by: "m2", patch: "p2-VERIFIED", tb2Verified: true }, { by: "m3", patch: "p3-final" }]);
  const verTb2Ok = verTb2.length === 1 && verTb2[0].patch === "p2-VERIFIED";
  const oldTask = state.CURRENT_TASK;
  state.CURRENT_TASK = { benchmark: "tb2", id: "pass-at-one-selftest" };
  const tb2Container = commitForGrading([
    { by: "reviewer", answer: "‹ddg_search: {\"query\":\"python remove javascript from html\"}›", workContainer: "omega-tb2-work-a" },
    { by: "builder", workContainer: "omega-tb2-work-a" },
  ]);
  const tb2ContainerOk = tb2Container.length === 1 && tb2Container[0].by === "builder";
  state.CURRENT_TASK = oldTask;
  delete process.env.OMEGA_ORG_PASS_AT_1;
  const cases = [["OFF is a no-op (array identity)", offOk], ["ON commits exactly ONE candidate", onOneOk], ["ON picks the FINAL candidate when no calibration", onFinalOk], ["single candidate passes through", singleOk], ["empty passes through", emptyOk], ["tb2 patch candidates → commit exactly ONE (final)", tb2Ok], ["swe code candidates → commit exactly ONE (final)", sweOk], ["execution-VERIFIED candidate outranks the unverified final (swe)", verOk], ["execution-VERIFIED candidate outranks position and reputation (tb2)", verTb2Ok], ["tb2 work-container outranks timeout/tool-chatter answer", tb2ContainerOk]];
  let all = true;
  for (const [name, ok] of cases) { all = all && ok; console.log((ok ? "PASS" : "FAIL") + " — " + name); }
  console.log("[passatone-selftest] " + (all ? "ALL PASS" : "FAILURES PRESENT"));
  return all;
}
// Deterministic proof of the ROLLING COVERAGE WINDOW: rows inside the window count as covered
// (pass/fail), skips never do, and rows older than the window age out so tasks become eligible
// again. Fixture ledger is supplied via OMEGA_ORG_LEDGER by the launcher (see scratch harness).
function runCoverageWindowSelftest() {
  const now = Date.now();
  const since = new Date(now - 60 * 60 * 1000).toISOString();
  const recent = (minutes) => new Date(now - minutes * 60 * 1000).toISOString();
  const rows = [
    { ts: recent(20), benchmark: "swe", task: "recent-fail", oracle: "fail", fresh: true },
    { ts: recent(10), benchmark: "swe", task: "recent-fail", oracle: "fail", fresh: true },
    { ts: recent(5), benchmark: "tb2", task: "recent-pass", oracle: "pass", solved: true, fresh: true },
    { ts: recent(3), benchmark: "tb2", task: "recent-skip", oracle: "skip", fresh: true },
    { ts: new Date(now - 2 * 60 * 60 * 1000).toISOString(), benchmark: "swe", task: "stale-fail", oracle: "fail", fresh: true },
  ];
  const m = freshCoverageStatusMap(since, rows);
  const covered = freshCoveredTaskKeySet(since, m);
  const rec = m.get("swe:recent-fail");
  const cases = [
    ["recent fail is covered", covered.has("swe:recent-fail")],
    ["recent pass is covered", covered.has("tb2:recent-pass")],
    ["recent skip is NOT covered (skips stay eligible)", !covered.has("tb2:recent-skip") && !!m.get("tb2:recent-skip") && m.get("tb2:recent-skip").oracle === "skip"],
    ["row older than the window aged out", !m.has("swe:stale-fail")],
    ["failRows accumulate within the window", !!rec && rec.failRows === 2],
    ["queue coverage never treats skip as covered", freshCoverageStatusCovered({ oracle: "skip" }) === false],
  ];
  let all = true;
  for (const [name, ok] of cases) { all = all && ok; console.log((ok ? "PASS" : "FAIL") + " — " + name); }
  console.log("[coverage-window-selftest] " + (all ? "ALL PASS" : "FAILURES PRESENT"));
  return all;
}
// Deterministic proof (no spend) of the genome ACTUATION — "does a promotion actually update the matrix?". Writes a
// SYNTHETIC genome to live selection and asserts the evolved-away tools are EXCLUDED while kept tools AND a brand-new
// forged tool still PASS (additive — evolution not frozen). Non-destructive (env only). This decouples "the matrix
// adopts the genome" from needing a lucky real PROMOTE.
function runGenomeApplySelftest() {
  const tool = (name) => ({ name });   // _isGenomeExcludedTool wants a {name} shape
  delete process.env.OMEGA_ORG_TOOLSET_DENY; state.resetGenomeSelectionCaches("deny");
  const beforeOk = state._isGenomeExcludedTool(tool("z_dropped")) === false;                 // no genome applied → nothing excluded
  const synthetic = { generation: 3, keptTools: ["a_kept", "b_kept"], droppedTools: ["z_dropped", "y_dropped"] };
  const n = state.applyGenomeToLiveSelection(synthetic, "selftest");
  const appliedOk = n === 2;                                                            // apply returns the dropped count
  const droppedExcluded = state._isGenomeExcludedTool(tool("z_dropped")) === true && state._isGenomeExcludedTool(tool("y_dropped")) === true;  // evolved-away → EXCLUDED (matrix changed)
  const keptPasses = state._isGenomeExcludedTool(tool("a_kept")) === false && state._isGenomeExcludedTool(tool("b_kept")) === false;            // kept tools still pass
  const newForgePasses = state._isGenomeExcludedTool(tool("freshly_forged_tool_xyz")) === false;                                          // ADDITIVE: a NEW tool not in the denylist passes → evolution continues
  // and the allowlist canary still composes with the denylist (a pinned sub-society excludes everything outside its set):
  process.env.OMEGA_ORG_TOOLSET_ALLOW = "a_kept"; state.resetGenomeSelectionCaches("allow");
  const allowlistStillWorks = state._isGenomeExcludedTool(tool("b_kept")) === true && state._isGenomeExcludedTool(tool("a_kept")) === false;    // b_kept excluded (outside allowlist); a_kept passes (in allowlist, not denied)
  delete process.env.OMEGA_ORG_TOOLSET_ALLOW; state.resetGenomeSelectionCaches("allow");
  delete process.env.OMEGA_ORG_TOOLSET_DENY; state.resetGenomeSelectionCaches("deny");
  const afterClear = state._isGenomeExcludedTool(tool("z_dropped")) === false;                // clearing → byte-identical no-op again
  const cases = [
    ["no genome applied → nothing excluded", beforeOk],
    ["apply returns the dropped count", appliedOk],
    ["evolved-away tools are EXCLUDED (the matrix actually updated)", droppedExcluded],
    ["kept tools still pass", keptPasses],
    ["a NEW forged tool passes (additive — evolution not frozen)", newForgePasses],
    ["allowlist canary still composes with the denylist", allowlistStillWorks],
    ["clearing the genome → no-op again (byte-identical)", afterClear],
  ];
  let all = true;
  for (const [name, ok] of cases) { all = all && ok; console.log((ok ? "PASS" : "FAIL") + " — " + name); }
  console.log("[genome-apply-selftest] " + (all ? "ALL PASS" : "FAILURES PRESENT"));
  return all;
}
// Deterministic proof (no spend) of the population-genetics organ + the store-prune wrapper: REPLICATION (fitter
// version runs on more agents, zero-fitness dies, best survives), RECOMBINATION (capability union, drop only mutual
// drops), and STORE-PRUNE (retire-not-delete) on an ISOLATED in-memory store (never touches a real brain).
function runPopulationSelftest() {
  const cases = [];
  const g1 = { id: "g1", generation: 2, keptTools: ["a", "b"], droppedTools: ["x", "y"] };
  const g2 = { id: "g2", generation: 3, keptTools: ["b", "c"], droppedTools: ["y", "z"] };
  const child = recombineGenomes(g1, g2);
  cases.push(["recombine keeps EITHER parent's tools (union {a,b,c})", JSON.stringify([...child.keptTools].sort()) === JSON.stringify(["a", "b", "c"])]);
  cases.push(["recombine drops only what BOTH dropped & neither kept ({y})", JSON.stringify(child.droppedTools) === JSON.stringify(["y"])]);
  cases.push(["recombine child generation = max(parents)+1", child.generation === 4]);
  const versions = [{ id: "v1", fitness: 0.2 }, { id: "v2", fitness: 0.5 }, { id: "v3", fitness: 0.8 }, { id: "vdead", fitness: 0 }];
  const alloc = allocateReplicas(versions, 10);
  cases.push(["replication assigns ALL N teams (sum=10)", [...alloc.values()].reduce((s, n) => s + n, 0) === 10]);
  cases.push(["fitter version replicates MORE (v3 ≥ v2 ≥ v1)", (alloc.get("v3") || 0) >= (alloc.get("v2") || 0) && (alloc.get("v2") || 0) >= (alloc.get("v1") || 0)]);
  cases.push(["zero-fitness version DIES OUT (vdead=0)", (alloc.get("vdead") || 0) === 0]);
  cases.push(["best always SURVIVES (v3 ≥ 1)", (alloc.get("v3") || 0) >= 1]);
  const alloc1 = allocateReplicas(versions, 1);
  cases.push(["1 team → the only slot goes to the fittest (v3)", (alloc1.get("v3") || 0) === 1 && [...alloc1.values()].reduce((s, n) => s + n, 0) === 1]);
  const picks = {};
  for (let t = 0; t < 10; t++) { const v = selectVersionForTeam(versions, t, 10); if (v) picks[v.id] = (picks[v.id] || 0) + 1; }
  cases.push(["team-selection deterministic + fitness-weighted (v3 most-run)", (picks["v3"] || 0) >= (picks["v1"] || 0) && (picks["v3"] || 0) >= 1]);
  cases.push(["empty population → no allocation", allocateReplicas([], 10).size === 0]);
  cases.push(["numTeams=0 → no allocation + no team selection", allocateReplicas(versions, 0).size === 0 && selectVersionForTeam(versions, 0, 0) === null]);
  const dupAlloc = allocateReplicas([{ id: "d", fitness: 0.5 }, { id: "d", fitness: 0.5 }, { id: "e", fitness: 0.5 }], 6);
  cases.push(["duplicate ids deduped → sum still == numTeams (6)", [...dupAlloc.values()].reduce((s, n) => s + n, 0) === 6]);
  const pop0 = [{ id: "a", fitness: 0.1 }];
  const pop1 = upsertVersion(pop0, { id: "a", fitness: 0.9 });
  const pop2 = upsertVersion(pop1, { id: "b", fitness: 0.3 });
  cases.push(["upsertVersion updates by id + appends, no input mutation", pop1[0].fitness === 0.9 && pop2.length === 2 && pop0[0].fitness === 0.1]);
  try {
    const tStore = new InMemoryForgedToolStore();
    tStore.save([{ name: "keep1", code: "1" }, { name: "keep2", code: "2" }, { name: "drop1", code: "3" }, { name: "drop2", code: "4" }]);
    const n = state.pruneDroppedTools(["drop1", "drop2"], "selftest", tStore);
    const active = tStore.load().filter((r) => !r.retired).map((r) => r.name).sort();
    const retired = tStore.load().filter((r) => r.retired).map((r) => r.name).sort();
    cases.push(["store-prune retired the 2 evolved-away tools", n === 2 && JSON.stringify(retired) === JSON.stringify(["drop1", "drop2"])]);
    cases.push(["store-prune RETIRED not deleted (kept tools active, store still 4)", JSON.stringify(active) === JSON.stringify(["keep1", "keep2"]) && tStore.load().length === 4]);
  } catch { cases.push(["store-prune isolated test ran", false]); }
  let all = true;
  for (const [name, ok] of cases) { all = all && ok; console.log((ok ? "PASS" : "FAIL") + " — " + name); }
  console.log("[population-selftest] " + (all ? "ALL PASS" : "FAILURES PRESENT"));
  return all;
}
// Live execution-grounded gate over a held-out ARC slice. mode=consolidate (champion=full vs challenger=consolidated;
// expected HOLD — pruning rarely ADDS solves) or mode=capability (champion=crippled vs challenger=full; demonstrates a
// REAL execution-grounded PROMOTE when the challenger genuinely has capability the champion lacks). Run ONLY with an
// ISOLATED OMEGA_BRAIN_DIR (the eval-children read+write the brain) — never against the live fleet brain.
async function runPromotionGateLive() {
  const N = Math.max(1, Number(process.env.OMEGA_ORG_GATE_HELDOUT || 4));
  const files = readdirSync(ARC_DIR).filter((f) => f.endsWith(".json")).slice(0, N);
  const mode = process.env.OMEGA_ORG_GATE_MODE || "consolidate";
  const cons = consolidateLibrary();
  console.log("[gate-live] mode=" + mode + " heldOut=" + files.length + " | store: " + cons.total + " active, " + cons.reused + " reused, consolidated→" + cons.kept.length + " (dropped " + cons.dropped + ")");
  if (mode === "capability") {
    const champion = cons.kept.filter((n) => !/grid|arc|shape|symmetry|object|tile|color|rectang|pattern|gravity|contour|isomorph|collide|mirror|ray|region|component/i.test(n));
    return runPromotionGate({ heldOut: files, challenger: cons.kept, championAllow: champion, label: "capability", apply: false });
  }
  return runPromotionGate({ heldOut: files, challenger: cons.kept, championAllow: null, label: "consolidate", apply: true });
}
// BEHAVIORAL proof of the canary lever against the REAL forged-tool store (no model spend): setting
// OMEGA_ORG_TOOLSET_ALLOW must restrict the live action space — search_tools (via selectRelevantTools) surfaces a
// strict subset of the allowlist, never a tool outside it. This is "a sub-society pinned to an organ git-version"
// at the mechanism level: the genome genuinely changes what capabilities the society can reach.
async function runGateAllowlistCheck() {
  const store = forgeStore.load().filter((r) => r && r.name && !r.retired);
  const q = "calculate compute parse data value number percentage ratio statistics";
  state.resetGenomeSelectionCaches("allow"); delete process.env.OMEGA_ORG_TOOLSET_ALLOW;
  const full = state.selectRelevantTools(store, q, { bench: "", limit: 100 }).map(state._toolId);
  const allowNames = full.slice(0, 3);
  process.env.OMEGA_ORG_TOOLSET_ALLOW = allowNames.join(","); state.resetGenomeSelectionCaches("allow");
  const restricted = state.selectRelevantTools(store, q, { bench: "", limit: 100 }).map(state._toolId);
  delete process.env.OMEGA_ORG_TOOLSET_ALLOW; state.resetGenomeSelectionCaches("allow");
  const allow = new Set(allowNames);
  const leak = restricted.filter((n) => !allow.has(n));
  const ok = full.length > 0 && leak.length === 0 && restricted.length <= allow.size && full.length >= restricted.length;
  console.log("[gate-allowlist] real store=" + store.length + " active | query surfaced: full=" + full.length + " → restricted-to-" + allowNames.length + "-allowlist=" + restricted.length + " | leaked-outside-allowlist=" + leak.length);
  console.log("[gate-allowlist] " + (ok ? "PASS — OMEGA_ORG_TOOLSET_ALLOW restricts the live action space (restricted ⊆ allowlist ⊆ full, no leak)" : "FAIL"));
  return ok;
}

// ── observe export (additive, fail-soft) ──
async function exportTraces(generation) {
  if (SMOKE || !traceFile || !process.env.FI_OTEL_ENDPOINT) return;
  try {
    const { FutureAgiTraceExporter } = core;
    const exporter = new FutureAgiTraceExporter({ endpoint: process.env.FI_OTEL_ENDPOINT, apiKey: process.env.FI_API_KEY, serviceName: "omega-org", serviceVersion: String(generation) });
    await exporter.export(await traceFile.list());
  } catch (e) { console.log("[omega-org] trace export failed: " + String(e && e.message).slice(0, 120)); }
}
  return { exportTraces, runBayesGateSelftest, runConsolidateWiringSelftest, runContribPruneSelftest, runCoverageWindowSelftest, runGateAllowlistCheck, runGenomeApplySelftest, runPassAtOneSelftest, runPopulationSelftest, runPromotionGateLive, runPromotionGateSelftest };
}
