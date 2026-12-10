// ─────────────────────────────────────────────────────────────────────────────
// @omega/organs · independent-verify  (organ: "verifier-independence", D3)
//
// GROUNDING HEADER ───────────────────────────────────────────────────────────
// GITA (own-scope — "the verifier performs its OWN duty"):
//   (principle)  (prefer ones own prescribed duty over imitating another) —
//     "Better one's own duty done imperfectly than another's done perfectly."
//   (principle)   "svadharme nidhanaṁ śreyaḥ paradharmo bhayāvahaḥ" —
//     "Another's role is fraught with danger (bhayāvahaḥ)."
//   The verifier's own-scope is to REFUTE by its OWN route, not to re-perform the
//   producer's work. A verifier that borrows the producer's method, inputs and
//   assumptions has taken up the producer's role (foreign-scope) — and THAT, the
//   text warns, is exactly where danger (a silent false-PASS) enters.
//   GROUNDING: a fact is established by an INDEPENDENT, impartial witness that was NOT party to the
//   act (self-verification is inadmissible — a verdict downstream of its own producer carries no
//   independent truth-information); and the separation of CREATE from VALIDATE — generation and
//   auditing live in DISTINCT, decorrelated powers.
//
// FORMAL LAW (the organ's theorem):
//   A verifier sharing the producer's inputs/method has error-correlation ρ→1 with
//   the producer ⇒ its PASS carries →0 bits of independent evidence. Rigorous via:
//   • Condorcet Jury Theorem (Condorcet 1785; Boland 1989) + its CORRELATED
//     extension (Boland–Proschan–Tong 1989; Ladha 1992; Kaniovski–Zaigraev):
//     with pairwise vote-correlation ρ>0 the LLN fails and accuracy → a constant
//     < 1 (→ 1/2 in the exchangeable limit) regardless of panel size n.
//   • Ambiguity decomposition (Krogh & Vedelsby 1995): E_ens = Ē_avg − Ā;
//     ensemble error = avg member error MINUS diversity. Zero diversity ⇒ no gain.
//   • Bias–Variance–COVARIANCE (Ueda & Nakano 1996; Brown–Wyatt–Harris–Yao 2005):
//     MSE = bias² + (1/M)var + (1−1/M)covar; positive covariance (shared blind
//     spots) is the irreducible floor — "correlated verifiers cannot certify."
//   • Effective-vote correction: n_eff = k / (1 + (k−1)ρ̂) ("Nine Judges, Two
//     Effective Votes" arXiv:2605.29800) — a panel that collapses to n_eff<2 PASSes nothing.
//   So accuracy-gain ∝ (1−ρ): producer-independence is the constraint that drives
//   ρ→0, the only regime in which any of these theorems yield a gain.
//
// KEY PAPERS:
//   • Condorcet (1785), Essai … probabilité des décisions … pluralité des voix.
//   • Krogh & Vedelsby (1995), "Neural Network Ensembles, Cross Validation, and
//     Active Learning," NIPS 7 — the ambiguity decomposition E = Ē − Ā.
//   • Brown, Wyatt, Harris & Yao (2005), "Managing Diversity in Regression
//     Ensembles," JMLR 6:1621–1650 — covariance term IS diversity; shared bias is
//     the floor. (also Ueda & Nakano 1996; Ladha 1992.)
//   • Blum & Kannan (1995), "Designing Programs that Check Their Work," JACM 42(1)
//     — the checker's logic must be structurally DIFFERENT and its soundness must
//     NOT depend on the producer being correct (engineering form of independence);
//     cf. Goldwasser–Micali–Rackoff (1989) unpredictable challenges (IP soundness).
//   • "Nine Judges, Two Effective Votes" (arXiv:2605.29800) & "Correlated Errors in
//     LLMs" (arXiv:2506.07962) — same-family verification has ρ≈1.
//
// THE ONE LAW (FOUNDATION.md): no organ may sit downstream of its own belief.
//   `producerTrace` here is a TRIPWIRE, never an input: the verifier must reach its
//   verdict from `spec` + `artifact` ONLY, by a DIFFERENT method, on its OWN
//   adversarial inputs. The deterministic core MEASURES that separation (ρ̂, n_eff,
//   guard violations) and fail-closes / ABSTAINs when it cannot demonstrate it —
//   refusing the confident false-PASS that correlated verification manufactures.
// ─────────────────────────────────────────────────────────────────────────────

