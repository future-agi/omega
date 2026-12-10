// ============================================================================
// @omega/organs · triangulate.mjs · GROUNDED ORGAN #5 — triangulation-consensus
// ============================================================================
//
// PRINCIPLE:
//   3.11 "parasparam bhavayantah shreyah param avapsyatha" — by sustaining ONE
//   ANOTHER you attain the supreme good. Each role offers its DISTINCT output
//   (reproduction, refutation-attempt, verification) into a common fire; the
//   trusted answer that emerges belongs to the whole society and exceeds what
//   any single member could vouch for alone. 3.16 condemns the free-rider who
//   consumes the consensus without performing its orthogonal check.
//
// GROUNDING (iterative refinement + three-role cycle):
//   Devas & asuras pull OPPOSITE ends of Vasuki — distinct, even adversarial
//   roles, BOTH required to churn; Kurma (the tortoise) is the immovable
//   deterministic PIVOT (this gate code is the Kurma/Mandara pivot — FIXED, not
//   prompted). The poison (a regression) POISON surfaces BEFORE the improvement: the red-teamer's
//   refutation must arise and be SURVIVED before the truth is accepted.
//   three-role cycle: synthesizer(create)↔re-perform, preserver(preserve)↔review,
//   pruner(destroy)↔red-team — the cosmos holds only with all three.
//
// THE LAW (shared foundation): no organ may sit downstream of its own belief.
//   The verdict here is a FUNCTION of decorrelated reality channels, and no role
//   may author the success criterion it is checked against (niche-construction
//   firewall). The red-teamer carries INVERTED fitness.
//
// FORMAL THEOREM (independent CONJUNCTIVE corroboration, NOT majority voting):
//   Let role i have miss-rate e_i = P(role i passes a WRONG answer). If role
//   misses are conditionally independent given the answer being wrong, then
//        P(accept | wrong) = ∏_i e_i
//   false-acceptance shrinks GEOMETRICALLY in the number of orthogonal roles.
//   If roles are correlated (ρ→1, same model/method/evidence), the bound
//   degenerates to max_i e_i — NO improvement. Independence IS the theorem.
//   The geometric bound is valid ONLY under conditional independence, so this
//   module ENFORCES its own precondition (the independence guard) rather than
//   assuming it — that enforcement is what turns a thin prompt into soundness.
//
// KEY PAPERS:
//   • Bovens & Hartmann (2003), Bayesian Epistemology, Oxford UP — independent
//     witnesses: posterior_odds = prior_odds × ∏_i LR_i (WHY the posterior rises).
//   • Dempster (1967) / Shafer (1976), A Mathematical Theory of Evidence —
//     conjunctive combination of INDEPENDENT belief masses; conflict mass K.
//   • Pease–Shostak–Lamport (1980) / Lamport–Shostak–Pease (1982), Byzantine
//     Generals — tolerate f arbitrary faults iff n ≥ 3f+1; strict-AND is f=0.
//   • Knight & Leveson (1986), N-version programming — independence was
//     EMPIRICALLY FALSE; the load-bearing guardrail forcing the independence guard.
//   • Krogh–Vedelsby (1995) / Page (2007) — the gain is exactly the diversity
//     term; it vanishes without orthogonality. (Condorcet 1785 cited only for its
//     conditional-independence premise — its naive form is the failure mode.)
//
// DETERMINISTIC CORE (soundness lives here — NO model tokens):
//   gate (n−f passes ∧ zero refuted; Byzantine 3f+1) · posterior (∏ LR) ·
//   geometric false-accept bound (∏ e_i) · Dempster conflict mass K ·
//   independence guard (collapse correlated roles, fail-closed below minIndep).
//
// ACTUATION (the ONLY non-deterministic part): each role's `run(candidate,ctx)`
//   is INJECTED by the caller — it makes at most one LLM call to perform that
//   role's role (re-perform / red-team / review) and returns a structured
//   verdict. This module NEVER prompts a model itself and NEVER lets a model
//   decide the verdict; it only fuses structured role outputs deterministically.
//
// EXTRACTED FROM (proven implementations):
//   • examples/omega-tb-bridge.mjs ~1819 — re_performer→red_teamer→reviewer all
//     must PASS, short-circuit on first FAIL (fail-closed consensus).
//   • runs/omega-org.mjs ~435 runTriangulation — distinct INPUT-INDEPENDENT
//     passes; each role authors its OWN checks, never trusting the producer.
// ============================================================================

