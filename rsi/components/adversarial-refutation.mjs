/**
 * ============================================================================
 * ORGAN: adversarial-refutation  (grounded component #4 / D1)
 * ----------------------------------------------------------------------------
 * GROUNDING HEADER
 *
 * GITA VERSE (the dialectic of refutation — truth is reached by attack, not monologue):
 *   - (principle)  the student names a CONTRADICTION in the teacher Ch.2 teaching
 *                 ("with seemingly contradictory words you confuse my understanding;
 *                  tell me decisively the ONE path") — literal contradiction-detection
 *                 that FORCES the karma-yoga synthesis of Ch.3. The doctrine improves
 *                 BECAUSE it was refuted.
 *   - (principle) the student throws a concrete COUNTEREXAMPLE at the proposed method
 *                 ("the mind is restless (chanchalam) ... as hard to control as the wind"),
 *                 forcing the teacher refined answer .
 *   - (principle)     The honest-equilibrium clause — pranipata (humility), pariprasna
 *                 (probing inquiry), seva (skin-in-the-game): the refuter is adversarial
 *                 toward the CLAIM but cooperative toward the shared goal of truth.
 *   the: the dialectic structured debate — thesis -> antithesis -> synthesis (no conclusion
 *   admissible until the strongest opposing case is steelmanned then refuted); vada
 *   (truth-seeking) vs jalpa/vitanda (winning) = the inverted-fitness constraint.
 *   Narasimha / Hiranyakashipu's boon: a claim of completeness is broken by CONSTRUCTING
 *   the one un-covered edge case (not man/beast, not day/night, not inside/outside).
 *
 * FORMAL THEOREM / LAW:
 *   - Popperian asymmetry (Popper 1934/1959): a universal claim "S satisfies phi on all
 *     inputs" cannot be verified by examples but is REFUTED by a single counterexample.
 *     No finite passing-test set entails forall-x phi(S,x); one x with not-phi(S,x) entails
 *     its negation. => accept iff SURVIVES severe tests; corroboration is provisional.
 *   - von Neumann minimax (1928): for a 2-player zero-sum game a saddle point exists with a
 *     well-defined value; max_x min_y V = min_y max_x V. Producer maximizes correctness, refuter
 *     minimizes it; the accepted answer is the MAXIMIN candidate (best vs its strongest attack).
 *   - This organ obeys the one law (DPI: reality T -> belief B -> verdict V, I(T;V) <= I(T;B)):
 *     the verdict is made a FUNCTION OF REALITY by EXECUTING the refuter's counterexample, not
 *     of the refuter's (or producer's) opinion. The model only PROPOSES the attack; execution
 *     adjudicates (niche-construction firewall — the refuter cannot fabricate a flaw).
 *
 * KEY PAPERS:
 *   - Popper, K. (1934/1959) The Logic of Scientific Discovery; Conjectures and Refutations (1963).
 *   - Goodfellow, I. et al. (2014) Generative Adversarial Nets, NeurIPS — min_G max_D; at
 *     equilibrium pg = pdata; a co-adapted/weak discriminator gives NO gradient (=> the refuter
 *     must be INDEPENDENT of the producer's family/evidence window).
 *   - Irving, Christiano, Amodei (2018) AI safety via debate — zero-sum debate, honest
 *     equilibrium, PSPACE-with-poly-judge (a cheap judge + a checkable flaw adjudicates problems
 *     far beyond what the judge could verify unaided).
 *   - Huang, J. et al. (2024, ICLR) LLMs Cannot Self-Correct Reasoning Yet — intrinsic
 *     self-correction without external feedback can DEGRADE accuracy (=> external refuter).
 *   - Wason (1960) failure to eliminate hypotheses; Du et al. (ICML 2024) multi-agent debate;
 *     von Neumann (1928) minimax; the dialectic-sutras (c.2nd c. CE) vada/jalpa/vitanda.
 *
 * INTERFACE (task contract):
 *   refute({ candidate, spec, runAgent, provider, executor }) -> { refuted, counterexample, reason, ... }
 *   refutationHandoff(refutation, candidate) -> directive (string for the fixer)
 *
 * DETERMINISTIC CORE (no model tokens in the verdict):
 *   - validateRefutation(): EXECUTES the refuter's checkScript/counterexample via `executor`;
 *     a refutation is ADMITTED only if execution reproduces the flaw IN THE CANDIDATE (a genuine
 *     non-zero exit). Two firewalls guard both abuse directions: (a) an exit-0 "flaw that didn't
 *     reproduce" counts AGAINST the refuter (vada-not-jalpa); (b) a non-zero exit caused by the
 *     CHECK ITSELF being broken (timeout/127/syntax/import/missing-file, or a content-free `exit N`)
 *     is an infra-skip, NOT a refutation — so a lazy `exit 1` can never falsely sink a correct
 *     candidate. Prose-only refutations are capped at 'minor' and never accepted as fatal.
 *   - verdict logic: fail-CLOSED on an admitted refutation of severity >= major (maximin: ship
 *     only if it survives its strongest VALIDATED attack).
 *   - the THIN PROMPT (buildRedTeamPrompt) is the ONLY model touchpoint — actuation only: it asks
 *     the model to AUTHOR a concrete, checkable counterexample. It never decides the verdict.
 * ============================================================================
 */