// ── Verdicts ────────────────────────────────────────────────────────────────
export const OMEGA_INDEPENDENT_VERIFY_PROTOCOL = "omega-independent-verify/v1";
export const VERDICT = Object.freeze({ PASS: "PASS", FAIL: "FAIL", ABSTAIN: "ABSTAIN" });

// Acceptance threshold on measured producer↔verifier error-correlation. Above this,
// the BVC/Condorcet-correlated laws say the verifier's PASS carries ~no independent
// evidence, so we cannot certify (fail-closed / ABSTAIN).
export const DEFAULT_RHO_MAX = 0.5;
// A panel below this many EFFECTIVE votes (after the n_eff correction) is too
// collapsed to PASS — "Nine Judges, Two Effective Votes."
export const MIN_EFFECTIVE_VOTES = 2;

// ── Pure helpers (NO model tokens) ───────────────────────────────────────────

// Normalize a "fingerprint" of the inputs/method/seeds a side used, for set-overlap.
function fingerprintSet(o) {
  const out = new Set();
  const push = (x) => { if (x !== undefined && x !== null && x !== "") out.add(String(x).trim().toLowerCase()); };
  const walk = (v) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (typeof v === "object") { for (const x of Object.values(v)) walk(x); return; }
    push(v);
  };
  walk(o);
  return out;
}

// Jaccard overlap of two fingerprint sets ∈ [0,1] — how much the verifier reused
// the producer's visible inputs/seeds/windows. High overlap ⇒ correlated ⇒ danger.
export function inputOverlap(producerInputs, verifierInputs) {
  const a = fingerprintSet(producerInputs);
  const b = fingerprintSet(verifierInputs);
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of b) if (a.has(x)) inter += 1;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : inter / union;
}

// Yule's Q-statistic of error co-occurrence between producer and verifier over a
// shared calibration set: each entry is [producerErr:bool, verifierErr:bool].
// Q ∈ [-1,1]; we clamp negatives to 0 (anti-correlated errors are not a risk) and
// return ρ̂ ∈ [0,1] — the measured shared-blind-spot correlation that the BVC law
// turns into a hard gate. Empty/degenerate calibration ⇒ null (cannot estimate).
export function errorCorrelationQ(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) return null;
  let n11 = 0, n10 = 0, n01 = 0, n00 = 0;
  for (const p of pairs) {
    const pe = Boolean(p && p[0]), ve = Boolean(p && p[1]);
    if (pe && ve) n11 += 1; else if (pe && !ve) n10 += 1; else if (!pe && ve) n01 += 1; else n00 += 1;
  }
  const denom = n11 * n00 + n10 * n01;
  if (denom === 0) return null; // no variance to estimate correlation from
  const q = (n11 * n00 - n10 * n01) / denom;
  return Math.max(0, Math.min(1, q));
}

// Effective independent votes of a k-member panel at correlation ρ̂.
// n_eff = k / (1 + (k-1)ρ̂). ρ̂=0 ⇒ n_eff=k; ρ̂=1 ⇒ n_eff=1.
export function effectiveVotes(k, rhoHat) {
  const kk = Math.max(1, Number(k) || 1);
  const r = Math.max(0, Math.min(1, Number(rhoHat) || 0));
  return kk / (1 + (kk - 1) * r);
}

