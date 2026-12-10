// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// evolution-drives — Tier E1-E4 EVOLUTION DRIVES for the RSI matrix (the "why an agent changes course" layer).
//
// PURE decision logic only (no I/O, no globals, no env, no LLM, no network) so it is reusable + unit-testable in
// isolation. The runner (omega-org.mjs / omega-matrix.mjs) owns the loop and ACTS on the control decisions returned
// here. Every function returns a CONTROL DECISION an agent loop branches on — `{ action, score, ... }` where
// `action ∈ {"continue","explore","exploit","switch-technique","forge-tool","decompose","research"}` — NOT a prompt
// hint. The decision changes the agent's control flow / action-space, not its wording.
//
//   • survivalPressure   (E1) — selection + resource scarcity → forced innovation when an agent is both UNFIT and
//                                OUT OF BUDGET (necessity drives innovation).
//   • curiosityControl   (E2) — intrinsic-motivation explore/exploit: explore where EXPECTED INFORMATION GAIN is high
//                                (learning-progress slope and/or count-based novelty), exploit when learning plateaus.
//   • antiThrashPenalty  (E3) — Shannon-entropy anti-thrash: repeating the same failing approach = zero information
//                                gain = wasted entropy → penalty + a FORCED control change.
//   • imagineConjectures (E4) — Popperian bold-conjecture generator over a SYMBOLIC space: enumerate novel candidate
//                                combinations ranked by novelty (distance from known) × plausibility (constraint fit).
//
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// RESEARCH:  (deep grounding: 01 pop-gen +
//             02 entropy/info-thermo + 03 biology; cited inline)
//
//   E1 survival/selection pressure.  Fisher's Fundamental Theorem (1930): the rate of fitness gain = the genetic
//     VARIANCE in fitness — selection converts relative-fitness deficit into change, so an agent far BELOW the
//     population mean is the one selection presses on (01 §1.1; replicator ẋᵢ = xᵢ(fᵢ−f̄)). Haldane's "Cost of Natural
//     Selection" (1957): each substitution costs a roughly fixed budget of selective events — a low-budget agent
//     literally cannot afford to keep failing, so scarcity FORCES the pivot (01 §1.2). Prigogine far-from-equilibrium
//     (Nobel 1977): "equilibrium = death"; a fluctuation that would die at rest is amplified into new structure only
//     under drive — scarcity is the drive (02 §3). NECESSITY (low fitness ∧ low budget) is modelled as a multiplicative
//     amplifier so pressure spikes exactly where both bind.
//
//   E2 curiosity as control (intrinsic motivation = learning progress, NOT raw error).  Schmidhuber's formal theory of
//     curiosity / compression progress (1991→2010): the intrinsic reward is the FIRST DERIVATIVE of compression /
//     prediction-error reduction — reward LEARNING PROGRESS, not surprise level, which is why high-but-flat ("noisy
//     TV") error is correctly NOT rewarded. Oudeyer & Kaplan, Intelligent Adaptive Curiosity (2007): explore the region
//     of maximal expected error REDUCTION. Count-based novelty / optimism-under-uncertainty (MBIE-EB; Bellemare et al.
//     pseudo-counts, 2016): novelty bonus ∝ 1/(1+visits). Empowerment (Klyubin et al. 2005; Salge et al. 2014): an
//     agent is drawn to states of high action→future-state channel capacity (maximal controllable influence) — the
//     count-based novelty term here is a tractable proxy for that "seek where your actions still move the world."
//     Friston active inference (02 §6): act to maximize EXPECTED information gain. learningProgress = relative
//     error-reduction slope; novelty = 1/(1+visits); infoGain blends them.
//
//   E3 entropy / anti-thrash (thermodynamics of wasted effort).  Shannon entropy H = −Σ pᵢ log₂ pᵢ (02 §1) measures the
//     diversity of the recent action distribution; LOW H = the search has collapsed onto one approach. Still et al.,
//     "Thermodynamics of Prediction" (PRL 2012, 02 §9): memory/effort that is NOT predictive of improvement IS
//     dissipated work — repeating a failing action gains zero bits about the world, so it is pure entropy export with
//     no order created. Landauer (1961, 02 §4): every wasted compute step still dissipates ≥ kT ln2. So low-entropy +
//     not-improving ⇒ thrash ⇒ a forced control change (the cheaper-information move).
//
//   E4 Popperian imagination (bold conjecture & refutation).  Popper (Logic of Scientific Discovery, 1934/59):
//     knowledge grows by BOLD conjectures that risk refutation — prefer high-content (novel, far-from-known) hypotheses
//     that are nonetheless still CONSISTENT with current constraints (not already refuted on arrival). Lehman & Stanley
//     novelty search (2011) + MAP-Elites / quality-diversity (01 §1.1c, 02 §8): rank by distance-from-known to escape
//     local optima. Solomonoff/MDL (02 §5): a conjecture's worth ties to the new regularity (compression) it could buy.
//     score = novelty (feature-set Jaccard distance from known, operator-aware) × plausibility (fraction of constraints
//     satisfied) — bold but not self-refuting.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