/** @typedef {'pass'|'fail'|'refuted'} Verdict */
/**
 * @typedef {Object} Role
 * @property {string} id
 * @property {'re-perform'|'red-team'|'review'} [kind]
 * @property {string} [family]   model family (independence axis)
 * @property {string} [method]   evidence/approach tag (independence axis)
 * @property {string} [source]   evidence-source tag (independence axis)
 * @property {number} [e]        calibrated miss-rate P(pass|wrong) ∈ (0,1); from the ledger, NOT a prompt
 * @property {(candidate:any, context:any) => Promise<RoleResult>|RoleResult} run  ACTUATION (the only model call)
 */
/**
 * @typedef {Object} RoleResult
 * @property {Verdict} verdict
 * @property {any} [evidence]
 * @property {number} [e]    per-call miss-rate override
 * @property {number} [llr]  self-reported log-likelihood-ratio (advisory only; clamped)
 */

// ── Defaults (deterministic constants — the fixed Kurma pivot) ──────────────
export const OMEGA_TRIANGULATE_PROTOCOL = "omega-triangulate/v1";
const DEFAULT_E = 0.25;          // conservative miss-rate when the ledger is silent
const DEFAULT_MIN_INDEP = 0.5;   // below this, fail-closed and demand an orthogonal role
const MAX_LLR = 6;               // clamp self-reported LLRs (a role cannot vouch unboundedly)

const isVerdict = (v) => v === 'pass' || v === 'fail' || v === 'refuted';
const clamp01 = (x) => (x <= 0 ? Number.EPSILON : x >= 1 ? 1 - Number.EPSILON : x);
const calibE = (r, role) => {
  const e = typeof r.e === 'number' ? r.e : typeof role.e === 'number' ? role.e : DEFAULT_E;
  return clamp01(e);
};

// ── INDEPENDENCE GUARD (Knight–Leveson, operational) ─────────────────────────
// Pairwise distinctness over (family, method, source). Roles sharing ALL three
// declared axes are one evidential source; their LRs must NOT be multiplied
// twice. Returns a score in [0,1] (1 = fully orthogonal) and the dedup groups.
function assessIndependence(roles) {
  const n = roles.length;
  if (n <= 1) return { score: n === 1 ? 1 : 0, groups: roles.map((r, i) => [i]), pairwise: [] };
  const axes = roles.map((r) => ({
    family: r.family ?? `__id:${r.id}`, // unknown family ⇒ treat as its own (conservative: distinct)
    method: r.method ?? `__id:${r.id}`,
    source: r.source ?? `__id:${r.id}`,
  }));
  // Pairwise distinctness = fraction of the 3 axes that differ.
  let sum = 0, pairs = 0;
  const pairwise = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = axes[i], b = axes[j];
      const diff = (a.family !== b.family ? 1 : 0) + (a.method !== b.method ? 1 : 0) + (a.source !== b.source ? 1 : 0);
      const d = diff / 3;
      pairwise.push({ i, j, distinctness: d });
      sum += d; pairs += 1;
    }
  }
  const score = pairs ? sum / pairs : 0;
  // Collapse groups: union-find over pairs that are IDENTICAL on all 3 axes (distinctness 0).
  const parent = roles.map((_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const p of pairwise) if (p.distinctness === 0) parent[find(p.i)] = find(p.j);
  const groupOf = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!groupOf.has(root)) groupOf.set(root, []);
    groupOf.get(root).push(i);
  }
  return { score, groups: [...groupOf.values()], pairwise };
}

// ── DEMPSTER CONFLICT MASS K (Shafer 1976) ──────────────────────────────────
// Two-hypothesis frame {correct, wrong}. A passing role gives belief mass to
// `correct`, a failing/refuting role to `wrong`; the residual is uncommitted.
// K = total mass assigned to the empty set under the orthogonal sum = the mass
// of CONFLICTING pairs (one says correct, one says wrong). High K ⇒ disagreement
// ⇒ do NOT accept even if the count passes.
function conflictMass(results) {
  // per-role mass toward {correct} (pass) or {wrong} (fail/refuted), reliability = 1 - e.
  const masses = results.map((r) => {
    const rel = 1 - r.e; // calibrated reliability
    if (r.verdict === 'pass') return { c: rel, w: 0, u: 1 - rel };
    return { c: 0, w: rel, u: 1 - rel }; // fail or refuted ⇒ mass toward wrong
  });
  if (masses.length === 0) return 0;
  // Sequential Dempster combination; accumulate conflict.
  let m = masses[0];
  let totalK = 0;
  for (let k = 1; k < masses.length; k++) {
    const b = masses[k];
    const K = m.c * b.w + m.w * b.c; // contradictory cross-terms
    const denom = 1 - K;
    if (denom <= Number.EPSILON) { totalK = 1; break; }
    const c = (m.c * b.c + m.c * b.u + m.u * b.c) / denom;
    const w = (m.w * b.w + m.w * b.u + m.u * b.w) / denom;
    const u = (m.u * b.u) / denom;
    m = { c, w, u };
    totalK = 1 - (1 - totalK) * (1 - K);
  }
  return Math.min(1, Math.max(0, totalK));
}