// Same model-family ⇒ correlated by construction (arXiv:2506.07962). Coarse but
// deterministic family extraction from a model id (e.g. "openai:gpt-5.5" → "openai").
function modelFamily(id) {
  const s = String(id || "").toLowerCase();
  const m = /^([a-z0-9-]+)\s*[:/]/.exec(s);
  if (m) return m[1];
  for (const fam of ["gpt", "claude", "gemini", "grok", "llama", "mistral", "deepseek", "qwen"]) {
    if (s.includes(fam)) return fam;
  }
  return s || "unknown";
}

// ── DETERMINISTIC INDEPENDENCE GUARDS (hard preconditions, fail-closed) ───────
// Each guard returns {id, ok, detail}. The verdict is a deterministic FUNCTION of
// these — no model decides whether the check was independent.
export function computeIndependenceGuards({ producerTrace, verifierEvidence }) {
  const guards = [];
  const pt = producerTrace || {};
  const ve = verifierEvidence || {};

  // (a) DIFFERENT model family than the producer (ρ≈1 for same-family).
  const prodFam = modelFamily(pt.modelId || pt.model);
  const verFam = modelFamily(ve.modelId || ve.model);
  const familyKnown = Boolean((pt.modelId || pt.model) && (ve.modelId || ve.model));
  guards.push({
    id: "different-family",
    ok: !familyKnown || prodFam !== verFam,
    detail: familyKnown ? `producer=${prodFam} verifier=${verFam}` : "family unknown (not gated)",
  });

  // (b) Verifier authored ≥1 self-authored adversarial input FROM THE SPEC.
  const advInputs = Array.isArray(ve.adversarialInputs) ? ve.adversarialInputs : [];
  guards.push({
    id: "self-authored-adversarial-input",
    ok: advInputs.length >= 1,
    detail: `${advInputs.length} self-authored input(s)`,
  });

  // (c) Verifier inputs NOT ⊆ the producer's visible inputs (input-independence).
  //     If the verifier merely re-ran the producer's own inputs, overlap → 1.
  const overlap = inputOverlap(pt.inputs, ve.inputs ?? advInputs);
  guards.push({
    id: "input-independence",
    ok: overlap < 1, // a STRICT subset/duplicate of producer inputs is inadmissible
    detail: `inputOverlap=${overlap.toFixed(3)}`,
    overlap,
  });

  // (d) Orthogonal route: verifier reached the verdict by a method the producer
  //     did NOT use (argmax/FFT vs re-fit; different parser; clean re-exec).
  const prodMethod = String(pt.method || "").trim().toLowerCase();
  const verMethod = String(ve.method || "").trim().toLowerCase();
  const methodKnown = Boolean(prodMethod && verMethod);
  guards.push({
    id: "orthogonal-route",
    ok: !methodKnown || prodMethod !== verMethod,
    detail: methodKnown ? `producer="${prodMethod}" verifier="${verMethod}"` : "method unknown (not gated)",
  });

  // (e) TRIPWIRE: the verifier must NOT have read the producer's private trace.
  //     If the evidence reports having consulted it, independence is void.
  guards.push({
    id: "trace-firewall",
    ok: ve.readProducerTrace !== true,
    detail: ve.readProducerTrace === true ? "VIOLATION: verifier read producerTrace" : "trace untouched",
  });

  return guards;
}