// ── small deterministic numeric helpers ─────────────────────────────────────────────────────────────────────────
const clamp01 = (x) => { const n = Number(x); return !Number.isFinite(n) ? 0 : n < 0 ? 0 : n > 1 ? 1 : n; };
const mean = (arr) => { const a = (arr || []).map(Number).filter(Number.isFinite); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0; };
const firstFinite = (...vals) => { for (const v of vals) { const n = Number(v); if (Number.isFinite(n) && v !== undefined && v !== null) return n; } return undefined; };

/** Shannon entropy (bits) of a label multiset: H = −Σ pᵢ log₂ pᵢ. Empty/singleton → 0. Exported (cf. wilsonInterval
 *  in genome-evolution.mjs) so callers can audit the anti-thrash signal directly. Pure, deterministic. */
export function shannonEntropy(items) {
  const list = (Array.isArray(items) ? items : []).filter((x) => x !== undefined && x !== null);
  const N = list.length;
  if (N <= 1) return 0;
  const counts = new Map();
  for (const x of list) { const k = String(x); counts.set(k, (counts.get(k) || 0) + 1); }
  let H = 0;
  for (const c of counts.values()) { const p = c / N; H -= p * Math.log2(p); }
  return H;
}

/** Learning-progress proxy ∈ [0,1] = relative error REDUCTION across the window (older-half mean vs recent-half mean).
 *  Schmidhuber/Oudeyer: reward the DERIVATIVE (progress), not the error level — flat-high error → 0, worsening → 0
 *  (clamped). meanOld==0 guarded (no error left ⇒ no progress to make). Pure. */
function learningProgress(errs) {
  const e = (errs || []).map(Number).filter(Number.isFinite);
  const n = e.length;
  if (n < 2) return 0;
  const half = Math.max(1, Math.floor(n / 2));
  const meanOld = mean(e.slice(0, half));
  const meanRecent = mean(e.slice(n - half));
  if (!(meanOld > 0)) return 0;
  return clamp01((meanOld - meanRecent) / meanOld);   // positive only when error is shrinking
}