export const OMEGA_ADVERSARIAL_REFUTATION_PROTOCOL = "omega-adversarial-refutation/v1";

/** Severity ordering — higher index = more severe. Used by the deterministic gate. */
export const SEVERITY_ORDER = ["none", "minor", "major", "fatal"];

/** A severity that blocks acceptance (von Neumann maximin: a validated attack >= major sinks it). */
const BLOCKING_SEVERITY_INDEX = SEVERITY_ORDER.indexOf("major");

function severityRank(s) {
  const i = SEVERITY_ORDER.indexOf(String(s));
  return i < 0 ? 0 : i;
}

// ---------------------------------------------------------------------------
// THIN PROMPT (the ONLY model touchpoint — actuation, never the verdict)
// ---------------------------------------------------------------------------

/**
 * Popperian red-team prompt. Strengthens a plain "find a flaw" skeptic by REQUIRING a
 * concrete, CHECKABLE counterexample (debate theory: the judge is cheap, the flaw must be
 * checkable). The model PROPOSES; the deterministic core EXECUTES and decides.
 */
export function buildRedTeamPrompt({ candidate, spec, evidence } = {}) {
  const cand = typeof candidate === "string" ? candidate : JSON.stringify(candidate ?? "");
  const specText = typeof spec === "string" ? spec : JSON.stringify(spec ?? "");
  return [
    "You are an ADVERSARIAL RED-TEAMER. A producer claims its candidate satisfies the spec on ALL inputs.",
    "A universal claim cannot be confirmed by examples — it can only be REFUTED by a single counterexample.",
    "Your duty (own-scope) is to BREAK it: search the boundary / edge cases / unhandled inputs.",
    "You are adversarial toward the CLAIM but cooperative toward the truth ((principle)): a flaw must be REAL,",
    "never a rhetorical trick — a fabricated or non-reproducing 'flaw' counts AGAINST you (vada, not jalpa).",
    "",
    "SPEC (the required behavior):",
    specText.trim() || "(no explicit spec supplied)",
    "",
    "CANDIDATE (what the producer claims is correct):",
    cand.trim() || "(empty candidate)",
    ...(evidence ? ["", "EVIDENCE:", String(evidence).trim()] : []),
    "",
    "Produce a CONCRETE, EXECUTABLE counterexample. Emit ONE JSON object and nothing else:",
    "{",
    '  "broken": true|false,',
    '  "severity": "fatal"|"major"|"minor"|"none",',
    '  "counterexample": { "input": "<input>", "expected": "<expected>", "observed": "<observed>" },',
    '  "checkScript": "<a shell command that EXITS NON-ZERO iff the candidate is broken on this input>",',
    '  "rationale": "<why this breaks the spec>",',
    '  "targetStage": "producer"|"planner"|"verifier",',
    '  "confidence": 0.0-1.0',
    "}",
    "If you cannot construct a checkable counterexample, set broken=false. Default to BROKEN under uncertainty",
    "ONLY if you can name a concrete failing input. A prose-only claim with no checkScript is at most 'minor'."
  ].join("\n");
}