// Roll guards + ρ̂ into a single independenceScore ∈ [0,1] and a deterministic gate.
//   independenceScore = (fraction of guards passed) · (1 − ρ̂)   (both must be high)
// This is a pure function; no model token is in the verdict.
export function scoreIndependence({ guards, rhoHat, panelSize = 1, rhoMax = DEFAULT_RHO_MAX, minEffectiveVotes = MIN_EFFECTIVE_VOTES }) {
  const passed = guards.filter((g) => g.ok).length;
  const guardFrac = guards.length === 0 ? 0 : passed / guards.length;
  const r = rhoHat == null ? null : Math.max(0, Math.min(1, rhoHat));
  const decorr = r == null ? 1 : 1 - r; // unknown ρ̂ does not penalize the score itself…
  const independenceScore = Number((guardFrac * decorr).toFixed(4));
  const nEff = effectiveVotes(panelSize, r ?? 0);

  const failures = guards.filter((g) => !g.ok).map((g) => g.id);
  // …but ρ̂ above the ceiling is a HARD gate (BVC law): cannot certify.
  const rhoTooHigh = r != null && r > rhoMax;
  const votesTooFew = nEff < minEffectiveVotes && panelSize > 1;

  const admissible = failures.length === 0 && !rhoTooHigh && !votesTooFew;
  return {
    independenceScore,
    rhoHat: r,
    effectiveVotes: Number(nEff.toFixed(3)),
    admissible,
    guardFailures: failures,
    rhoTooHigh,
    votesTooFew,
    decorrelationReport: { guardFrac: Number(guardFrac.toFixed(3)), decorrelation: Number(decorr.toFixed(3)), panelSize, rhoMax, minEffectiveVotes },
  };
}

// ── Light parser for the actuation model's verdict (PASS/FAIL only) ───────────
function parseVerdictLine(text) {
  const m = /VERDICT:\s*(PASS|FAIL|ABSTAIN)\s*:?\s*([^\n]*)/i.exec(String(text || ""));
  if (!m) return null;
  return { verdict: m[1].toUpperCase(), reason: (m[2] || "").trim().slice(0, 300) };
}

const extractContent = (o) => {
  const c = o && o.content;
  return typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (p && p.text) || "").join("") : "";
};