/**
 * triangulate — independent conjunctive corroboration of distinct roles.
 *
 * Accept iff: (gate) ≥ (n − f) roles PASS AND zero `refuted` (refutation is a
 * hard veto — the poison (a regression) must be survived); under f>0 require Byzantine
 * quorum n ≥ 3f+1 else fail-closed; AND (independence) independenceScore ≥
 * minIndependence; AND (coherence) conflict mass K < maxConflict.
 *
 * @param {{roles: Role[], opts?: {f?:number, minIndependence?:number, priorOdds?:number, maxConflict?:number, candidate?:any, context?:any, runAllRoles?:boolean}}} arg
 * @returns {Promise<{accepted:boolean, posterior:number, posteriorOdds:number, falseAcceptBound:number, conflict:number, independenceScore:number, quorum:{n:number,f:number,need:number,passCount:number,refuted:boolean,satisfied:boolean}, reason:string, transcript:Array}>}
 */
export async function triangulate({ roles, opts = {} } = {}) {
  if (!Array.isArray(roles) || roles.length === 0) throw new TypeError('triangulate: roles[] required');
  const f = Number.isInteger(opts.f) && opts.f >= 0 ? opts.f : 0;
  const minIndependence = typeof opts.minIndependence === 'number' ? opts.minIndependence : DEFAULT_MIN_INDEP;
  const priorOdds = typeof opts.priorOdds === 'number' && opts.priorOdds > 0 ? opts.priorOdds : 1;
  const maxConflict = typeof opts.maxConflict === 'number' ? opts.maxConflict : 0.5;
  const candidate = opts.candidate;
  const context = opts.context;
  const runAllRoles = opts.runAllRoles === true;
  const n = roles.length;

  // ── ACTUATION: run each role's injected role. Short-circuit on the FIRST
  //    fail/refute (fail-closed consensus, exactly the bridge's `if (!r.pass) break`).
  //    Runtime probes may opt into runAllRoles to collect red-team/reviewer evidence
  //    even after an early dissent; the deterministic acceptance gate below is unchanged.
  const transcript = [];
  let refuted = false;
  for (const role of roles) {
    if (typeof role.run !== 'function') throw new TypeError(`triangulate: role ${role.id} missing run()`);
    let out;
    try {
      out = await role.run(candidate, context);
    } catch (err) {
      out = { verdict: 'fail', evidence: `run-error: ${err && err.message ? err.message : String(err)}` };
    }
    const verdict = isVerdict(out && out.verdict) ? out.verdict : 'fail';
    const e = calibE(out || {}, role);
    transcript.push({
      id: role.id, kind: role.kind, verdict, e,
      family: role.family, method: role.method, source: role.source,
      llr: typeof out?.llr === 'number' ? Math.max(-MAX_LLR, Math.min(MAX_LLR, out.llr)) : undefined,
      evidence: out?.evidence,
    });
    if (verdict === 'refuted') {
      refuted = true;
      if (!runAllRoles) break;                                  // hard veto — poison survives, elixir withheld
    }
    if (verdict === 'fail' && !runAllRoles) break;               // fail-closed: one disagreement is enough
  }

  // ── DETERMINISTIC GATE ──────────────────────────────────────────────────
  const passCount = transcript.filter((t) => t.verdict === 'pass').length;
  const need = n - f;
  const byzantineOk = f === 0 ? true : n >= 3 * f + 1;
  const quorumSatisfied = byzantineOk && passCount >= need && !refuted;

  // ── INDEPENDENCE GUARD (earns the right to multiply) ─────────────────────
  const indep = assessIndependence(roles);
  const independenceScore = indep.score;

  // ── POSTERIOR + GEOMETRIC FALSE-ACCEPT BOUND ─────────────────────────────
  // Per dedup group, use ONLY the strongest passing role (do NOT multiply
  // correlated LRs) — Knight–Leveson: correlated sources count once.
  const passing = transcript.map((t, i) => ({ ...t, idx: i })).filter((t) => t.verdict === 'pass');
  const idxToGroup = new Map();
  indep.groups.forEach((g, gi) => g.forEach((i) => idxToGroup.set(i, gi)));
  const bestPerGroup = new Map(); // group -> {e, llr}
  for (const p of passing) {
    const g = idxToGroup.get(p.idx);
    const llr = typeof p.llr === 'number' ? p.llr : Math.log((1 - p.e) / p.e); // LR from calibrated miss-rate
    const prev = bestPerGroup.get(g);
    if (!prev || p.e < prev.e) bestPerGroup.set(g, { e: p.e, llr });
  }
  let posteriorOdds = priorOdds;
  let falseAcceptBound = 1;
  for (const { e, llr } of bestPerGroup.values()) {
    posteriorOdds *= Math.exp(llr);
    falseAcceptBound *= e;                    // ∏ e_i over INDEPENDENT groups (the theorem)
  }
  if (bestPerGroup.size === 0) falseAcceptBound = 1; // nothing passed ⇒ no corroboration
  const posterior = posteriorOdds / (1 + posteriorOdds);

  // ── COHERENCE (Dempster conflict) ────────────────────────────────────────
  const conflict = conflictMass(transcript);

  // ── FINAL VERDICT (deterministic AND of all preconditions) ───────────────
  let reason = '';
  if (refuted) reason = 'refuted: red-team found a counterexample (hard veto)';
  else if (!byzantineOk) reason = `byzantine: n=${n} < 3f+1=${3 * f + 1} (fail-closed)`;
  else if (passCount < need) reason = `quorum: ${passCount}/${need} roles passed`;
  else if (independenceScore < minIndependence) reason = `independence: ${independenceScore.toFixed(3)} < ${minIndependence} — demand an orthogonal role`;
  else if (conflict >= maxConflict) reason = `conflict: K=${conflict.toFixed(3)} ≥ ${maxConflict} — sources disagree`;

  const accepted = quorumSatisfied && independenceScore >= minIndependence && conflict < maxConflict;

  return {
    accepted,
    posterior,
    posteriorOdds,
    falseAcceptBound,
    conflict,
    independenceScore,
    quorum: { n, f, need, passCount, refuted, satisfied: quorumSatisfied },
    reason: accepted ? '' : reason,
    transcript,
  };
}

