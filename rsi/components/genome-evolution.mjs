// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// genome-evolution — population-genetics component for the RSI matrix (owner's evolutionary vision).
//
// PURE domain logic only (no I/O, no globals, no env) so it is reusable + unit-testable in isolation. The runner
// (omega-org.mjs) owns the I/O (load/save genome.json + genome-population.json, the forge store) and calls these.
//
//   • allocateReplicas / selectVersionForTeam — a surviving (higher-fitness) genome version REPLICATES more: more of
//     the N agents run it. Survival floor (the best always gets ≥1), death (fitness ≤0 → 0 replicas).
//   • recombineGenomes — two PROVEN genomes CROSS OVER: keep a tool if EITHER parent kept it (capability union); drop
//     only what BOTH dropped and neither kept. The child is a PROPOSAL — the gate must still pass it before adoption.
//   • upsertVersion — record/update a version (by id) in the population array (returns a new array; no mutation).
//   • pruneRecords — STORE-PRUNE: mark the evolved-away tools `retired` in a forge-record array (the store BECOMES the
//     genome). Mutates the records in place + returns the count; the runner handles backup + persistence.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/** Allocate `numTeams` agents across genome versions PROPORTIONAL to fitness. Returns Map<id, count>. */
export function allocateReplicas(versions, numTeams) {
  const alloc = new Map();
  // dedup by id (a malformed population could repeat an id; uniqueness keeps the sum==numTeams invariant exact)
  const seen = new Map();
  for (const v of versions || []) { if (v && (Number(v.fitness) || 0) > 0 && !seen.has(v.id)) seen.set(v.id, v); }
  const live = [...seen.values()];
  if (!live.length || numTeams <= 0) return alloc;
  const total = live.reduce((s, v) => s + (Number(v.fitness) || 0), 0);
  let assigned = 0;
  for (const v of live) { const share = Math.floor(numTeams * (Number(v.fitness) || 0) / total); alloc.set(v.id, share); assigned += share; }
  const byFit = [...live].sort((a, b) => (Number(b.fitness) || 0) - (Number(a.fitness) || 0));
  let rem = numTeams - assigned;
  for (let i = 0; rem > 0 && byFit.length; i = (i + 1) % byFit.length) { alloc.set(byFit[i].id, (alloc.get(byFit[i].id) || 0) + 1); rem--; }
  if (byFit.length && (alloc.get(byFit[0].id) || 0) < 1 && numTeams >= 1) alloc.set(byFit[0].id, 1);   // best survives
  return alloc;
}

/** Which version THIS team runs, deterministically by teamId, per the replication allocation. */
export function selectVersionForTeam(versions, teamId, numTeams) {
  if (!(numTeams > 0)) return null;   // 0 (or negative) teams → nothing runs
  const alloc = allocateReplicas(versions, numTeams);
  if (!alloc.size) return null;
  const slots = [];
  for (const [id, n] of alloc) for (let i = 0; i < n; i++) slots.push(id);
  if (!slots.length) return null;
  const id = slots[((teamId % slots.length) + slots.length) % slots.length];
  return (versions || []).find((v) => v && v.id === id) || null;
}

/**
 * STAGED PROPAGATION — the owner's "active on a subset of population → proven by execution → propagate"
 * (and "the best version keep on growing"). Each agent-branch gets a PROBE floor (always active on a small
 * subset, so a new genome is never starved to 0 before it can prove out), then PROVEN winners grow their
 * share of the surplus slots proportional to their Wilson LOWER bound of the executed win-rate. Sample-aware
 * by construction: a noisy early win can't seize the population (the lower bound is low at small n and RISES
 * with evidence — the propagation is gradual, the "entropy not rules" ramp the owner asked for). Until anyone
 * crosses the evidence bar, the surplus spreads round-robin (keep exploring the subset). Pure: no I/O.
 *
 *   agents: [{ agentId, successes, trials }]   successes/trials = EXECUTED wins / EXECUTED attempts (oracle-free verifier)
 *   totalSlots: integer team pool to distribute across the population
 *   opts: { probeQuota=1, z=1.96, minTrials=4 }
 * → Map<agentId, quota> with sum === clamp(totalSlots) (exact, via largest-remainder).
 */