// ─────────────────────────────────────────────────────────────────────────────
// independentVerify — the public organ.
//
//   independentVerify({ spec, artifact, producerTrace, runAgent, provider, opts })
//     -> { verdict, independenceScore, effectiveVotes, decorrelationReport,
//          guards, guardFailures, refutation?, evidence? }
//
// CONTRACT:
//   • The verifier sees `spec` (raw task) + `artifact` (produced bytes) ONLY.
//   • `producerTrace` is the TRIPWIRE — passed to the deterministic firewall, never
//     to the model. Shape (all optional): { modelId, method, inputs:[…], seeds, windows }.
//   • THIN PROMPT (actuation only): asks the model to (1) author ≥1 adversarial
//     input from the SPEC the producer likely did not consider, and (2) reach a
//     verdict by a DIFFERENT method than the producer — and to REPORT what inputs
//     and method it used. The VERDICT IS NOT TRUSTED until the deterministic core
//     confirms independence; on any guard failure / high ρ̂ we DOWNGRADE to ABSTAIN
//     (fail-closed) regardless of what the model said.
//   • `calibrationPairs` (opts) = optional [[producerErr,verifierErr],…] over a
//     shared seeded set → ρ̂ via Yule's Q. Absent ⇒ ρ̂ unknown (guards still gate).
//
// `runAgent`/`provider` are injected (no benchmark/bridge glue inside). If omitted,
// the organ runs in PURE mode: it scores independence of a supplied `verifierEvidence`
// and returns ABSTAIN for the substantive verdict (no actuation available).
// ─────────────────────────────────────────────────────────────────────────────
export async function independentVerify({
  spec,
  artifact,
  producerTrace = {},
  runAgent,
  provider,
  model,
  opts = {},
}) {
  const rhoMax = opts.rhoMax ?? DEFAULT_RHO_MAX;
  const minEffectiveVotes = opts.minEffectiveVotes ?? MIN_EFFECTIVE_VOTES;
  const panelSize = opts.panelSize ?? 1;
  const rhoHat = errorCorrelationQ(opts.calibrationPairs);

  // ── ACTUATION (thin prompt) — ONLY to author the orthogonal verdict + inputs ──
  // The model is the Red-Teamer/Re-performer's hands; the soundness comes from the
  // deterministic guards around it, not from the wording, so prompt-luck cannot certify.
  let verifierEvidence = opts.verifierEvidence || null;
  let modelVerdict = null;
  if (typeof runAgent === "function" && provider) {
    const instructions =
      "You are the INDEPENDENT VERIFIER (own-scope: REFUTE, do not re-perform). " +
      "You may use ONLY the SPEC and the ARTIFACT below. You are FORBIDDEN from the producer's " +
      "private reasoning, fixtures, seeds, fit-windows, or example inputs — you never saw them.";
    const prompt = [
      "SPEC (the contract):\n" + String(spec ?? "").slice(0, 6000),
      "ARTIFACT (the produced output to judge):\n" + String(artifact ?? "").slice(0, 8000),
      "DO THIS, in order:",
      "1) AUTHOR your OWN adversarial inputs from the SPEC — edge/boundary/metamorphic cases the producer " +
        "likely did NOT consider (NOT the producer's example inputs). List each on its own line prefixed 'ADV_INPUT:'.",
      "2) Re-check the artifact against the spec by a METHOD DIFFERENT from how it was produced " +
        "(orthogonal re-derivation: argmax/FFT/peak-find vs re-fit; a DIFFERENT parser; a clean re-execution). " +
        "Name your method on a line prefixed 'METHOD:'.",
      "3) End with EXACTLY one final line, nothing after it:",
      "VERDICT: PASS   (only if your OWN independent method + adversarial inputs confirm it)",
      "VERDICT: FAIL: <the specific disagreement, or the adversarial input it breaks>",
    ].join("\n\n");
    let content = "";
    try {
      const out = await runAgent(
        { name: "independent-verifier", instructions, model: model || provider?.model || "verifier", tools: [] },
        prompt,
        { providers: [provider], maxTurns: opts.maxTurns ?? 1 },
      );
      content = extractContent(out);
    } catch (e) {
      content = "";
    }
    modelVerdict = parseVerdictLine(content);
    // Build the verifier's evidence DETERMINISTICALLY from what it reported — the
    // self-authored inputs and the named method drive the guards (not the verdict).
    const advInputs = (content.match(/^ADV_INPUT:\s*(.+)$/gim) || []).map((l) => l.replace(/^ADV_INPUT:\s*/i, "").trim()).filter(Boolean);
    const methodMatch = /^METHOD:\s*(.+)$/im.exec(content);
    verifierEvidence = {
      modelId: model || provider?.model,
      method: methodMatch ? methodMatch[1].trim() : "",
      adversarialInputs: advInputs,
      inputs: advInputs,
      readProducerTrace: false, // by construction: producerTrace was never passed to the prompt
      rawVerdict: modelVerdict,
    };
  }

  // ── DETERMINISTIC CORE — the verdict is a FUNCTION of measured independence ──
  const guards = computeIndependenceGuards({ producerTrace, verifierEvidence: verifierEvidence || {} });
  const scored = scoreIndependence({ guards, rhoHat, panelSize, rhoMax, minEffectiveVotes });

  // FAIL-CLOSED MEANING (the whole point of the organ):
  //  • If independence is NOT demonstrated → we cannot trust a PASS → ABSTAIN
  //    (or pass through a FAIL, since a refutation is producer-independent evidence
  //    of a real defect even from a low-independence verifier).
  //  • If independence IS demonstrated → the model's PASS/FAIL is admissible.
  let verdict = VERDICT.ABSTAIN;
  let reason = "no actuation verdict available";
  const mv = (verifierEvidence && verifierEvidence.rawVerdict) || modelVerdict;
  if (mv) {
    if (mv.verdict === "FAIL") {
      // A concrete refutation is sound producer-independent evidence of a defect.
      verdict = VERDICT.FAIL;
      reason = mv.reason || "verifier refuted the artifact";
    } else if (mv.verdict === "PASS") {
      // A PASS is only as good as the demonstrated independence behind it.
      if (scored.admissible) { verdict = VERDICT.PASS; reason = "independent PASS (guards clear, ρ̂≤ρmax)"; }
      else { verdict = VERDICT.ABSTAIN; reason = "PASS DOWNGRADED — independence not demonstrated: " + scored.guardFailures.concat(scored.rhoTooHigh ? ["rho>rhoMax"] : [], scored.votesTooFew ? ["n_eff<min"] : []).join(","); }
    } else {
      verdict = VERDICT.ABSTAIN;
      reason = mv.reason || "verifier abstained";
    }
  } else if (verifierEvidence) {
    // Pure-mode scoring of supplied evidence with no verdict line: report admissibility.
    verdict = VERDICT.ABSTAIN;
    reason = scored.admissible ? "evidence is independent but carries no verdict" : "evidence not independent: " + scored.guardFailures.join(",");
  }

  return {
    verdict,
    reason,
    independenceScore: scored.independenceScore,
    effectiveVotes: scored.effectiveVotes,
    rhoHat: scored.rhoHat,
    admissible: scored.admissible,
    rhoTooHigh: scored.rhoTooHigh,
    votesTooFew: scored.votesTooFew,
    guards,
    guardFailures: scored.guardFailures,
    decorrelationReport: scored.decorrelationReport,
    refutation: verdict === VERDICT.FAIL ? reason : undefined,
    evidence: verifierEvidence || undefined,
  };
}

