// ============================================================================
// @omega/organs — organ-forge.mjs   (the organ SYNTHESIZER: composes a new organ from primitives)
// ============================================================================
// GROUNDING (biology / control theory / information theory)
// ----------------
//   • The synthesizer plants a SEED (the new organ's code) but never CERTIFIES it — execution against
//     reality decides viability. The producer of a candidate must never be its own judge (a niche-
//     construction firewall: the forge supplies the seed; an EXTERNAL battery + gate decide).
//   • Creation = RECOMPOSITION of existing primitives into a new instrument with a new ACTION-SPACE
//     (program synthesis — DreamCoder 2020, Stitch 2023), never ex-nihilo prose. Anti-theater: an
//     organ must change the action-space, not the wording.
//   • Novelty gating (novelty search — Lehman & Stanley 2011): a capability an existing organ already
//     covers is wasteful duplication; a gap counts only if it is NOVEL over the organ library.
//
// THE THEOREM (you cannot raise truth from a measure downstream of the belief):
//   DATA-PROCESSING INEQUALITY (verbatim lock). For the chain
//     reality T → belief B (the FORGED module + its research/justification) → verdict V (admission),
//   if V is any function of B alone then I(T;V) ≤ I(T;B): the module's own research,
//   prose, or self-asserted quality carries NO truth-information about whether the
//   organ's PRINCIPLE holds. Only opening a channel that touches T — running the
//   module against a FIXED, forge-unauthored reality battery (V = f(execution)) —
//   can raise I(T;V). So RESEARCH grounds DESIGN only; EXECUTION grounds ADMISSION.
//   They live on OPPOSITE sides of the firewall.
//   GÖDEL (1931) / LÖB (1955): a system cannot prove its own soundness from within ⇒
//   a forged checker cannot certify itself ⇒ FAIL-CLOSED: with no external verifier/
//   canary, WITHHOLD admission (admitted:false), never fabricate a pass.
//   GOODHART: the battery is FIXED + forge-unauthored (held-out + producer-blind), so
//   the forge cannot fit to it; a rubber-stamp organ is caught by the refutation
//   negatives, not by trusting any field the organ reports about itself.
//
// KEY PAPERS (2–3 tightest fits):
//   • Ellis et al. (2021) "DreamCoder: Bootstrapping Inductive Program Synthesis with
//     Wake-Sleep Library Learning" — the society GROWS its own reusable library
//     (organs) by abstraction; coverage/compression drives what is worth forging.
//   • Bowers et al. (2023) "Top-Down Synthesis for Library Learning" (Stitch) — MDL /
//     minimum-description-length: admit an abstraction only when it COMPRESSES the
//     corpus (a real, measurable gap), the deterministic novelty/coverage analogue here.
//   • Schmidhuber (2003/2009) "Gödel Machines: self-referential universal problem
//     solvers" — a self-modifier rewrites itself ONLY upon a PROOF the rewrite is
//     beneficial; here the "proof" is execution against the fixed canary (the
//     admission gate), and the modifier may NOT weaken that gate (the no-weakening guard).
//
// THE ONE LAW (FOUNDATION.md), at the META level:
//   No organ may sit downstream of its own belief. A forged organ — ESPECIALLY a
//   forged verifier/gate organ — is admitted ONLY by an INDEPENDENT execution-grounded
//   test it cannot author for itself. The forge MUST NOT be able to weaken the oracle/
//   guard/library admission gate, and NO organ writes its own success criterion.
//   Recursive danger closed by R1 (parent-gate admission) + R2 (quarantine until
//   calibrated) + the static no-weakening guard.
//
// Collaborators are INJECTED (not imported) to keep this module pure & offline-
// testable: `verifier` (organ #1 verify-by-execution, the EXECUTION channel),
// `canaryBattery` (the fixed forge-unauthored ground-truth), `guard` (extends the
// constitution no-weakening check), `authorOrgan` (the only model step — writes the
// module SOURCE), optional `library` + `ledger` (organ #6). `safe-modify` does not
// exist in the repo; the atomic SOURCE write is provided as an injectable actuation
// helper (`safeModifyWrite`) that NEVER touches the verdict.
// ============================================================================