export function stagePopulationQuota(agents, totalSlots, opts = {}) {
  const quota = new Map();
  const list = (agents || []).filter((a) => a && a.agentId != null);
  const N = Math.max(0, Math.floor(Number(totalSlots) || 0));
  for (const a of list) quota.set(a.agentId, 0);
  if (!list.length || N <= 0) return quota;
  const probe = Math.max(0, Math.floor(Number(opts.probeQuota ?? 1)));
  const z = Number(opts.z ?? 1.96);
  const minTrials = Math.max(1, Math.floor(Number(opts.minTrials ?? 4)));
  // 1) PROBE floor for every alive agent (the subset), never exceeding the pool.
  let used = 0;
  for (const a of list) { const p = Math.min(probe, Math.max(0, N - used)); quota.set(a.agentId, p); used += p; }
  let surplus = N - used;
  if (surplus <= 0) return quota;
  // 2) "proven strength" = Wilson lower bound of the executed win-rate, only once past the evidence bar.
  const strength = new Map();
  let totalStrength = 0;
  for (const a of list) {
    const s = Math.max(0, Math.floor(Number(a.successes) || 0));
    const n = Math.max(0, Math.floor(Number(a.trials) || 0));
    const lo = n >= minTrials ? wilsonInterval(s, n, z).lo : 0;   // unproven → no claim on the surplus
    strength.set(a.agentId, lo);
    totalStrength += lo;
  }
  // 3a) nobody proven yet → widen the subset evenly (still exploring), deterministic round-robin.
  if (totalStrength <= 0) {
    const ids = list.map((a) => a.agentId);
    for (let i = 0; surplus > 0; i = (i + 1) % ids.length) { quota.set(ids[i], (quota.get(ids[i]) || 0) + 1); surplus--; }
    return quota;
  }
  // 3b) allocate the surplus proportional to proven strength (largest-remainder for an exact sum).
  const want = list.map((a) => { const raw = surplus * (strength.get(a.agentId) || 0) / totalStrength; return { id: a.agentId, base: Math.floor(raw), frac: raw - Math.floor(raw) }; });
  let assigned = 0;
  for (const w of want) { quota.set(w.id, (quota.get(w.id) || 0) + w.base); assigned += w.base; }
  let rem = surplus - assigned;
  for (const w of [...want].sort((a, b) => b.frac - a.frac)) { if (rem <= 0) break; quota.set(w.id, (quota.get(w.id) || 0) + 1); rem--; }
  return quota;
}

/** Crossover of two PROVEN genomes. keptTools = union; droppedTools = dropped by BOTH and kept by neither. */
export function recombineGenomes(a, b) {
  const keptA = new Set((a && a.keptTools) || []), keptB = new Set((b && b.keptTools) || []);
  const kept = [...new Set([...keptA, ...keptB])];
  const dropA = new Set((a && a.droppedTools) || []), dropB = new Set((b && b.droppedTools) || []);
  const dropped = [...new Set([...dropA, ...dropB])].filter((n) => dropA.has(n) && dropB.has(n) && !keptA.has(n) && !keptB.has(n));
  return {
    id: "recomb-" + ((a && a.generation) || 0) + "x" + ((b && b.generation) || 0),
    generation: Math.max((a && a.generation) || 0, (b && b.generation) || 0) + 1,
    keptTools: kept,
    droppedTools: dropped,
    recombinedFrom: [(a && a.id) || null, (b && b.id) || null],
    fitness: 0,
  };
}

/** Record/update a version (by id) in the population. Returns a NEW array (no mutation of the input). */
export function upsertVersion(population, v) {
  const pop = Array.isArray(population) ? [...population] : [];
  const i = pop.findIndex((x) => x && x.id === v.id);
  if (i >= 0) pop[i] = { ...pop[i], ...v }; else pop.push(v);
  return pop;
}