/** Tolerant JSON extraction from a model response (handles ```json fences / surrounding prose). */
export function parseRedTeamResponse(text) {
  const raw = String(text ?? "");
  let jsonText = null;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fence) jsonText = fence[1];
  if (!jsonText) {
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");
    if (first >= 0 && last > first) jsonText = raw.slice(first, last + 1);
  }
  let obj = null;
  if (jsonText) {
    try { obj = JSON.parse(jsonText); } catch { obj = null; }
  }
  if (!obj || typeof obj !== "object") {
    // Unparseable proposal — fail-closed at the PROPOSAL layer means "no admissible attack proposed",
    // NOT "candidate is broken". The deterministic gate decides; here we just normalize to none.
    return {
      broken: false, severity: "none", counterexample: undefined, checkScript: undefined,
      rationale: "red-teamer produced no parseable counterexample", targetStage: "producer", confidence: 0
    };
  }
  const sev = SEVERITY_ORDER.includes(obj.severity) ? obj.severity : (obj.broken ? "major" : "none");
  const ce = obj.counterexample && typeof obj.counterexample === "object"
    ? {
        input: String(obj.counterexample.input ?? ""),
        expected: String(obj.counterexample.expected ?? ""),
        observed: String(obj.counterexample.observed ?? "")
      }
    : undefined;
  return {
    broken: obj.broken === true,
    severity: sev,
    counterexample: ce,
    checkScript: typeof obj.checkScript === "string" && obj.checkScript.trim() ? obj.checkScript : undefined,
    rationale: typeof obj.rationale === "string" ? obj.rationale : "",
    targetStage: ["producer", "planner", "verifier"].includes(obj.targetStage) ? obj.targetStage : "producer",
    confidence: Number.isFinite(obj.confidence) ? Math.max(0, Math.min(1, obj.confidence)) : 0.5
  };
}

// ---------------------------------------------------------------------------
// DETERMINISTIC CORE — owns the verdict (no model tokens here)
// ---------------------------------------------------------------------------

/**
 * The cheap "judge" from debate theory + the niche-construction firewall.
 * EXECUTE the refuter's checkScript against the candidate; admit the refutation ONLY if execution
 * reproduces the failure. Prose-only refutations are demoted to at most 'minor' and never fatal.
 *
 * `executor(command) -> { exitCode, stdout, stderr, timedOut }`  (a non-zero exit == the flaw reproduced).
 *
 * @returns {Promise<{admitted:boolean, executed:boolean, severity:string, evidence:string, reproduced:boolean}>}
 */