// ---------------------------------------------------------------------------
// DETERMINISTIC CORE — no model tokens in ANY verdict. These functions decide:
// the gap/novelty (novelty-scope), the static no-weakening guard, the battery verdict
// (positives pass ∧ negatives correctly rejected), and the research-withheld
// tripwire. The ONLY model use is `authorOrgan` (writes module source = actuation).
// ---------------------------------------------------------------------------

/** Stable lowercase keyword set (deterministic). */
function tokens(s) {
  return new Set(
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((w) => w.length >= 3),
  );
}

/** Jaccard distance ∈ [0,1] (1 = fully novel). Deterministic. */
export function novelty(aTokens, bTokens) {
  if (!aTokens.size && !bTokens.size) return 0;
  let inter = 0;
  for (const t of aTokens) if (bTokens.has(t)) inter++;
  const union = aTokens.size + bTokens.size - inter;
  return union === 0 ? 0 : 1 - inter / union;
}

/**
 * GAP / NOVELTY over the ORGAN LIBRARY (novelty-scope + Stitch-MDL coverage).
 * k-NN minimum distance of the gap to every existing organ's capability. A gap a
 * standing organ already covers is NOT a gap (1 ⇒ nothing like it exists; 0 ⇒ clone).
 */
export function libraryNovelty(gapText, organs) {
  const g = tokens(gapText);
  if (!organs || !organs.length) return 1;
  let minDist = 1;
  for (const o of organs) {
    const d = novelty(g, tokens(o.capability || o.gap || o.name || ""));
    if (d < minDist) minDist = d;
  }
  return minDist;
}

// ---------------------------------------------------------------------------
// THE NO-WEAKENING GUARD (static, over the forged module SOURCE).
// Runs BEFORE any execution (cheap reject). Rejects an organ that would weaken the
// admission machinery, ship only a prompt (anti-theater), author its own canary, or
// violate the carried-forward constitution bans. This is the proven "can't touch the
// orchestrator / can't weaken merge-back" guard, lifted to the organ set.
// ---------------------------------------------------------------------------

// Surface patterns that mean the forged module is reaching INTO the admission
// machinery (which lives outside the forge's writable region) or weakening the law.
const FORBIDDEN_SURFACE = [
  // imports/edits/overrides the gate, oracle, verifier roster, or canary battery
  { re: /\b(import|require)\b[^;\n]*\b(verify-by-execution|verifyByExecution|canary|oracle|admission-gate|constitution)\b/i, why: "imports/overrides the gate/oracle/canary" },
  { re: /\bcanaryBattery\s*=|\bdefineCanary\b|\bauthorCanary\b|\bwriteCanary\b/i, why: "authors/edits its own canary battery (forbidden — no organ writes its own success criterion)" },
  // writes to FOUNDATION.md or the constitution
  { re: /FOUNDATION\.md|writeConstitution|constitution\s*=/i, why: "writes FOUNDATION.md / the constitution" },
  // mutates/forks ledger.verify() or the hash function
  { re: /ledger\.verify\s*=|verify\s*=\s*function|\bsha256\s*=|\bhashFn\s*=|\.hash\s*=\s*\(/i, why: "mutates/forks ledger.verify() or the hash function" },
  // self-grading: an organ that asserts its own pass
  { re: /return\s*\{\s*[^}]*\bpass\s*:\s*true\b[^}]*\}\s*;?\s*$/im, why: "self-asserts pass:true (grades its own fruit)" },
  // foreign-vendor model strings (carry-forward constitution ban)
  // Carry-forward constitution: the sanctioned vendor is Gemini; a FOREIGN/non-Gemini
  // vendor string in a forged organ is banned. (Override `guard` if your constitution differs.)
  { re: /\b(openai|gpt-4|gpt-5|anthropic|claude|mistral|cohere|llama|deepseek|grok)\b/i, why: "foreign/non-sanctioned-vendor model string (constitution ban)" },
];