/** STORE-PRUNE (pure): mark records whose name is in `droppedNames` as retired. Mutates `records`, returns the count. */
export function pruneRecords(records, droppedNames, reason, nowISO) {
  const deny = new Set((droppedNames || []).filter(Boolean));
  if (!deny.size || !Array.isArray(records)) return 0;
  const now = nowISO || new Date(0).toISOString();
  let n = 0;
  for (const r of records) {
    if (r && r.name && deny.has(r.name) && !r.retired) {
      r.retired = true; r.retiredAt = now; r.retiredReason = "genome-prune:" + String(reason || "").slice(0, 60); n++;
    }
  }
  return n;
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// D1 — CONTRIBUTION-BASED PRUNE (the apoptotic prune signal; replaces reuse-COUNT)
//
// Research grounding (01 pop-gen + 03 biology + 02 entropy):
//   • Price equation: a trait spreads iff Cov(fitness, trait) > 0 — the SIGN of that covariance is the keep/drop law.
//   • Germinal-center / clonal selection: a B-cell clone whose affinity is BELOW the population average APOPTOSES; only
//     above-average-affinity clones are positively selected. Synaptic pruning (Huttenlocher; C1q/C3 tagging) culls the
//     least-ACTIVE-against-reality synapses — never against a self-set quota.
//   • So reuse-COUNT (was: `callsOf(name) > 0`) is a Goodhart proxy: a PASSENGER tool that merely rides along on another
//     member's winning candidate, or a POISON tool, can be reused often yet never CAUSE a win. The honest signal is
//     CONTRIBUTION = the tool's causally-attributed win-rate vs the library BASE rate.
//
// Data honesty: the runner persists per-tool successes/failures, credited ONLY when the tool's name appears in the
// WINNING code (verifyNode P0 causal attribution). Those are the sufficient statistics for the SIGN of
// Cov(task_success, tool_invoked); the exact covariance MAGNITUDE would need a per-task tool×outcome incidence log the
// runner does NOT keep today. The SIGN is all a keep/drop decision needs — and the apoptosis/keep boundary below uses
// only the sign (win-rate vs base rate), sample-gated by a Wilson interval so we never prune on noise.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/** Wilson score interval for a binomial proportion (sample-aware: the interval is wide at small n, narrow at large n).
 *  z≈1.96 → ~95%. n≤0 → the uninformative [0,1] (caller treats as "no evidence"). Pure, deterministic. */
export function wilsonInterval(successes, n, z = 1.96) {
  const s = Math.max(0, Number(successes) || 0), N = Math.max(0, Number(n) || 0);
  if (N <= 0) return { lo: 0, hi: 1, pHat: 0 };
  const p = Math.min(1, s / N), z2 = z * z, denom = 1 + z2 / N;
  const center = (p + z2 / (2 * N)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * N)) / N)) / denom;
  return { lo: Math.max(0, center - half), hi: Math.min(1, center + half), pHat: p };
}

/** Pooled causally-attributed win-association rate over the live library = the base rate a tool must BEAT to be kept.
 *  (Price-equation population mean fitness.) Denominator 0 → 0 (no evidence anywhere → everyone defers to reuse). */
export function libraryBaseRate(records) {
  let s = 0, n = 0;
  for (const r of records || []) {
    if (!r || r.retired) continue;
    const su = Number(r.successes) || 0, fa = Number(r.failures) || 0;
    s += su; n += su + fa;
  }
  return n > 0 ? s / n : 0;
}

/** Contribution verdict for ONE tool vs the base rate. drop = upper bound below base (APOPTOSIS: demonstrably a
 *  below-average contributor WITH enough evidence — the prune power reuse-count lacks); keep = lower bound above base
 *  (proven positive contributor); else ambiguous/low-data → the caller falls back to the existing reuse signal so a
 *  newborn tool is never killed for lack of data. Pure. */