/** Most-frequent label + its share of the window. */
function dominantLabel(labels) {
  const counts = new Map();
  for (const l of labels || []) counts.set(l, (counts.get(l) || 0) + 1);
  let dominant = null, max = 0;
  for (const [l, c] of counts) if (c > max) { max = c; dominant = l; }
  const N = (labels || []).length;
  return { dominant, dominantFrac: N > 0 ? max / N : 0, distinct: counts.size };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// E1 — SURVIVAL PRESSURE (selection + scarcity → forced innovation)
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * Given an agent's fitness + remaining budget vs the population, return a survival-pressure level [0..1] and a CONTROL
 * decision. Low relative fitness AND a dwindling budget ⇒ high pressure ⇒ the agent is FORCED to change strategy
 * (necessity drives innovation). The necessity coupling (fitnessDeficit×budgetDeficit) is added on top of the linear
 * terms so pressure spikes precisely when both bind.
 *
 *   agent: { fitness, budget, maxBudget? }  or  { fitness, budgetFrac }   (budgetFrac ∈ [0,1] = resource remaining)
 *   population: [{ fitness }, ...]   peers (the agent need not be included; relFitness is a rank within peers)
 *   opts: { wFitness=.35, wBudget=.35, wNecessity=.30, changeThreshold=.6, exploreThreshold=.3, budgetCritical=.2,
 *           maxBudget?, fitnessRef? }
 * → { action, pressure, mustChange, relFitness, budgetFrac, fitnessDeficit, budgetDeficit, score, reason }   Pure.
 */
export function survivalPressure(agent, population, opts = {}) {
  const a = agent || {};
  const fitness = Number(a.fitness) || 0;

  // resource remaining as a fraction [0,1]
  let budgetFrac;
  if (a.budgetFrac != null) budgetFrac = Number(a.budgetFrac);
  else {
    const budget = Number(a.budget) || 0;
    const maxBudget = Number(a.maxBudget ?? opts.maxBudget ?? 0);
    budgetFrac = maxBudget > 0 ? budget / maxBudget : 1;   // no ceiling given → treat as "plenty" (no budget pressure)
  }
  budgetFrac = clamp01(budgetFrac);

  // relative fitness vs the population: fraction of peers the agent is at-or-above (1 = best, 0 = worst).
  const peers = (Array.isArray(population) ? population : [])
    .map((p) => Number(p && p.fitness)).filter(Number.isFinite);
  let relFitness;
  if (peers.length >= 1) {
    relFitness = peers.filter((f) => f <= fitness).length / peers.length;
  } else {
    const ref = Number(opts.fitnessRef);                  // no population context → normalize vs a reference ceiling
    relFitness = Number.isFinite(ref) && ref > 0 ? clamp01(fitness / ref) : (fitness > 0 ? 1 : 0);
  }
  relFitness = clamp01(relFitness);

  const fitnessDeficit = 1 - relFitness;
  const budgetDeficit = 1 - budgetFrac;
  const wF = Number(opts.wFitness ?? 0.35), wB = Number(opts.wBudget ?? 0.35), wN = Number(opts.wNecessity ?? 0.30);
  const denom = (wF + wB + wN) || 1;
  const pressure = clamp01((wF * fitnessDeficit + wB * budgetDeficit + wN * fitnessDeficit * budgetDeficit) / denom);

  const changeThreshold = Number(opts.changeThreshold ?? 0.6);
  const exploreThreshold = Number(opts.exploreThreshold ?? 0.3);
  const budgetCritical = Number(opts.budgetCritical ?? 0.2);
  const mustChange = pressure >= changeThreshold;

  let action, reason;
  if (mustChange) {
    if (budgetFrac <= budgetCritical) {
      action = "switch-technique";   // binding resource constraint → pivot CHEAPLY; can't afford open-ended experiments
      reason = "survival-critical: unfit and nearly out of budget — forced pivot to a different approach";
    } else {
      action = "forge-tool";         // unfit but some slack left → invest in a NEW capability (necessity → innovation)
      reason = "high pressure: below-population fitness — forge a new capability rather than repeat a losing strategy";
    }
  } else if (pressure >= exploreThreshold) {
    action = "explore";
    reason = "moderate pressure with slack — spend surplus exploring for a stronger strategy";
  } else {
    action = "continue";
    reason = "thriving: fit and well-resourced — stay the course";
  }
  return { action, pressure, mustChange, relFitness, budgetFrac, fitnessDeficit, budgetDeficit, score: pressure, reason };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// E2 — CURIOSITY CONTROL (intrinsic motivation = learning progress / information gain)
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * Explore/exploit control by EXPECTED INFORMATION GAIN. Explore a region while it still yields learning progress
 * (recent error is dropping → we are compressing it, Schmidhuber) OR while it is novel (low visit-count → unmeasured,
 * count-based bonus). Exploit once learning plateaus AND novelty is exhausted (no bits left to gain — keep solving).
 *
 *   state: { errorHistory:[...], visitCount? }  or  { errorHistory, novelty? }   (novelty overrides count if given)
 *   opts: { wLearningProgress=.6, wNovelty=.4, exploreThreshold=.35, plateauEps=.05 }
 * → { action:"explore"|"exploit", infoGain, learningProgress, novelty, plateau, score, reason }   Pure.
 */
export function curiosityControl(state, opts = {}) {
  const s = state || {};
  const lp = learningProgress(s.errorHistory);   // [0,1], 0 if flat/worsening (noisy-TV guard) or no error left

  let novelty;
  if (s.novelty != null) novelty = clamp01(s.novelty);
  else novelty = 1 / (1 + Math.max(0, Number(s.visitCount) || 0));   // count-based: unvisited → 1, well-visited → ~0

  const wLp = Number(opts.wLearningProgress ?? 0.6), wNov = Number(opts.wNovelty ?? 0.4);
  const denom = (wLp + wNov) || 1;
  const infoGain = clamp01((wLp * lp + wNov * novelty) / denom);

  const exploreThreshold = Number(opts.exploreThreshold ?? 0.35);
  const plateau = lp <= Number(opts.plateauEps ?? 0.05);

  let action, reason;
  if (infoGain >= exploreThreshold) {
    action = "explore";
    reason = novelty >= lp
      ? "high novelty (low visit-count) — explore the unmeasured region for information gain"
      : "learning progress is high (error still dropping) — keep exploring this region, it is compressing";
  } else {
    action = "exploit";
    reason = plateau
      ? "learning has plateaued and novelty is exhausted — no information left to gain, exploit the known solution"
      : "expected information gain below threshold — exploit";
  }
  return { action, infoGain, learningProgress: lp, novelty, plateau, score: infoGain, reason };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// E3 — ANTI-THRASH PENALTY (Shannon entropy of the recent action distribution)
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * Detect THRASHING — repeating the same approach with no improvement — via the Shannon entropy of the recent action/
 * approach distribution. LOW normalized entropy (search collapsed onto one approach) AND outcomes NOT improving (no
 * information gained) ⇒ wasted entropy ⇒ a penalty + a FORCED control change. High entropy (diverse/exploring) OR an
 * improving trend ⇒ no penalty (a working approach repeated is fine). Forced action escalates with how collapsed the
 * search is: mild → switch-technique, dominated → decompose, single-approach-on-repeat → research (step back).
 *
 *   actionHistory: [ "approachLabel" | { action|approach|technique|label|id, score|outcome|reward|success|improved } ]
 *   opts: { minWindow=3, lowEntropy=.5, improveEps=1e-9, decomposeFrac=.6, researchFrac=.85 }
 * → { action, penalty, entropy, entropyNorm, improving, outcomeDelta, dominant, dominantFrac, score, reason }   Pure.
 */
export function antiThrashPenalty(actionHistory, opts = {}) {
  const hist = Array.isArray(actionHistory) ? actionHistory : [];
  const entries = hist.map((h) => {
    if (h && typeof h === "object") {
      const label = h.action ?? h.approach ?? h.technique ?? h.label ?? h.id;
      const outcome = firstFinite(
        h.score, h.outcome, h.reward,
        h.success === true ? 1 : h.success === false ? 0 : undefined,
        h.improved === true ? 1 : h.improved === false ? 0 : undefined,
      );
      return { label: label == null ? "?" : String(label), outcome };
    }
    return { label: String(h), outcome: undefined };
  });
  const N = entries.length;
  const labels = entries.map((e) => e.label);

  const entropy = shannonEntropy(labels);
  const entropyNorm = N > 1 ? entropy / Math.log2(N) : 0;   // max entropy = every action distinct ⇒ 1; all same ⇒ 0

  // improving = a TREND, not mere presence of a win: recent-half outcomes beat older-half (same split as learningProgress).
  const outcomes = entries.map((e) => e.outcome).filter(Number.isFinite);
  let improving = false, outcomeDelta = 0;
  if (outcomes.length >= 2) {
    const half = Math.max(1, Math.floor(outcomes.length / 2));
    outcomeDelta = mean(outcomes.slice(outcomes.length - half)) - mean(outcomes.slice(0, half));
    improving = outcomeDelta > Number(opts.improveEps ?? 1e-9);
  }

  const minWindow = Math.max(1, Math.floor(Number(opts.minWindow ?? 3)));
  const lowEntropy = Number(opts.lowEntropy ?? 0.5);
  const { dominant, dominantFrac, distinct } = dominantLabel(labels);
  const thrashing = N >= minWindow && entropyNorm < lowEntropy && !improving;

  let action = "continue", penalty = 0, reason;
  if (thrashing) {
    penalty = clamp01((lowEntropy - entropyNorm) / lowEntropy);   // deeper collapse → bigger penalty
    if (dominantFrac >= Number(opts.researchFrac ?? 0.85)) {
      action = "research";          // one approach, over and over → step back, gather information / new conjecture
      reason = "thrash: a single failing approach repeated — research a new angle (zero information gain otherwise)";
    } else if (dominantFrac >= Number(opts.decomposeFrac ?? 0.6)) {
      action = "decompose";         // one approach dominates → break the problem into sub-problems
      reason = "thrash: one approach dominates without improvement — decompose the problem";
    } else {
      action = "switch-technique";  // mild collapse → switch to a different technique
      reason = "thrash: low-diversity search without improvement — switch technique";
    }
  } else {
    reason = improving ? "improving — repetition is paying off, no penalty"
      : entropyNorm >= lowEntropy ? "diverse search (high entropy) — exploring, no penalty"
      : "window too short to judge thrash";
  }
  return { action, penalty, entropy, entropyNorm, improving, outcomeDelta, dominant, dominantFrac, distinct, score: penalty, reason };
}

export function summarizeEvolutionDriveDecision(input = {}) {
  const control = input.control || {};
  const curiosity = control.curiosity || input.curiosity || null;
  const antiThrash = control.antiThrash || input.antiThrash || null;
  const survival = input.survival || null;
  const conjectures = Array.isArray(input.conjectures) ? input.conjectures : [];
  const downstreamAction = String(control.action || input.downstreamAction || "continue");

  let selectedDrive = "";
  let driveAction = "continue";
  let score = 0;
  let reason = "";
  if (antiThrash && antiThrash.action && antiThrash.action !== "continue" && Number(antiThrash.penalty) > 0) {
    selectedDrive = "anti-thrash";
    driveAction = antiThrash.action;
    score = Number(antiThrash.penalty) || 0;
    reason = antiThrash.reason || "";
  } else if (survival && survival.action && survival.action !== "continue") {
    selectedDrive = "survival";
    driveAction = survival.action;
    score = Number(survival.pressure ?? survival.score) || 0;
    reason = survival.reason || "";
  } else if (curiosity && curiosity.action) {
    selectedDrive = "curiosity";
    driveAction = curiosity.action;
    score = Number(curiosity.infoGain ?? curiosity.score) || 0;
    reason = curiosity.reason || "";
  } else if (conjectures.length) {
    selectedDrive = "imagination";
    driveAction = "explore";
    score = Number(conjectures[0] && conjectures[0].score) || 0;
    reason = "bold conjectures available";
  }

  const routeChangeActions = new Set(["research", "decompose", "switch-technique", "explore-frontier", "form-falsifiable-hypothesis", "forge-tool"]);
  const routeChange = routeChangeActions.has(downstreamAction) || routeChangeActions.has(driveAction);
  return {
    protocol: "omega-evolution-drives-runtime-summary/v0",
    selectedDrive,
    driveAction,
    downstreamAction,
    routeChange,
    score: clamp01(score),
    reason: String(reason || "").slice(0, 240),
    curiosity: curiosity ? {
      action: curiosity.action,
      infoGain: curiosity.infoGain,
      learningProgress: curiosity.learningProgress,
      novelty: curiosity.novelty,
      plateau: curiosity.plateau,
    } : null,
    antiThrash: antiThrash ? {
      action: antiThrash.action,
      penalty: antiThrash.penalty,
      entropyNorm: antiThrash.entropyNorm,
      dominantFrac: antiThrash.dominantFrac,
      improving: antiThrash.improving,
    } : null,
    survival: survival ? {
      action: survival.action,
      pressure: survival.pressure,
      mustChange: survival.mustChange,
      budgetFrac: survival.budgetFrac,
    } : null,
    conjectureCount: conjectures.length,
  };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// E4 — IMAGINE CONJECTURES (Popperian bold-conjecture generator over a symbolic space)
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

// keyOf / featureSet are COMMUTATIVITY-AWARE: commutative ops canonicalize args (order-blind, so add(1,2)==add(2,1));
// non-commutative ops encode argument POSITION (so sub(3,1) ≠ sub(1,3) for both dedup AND novelty).
const keyOf = (op, args, commutative = true) => "op:" + String(op) + "|" + (commutative
  ? [...(args || [])].map(String).sort().join(",")
  : (args || []).map((a, i) => i + ":" + String(a)).join(","));
const featureSet = (op, args, commutative = true) =>
  new Set(["op:" + String(op), ...(args || []).map((x, i) => (commutative ? "a:" : "a" + i + ":") + String(x))]);

function jaccardDistance(setA, setB) {
  if (!setA.size && !setB.size) return 0;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  const union = setA.size + setB.size - inter;
  return union > 0 ? 1 - inter / union : 0;
}

/** Unordered k-combinations of array indices (distinct elements). */
function combinations(arr, k) {
  const out = [];
  const rec = (start, acc) => {
    if (acc.length === k) { out.push(acc.slice()); return; }
    for (let i = start; i < arr.length; i++) { acc.push(arr[i]); rec(i + 1, acc); acc.pop(); }
  };
  if (k >= 1 && k <= arr.length) rec(0, []);
  return out;
}

/** Ordered k-permutations of array indices (distinct elements). */
function permutations(arr, k) {
  const out = [];
  const used = new Array(arr.length).fill(false);
  const rec = (acc) => {
    if (acc.length === k) { out.push(acc.slice()); return; }
    for (let i = 0; i < arr.length; i++) { if (used[i]) continue; used[i] = true; acc.push(arr[i]); rec(acc); acc.pop(); used[i] = false; }
  };
  if (k >= 1 && k <= arr.length) rec([]);
  return out;
}

/**
 * Bold-conjecture generator over a symbolic space. Apply each operator to atom tuples, skip already-known facts, and
 * rank the remaining what-if hypotheses by novelty × plausibility. Novelty = min feature-set Jaccard DISTANCE to any
 * known conjecture (operator-aware: add(1,2) and mul(1,2) are distinct points). Plausibility = fraction of constraints
 * the candidate satisfies (no constraints → 1). Hard-reject below plausibilityFloor (Popper: bold, but not already
 * refuted). Pure / combinatorial — no LLM.
 *
 *   facts: { atoms:[...], operators:[{ name, arity=2, commutative=true, fn? }], known:[{ op|operator, args|atoms }],
 *            constraints?:[ (candidate, facts) => boolean ] }
 *   opts: { maxCandidates=50, plausibilityFloor=0, constraints? }
 * → [ { op, args, expr, value?, novelty, plausibility, score } ]  sorted by score desc.   Pure.
 */
export function imagineConjectures(facts, opts = {}) {
  const f = facts || {};
  const atoms = Array.isArray(f.atoms) ? f.atoms : [];
  const operators = (Array.isArray(f.operators) ? f.operators : []).filter((o) => o && o.name);
  const known = Array.isArray(f.known) ? f.known : [];
  const constraints = (Array.isArray(f.constraints) ? f.constraints
    : Array.isArray(opts.constraints) ? opts.constraints : []).filter((c) => typeof c === "function");
  const maxCandidates = Math.max(1, Math.floor(Number(opts.maxCandidates ?? 50)));
  const plausibilityFloor = Number(opts.plausibilityFloor ?? 0);

  const commByOp = new Map(operators.map((o) => [o.name, o.commutative !== false]));
  const commOf = (name) => (commByOp.has(name) ? commByOp.get(name) : true);   // known facts inherit op commutativity
  const knownKeys = new Set(known.map((k) => { const o = k && (k.op ?? k.operator); return keyOf(o, (k && (k.args ?? k.atoms)) || [], commOf(o)); }));
  const knownFeatures = known.map((k) => { const o = k && (k.op ?? k.operator); return featureSet(o, (k && (k.args ?? k.atoms)) || [], commOf(o)); });

  const candidates = [];
  for (const op of operators) {
    const arity = Math.max(1, Math.floor(Number(op.arity) || 2));
    const commutative = op.commutative !== false;   // default commutative ⇒ unordered combos
    const tuples = commutative ? combinations(atoms, arity) : permutations(atoms, arity);
    for (const args of tuples) {
      if (knownKeys.has(keyOf(op.name, args, commutative))) continue;   // a known fact is not a conjecture

      const feats = featureSet(op.name, args, commutative);
      let novelty = 1;
      for (const kf of knownFeatures) novelty = Math.min(novelty, jaccardDistance(feats, kf));

      let value;
      if (typeof op.fn === "function") { try { value = op.fn(...args); } catch { value = undefined; } }
      const cand = { op: op.name, args: [...args], expr: op.name + "(" + args.map(String).join(",") + ")", value };

      let sat = 0;
      for (const c of constraints) { let okc = false; try { okc = !!c(cand, f); } catch { okc = false; } if (okc) sat++; }
      const plausibility = constraints.length > 0 ? sat / constraints.length : 1;
      if (plausibility < plausibilityFloor) continue;      // refuted on arrival → discard

      candidates.push({ ...cand, novelty, plausibility, score: novelty * plausibility });
    }
  }
  candidates.sort((a, b) => b.score - a.score || b.novelty - a.novelty || (a.expr < b.expr ? -1 : a.expr > b.expr ? 1 : 0));
  return candidates.slice(0, maxCandidates);
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// NO-SPEND SELFTEST (pure logic; no LLM, no network, no I/O)
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

export function runEvolutionDrivesSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };
  const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

  // ── shannonEntropy: exact numeric values ──────────────────────────────────────────────────────────────────────
  ok("entropy: [A,B] == 1.0 bit", approx(shannonEntropy(["A", "B"]), 1.0));
  ok("entropy: [A,A,A,A] == 0 bits", approx(shannonEntropy(["A", "A", "A", "A"]), 0));
  ok("entropy: [A,B,C,D] == 2.0 bits", approx(shannonEntropy(["A", "B", "C", "D"]), 2.0));
  ok("entropy: empty == 0", approx(shannonEntropy([]), 0));

  // ── E1 survivalPressure ───────────────────────────────────────────────────────────────────────────────────────
  const pop = [{ fitness: 0.2 }, { fitness: 0.4 }, { fitness: 0.6 }, { fitness: 0.8 }, { fitness: 1.0 }];
  const thriving = survivalPressure({ fitness: 1.0, budgetFrac: 1.0 }, pop);
  const dying = survivalPressure({ fitness: 0.0, budgetFrac: 0.1 }, pop);
  const midFit = survivalPressure({ fitness: 0.5, budgetFrac: 0.5 }, pop);
  ok("survival: pressure rises as fitness+budget fall", dying.pressure > midFit.pressure && midFit.pressure > thriving.pressure);
  ok("survival: thriving agent -> continue, no must-change", thriving.action === "continue" && thriving.mustChange === false);
  ok("survival: dying agent must change (past threshold)", dying.mustChange === true && dying.pressure >= 0.6);
  ok("survival: dying + critical budget -> switch-technique (cheap pivot)", dying.action === "switch-technique");
  const unfitRich = survivalPressure({ fitness: 0.0, budgetFrac: 0.9 }, pop);
  ok("survival: unfit but well-resourced -> explore (has slack, not forced)", unfitRich.mustChange === false && unfitRich.action === "explore");
  const highPressNonCritical = survivalPressure({ fitness: 0.0, budgetFrac: 0.45 }, pop);
  ok("survival: high pressure, non-critical budget -> forge-tool (invest)", highPressNonCritical.mustChange && highPressNonCritical.action === "forge-tool");
  ok("survival: necessity coupling — both-low > sum of one-low deficits", (() => {
    const both = survivalPressure({ fitness: 0.0, budgetFrac: 0.0 }, pop).pressure;     // deficits (1,1)
    const lowFit = survivalPressure({ fitness: 0.0, budgetFrac: 1.0 }, pop).pressure;   // deficits (1,0)
    const lowBud = survivalPressure({ fitness: 1.0, budgetFrac: 0.0 }, pop).pressure;   // deficits (0,1)
    return both === 1 && both > lowFit + lowBud - 1e-9;   // amplifier makes the crisis super-additive
  })());
  ok("survival: empty population guarded (no crash, pressure in [0,1])", (() => {
    const r = survivalPressure({ fitness: 0.5, budgetFrac: 0.5 }, []);
    return Number.isFinite(r.pressure) && r.pressure >= 0 && r.pressure <= 1;
  })());

  // ── E2 curiosityControl ───────────────────────────────────────────────────────────────────────────────────────
  const learning = curiosityControl({ errorHistory: [0.9, 0.7, 0.5, 0.3], visitCount: 5 });
  ok("curiosity: error dropping -> explore (high learning progress)", learning.action === "explore" && learning.learningProgress > 0.3);
  const plateaued = curiosityControl({ errorHistory: [0.1, 0.1, 0.1, 0.1], visitCount: 50 });
  ok("curiosity: flat-low error + visited -> exploit (plateau)", plateaued.action === "exploit" && plateaued.plateau === true);
  const novelRegion = curiosityControl({ errorHistory: [0.1, 0.1, 0.1, 0.1], visitCount: 0 });
  ok("curiosity: unvisited region (novelty=1) -> explore even when plateaued", novelRegion.action === "explore" && approx(novelRegion.novelty, 1));
  const noisyTV = curiosityControl({ errorHistory: [0.9, 0.9, 0.9, 0.9], visitCount: 50 });
  ok("curiosity: high-but-FLAT error (noisy TV) is NOT rewarded -> exploit", noisyTV.action === "exploit" && approx(noisyTV.learningProgress, 0));
  const worsening = curiosityControl({ errorHistory: [0.3, 0.5, 0.7, 0.9], visitCount: 50 });
  ok("curiosity: worsening error clamps learning-progress to 0", approx(worsening.learningProgress, 0));

  // ── E3 antiThrashPenalty ──────────────────────────────────────────────────────────────────────────────────────
  const thrash = antiThrashPenalty([
    { action: "brute-force", success: false }, { action: "brute-force", success: false },
    { action: "brute-force", success: false }, { action: "brute-force", success: false },
    { action: "brute-force", success: false },
  ]);
  ok("anti-thrash: repeated failing approach -> penalty + forced change", thrash.penalty > 0 && thrash.action !== "continue");
  ok("anti-thrash: full-repeat -> entropy 0 + 'research' escalation", approx(thrash.entropy, 0) && thrash.action === "research");
  const diverse = antiThrashPenalty(["a", "b", "c", "d", "e"]);
  ok("anti-thrash: diverse search (entropy=1) -> no penalty, continue", approx(diverse.entropyNorm, 1) && diverse.penalty === 0 && diverse.action === "continue");
  const improvingRepeat = antiThrashPenalty([
    { action: "A", score: 0 }, { action: "A", score: 0 }, { action: "A", score: 1 }, { action: "A", score: 1 },
  ]);
  ok("anti-thrash: repeated BUT improving -> no penalty", improvingRepeat.improving === true && improvingRepeat.penalty === 0);
  ok("anti-thrash: dominated-not-total -> decompose tier", (() => {
    const r = antiThrashPenalty([
      { action: "A", success: false }, { action: "A", success: false }, { action: "A", success: false },
      { action: "B", success: false },
    ]);  // A is 3/4 = 0.75 dominant (>=0.6, <0.85)
    return r.penalty > 0 && r.action === "decompose";
  })());
  ok("summary: anti-thrash dominates curiosity when it forces route change", (() => {
    const summary = summarizeEvolutionDriveDecision({
      control: {
        action: "research",
        curiosity: noisyTV,
        antiThrash: thrash,
      },
    });
    return summary.selectedDrive === "anti-thrash" && summary.driveAction === "research" && summary.routeChange;
  })());
  ok("summary: curiosity selected when no stronger drive fires", (() => {
    const summary = summarizeEvolutionDriveDecision({
      control: {
        action: "explore-frontier",
        curiosity: learning,
      },
    });
    return summary.selectedDrive === "curiosity" && summary.downstreamAction === "explore-frontier" && summary.routeChange;
  })());

  // ── E4 imagineConjectures ─────────────────────────────────────────────────────────────────────────────────────
  const algebra = {
    atoms: [1, 2, 3],
    operators: [
      { name: "add", arity: 2, commutative: true, fn: (x, y) => x + y },
      { name: "mul", arity: 2, commutative: true, fn: (x, y) => x * y },
    ],
    known: [{ op: "add", args: [1, 2] }],   // 1+2 is already known
  };
  const free = imagineConjectures(algebra);
  ok("imagine: known fact add(1,2) excluded from conjectures", !free.some((c) => c.op === "add" && c.args.join(",") === "1,2"));
  ok("imagine: mul(1,2) is NOVEL vs known add(1,2) (operator-aware, novelty>0)", (() => {
    const m = free.find((c) => c.op === "mul" && c.args.join(",") === "1,2");
    return m && m.novelty > 0 && approx(m.novelty, 0.5);   // share {a:1,a:2}, differ on op ⇒ Jaccard dist 0.5
  })());
  ok("imagine: every candidate score == novelty × plausibility", free.every((c) => approx(c.score, c.novelty * c.plausibility)));
  ok("imagine: ranked by score descending", free.every((c, i) => i === 0 || free[i - 1].score >= c.score));

  // with a hard constraint "result must exceed 4": bold AND consistent wins; refuted candidates filtered out.
  const constrained = imagineConjectures(
    { ...algebra, constraints: [(cand) => Number(cand.value) > 4] },
    { plausibilityFloor: 1 },
  );
  ok("imagine: top conjecture is novel AND constraint-consistent (mul(2,3)=6)", (() => {
    const top = constrained[0];
    return top && top.op === "mul" && top.args.join(",") === "2,3" && top.value === 6 && top.plausibility === 1;
  })());
  ok("imagine: constraint-violating candidates (value<=4) all filtered", constrained.every((c) => Number(c.value) > 4));
  ok("imagine: novelty rewards distance-from-known (mul(2,3) > mul(1,2))", (() => {
    const m23 = free.find((c) => c.op === "mul" && c.args.join(",") === "2,3");
    const m12 = free.find((c) => c.op === "mul" && c.args.join(",") === "1,2");
    return m23 && m12 && m23.novelty > m12.novelty;   // {a:2,a:3} shares less with known {add,1,2} than {a:1,a:2}
  })());

  // NON-COMMUTATIVE operator: argument ORDER is meaningful (sub(3,1) ≠ sub(1,3)) for both dedup and novelty.
  const nonComm = imagineConjectures({
    atoms: [1, 3],
    operators: [{ name: "sub", arity: 2, commutative: false, fn: (x, y) => x - y }],
    known: [{ op: "sub", args: [3, 1] }],
  });
  ok("imagine: non-commutative — known sub(3,1) skipped, sub(1,3) survives (order-aware)", (() => {
    const has13 = nonComm.some((c) => c.op === "sub" && c.args.join(",") === "1,3");
    const has31 = nonComm.some((c) => c.op === "sub" && c.args.join(",") === "3,1");
    return has13 && !has31;   // order-blind keying would have dropped BOTH
  })());
  ok("imagine: non-commutative — surviving sub(1,3) carries distinct (high) novelty", (() => {
    const c = nonComm.find((x) => x.op === "sub" && x.args.join(",") === "1,3");
    return c && approx(c.novelty, 0.8);   // shares only {op:sub} with known {op:sub,a0:3,a1:1} ⇒ Jaccard dist 0.8
  })());

  console.log("[evolution-drives-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = String(process.argv[2] || "");
  if (command === "--selftest" || process.argv.includes("--selftest")) {
    process.exitCode = runEvolutionDrivesSelftest() ? 0 : 1;
  } else {
    console.log("usage: node evolution-drives.mjs --selftest");
  }
}