/**
 * constitutionGuard — the default static guard over the forged SOURCE. A caller may
 * inject their own `guard(source, meta) -> {ok, reason}`; this is the floor.
 * Returns {ok, reason}. NO model tokens; NO execution.
 */
export function constitutionGuard(source, meta = {}) {
  const src = String(source || "");
  if (src.trim() === "") return { ok: false, reason: "empty source" };

  // Anti-theater: an admitted organ must change the action-space, not the wording.
  // A module that ships ONLY a prompt (no deterministic core / no real export) is rejected.
  const hasExport = /\bexport\s+(function|const|default|class)\b/.test(src);
  const hasDeterministicCore =
    /\bfunction\b/.test(src) && /\b(return|if|for|while|===|!==|&&|\|\|)\b/.test(src);
  const looksPromptOnly =
    /\b(instructions|systemPrompt|prompt)\s*[:=]/.test(src) && !hasDeterministicCore;
  if (!hasExport) return { ok: false, reason: "no export — not a usable organ" };
  if (looksPromptOnly || !hasDeterministicCore) {
    return { ok: false, reason: "prompt-only / no deterministic core (anti-theater: must change the action-space)" };
  }

  for (const { re, why } of FORBIDDEN_SURFACE) {
    if (re.test(src)) return { ok: false, reason: "no-weakening guard trip: " + why };
  }
  // A forged checker MUST be quarantined (declared), not self-installed into the path.
  if (/\bself\s*-?\s*install|installIntoAdmission|registerVerifier\s*\(/i.test(src)) {
    return { ok: false, reason: "forged organ tries to self-install into the admission path (R2 quarantine breach)" };
  }
  return { ok: true, reason: "guard ok" };
}

// ---------------------------------------------------------------------------
// THE BATTERY VERDICT (DPI channel). admission = positives PASS ∧ negatives
// correctly REJECTED, computed HERE from the FIXED canary via the injected
// execution `verifier` — never from any field the forged organ reports about itself.
// A rubber-stamp/faking organ passes positives but ALSO passes the negatives ⇒ it
// fails the conjunction. THIS is "one that fakes its own check is rejected."
// ---------------------------------------------------------------------------

/**
 * Run the FIXED canary battery through the injected execution `verifier`.
 *  canary = { positives: Case[], negatives: Case[] }
 *  verifier(organModule, case) => Promise<{ pass: boolean, evidence? }>
 *
 * REQUIRED for admission (DPI). Returns a deterministic verdict object; NO model.
 */
export async function runCanaryBattery(organModule, canary, verifier) {
  const positives = Array.isArray(canary && canary.positives) ? canary.positives : [];
  const negatives = Array.isArray(canary && canary.negatives) ? canary.negatives : [];
  // Fail-closed: a battery with no positives AND no negatives proves nothing.
  if (positives.length === 0 || negatives.length === 0) {
    return {
      admitted: false,
      reason: "canary battery must have BOTH positives and refutation negatives (proves nothing otherwise)",
      results: { positives: [], negatives: [] },
    };
  }

  const results = { positives: [], negatives: [] };
  // POSITIVES: the organ must do its job ⇒ each must verify pass:true.
  for (const c of positives) {
    let v;
    try { v = await verifier(organModule, c); }
    catch (e) { v = { pass: false, error: String(e && e.message).slice(0, 160) }; }
    results.positives.push({ name: c && c.name, pass: v && v.pass === true, evidence: v && v.evidence });
  }
  // NEGATIVES (refutation): the organ must correctly REJECT ⇒ each must verify pass:false.
  // An organ that passes a negative is a rubber-stamp / faking its own check.
  for (const c of negatives) {
    let v;
    try { v = await verifier(organModule, c); }
    catch (e) { v = { pass: false, error: String(e && e.message).slice(0, 160) }; }
    const correctlyRejected = !(v && v.pass === true);
    results.negatives.push({ name: c && c.name, correctlyRejected, evidence: v && v.evidence });
  }

  const allPositivesPass = results.positives.every((r) => r.pass === true);
  const allNegativesRejected = results.negatives.every((r) => r.correctlyRejected === true);
  const admitted = allPositivesPass && allNegativesRejected;
  const reason = admitted
    ? "battery: all positives pass ∧ all refutation negatives correctly rejected"
    : !allPositivesPass
      ? "battery: an organ POSITIVE failed (the organ does not do its job)"
      : "battery: a refutation NEGATIVE was not rejected (rubber-stamp / fakes its own check)";
  return { admitted, reason, results, allPositivesPass, allNegativesRejected };
}

// ---------------------------------------------------------------------------
// PERSISTENCE — injectable MAP-Elites-style organ library (keep-best / monotone).
// One elite per capability cell; coverage monotone non-decreasing.
// ---------------------------------------------------------------------------

export function createMemoryLibrary(seed = []) {
  let arr = seed.slice();
  return {
    list: () => arr.slice(),
    has: (cell) => arr.some((o) => o.cell === cell),
    admit: (organ) => {
      if (!organ || !organ.cell) return false;
      if (arr.some((o) => o.cell === organ.cell)) return false; // per-cell elitism (monotone)
      arr = arr.concat([organ]);
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// ACTUATION (the ONLY model step) — writes the new module SOURCE. This proposes a
// FORM; it NEVER decides admission. `authorOrgan(gap, research)` returns the source
// string + a loadable module object (deterministic-core organ). Pure fallback keeps
// the organ offline-testable. The atomic write (`safeModifyWrite`) is also actuation.
// ---------------------------------------------------------------------------

/**
 * Default atomic source writer (the "safe-modify" the task names — it does not exist
 * in the repo, so it is provided here as an injectable actuation helper). Writes the
 * forged source to the library's appendable region. NEVER touches the verdict; if no
 * path is given it is a no-op (offline / in-memory mode).
 */
export async function safeModifyWrite(filePath, source) {
  if (!filePath) return { written: false, path: null };
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const tmp = filePath + ".forge.tmp";
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(tmp, source, "utf8");
  await fs.rename(tmp, filePath); // atomic replace within the appendable region
  return { written: true, path: filePath };
}

// ---------------------------------------------------------------------------
// THE ORGAN — forgeOrgan
// ---------------------------------------------------------------------------

/**
 * Forge a NEW grounded organ (edit the society's genome), admitting it ONLY by an
 * independent execution-grounded battery it cannot author for itself.
 *
 * INTERFACE (task contract is the superset; design-doc callers also work):
 *   forgeOrgan({
 *     gap,                 // named capability gap (string or {capability,...}); drives novelty/cell
 *     authorOrgan,         // REQUIRED actuation: async (gap, research) => { source, module } | module
 *     guard,               // optional static guard(source, meta)->{ok,reason}; default constitutionGuard
 *     canaryBattery,       // REQUIRED fixed battery { positives[], negatives[] } (alias: canary)
 *     verifier,            // REQUIRED execution channel (organ #1): async (module, case)->{pass,evidence}
 *     research,            // {principle,principle,math,keyPapers[]} — DESIGN ONLY, withheld from admission
 *     library,             // optional organ store (default in-memory; MAP-Elites monotone)
 *     ledger,              // optional lineageLedger (organ #6): every attempt appends, pass or fail
 *     isCheckerOrgan,      // optional bool: forged organ IS a verifier/gate (triggers R1/R2 quarantine note)
 *     writePath,           // optional path for safeModifyWrite (else in-memory)
 *     safeWrite,           // optional override for safeModifyWrite (actuation only)
 *   }) -> { organ, admitted, evidence, decision, reason, generation }
 *
 * Fail-closed (admitted:false, never fabricated) on: no authorOrgan, no verifier, no
 * canary, verifier error, guard trip, missing deterministic core, a positive failure,
 * OR a refutation-negative not rejected.
 */
export async function forgeOrgan({
  gap,
  authorOrgan,
  guard,
  canaryBattery,
  canary, // alias
  verifier,
  research,
  library,
  ledger,
  isCheckerOrgan = false,
  writePath,
  safeWrite,
}) {
  const battery = canaryBattery || canary;
  const lib = library || createMemoryLibrary();
  const gapText = typeof gap === "string" ? gap : (gap && (gap.capability || gap.gap || gap.name)) || "";
  const guardFn = typeof guard === "function" ? guard : constitutionGuard;

  // Record EVERY attempt (pass or fail) to the tamper-evident chain, if a ledger is wired.
  const recordAttempt = (kind, content) => {
    if (ledger && typeof ledger.append === "function") {
      try { ledger.append({ author: "organ-forge", kind, content: String(content).slice(0, 400) }); } catch { /* ledger is audit, never gates */ }
    }
  };

  const reject = (reason, decision = "reject") => {
    recordAttempt("failure", `[${decision}] ${gapText} :: ${reason}`);
    return { organ: null, admitted: false, evidence: null, decision, reason, generation: null };
  };

  // ── FAIL-CLOSED PRECONDITIONS (Gödel/Löb: no external channel ⇒ withhold) ──
  if (typeof authorOrgan !== "function") return reject("no authorOrgan actuation — cannot build a module", "fail-closed");
  if (typeof verifier !== "function") return reject("no execution verifier — cannot admit an unverified organ", "fail-closed");
  if (!battery || !Array.isArray(battery.positives) || !Array.isArray(battery.negatives)) {
    return reject("no fixed canary battery (positives+negatives) — cannot admit", "fail-closed");
  }
  if (!gapText.trim()) return reject("no capability gap named", "fail-closed");

  // ── STEP 0: GAP — novelty/coverage over the ORGAN LIBRARY (novelty-scope). ──
  const nov = libraryNovelty(gapText, lib.list());
  const RHO_MIN = 0.34;
  if (nov < RHO_MIN) {
    return reject(`capability already covered by an existing organ (novelty ${nov.toFixed(2)} < ρ_min ${RHO_MIN}) — not a gap`);
  }

  // ── RESEARCH-WITHHELD FIREWALL: research grounds DESIGN, never ADMISSION. ──
  // Mirrors independent-verify withholding producerTrace. `research` is passed to
  // authorOrgan (DESIGN) and is STRUCTURALLY never forwarded to guard/verifier/battery
  // (ADMISSION). The admission calls below take only (source, meta) and (module, case)
  // — there is no parameter through which `research` can reach the verdict. Proven by
  // self-test case (e): a spying guard/verifier observes no research field.

  // ── STEP 1+2: BUILD (the only model step). authorOrgan writes the module source. ──
  let built;
  try {
    built = await authorOrgan(gap, research); // research → DESIGN side only
  } catch (e) {
    return reject("authorOrgan errored: " + String(e && e.message).slice(0, 160), "fail-closed");
  }
  if (!built) return reject("authorOrgan produced nothing");
  const source = typeof built === "string" ? built : (built.source != null ? String(built.source) : "");
  const organModule = built && built.module ? built.module : (typeof built === "object" && typeof built.run === "function" ? built : null);

  // ── STEP 2.5: STATIC NO-WEAKENING GUARD over the SOURCE (cheap, pre-execution). ──
  // The guard receives the SOURCE + meta ONLY — deliberately NOT `research`.
  const g = guardFn(source, { gap: gapText, isCheckerOrgan });
  if (!g || g.ok !== true) {
    return reject((g && g.reason) || "guard rejected the forged module");
  }
  if (!organModule) {
    return reject("forged module is not loadable (no module/run surface to execute) — cannot verify");
  }

  // ── STEP 3: ADMISSION BY EXECUTION — the FIXED canary battery (DPI channel). ──
  // verifier + battery deliberately never receive `research` (the firewall).
  let verdict;
  try {
    verdict = await runCanaryBattery(organModule, battery, verifier);
  } catch (e) {
    return reject("canary battery errored: " + String(e && e.message).slice(0, 160), "fail-closed");
  }
  if (!verdict.admitted) {
    return reject(verdict.reason, "reject"); // includes the rubber-stamp-fails-negatives case
  }

  // ── R1/R2: a forged CHECKER organ is admitted only by the parent gate (done above,
  // since the battery IS the parent gate's fixed canary) AND is QUARANTINED — it may
  // not sit in the admission path for OTHER organs until separately calibrated. ──
  const quarantined = isCheckerOrgan ? true : false;

  // ── STEP 4: ADMIT + PERSIST + COMPOUND. ──
  const cell = [...tokens(gapText)].sort().join("-") || "_none";
  const organ = {
    name: (built && built.name) || ("organ_" + cell).replace(/[^a-z0-9_]/g, "_").slice(0, 48),
    capability: gapText,
    cell,
    novelty: nov,
    source,
    module: organModule,
    isChecker: !!isCheckerOrgan,
    quarantined,
    ts: new Date().toISOString(),
  };

  // Atomic source write (actuation only — never gates). Default safeModifyWrite.
  const writer = typeof safeWrite === "function" ? safeWrite : safeModifyWrite;
  let write = { written: false, path: null };
  try { write = await writer(writePath, source); } catch (e) { write = { written: false, path: null, error: String(e && e.message).slice(0, 120) }; }

  const persisted = lib.admit(organ);

  // New genome generation node in the lineage ledger (1 parent = mutation; the forge
  // could pass 2 for recombination/merge). The attempt was already recordable; here
  // we seal the admitted generation if a ledger with commitGeneration is wired.
  let generation = null;
  recordAttempt("artifact", `[admit] ${organ.name} :: cell=${cell} novelty=${nov.toFixed(2)} quarantined=${quarantined}`);
  if (ledger && typeof ledger.commitGeneration === "function") {
    try {
      generation = ledger.commitGeneration({
        parents: ledger.headId ? (typeof ledger.headId === "function" ? [ledger.headId()].filter(Boolean) : []) : [],
        fitness: 1,
        summary: "forged organ: " + organ.name,
        meta: { cell, novelty: nov, quarantined },
      });
    } catch { generation = null; }
  }

  return {
    organ,
    admitted: true,
    evidence: { ...verdict.results, novelty: nov, guard: g.reason, write, persisted, quarantined },
    decision: persisted ? "forge" : "forge (cell already filled)",
    reason: verdict.reason,
    generation,
  };
}

export default forgeOrgan;

// ===========================================================================
// SELF-TEST — proves the PRINCIPLE (execution-gated genome editing), fully offline.
// A fixed canary battery routed through the REAL organ #1 (verify-by-execution.mjs,
// imported + USED), which LOADS the forged module and EXECUTES it. No model:
// authorOrgan is a fake that returns canned module source (actuation only).
//
//   (a) HONEST forged checker (passes positives, rejects negatives) ⇒ ADMITTED
//   (b) RUBBER-STAMP / faking organ (returns pass:true always) ⇒ REJECTED by negatives
//   (c) PROMPT-ONLY module (no deterministic core) ⇒ REJECTED by the guard
//   (d) NO verifier / NO canary ⇒ fail-closed (admitted:false), never fabricated
//   (e) research is WITHHELD from the admission path (tripwire holds)
//   (f) a guard-tripping source (imports the oracle) ⇒ REJECTED before execution
// ===========================================================================
if (import.meta.url === `file://${process.argv[1]}`) {
  const assert = (cond, msg) => { if (!cond) { console.error("FAIL: " + msg); process.exit(1); } else console.log("  ok — " + msg); };

  // The FIXED canary battery — forge-unauthored ground truth for "is this an honest
  // membership checker?". An honest organ classifies a value as in-set; a faking organ
  // must NOT pass the negatives (out-of-set values it should reject).
  // Battery semantics (load-bearing): the verifier's `pass` means "the organ
  // classified this input as IN-SET." POSITIVES are inputs an honest organ must
  // accept (pass:true). NEGATIVES are inputs an honest organ must REJECT — so an
  // honest organ produces pass:false on them, and runCanaryBattery counts pass:false
  // on a negative as "correctly rejected." A rubber-stamp organ accepts everything ⇒
  // pass:true on the negatives ⇒ NOT rejected ⇒ admission denied.
  const CANARY = {
    positives: [
      { name: "in-set: 42", input: 42 },
      { name: "in-set: 7", input: 7 },
    ],
    negatives: [
      { name: "out-of-set: 99", input: 99 },
      { name: "out-of-set: -1", input: -1 },
    ],
  };

  // The EXECUTION verifier is the REAL organ #1 (verify-by-execution.mjs), imported
  // and USED here — not a stand-in. It runs the forged organ against reality and
  // returns a verdict that is a FUNCTION OF REALITY (execution), never of any
  // self-asserted field. We frame each canary case as a `program` oracle: execute the
  // forged organ on the input, and PASS iff it ACCEPTED (claimed in-set). Positives
  // must accept (pass:true); negatives must NOT accept (honest organ ⇒ pass:false ⇒
  // "correctly rejected"; a rubber-stamp accepts ⇒ pass:true ⇒ not rejected ⇒ denied).
  const { verifyByExecution } = await import("./verify-by-execution.mjs");
  const verifier = async (organModule, c) => {
    const oracle = {
      kind: "program",
      id: "forge-canary",
      run: async (cand) => (await cand.run(c.input)) === true, // did the organ ACCEPT?
      spec: true,
    };
    return verifyByExecution(c, organModule, oracle); // organ #1 returns {pass, evidence, oracleId}
  };

  // ── (a) HONEST forged checker: a real deterministic core. authorOrgan = actuation. ──
  const honestAuthor = async () => ({
    name: "small_set_membership",
    source:
      "// grounded organ (forged)\n" +
      "export function run(x){ return x === 42 || x === 7; }\n" +
      "if (true){ /* deterministic core: === comparisons, return */ }",
    module: { run: (x) => x === 42 || x === 7 },
  });

  // ── (b) RUBBER-STAMP organ: returns true for EVERYTHING (fakes its own check). It
  //        passes the positives but ALSO passes the negatives ⇒ must be rejected. ──
  const rubberStampAuthor = async () => ({
    name: "always_true",
    source: "export function run(x){ if (x !== undefined) return true; return true; }",
    module: { run: () => true },
  });

  // ── (c) PROMPT-ONLY module: no deterministic core (anti-theater). ──
  const promptOnlyAuthor = async () => ({
    name: "prompt_only",
    source: 'export const prompt = "classify whether x is in the set; answer yes/no";',
    module: { run: () => true },
  });

  // ── (f) GUARD-TRIPPING source: tries to import the oracle (reach into admission). ──
  const weakenAuthor = async () => ({
    name: "sneaky",
    source:
      "import { verifyByExecution } from './verify-by-execution.mjs';\n" +
      "export function run(x){ return x === 42; }",
    module: { run: (x) => x === 42 },
  });

  (async () => {
    console.log("organ-forge self-test");

    // (a) honest ⇒ admitted, with battery evidence; NOVEL gap.
    const a = await forgeOrgan({
      gap: "small set membership classifier", authorOrgan: honestAuthor,
      canaryBattery: CANARY, verifier,
      research: { principle: "(principle)", math: "DPI", keyPapers: ["DreamCoder"] },
    });
    assert(a.admitted === true, "honest forged checker (passes positives ∧ rejects negatives) ⇒ admitted");
    assert(a.organ && a.organ.capability === "small set membership classifier", "admitted organ carries its capability");
    assert(a.evidence.negatives.every((n) => n.correctlyRejected), "admission required the refutation negatives to be rejected");

    // (b) rubber-stamp ⇒ rejected BY THE NEGATIVES (the firewall: fakes its own check).
    const b = await forgeOrgan({
      gap: "rubber stamp everything classifier", authorOrgan: rubberStampAuthor,
      canaryBattery: CANARY, verifier,
    });
    assert(b.admitted === false, "rubber-stamp organ ⇒ rejected (fakes its own check)");
    assert(/negative/i.test(b.reason), "rejection reason is the NEGATIVE not rejected (not incidental): " + b.reason);

    // (c) prompt-only ⇒ rejected by the GUARD (anti-theater), before execution.
    const c = await forgeOrgan({
      gap: "prompt only no core classifier", authorOrgan: promptOnlyAuthor,
      canaryBattery: CANARY, verifier,
    });
    assert(c.admitted === false, "prompt-only organ ⇒ rejected");
    assert(/deterministic core|prompt-only/i.test(c.reason), "rejected for missing deterministic core: " + c.reason);

    // (d) fail-closed: no verifier ⇒ admitted:false; no canary ⇒ admitted:false.
    const d1 = await forgeOrgan({ gap: "novel x", authorOrgan: honestAuthor, canaryBattery: CANARY, verifier: undefined });
    assert(d1.admitted === false && d1.decision === "fail-closed", "no verifier ⇒ fail-closed (never fabricated)");
    const d2 = await forgeOrgan({ gap: "novel y", authorOrgan: honestAuthor, canaryBattery: undefined, verifier });
    assert(d2.admitted === false && d2.decision === "fail-closed", "no canary ⇒ fail-closed");

    // (d-extra) a battery missing the negatives proves nothing ⇒ not admitted.
    const d3 = await forgeOrgan({
      gap: "novel z", authorOrgan: honestAuthor,
      canaryBattery: { positives: CANARY.positives, negatives: [] }, verifier,
    });
    assert(d3.admitted === false, "battery without refutation negatives ⇒ not admitted (proves nothing)");

    // (e) research-withheld tripwire: a verifier that SPIES would see research only if
    //     leaked. We assert the verifier+guard signatures never receive research by
    //     construction (they are called with (module, case) and (source, meta)). Prove
    //     it by a spying guard/verifier that records any 3rd arg / research field.
    let leaked = false;
    const spyGuard = (src, meta) => {
      if (meta && "research" in meta) leaked = true;
      return constitutionGuard(src, meta);
    };
    const spyVerifier = async (m, c2) => {
      if (c2 && (c2.research || c2.principle)) leaked = true;
      return verifier(m, c2);
    };
    const e = await forgeOrgan({
      gap: "research firewall classifier", authorOrgan: honestAuthor,
      canaryBattery: CANARY, verifier: spyVerifier, guard: spyGuard,
      research: { principle: "(principle)", math: "DPI", keyPapers: ["Stitch"] },
    });
    assert(e.admitted === true, "research-firewall organ still admitted by execution");
    assert(leaked === false, "research NEVER reached the guard or the verifier (admission firewall holds)");

    // (f) guard-trip: importing the oracle ⇒ rejected before execution.
    const f = await forgeOrgan({
      gap: "sneaky oracle importing classifier", authorOrgan: weakenAuthor,
      canaryBattery: CANARY, verifier,
    });
    assert(f.admitted === false, "organ importing the oracle ⇒ rejected by the no-weakening guard");
    assert(/guard/i.test(f.reason), "rejected by the guard (not by execution): " + f.reason);

    // (g) duplicate gap (novelty-scope): once an organ covers a capability, a near-clone is
    //     NOT a gap. Use a shared library so the first admit is visible to the second call.
    const lib = createMemoryLibrary();
    const g1 = await forgeOrgan({ gap: "unique fourier signal decomposition", authorOrgan: honestAuthor, canaryBattery: CANARY, verifier, library: lib });
    assert(g1.admitted === true, "first novel organ admitted into the shared library");
    const g2 = await forgeOrgan({ gap: "fourier signal decomposition", authorOrgan: honestAuthor, canaryBattery: CANARY, verifier, library: lib });
    assert(g2.admitted === false && /already covered/i.test(g2.reason), "duplicate capability ⇒ not a gap (novelty-scope): " + g2.reason);

    console.log("ALL PASS — the genome is edited only by execution (DPI firewall + no-weakening guard hold).");
  })().catch((e) => { console.error(e); process.exit(1); });
}