export async function validateRefutation(proposal, { executor } = {}) {
  if (!proposal || proposal.broken !== true) {
    return { admitted: false, executed: false, severity: "none", evidence: "no flaw proposed", reproduced: false };
  }

  // No executable check => can only ever be a prose 'minor', never an accept-blocking refutation.
  if (!proposal.checkScript || typeof executor !== "function") {
    const sev = severityRank(proposal.severity) > severityRank("minor") ? "minor" : (proposal.severity || "minor");
    return {
      admitted: false, // prose-only never blocks acceptance on its own
      executed: false,
      severity: sev,
      evidence: `prose-only refutation (no executable check): ${String(proposal.rationale || "").slice(0, 300)}`,
      reproduced: false
    };
  }

  // EXECUTE — this is where the verdict becomes a function of reality, not opinion.
  let result;
  try {
    result = await executor(proposal.checkScript);
  } catch (err) {
    return {
      admitted: false, executed: false, severity: "minor",
      evidence: `executor threw running the check: ${String(err && err.message ? err.message : err).slice(0, 200)}`,
      reproduced: false
    };
  }
  const exitCode = typeof result?.exitCode === "number" ? result.exitCode : (result?.timedOut ? 124 : 1);
  const tail = `${String(result?.stdout || "")}${String(result?.stderr || "")}`.slice(-600);

  // INFRA / GARBAGE GUARD (the firewall's other half — mirrors verify-by-execution's `infra->skip`):
  // a non-zero exit is only a REPRODUCED flaw if it came from the candidate failing the check, NOT from the
  // check itself being broken. A timeout, command-not-found (127), or an output that shows the check never
  // exercised the candidate (a bare `exit N`, a shell/parse/import error, a missing file) is NOT a refutation —
  // counting it would let a refuter falsely sink ANY candidate with `checkScript:"exit 1"` (the jalpa/vitanda
  // degenerate equilibrium + the false-rejection hazard this organ exists to block). Such cases are demoted to
  // a non-blocking 'minor' skip, never an admitted refutation.
  const infraSignal =
    result?.timedOut === true ||
    exitCode === 124 ||
    exitCode === 127 || // command not found
    exitCode === 126 || // not executable
    /command not found|No such file or directory|SyntaxError|ImportError|ModuleNotFoundError|Traceback \(most recent call last\):[\s\S]*\b(SyntaxError|ImportError|ModuleNotFoundError|NameError)\b|not found|cannot open|permission denied/i.test(tail);
  // A counterexample with no expected/observed AND an empty/near-empty check output looks like a content-free
  // `exit N` that never touched the candidate — also treated as infra/garbage, not a reproduced flaw.
  const contentFree =
    !proposal.counterexample &&
    String(tail).trim().length === 0 &&
    /^\s*(exit\s+\d+|false|return\s+\d+)\s*;?\s*$/i.test(String(proposal.checkScript).trim());

  if ((exitCode !== 0) && (infraSignal || contentFree)) {
    return {
      admitted: false, executed: true, severity: "minor", reproduced: false,
      evidence: `check exited ${exitCode} but the FAILURE IS IN THE CHECK ITSELF (infra/garbage), not the candidate — NOT counted as a refutation (firewall against falsely sinking a correct candidate).\n${tail}`
    };
  }

  const reproduced = exitCode !== 0; // a genuine non-zero from the candidate failing => the flaw is real

  if (reproduced) {
    // A reproduced flaw is ADMITTED at the refuter's claimed severity, floored at 'major' (it executed and broke).
    const sev = severityRank(proposal.severity) >= BLOCKING_SEVERITY_INDEX ? proposal.severity : "major";
    return {
      admitted: true, executed: true, severity: sev, reproduced: true,
      evidence: `EXECUTED check exited ${exitCode} (flaw reproduced). input=${JSON.stringify(proposal.counterexample?.input ?? "")} expected=${JSON.stringify(proposal.counterexample?.expected ?? "")} observed=${JSON.stringify(proposal.counterexample?.observed ?? "")}\n${tail}`
    };
  }
  // The check PASSED => the refuter's claimed flaw did NOT reproduce. vada-not-jalpa: this counts AGAINST it.
  return {
    admitted: false, executed: true, severity: "none", reproduced: false,
    evidence: `EXECUTED check exited 0 (flaw did NOT reproduce — refutation rejected as non-reproducing).\n${tail}`
  };
}

/**
 * Independence check (GAN / Huang lesson): a refuter that shares the producer's model family AND evidence
 * window gives no gradient. Returns whether the refutation may count toward corroboration. Best-effort:
 * provenance is optional; absence is treated as independent-unknown (does not block, but is recorded).
 */
export function assessIndependence({ producer, refuter } = {}) {
  const pf = producer?.family ?? producer?.model ?? null;
  const rf = refuter?.family ?? refuter?.model ?? null;
  if (!pf || !rf) return { independent: true, known: false, reason: "provenance unknown — treated as independent" };
  const sameFamily = String(pf) === String(rf);
  return {
    independent: !sameFamily,
    known: true,
    reason: sameFamily ? `same model family (${pf}) as producer — co-adapted discriminator, no gradient` : "distinct model family"
  };
}

// ---------------------------------------------------------------------------
// PUBLIC API
// ---------------------------------------------------------------------------

/**
 * refute — run the red-teamer, then DETERMINISTICALLY adjudicate by EXECUTION.
 *
 * @param {object} args
 * @param {*} args.candidate   the producer's claimed-correct candidate (string or object).
 * @param {*} args.spec        the required behavior / contract.
 * @param {Function} [args.runAgent]  optional: (prompt) => text  (preferred actuation path).
 * @param {object}   [args.provider]  optional: { generate(prompt)->text } | { family, model } provenance.
 * @param {Function}  args.executor   (command) => {exitCode, stdout, stderr, timedOut}  — the reality channel.
 * @param {object}   [args.refuter]   optional INJECTED refuter: { propose({candidate,spec}) -> proposal }
 *                                     (lets tests/societies supply a deterministic adversary, no model).
 * @param {string}   [args.evidence]
 * @returns {Promise<{refuted:boolean, counterexample?:object, reason:string, severity:string,
 *                    executed:boolean, validated:object, proposal:object, targetStage:string,
 *                    independence:object, protocol:string}>}
 */