export function toolContribution(record, baseRate, opts = {}) {
  const z = Number(opts.z) || 1.96;
  const nMin = Number.isFinite(opts.nMin) ? opts.nMin : 4;
  const su = Number(record && record.successes) || 0, fa = Number(record && record.failures) || 0;
  const n = su + fa;
  const { lo, hi, pHat } = wilsonInterval(su, n, z);
  if (n < nMin) return { n, pHat, lo, hi, keep: false, drop: false, ambiguous: true };   // too little evidence → defer
  if (hi < baseRate) return { n, pHat, lo, hi, keep: false, drop: true, ambiguous: false };  // apoptosis
  if (lo > baseRate) return { n, pHat, lo, hi, keep: true, drop: false, ambiguous: false };   // proven contributor
  return { n, pHat, lo, hi, keep: false, drop: false, ambiguous: true };                       // within noise → defer
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// D2 — OCCAM-PENALIZED BAYES-FACTOR GATE + DRIFT-BARRIER (a stricter evidence bar AND-ed onto McNemar)
//
// Research grounding (02 entropy/info-thermo + 01 pop-gen drift-barrier; ../00-SYNTHESIS): a p-value answers only "could
// chance alone produce ≥ this edge?" — it does NOT penalize model complexity, so a McNemar squeak-through at p≤α can
// promote a genome whose TRUE edge is below the drift floor → ratchet/drift load (cf. the 2137-forged/281-reused bloat).
// The Bayesian Occam razor is automatic: spreading prior mass over the challenger-better region θ∈(0.5,1] self-penalizes
// weak evidence, so BF10 only clears a "strong" bar (Jeffreys K=10) when the discordant edge is genuinely RESOLVABLE
// (~7 clean wins). That is a drift barrier in evidence space (resolvable edge δ ~ 1/√N ⇒ N ≳ (z/δ)²).
//
// SAFETY INVARIANT (advisor guardrail / "never weaken the oracle"): this is AND-ed with the existing McNemar decision,
// so it can ONLY ever turn a PROMOTE into a HOLD — never a HOLD into a PROMOTE. Proven by --bayes-gate-selftest across
// every existing gate case (ON.promote ⊆ OFF.promote). Even K=0 just reduces it to plain McNemar; there is no setting
// that makes the gate MORE permissive than McNemar.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/** One-sided Bayes factor BF10 for "challenger better" (θ>0.5) vs the point null "no difference" (θ=0.5), over `s`
 *  challenger-favored and `f` champion-favored discordant pairs. Prior θ~Uniform(0.5,1] (density 2). Computed by
 *  deterministic Simpson integration of ∫_{0.5}^1 θ^s (1-θ)^f dθ. Fail-closed: any non-finite → BF10=0 (⇒ HOLD). Pure. */
export function betaBinomialOneSidedBF(s, f, opts = {}) {
  const a = Math.max(0, Math.round(Number(s) || 0)), b = Math.max(0, Math.round(Number(f) || 0));
  const nd = a + b;
  if (nd <= 0) return { bf10: 0, logBf10: -Infinity, nd };
  let M = Math.max(200, Math.min(100000, Math.floor(Number(opts.grid) || 4000))); if (M % 2) M++;   // even, bounded [200,1e5]
  // ↑ arithmetic (not `& ~1` which truncates to int32 and can go NEGATIVE) + a hard cap so no grid value can make M
  //   negative (wrong sign) OR huge (multi-billion-iteration hang). M=4000 is already accurate to ~1e-12; 1e5 is ample.
  const lo = 0.5, hi = 1, h = (hi - lo) / M;
  const g = (t) => Math.pow(t, a) * Math.pow(1 - t, b);
  let acc = g(lo) + g(hi);
  for (let i = 1; i < M; i++) acc += (i % 2 ? 4 : 2) * g(lo + i * h);
  const integral = (h / 3) * acc;                            // ∫_{0.5}^1 θ^s (1-θ)^f dθ
  const pH1 = 2 * integral;                                  // ×2 = Uniform(0.5,1] prior density
  const pH0 = Math.pow(0.5, nd);                             // θ=0.5
  if (!(pH0 > 0) || !Number.isFinite(pH1) || !Number.isFinite(pH0)) return { bf10: 0, logBf10: -Infinity, nd };
  const bf10 = pH1 / pH0;
  if (!Number.isFinite(bf10) || bf10 < 0) return { bf10: 0, logBf10: -Infinity, nd };   // a BF is never negative — fail-closed
  return { bf10, logBf10: Math.log10(Math.max(bf10, Number.MIN_VALUE)), nd };
}

function assertGenomeSelftest(name, condition, detail = "") {
  if (!condition) throw new Error(name + (detail ? ": " + detail : ""));
  console.log("[genome-evolution-selftest] ok " + name);
}

export function runGenomeEvolutionSelftest() {
  const alloc = allocateReplicas([
    { id: "weak", fitness: 1 },
    { id: "strong", fitness: 9 },
    { id: "dead", fitness: 0 },
  ], 10);
  assertGenomeSelftest("fitness allocation keeps exact population size", [...alloc.values()].reduce((a, b) => a + b, 0) === 10);
  assertGenomeSelftest("dead genomes receive no replicas", !alloc.has("dead"));
  assertGenomeSelftest("stronger genome receives more replicas", (alloc.get("strong") || 0) > (alloc.get("weak") || 0));

  const selected = selectVersionForTeam([{ id: "a", fitness: 1 }, { id: "b", fitness: 1 }], -1, 2);
  assertGenomeSelftest("team selection wraps negative ids", selected && (selected.id === "a" || selected.id === "b"));

  const staged = stagePopulationQuota([
    { agentId: "newborn", successes: 0, trials: 0 },
    { agentId: "winner", successes: 18, trials: 20 },
    { agentId: "loser", successes: 1, trials: 20 },
  ], 12, { probeQuota: 1, minTrials: 4 });
  assertGenomeSelftest("staged quota preserves exact slot budget", [...staged.values()].reduce((a, b) => a + b, 0) === 12);
  assertGenomeSelftest("probe floor keeps newborn lineages alive", (staged.get("newborn") || 0) >= 1);
  assertGenomeSelftest("proven winner propagates beyond weak lineage", (staged.get("winner") || 0) > (staged.get("loser") || 0));

  const child = recombineGenomes(
    { id: "p1", generation: 2, keptTools: ["read", "run"], droppedTools: ["slow", "bad"] },
    { id: "p2", generation: 4, keptTools: ["run", "verify"], droppedTools: ["slow"] },
  );
  assertGenomeSelftest("recombination unions kept tools", child.keptTools.includes("read") && child.keptTools.includes("run") && child.keptTools.includes("verify"));
  assertGenomeSelftest("recombination drops only jointly rejected tools", child.droppedTools.length === 1 && child.droppedTools[0] === "slow");

  const population = [{ id: "base", fitness: 1 }];
  const updated = upsertVersion(population, { id: "base", fitness: 2 });
  assertGenomeSelftest("upsert is immutable", population[0].fitness === 1 && updated[0].fitness === 2);

  const records = [{ name: "slow" }, { name: "kept" }];
  const pruned = pruneRecords(records, ["slow"], "selftest", "2026-01-01T00:00:00.000Z");
  assertGenomeSelftest("prune marks only named records", pruned === 1 && records[0].retired && !records[1].retired);

  const base = libraryBaseRate([
    { name: "winner", successes: 18, failures: 2 },
    { name: "loser", successes: 1, failures: 19 },
  ]);
  const keep = toolContribution({ name: "great", successes: 45, failures: 5 }, base, { nMin: 4 });
  const drop = toolContribution({ name: "bad", successes: 1, failures: 49 }, base, { nMin: 4 });
  const newTool = toolContribution({ name: "new", successes: 1, failures: 0 }, base, { nMin: 4 });
  assertGenomeSelftest("contribution gate keeps proven above-base tools", keep.keep && !keep.drop);
  assertGenomeSelftest("contribution gate drops proven below-base tools", drop.drop && !drop.keep);
  assertGenomeSelftest("contribution gate protects low-data tools", newTool.ambiguous && !newTool.drop);

  const weakBf = betaBinomialOneSidedBF(1, 0, { grid: 200 });
  const strongBf = betaBinomialOneSidedBF(9, 0, { grid: 200 });
  assertGenomeSelftest("bayes gate strengthens with discordant evidence", strongBf.bf10 > weakBf.bf10 && weakBf.bf10 >= 0);
  console.log("[genome-evolution-selftest] 14 pass / 0 fail");
}

if (process.argv.includes("--selftest") && /genome-evolution\.mjs$/.test(process.argv[1] || "")) {
  try {
    runGenomeEvolutionSelftest();
  } catch (e) {
    console.error("[genome-evolution-selftest] FAIL " + String((e && e.message) || e));
    process.exitCode = 1;
  }
}