export default independentVerify;

// ─────────────────────────────────────────────────────────────────────────────
// SELF-TEST — proves the PRINCIPLE (run: `node independent-verify.mjs`)
//   Core claim it must demonstrate: a verifier that merely RE-RUNS the producer's
//   own inputs (and shares its family/method) is flagged LOW-independence and its
//   PASS is REFUSED (downgraded to ABSTAIN); a genuinely independent verifier that
//   authored its own adversarial inputs by a different method/family is ADMITTED.
// ─────────────────────────────────────────────────────────────────────────────
async function selfTest() {
  let failures = 0;
  const assert = (cond, msg) => { if (!cond) { failures += 1; console.error("  ✗ " + msg); } else { console.log("  ✓ " + msg); } };

  const producerTrace = {
    modelId: "gpt-5.5",
    method: "least-squares re-fit on window [410,430]",
    inputs: ["sample_A.html", "sample_B.html", "window[410,430]", "seed=7"],
  };

  // A fake runAgent that plays a CORRELATED verifier: same family, same method,
  // reuses the producer's OWN inputs, authors NO new adversarial input, yet says PASS.
  const correlatedRunAgent = async () =>
    ({ content: "METHOD: least-squares re-fit on window [410,430]\nI re-ran sample_A.html and sample_B.html with seed=7.\nVERDICT: PASS" });

  // An INDEPENDENT verifier: different family, orthogonal method, self-authored inputs, PASS.
  const independentRunAgent = async () =>
    ({ content:
      "ADV_INPUT: uppercase tags <BR/> with numeric entity &#169;\n" +
      "ADV_INPUT: void element <hr> vs <hr/> byte-preservation\n" +
      "METHOD: argmax/FFT peak-find re-derivation with a different HTML parser, clean re-exec\n" +
      "VERDICT: PASS" });

  const provider = { model: "claude-opus" }; // different family than producer's gpt

  console.log("Test 1 — correlated verifier (re-runs producer's own inputs) → flagged + PASS refused");
  const r1 = await independentVerify({
    spec: "Filter the HTML, leaving untouched regions BYTE-IDENTICAL.",
    artifact: "<html>…produced…</html>",
    producerTrace,
    runAgent: correlatedRunAgent,
    provider: { model: "gpt-5.5" }, // SAME family as producer → guard must trip
  });
  assert(r1.guardFailures.includes("self-authored-adversarial-input"), "missing self-authored input is flagged");
  assert(r1.guardFailures.includes("different-family"), "same model-family is flagged");
  assert(r1.guardFailures.includes("orthogonal-route"), "same method (foreign-scope) is flagged");
  assert(r1.admissible === false, "correlated verifier is NOT admissible");
  assert(r1.verdict === VERDICT.ABSTAIN, "its PASS is DOWNGRADED to ABSTAIN (false-PASS refused)");
  assert(r1.independenceScore < 0.5, `low independenceScore (${r1.independenceScore})`);

  console.log("Test 2 — independent verifier (own inputs, orthogonal method, diff family) → admitted PASS");
  const r2 = await independentVerify({
    spec: "Filter the HTML, leaving untouched regions BYTE-IDENTICAL.",
    artifact: "<html>…produced…</html>",
    producerTrace,
    runAgent: independentRunAgent,
    provider,
  });
  assert(r2.guardFailures.length === 0, "no guard failures");
  assert(r2.admissible === true, "independent verifier IS admissible");
  assert(r2.verdict === VERDICT.PASS, "its PASS is ADMITTED");
  assert(r2.independenceScore >= 0.9, `high independenceScore (${r2.independenceScore})`);

  console.log("Test 3 — DETERMINISM: error-correlation gate (ρ̂) refuses a high-ρ panel even with clean guards");
  // Even a guard-clean PASS must be refused if measured error-correlation is high.
  const highRhoPairs = [[true, true], [true, true], [false, false], [true, true], [false, false], [true, true]];
  const rho = errorCorrelationQ(highRhoPairs);
  assert(rho !== null && rho > 0.5, `ρ̂ measured high (${rho})`);
  const r3 = await independentVerify({
    spec: "x", artifact: "y", producerTrace,
    runAgent: independentRunAgent, provider,
    opts: { calibrationPairs: highRhoPairs, panelSize: 9 },
  });
  assert(r3.rhoTooHigh === true || r3.guardFailures.length > 0, "high ρ̂ marks the panel non-admissible");
  assert(r3.verdict === VERDICT.ABSTAIN, "high-ρ̂ PASS is refused (BVC law: ~0 bits of evidence)");

  console.log("Test 4 — n_eff correction: 9 same-family judges collapse below 2 effective votes");
  const nEff = effectiveVotes(9, 0.8);
  assert(nEff < 2, `n_eff(9, ρ=0.8) = ${nEff.toFixed(2)} < 2 ("Nine Judges, Two Effective Votes")`);

  console.log("Test 5 — a refutation (FAIL) passes through as producer-independent evidence");
  const failRunAgent = async () => ({ content: "ADV_INPUT: <BR/>\nMETHOD: different parser\nVERDICT: FAIL: byte changed on <BR/>" });
  const r5 = await independentVerify({ spec: "preserve bytes", artifact: "z", producerTrace, runAgent: failRunAgent, provider });
  assert(r5.verdict === VERDICT.FAIL && r5.refutation, "FAIL + refutation reason is surfaced");

  console.log("Test 6 — TRIPWIRE: reading the producer's trace voids independence");
  const r6 = await independentVerify({
    spec: "x", artifact: "y", producerTrace,
    opts: { verifierEvidence: { modelId: "claude", method: "diff", adversarialInputs: ["edge1"], inputs: ["edge1"], readProducerTrace: true, rawVerdict: { verdict: "PASS", reason: "" } } },
  });
  assert(r6.guardFailures.includes("trace-firewall"), "trace-firewall trips when producerTrace was read");
  assert(r6.verdict === VERDICT.ABSTAIN, "trace-reading PASS is refused");

  console.log(failures === 0 ? "\nALL PASS — principle proven: correlated verification cannot certify; only demonstrated independence can.\n" : `\n${failures} ASSERTION(S) FAILED\n`);
  return failures;
}

// main-module check (ESM): run the self-test when invoked directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  selfTest().then((f) => process.exit(f === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(1); });
}