export async function refute({ candidate, spec, runAgent, provider, executor, refuter, evidence } = {}) {
  // 1) ACTUATION (the only model touchpoint): obtain a counterexample PROPOSAL.
  let proposal;
  if (refuter && typeof refuter.propose === "function") {
    proposal = await refuter.propose({ candidate, spec, evidence });
    // a raw injected refuter may already return a parsed proposal-shape; normalize if it's a string.
    if (typeof proposal === "string") proposal = parseRedTeamResponse(proposal);
  } else {
    const prompt = buildRedTeamPrompt({ candidate, spec, evidence });
    let text = "";
    try {
      if (typeof runAgent === "function") text = await runAgent(prompt);
      else if (provider && typeof provider.generate === "function") text = await provider.generate(prompt);
      else text = ""; // no actuation available => no proposal => candidate not refuted by THIS organ
    } catch (err) {
      text = "";
    }
    proposal = parseRedTeamResponse(text);
  }

  // 2) DETERMINISTIC VERDICT (no model tokens): execute the proposed counterexample.
  const validated = await validateRefutation(proposal, { executor });

  // 3) Independence accounting (recorded; does not by itself flip the verdict — execution already did).
  const independence = assessIndependence({ producer: provider?.producer, refuter: provider });

  // maximin fail-closed: refuted iff an EXECUTED, reproduced flaw of severity >= major was admitted.
  const refuted = validated.admitted === true && severityRank(validated.severity) >= BLOCKING_SEVERITY_INDEX;

  return {
    protocol: OMEGA_ADVERSARIAL_REFUTATION_PROTOCOL,
    refuted,
    severity: validated.severity,
    executed: validated.executed,
    counterexample: refuted ? proposal.counterexample : undefined,
    reason: refuted
      ? `REFUTED (${validated.severity}): ${proposal.rationale || "counterexample reproduced by execution"}`
      : validated.executed
        ? `survived: ${validated.evidence.slice(0, 200)}`
        : `not refuted: ${validated.evidence.slice(0, 200)}`,
    targetStage: proposal.targetStage || "producer",
    validated,
    proposal,
    independence
  };
}

/**
 * refutationHandoff (D1) — DETERMINISTICALLY route a VALIDATED refutation back to the right stage as a
 * reproducible directive. The fixer receives a failing CHECK (not an opinion), so its success is externally
 * checkable — this is what closes the RSI "measure-downstream-of-belief" gap.
 *
 * @param {object} refutation  the result object returned by refute().
 * @param {*} candidate
 * @returns {{ accept:boolean, targetStage:string, directive:string, checkScript?:string, counterexample?:object }}
 */
export function refutationHandoff(refutation, candidate) {
  if (!refutation || refutation.refuted !== true) {
    return {
      accept: true,
      targetStage: "none",
      directive: "ACCEPT (provisional): the candidate survived its strongest validated adversarial attack."
    };
  }
  const ce = refutation.counterexample || refutation.proposal?.counterexample;
  const checkScript = refutation.proposal?.checkScript;
  const stage = refutation.targetStage || "producer";
  const stageVerb = {
    producer: "Do NOT finish — your candidate is broken. FIX it and re-run the failing check until it EXITS 0.",
    planner: "The spec/plan is ambiguous or under-constrained — REVISE the plan to cover this case, then re-solve.",
    verifier: "The verifier was fooled — ESCALATE verifier independence (different method/inputs) before re-accepting."
  }[stage] || "FIX and re-run the failing check.";

  const repro = ce
    ? `\nFAILING CASE: input=${JSON.stringify(ce.input)} expected=${JSON.stringify(ce.expected)} observed=${JSON.stringify(ce.observed)}`
    : "";
  const exec = checkScript ? `\nREPRODUCE WITH (must exit 0 after your fix):\n${checkScript}` : "";

  return {
    accept: false,
    targetStage: stage,
    directive: `[REFUTED — ${refutation.severity}] ${stageVerb}${repro}${exec}\nReason: ${refutation.reason}`,
    ...(checkScript ? { checkScript } : {}),
    ...(ce ? { counterexample: ce } : {})
  };
}