// Convenience: the canonical 3-role triad (re-perform ∧ ¬refute ∧ review), each
// role's run injected by the caller. Distinct families/methods make them orthogonal.
export function triad({ rePerform, redTeam, review }) {
  return [
    { id: 're_performer', kind: 're-perform', ...rePerform },
    { id: 'red_teamer', kind: 'red-team', ...redTeam },
    { id: 'reviewer', kind: 'review', ...review },
  ];
}

export const __internals = { assessIndependence, conflictMass, DEFAULT_E, DEFAULT_MIN_INDEP };

// ============================================================================
// SELF-TEST — proves the principle. Run: node triangulate.mjs
// ============================================================================
async function _selfTest() {
  const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exitCode = 1; throw new Error(msg); } else console.log('ok -', msg); };
  const pass = (e = 0.1) => () => ({ verdict: 'pass', e });
  const fail = () => ({ verdict: 'fail', e: 0.1, evidence: 'mismatch' });
  const refute = () => ({ verdict: 'refuted', e: 0.05, evidence: 'counterexample' });
  // Orthogonal axes so the independence guard passes by default.
  const F = (i) => ({ family: `fam${i}`, method: `meth${i}`, source: `src${i}` });

  // 1. All three distinct roles PASS ⇒ accepted, and false-accept bound is the PRODUCT (geometric).
  {
    const roles = [
      { id: 'reperf', ...F(1), run: pass(0.2) },
      { id: 'redteam', ...F(2), run: pass(0.2) },
      { id: 'review', ...F(3), run: pass(0.2) },
    ];
    const r = await triangulate({ roles });
    assert(r.accepted === true, 'three independent PASS ⇒ accepted');
    assert(Math.abs(r.falseAcceptBound - 0.2 * 0.2 * 0.2) < 1e-9, `falseAcceptBound = ∏ e_i = 0.008 (got ${r.falseAcceptBound})`);
    assert(r.falseAcceptBound < 0.2, 'geometric shrink: ∏ e_i < max e_i');
  }

  // 2. THE PRINCIPLE: one dissenting role ⇒ NOT accepted (conjunctive, fail-closed).
  {
    const roles = [
      { id: 'reperf', ...F(1), run: pass(0.1) },
      { id: 'redteam', ...F(2), run: fail },      // dissent
      { id: 'review', ...F(3), run: pass(0.1) },
    ];
    const r = await triangulate({ roles });
    assert(r.accepted === false, 'one dissenting role ⇒ NOT accepted');
    assert(/quorum|conflict/.test(r.reason), `reason cites quorum/conflict (got "${r.reason}")`);
  }

  // 3. Red-team REFUTATION is a hard veto even with everything else passing, and short-circuits.
  {
    let reviewerRan = false;
    const roles = [
      { id: 'reperf', ...F(1), run: pass(0.1) },
      { id: 'redteam', ...F(2), run: refute },
      { id: 'review', ...F(3), run: () => { reviewerRan = true; return { verdict: 'pass', e: 0.1 }; } },
    ];
    const r = await triangulate({ roles });
    assert(r.accepted === false && r.quorum.refuted === true, 'refutation ⇒ hard veto');
    assert(reviewerRan === false, 'short-circuit: reviewer never ran after refutation (poison-before-elixir)');
  }

  // 3b. Runtime evidence mode may collect all role outputs while preserving the hard veto.
  {
    let reviewerRan = false;
    const roles = [
      { id: 'reperf', ...F(1), run: fail },
      { id: 'redteam', ...F(2), run: refute },
      { id: 'review', ...F(3), run: () => { reviewerRan = true; return { verdict: 'pass', e: 0.1 }; } },
    ];
    const r = await triangulate({ roles, opts: { runAllRoles: true } });
    assert(reviewerRan === true, 'runAllRoles: reviewer still runs after early dissent');
    assert(r.transcript.length === 3, 'runAllRoles: transcript contains all three roles');
    assert(r.accepted === false && r.quorum.refuted === true, 'runAllRoles: refutation remains a hard veto');
  }

  // 4. INDEPENDENCE GUARD: three roles sharing family/method/source collapse ⇒ fail-closed.
  {
    const same = { family: 'gemini', method: 'reread', source: 'same-trace' };
    const roles = [
      { id: 'a', ...same, run: pass(0.2) },
      { id: 'b', ...same, run: pass(0.2) },
      { id: 'c', ...same, run: pass(0.2) },
    ];
    const r = await triangulate({ roles });
    assert(r.independenceScore === 0, 'identical roles ⇒ independenceScore 0');
    assert(r.accepted === false && /independence/.test(r.reason), 'correlated roles ⇒ fail-closed (Knight–Leveson)');
    // And the bound did NOT multiply correlated LRs: one group ⇒ bound == single e.
    assert(Math.abs(r.falseAcceptBound - 0.2) < 1e-9, `correlated LRs collapsed: bound = 0.2 not 0.008 (got ${r.falseAcceptBound})`);
  }

  // 5. Byzantine quorum: f=1 needs n≥3f+1=4; with n=3 it fails closed.
  {
    const roles = [0, 1, 2].map((i) => ({ id: `r${i}`, ...F(i), run: pass(0.1) }));
    const r = await triangulate({ roles, opts: { f: 1 } });
    assert(r.accepted === false && /byzantine/.test(r.reason), 'f=1 with n=3 ⇒ fail-closed (n < 3f+1)');
    const roles4 = [0, 1, 2, 3].map((i) => ({ id: `r${i}`, ...F(i), run: pass(0.1) }));
    const r4 = await triangulate({ roles: roles4, opts: { f: 1 } });
    assert(r4.accepted === true, 'f=1 with n=4 ⇒ accepted (n ≥ 3f+1, need n−f=3 passes)');
  }

  // 6. Posterior rises with independent corroboration (Bovens–Hartmann).
  {
    const one = await triangulate({ roles: [{ id: 'x', ...F(1), run: pass(0.2) }], opts: { minIndependence: 0 } });
    const three = await triangulate({ roles: [1, 2, 3].map((i) => ({ id: `x${i}`, ...F(i), run: pass(0.2) })) });
    assert(three.posterior > one.posterior, `posterior rises with independent roles (${one.posterior.toFixed(3)} → ${three.posterior.toFixed(3)})`);
  }

  console.log('\nALL TRIANGULATE SELF-TESTS PASSED');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  _selfTest().catch((e) => { console.error(e); process.exit(1); });
}