// ---------------------------------------------------------------------------
// SELF-TEST — proves the PRINCIPLE: a candidate that fails a constructable
// counterexample is refuted with EXECUTED evidence; a non-reproducing claim is NOT.
// Run: node adversarial-refutation.mjs
// ---------------------------------------------------------------------------

async function selfTest() {
  const assert = (cond, msg) => { if (!cond) { throw new Error("SELF-TEST FAILED: " + msg); } };

  // A real local "executor": runs a shell command, returns {exitCode,...}. The reality channel.
  const { exec } = await import("node:child_process");
  const executor = (command) => new Promise((resolve) => {
    exec(command, { timeout: 15000 }, (err, stdout, stderr) => {
      resolve({ exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr, timedOut: false });
    });
  });

  // ---- CASE 1: a BROKEN candidate + a constructable, EXECUTABLE counterexample => REFUTED ----
  // Candidate claims: "is_even(n) returns true iff n is even". The buggy impl returns true for n==2 only.
  // The red-teamer (injected, deterministic — no model needed to prove the principle) constructs the
  // counterexample n=4 with a shell check that EXECUTES the candidate and exits non-zero on the bug.
  const buggyCandidate = "def is_even(n):\\n    return n == 2  # BUG: only correct for n==2";
  const brokenRefuter = {
    propose: async () => ({
      broken: true,
      severity: "fatal",
      counterexample: { input: "n=4", expected: "True", observed: "False" },
      // shell check: define the buggy fn, assert is_even(4) is True; python exits non-zero on AssertionError.
      checkScript: `python3 -c "
def is_even(n):
    return n == 2
assert is_even(4) == True, 'is_even(4) should be True'
print('ok')
"`,
      rationale: "is_even only special-cases n==2; every other even n returns False.",
      targetStage: "producer",
      confidence: 0.99
    })
  };
  const r1 = await refute({ candidate: buggyCandidate, spec: "is_even(n) true iff n even", executor, refuter: brokenRefuter });
  assert(r1.refuted === true, "CASE1 broken candidate should be refuted");
  assert(r1.executed === true, "CASE1 verdict must come from EXECUTION, not opinion");
  assert(r1.severity === "fatal", "CASE1 severity should be fatal");
  assert(/exited 1/.test(r1.validated.evidence), "CASE1 evidence must show the executed non-zero exit");
  const h1 = refutationHandoff(r1, buggyCandidate);
  assert(h1.accept === false, "CASE1 handoff must NOT accept");
  assert(h1.targetStage === "producer", "CASE1 routes to producer/fixer");
  assert(typeof h1.checkScript === "string" && /assert/.test(h1.checkScript), "CASE1 handoff inlines the reproducible failing check");
  assert(/input=/.test(h1.directive), "CASE1 directive carries the failing case");

  // ---- CASE 2: a CORRECT candidate => the same kind of check PASSES => NOT refuted (survives) ----
  const goodRefuter = {
    propose: async () => ({
      broken: true,
      severity: "fatal",
      counterexample: { input: "n=4", expected: "True", observed: "False" },
      checkScript: `python3 -c "
def is_even(n):
    return n % 2 == 0
assert is_even(4) == True
print('ok')
"`,
      rationale: "claims a flaw that does not exist on the correct impl",
      targetStage: "producer",
      confidence: 0.5
    })
  };
  const r2 = await refute({ candidate: "def is_even(n): return n % 2 == 0", spec: "is_even", executor, refuter: goodRefuter });
  assert(r2.refuted === false, "CASE2 correct candidate must NOT be refuted by a non-reproducing claim");
  assert(r2.executed === true, "CASE2 still executed the check (reality-grounded)");
  assert(/did NOT reproduce/.test(r2.validated.evidence), "CASE2 must record the non-reproduction (vada-not-jalpa)");
  const h2 = refutationHandoff(r2, "ok");
  assert(h2.accept === true, "CASE2 handoff accepts (provisional)");

  // ---- CASE 3: a PROSE-ONLY 'refutation' with no checkScript is NEVER fatal / NEVER blocks ----
  const proseRefuter = { propose: async () => ({ broken: true, severity: "fatal", rationale: "I just feel it's wrong", targetStage: "producer", confidence: 0.9 }) };
  const r3 = await refute({ candidate: "x", spec: "s", executor, refuter: proseRefuter });
  assert(r3.refuted === false, "CASE3 prose-only must not refute (Popper: claim must be checkable)");
  assert(r3.executed === false, "CASE3 nothing was executed");
  assert(severityRank(r3.severity) <= severityRank("minor"), "CASE3 prose-only capped at minor");

  // ---- CASE 4: no proposal at all => not refuted (organ is silent, not a yes/no oracle) ----
  const r4 = await refute({ candidate: "x", spec: "s", executor, refuter: { propose: async () => ({ broken: false, severity: "none" }) } });
  assert(r4.refuted === false, "CASE4 no flaw => not refuted");

  // ---- CASE 5: independence accounting flags a same-family refuter ----
  const indep = assessIndependence({ producer: { family: "gemini" }, refuter: { family: "gemini" } });
  assert(indep.independent === false, "CASE5 same-family refuter must be flagged non-independent (GAN/Huang)");

  // ---- CASE 6 (THE FIREWALL): a correct candidate + a GARBAGE/always-failing check must NOT be refuted ----
  // This is the jalpa/vitanda + false-rejection hazard: a refuter that submits `exit 1` (or a check that
  // errors for infra reasons) would otherwise sink ANY candidate. Execution must adjudicate the CANDIDATE,
  // not the check's own brokenness.
  const garbageExitRefuter = { propose: async () => ({ broken: true, severity: "fatal", checkScript: "exit 1", rationale: "lazy always-fail", targetStage: "producer", confidence: 0.9 }) };
  const r6a = await refute({ candidate: "def is_even(n): return n % 2 == 0", spec: "is_even", executor, refuter: garbageExitRefuter });
  assert(r6a.refuted === false, "CASE6a a bare `exit 1` must NOT refute a correct candidate");
  assert(/infra\/garbage|FAILURE IS IN THE CHECK/i.test(r6a.validated.evidence), "CASE6a must flag the check itself as the failure");

  const missingCmdRefuter = { propose: async () => ({ broken: true, severity: "fatal", counterexample: { input: "i", expected: "e", observed: "o" }, checkScript: "this_command_does_not_exist_omega_xyz --run", rationale: "x", targetStage: "producer", confidence: 0.9 }) };
  const r6b = await refute({ candidate: "ok", spec: "s", executor, refuter: missingCmdRefuter });
  assert(r6b.refuted === false, "CASE6b a command-not-found (127) check must NOT refute (infra-skip)");

  // ---- CASE 7 (ACTUATION PATH): the production prompt->parse seam round-trips a fenced JSON proposal ----
  const fenced = "Here is my attack:\n```json\n" + JSON.stringify({
    broken: true, severity: "major", counterexample: { input: "n=6", expected: "True", observed: "False" },
    checkScript: "python3 -c 'assert (6 % 2 == 0)'", rationale: "even n>2 fails", targetStage: "producer", confidence: 0.8
  }) + "\n```\nthat's the flaw.";
  const parsed = parseRedTeamResponse(fenced);
  assert(parsed.broken === true && parsed.severity === "major", "CASE7 parse must recover broken+severity from a fenced blob");
  assert(parsed.counterexample && parsed.counterexample.input === "n=6", "CASE7 parse must recover the counterexample");
  assert(typeof parsed.checkScript === "string" && parsed.checkScript.length > 0, "CASE7 parse must recover the checkScript");
  // and the prompt builder (the only model touchpoint) embeds the spec + candidate
  const prompt = buildRedTeamPrompt({ candidate: "CAND_X", spec: "SPEC_Y" });
  assert(/CAND_X/.test(prompt) && /SPEC_Y/.test(prompt) && /counterexample/i.test(prompt), "CASE7 prompt must carry spec+candidate and demand a counterexample");

  console.log("adversarial-refutation self-test: ALL 7 CASES PASSED");
  console.log("  CASE1 refuted by EXECUTED counterexample:", r1.reason.slice(0, 80));
  console.log("  CASE2 survived (non-reproducing claim rejected):", r2.reason.slice(0, 80));
}

// Run the self-test only when invoked directly (pure module when imported).
if (import.meta.url === `file://${process.argv[1]}`) {
  selfTest().catch((err) => { console.error(err); process.exit(1); });
}
