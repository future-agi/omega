// ─────────────────────────────────────────────────────────────────────────────
// @omega/organs · verify-by-execution
//
// GROUNDING HEADER
// ----------------
// GITA (nishkama-karma — judge the real fruit, not the claimed one).
//   (principle): "karmaṇy-evādhikāras te mā phaleṣu kadācana" — "you have a right to
//   the ACTION alone, never to its fruits." Double-edged, and both edges are this
//   organ: (1) the producer must NOT grade its own fruit (no attachment to a
//   self-flattering claim); (2) the fruit (phala) is REAL and external — it ripens
//   from reality, not from the actor's assertion that it ripened. (principle)–22
//   (sattvic > rajasic > tamasic cognition) sharpens it: tamasic cognition mistakes
//   the claim/part for the reality/whole.
//   GROUNDING: Agni-pariksha / satya = yathartha. A contested claim is not settled by
//   the claimant's testimony (śabda, downstream of the claimant's interest) but by a
//   divya — an ordeal in which Agni, the impartial external oracle, returns an
//   incorruptible verdict (Sita's agni-pariksha). Truth is conformance-to-reality
//   established by pratyaksa (direct perception / execution), not by assertion.
//   This module is the org's Agni: it does not interrogate the witness's confidence;
//   it puts the candidate INTO the fire of execution and reads what survives.
//
// THE FORMAL LAW (you cannot raise truth from a measure downstream of the belief).
//   DATA-PROCESSING INEQUALITY (verbatim lock). For the Markov chain
//   reality T → belief/candidate B → verdict V, if V is any function of B alone then
//   I(T;V) ≤ I(T;B): no post-hoc function of the belief carries MORE truth-information
//   than the belief already had. The only way to raise I(·;T) is to open a NEW channel
//   that touches T directly — i.e. EXECUTE against reality, making V = f(candidate, T)
//   and breaking the chain T→B→V (giving I(T;V) up to H(T)).
//   GÖDEL (1931) / LÖB (1955): a consistent expressive system cannot prove its own
//   soundness from within ⇒ certification must be META-theoretic (supplied by
//   execution) ⇒ FAIL-CLOSED: with no external channel to T, withhold the verdict
//   (throw), never fabricate a PASS internally.
//   GOODHART (formalized): an opinion/learned proxy degrades under optimization; an
//   execution oracle V=f(T) has zero exploitable discrepancy because it IS (a
//   measurement of) the goal — held-out + producer-blind defeats the proxy attack.
//   SOUNDNESS THEOREM: if PASS is emitted only when a deterministic predicate
//   K(candidate, reality)=1, then P(correct | PASS) is bounded by the oracle's own
//   false-accept rate, INDEPENDENT of the producer model (because V ⫫ B | T).
//
// KEY PAPERS (tightest fits; broader provenance is maintained in the research source library).
//   • Ni et al. (2023) "LEVER: Learning to Verify Language-to-Code Generation with
//     Execution" — verify by EXECUTION results, not opinion (the organ's mechanism).
//   • Silver et al. (2017) "Mastering the Game of Go without Human Knowledge"
//     (AlphaGo Zero) — an execution/self-play reward = f(reality) lets capability
//     climb PAST its initializer (truth CAN rise once the channel touches T).
//   • Huang et al. (2024, ICLR) "Large Language Models Cannot Self-Correct Reasoning
//     Yet" — the empirical counterpart to DPI/Gödel: model self-critique does not
//     reliably raise correctness (never decide by a model's opinion).
//
// THE ONE LAW (shared foundation): no organ may sit downstream of its own belief.
//   Here it is the SIGNATURE itself — the oracle is INJECTED, never a model. The
//   verdict path contains NO model tokens; a model may only PROPOSE which executable
//   check to run (a separate, optional actuation export that returns an Oracle to be
//   run later — never a verdict).
//
// EXTRACTED FROM (made pure — task/bridge glue removed):
//   examples/omega-tb-bridge.mjs runExecutedRealityVerifier (~1609),
//   packages/core runExecutedRealityGate, and runs/omega-org.mjs ORACLES router (~560).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Thrown when NO execution channel to reality exists for this task/candidate:
 * the oracle is missing, its kind is unknown, or execution itself could not be
 * performed (infra absent). FAIL-CLOSED (Gödel/Löb): absence of a channel to T
 * means no truth-information is available, so the verdict is WITHHELD (thrown),
 * never fabricated as a PASS. A throw is NEVER laundered into pass:true.
 */
export class OracleUnavailableError extends Error {
  constructor(message, { oracleId } = {}) {
    super(message);
    this.name = "OracleUnavailableError";
    this.oracleId = oracleId ?? null;
  }
}

const ORACLE_KINDS = new Set(["tests", "program", "gold", "environment"]);

/**
 * Derive a stable oracle id for evidence/audit. Deterministic; no model.
 */
function oracleIdOf(oracle) {
  if (oracle && typeof oracle.id === "string" && oracle.id) return oracle.id;
  return `oracle:${oracle && oracle.kind ? oracle.kind : "none"}`;
}

/**
 * verifyByExecution — the clean execution oracle with a hard soundness invariant.
 *
 * INTERFACE
 *   verifyByExecution(task, candidate, oracle) -> Promise<Verdict>
 *
 *   type Oracle =
 *     | { kind: 'tests';       run: (candidate, task) => TestReport }            // run the (held-out) suite
 *     | { kind: 'program';     run: (candidate, task) => IO, eq?, spec? }        // execute, compare IO to spec
 *     | { kind: 'gold';        gold: any, eq?: (got, gold) => boolean,
 *                              extract?: (candidate) => any }                    // exact/normalized match to gold
 *     | { kind: 'environment'; replay: (candidate, task) => EnvResult }          // run against a held-out env
 *
 *   type Verdict = { pass: boolean, evidence: EvidenceTrace, oracleId: string,
 *                    falseAcceptBound?: number }
 *
 * INVARIANTS
 *   1. (DPI / niche-construction firewall) The pass/fail decision V is a function of
 *      (candidate, reality) ONLY — the oracle is injected, never a model. No organ
 *      writes its own success criterion.
 *   2. PASS is NEVER returned without an EvidenceTrace produced by ACTUAL execution.
 *   3. (Fail-closed / Gödel-Löb) If no execution oracle exists (missing / unknown
 *      kind / infra-absent) the organ THROWS OracleUnavailableError — never PASS,
 *      and distinguishably from a clean pass:false.
 *
 * @returns {Promise<{pass:boolean, evidence:object, oracleId:string, falseAcceptBound?:number}>}
 * @throws {OracleUnavailableError} when reality cannot be consulted (fail-closed).
 */
export async function verifyByExecution(task, candidate, oracle) {
  const oracleId = oracleIdOf(oracle);

  // Invariant 3 (fail-closed): no oracle / unknown kind ⇒ withhold, do not invent a PASS.
  if (!oracle || typeof oracle.kind !== "string" || !ORACLE_KINDS.has(oracle.kind)) {
    throw new OracleUnavailableError(
      `no execution oracle for this task (kind=${oracle && oracle.kind})`,
      { oracleId },
    );
  }

  // Execute against reality and reduce to a typed pass/fail by a fixed predicate K.
  // Execution failures (infra absent) PROPAGATE as OracleUnavailableError — never a fake pass.
  switch (oracle.kind) {
    case "gold":
      return verdictFromGold(candidate, oracle, oracleId);
    case "tests":
      return verdictFromTests(candidate, task, oracle, oracleId);
    case "program":
      return verdictFromProgram(candidate, task, oracle, oracleId);
    case "environment":
      return verdictFromEnvironment(candidate, task, oracle, oracleId);
    default:
      // Unreachable (guarded above) — fail-closed regardless.
      throw new OracleUnavailableError(`unhandled oracle kind ${oracle.kind}`, { oracleId });
  }
}

// ── gold: K = normalized-equals-gold. The producer never reads the gold (it lives
//    INSIDE the oracle). The candidate must satisfy reality, not the verifier's surface form.
function verdictFromGold(candidate, oracle, oracleId) {
  if (!("gold" in oracle)) {
    throw new OracleUnavailableError("gold oracle has no gold answer", { oracleId });
  }
  const got = typeof oracle.extract === "function" ? oracle.extract(candidate) : candidate;
  const eq = typeof oracle.eq === "function" ? oracle.eq : defaultEq;
  const equal = Boolean(eq(got, oracle.gold));
  // EvidenceTrace from the actual comparison — required for Invariant 2.
  const evidence = {
    kind: "gold",
    got: safeShow(got),
    gold: safeShow(oracle.gold),
    equal,
  };
  return {
    pass: equal,
    evidence,
    oracleId,
    ...(typeof oracle.falseAcceptBound === "number" ? { falseAcceptBound: oracle.falseAcceptBound } : {}),
  };
}

// ── tests: K = all tests green. The oracle.run EXECUTES the (held-out) suite and
//    returns a TestReport; we reduce it deterministically.
async function verdictFromTests(candidate, task, oracle, oracleId) {
  if (typeof oracle.run !== "function") {
    throw new OracleUnavailableError("tests oracle has no run()", { oracleId });
  }
  let report;
  try {
    report = await oracle.run(candidate, task);
  } catch (err) {
    // Could not execute the suite (infra absent) ⇒ fail-closed, not a fake pass/fail.
    throw new OracleUnavailableError(
      `tests oracle could not execute: ${msg(err)}`,
      { oracleId },
    );
  }
  if (report == null || typeof report !== "object") {
    throw new OracleUnavailableError("tests oracle returned no report", { oracleId });
  }
  const passed = Number(report.passed ?? 0);
  const failed = Number(report.failed ?? (report.failures ? report.failures.length : 0));
  const total = Number(report.total ?? passed + failed);
  // A report with zero tests proves nothing ⇒ withhold (no green-by-vacuity PASS).
  if (!(total > 0)) {
    throw new OracleUnavailableError("tests oracle ran zero tests — proves nothing", { oracleId });
  }
  const pass = failed === 0 && passed === total;
  const evidence = {
    kind: "tests",
    passed,
    failed,
    total,
    ...(report.failures ? { failures: report.failures.slice(0, 16) } : {}),
    ...(report.stdout ? { stdout: String(report.stdout).slice(-1200) } : {}),
  };
  return {
    pass,
    evidence,
    oracleId,
    ...(typeof report.falseAcceptBound === "number"
      ? { falseAcceptBound: report.falseAcceptBound }
      : typeof report.coverage === "number"
      ? { falseAcceptBound: Math.max(0, 1 - report.coverage) }
      : {}),
  };
}

// ── program: K = executed IO matches spec. The oracle.run EXECUTES the candidate
//    program and returns its IO; compare to spec by eq.
async function verdictFromProgram(candidate, task, oracle, oracleId) {
  if (typeof oracle.run !== "function") {
    throw new OracleUnavailableError("program oracle has no run()", { oracleId });
  }
  let io;
  try {
    io = await oracle.run(candidate, task);
  } catch (err) {
    throw new OracleUnavailableError(`program oracle could not execute: ${msg(err)}`, { oracleId });
  }
  const spec = "spec" in oracle ? oracle.spec : (task && task.spec);
  const eq = typeof oracle.eq === "function" ? oracle.eq : defaultEq;
  const equal = Boolean(eq(io, spec));
  const evidence = {
    kind: "program",
    io: safeShow(io),
    spec: safeShow(spec),
    equal,
  };
  return {
    pass: equal,
    evidence,
    oracleId,
    ...(typeof oracle.falseAcceptBound === "number" ? { falseAcceptBound: oracle.falseAcceptBound } : {}),
  };
}

// ── environment: K = env goal reached. The oracle.replay runs the candidate in a
//    (held-out) live environment and returns whether the goal was reached + a transcript.
async function verdictFromEnvironment(candidate, task, oracle, oracleId) {
  if (typeof oracle.replay !== "function") {
    throw new OracleUnavailableError("environment oracle has no replay()", { oracleId });
  }
  let res;
  try {
    res = await oracle.replay(candidate, task);
  } catch (err) {
    throw new OracleUnavailableError(`environment oracle could not replay: ${msg(err)}`, { oracleId });
  }
  if (res == null || typeof res !== "object") {
    throw new OracleUnavailableError("environment oracle returned no result", { oracleId });
  }
  const pass = Boolean(res.goalReached);
  const evidence = {
    kind: "environment",
    goalReached: pass,
    ...(res.transcript ? { transcript: String(res.transcript).slice(-1600) } : {}),
    ...(res.exitCode != null ? { exitCode: res.exitCode } : {}),
  };
  return {
    pass,
    evidence,
    oracleId,
    ...(typeof res.falseAcceptBound === "number" ? { falseAcceptBound: res.falseAcceptBound } : {}),
  };
}

// ── deterministic helpers (no model tokens) ──────────────────────────────────

// Default normalized equality: numeric-aware (handles $/%/, formatting), else
// whitespace/punctuation-normalized string match, else structural deep-equal.
// Mirrors the org's gscore discipline without any benchmark-specific naming.
function defaultEq(got, gold) {
  if (isNumericLike(got) && isNumericLike(gold)) return toNum(got) === toNum(gold);
  if (isScalar(got) && isScalar(gold)) return normStr(got) === normStr(gold);
  return deepEqual(got, gold);
}

const isScalar = (v) => v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const isNumericLike = (v) => {
  if (typeof v === "number") return Number.isFinite(v);
  const n = Number(String(v).replace(/[$%,]/g, ""));
  return String(v).trim() !== "" && !Number.isNaN(n);
};
const toNum = (v) => Number(String(v).replace(/[$%,]/g, ""));
const normStr = (v) => String(v).toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (ka.length !== kb.length) return false;
    return ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

function safeShow(v) {
  if (isScalar(v)) return v;
  try {
    const s = JSON.stringify(v);
    return s.length > 1200 ? s.slice(0, 1200) + "…" : s;
  } catch {
    return String(v).slice(0, 1200);
  }
}

const msg = (err) => String(err && err.message ? err.message : err).slice(0, 200);

// ─────────────────────────────────────────────────────────────────────────────
// OPTIONAL ACTUATION (thin prompt — kept OFF the verdict path).
// A model may PROPOSE which executable check to run; this returns an Oracle to be
// RUN later by verifyByExecution. It NEVER returns a verdict. Generation is opinion
// (a function of B); the decision stays execution (a function of T). The two are on
// opposite sides of the firewall. Provided as a hook so callers can wire a model
// without ever letting it touch the pass/fail.
// ─────────────────────────────────────────────────────────────────────────────
export async function proposeOracleFromSpec({ spec, authorOracle }) {
  if (typeof authorOracle !== "function") {
    throw new Error("proposeOracleFromSpec needs an authorOracle(spec)->Oracle actuation fn");
  }
  const oracle = await authorOracle(spec);
  // The authored oracle is promoted to ground truth only after it is run by
  // verifyByExecution — the model never judges the outcome.
  if (!oracle || !ORACLE_KINDS.has(oracle.kind)) {
    throw new OracleUnavailableError("authored oracle is not a runnable execution oracle");
  }
  return oracle;
}

export const ORACLE_KINDS_LIST = [...ORACLE_KINDS];

// ─────────────────────────────────────────────────────────────────────────────
// SELF-TEST — proves the principle: gold-match passes the gold answer and REJECTS a
// wrong one; infra-missing THROWS (skipped), never a fake pass; PASS always carries
// an execution EvidenceTrace; a tests-kind oracle confirms a second kind.
// ─────────────────────────────────────────────────────────────────────────────
async function selfTest() {
  let failures = 0;
  const check = (name, cond) => {
    const ok = Boolean(cond);
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  };

  const task = { id: "demo", question: "What is 6 × 7?" };

  // 1) gold oracle PASSES the gold answer — with an execution EvidenceTrace.
  const goldOracle = { kind: "gold", id: "demo-gold", gold: "42" };
  const okV = await verifyByExecution(task, "42", goldOracle);
  check("gold-match: correct candidate ⇒ pass:true", okV.pass === true);
  check("gold-match: PASS carries an EvidenceTrace", okV.evidence && okV.evidence.equal === true && "got" in okV.evidence);
  check("gold-match: verdict reports the oracleId", okV.oracleId === "demo-gold");

  // 2) gold oracle REJECTS a wrong answer (clean pass:false, still evidence-backed).
  const wrongV = await verifyByExecution(task, "41", goldOracle);
  check("gold-match: wrong candidate ⇒ pass:false", wrongV.pass === false);
  check("gold-match: rejection is evidence-backed (not a throw)", wrongV.evidence && wrongV.evidence.equal === false);

  // 2b) normalized equality: "$42" / " 42 " still match gold "42".
  const normV = await verifyByExecution(task, " $42 ", goldOracle);
  check("gold-match: normalized numeric ($42 == 42) ⇒ pass:true", normV.pass === true);

  // 3) infra-missing THROWS (skipped), NEVER a fake pass — the load-bearing case.
  let threwNoOracle = false;
  try { await verifyByExecution(task, "42", null); }
  catch (e) { threwNoOracle = e instanceof OracleUnavailableError; }
  check("no oracle ⇒ throws OracleUnavailableError (never pass)", threwNoOracle);

  let threwInfra = false;
  const infraDeadOracle = {
    kind: "tests",
    id: "infra-dead",
    run: () => { throw new Error("docker daemon not reachable"); }, // infra absent
  };
  try { await verifyByExecution(task, "candidate", infraDeadOracle); }
  catch (e) { threwInfra = e instanceof OracleUnavailableError; }
  check("infra-missing (run throws) ⇒ throws (skipped), never a fake pass", threwInfra);

  // 3b) a vacuous suite (zero tests) proves nothing ⇒ withheld (throw), not a PASS.
  let threwVacuous = false;
  const vacuousTests = { kind: "tests", id: "vacuous", run: () => ({ passed: 0, failed: 0, total: 0 }) };
  try { await verifyByExecution(task, "x", vacuousTests); }
  catch (e) { threwVacuous = e instanceof OracleUnavailableError; }
  check("zero-test suite ⇒ throws (no green-by-vacuity pass)", threwVacuous);

  // 4) a SECOND oracle kind (tests): all-green ⇒ pass with trace; a failure ⇒ pass:false.
  const greenTests = { kind: "tests", id: "suite", run: () => ({ passed: 3, failed: 0, total: 3 }) };
  const greenV = await verifyByExecution(task, "candidate", greenTests);
  check("tests-kind: all green ⇒ pass:true with trace", greenV.pass === true && greenV.evidence.kind === "tests" && greenV.evidence.total === 3);

  const redTests = { kind: "tests", id: "suite", run: () => ({ passed: 2, failed: 1, total: 3, failures: ["t_edge"] }) };
  const redV = await verifyByExecution(task, "candidate", redTests);
  check("tests-kind: a failure ⇒ pass:false with the failing names", redV.pass === false && Array.isArray(redV.evidence.failures));

  // 5) FIREWALL: a producer that is 'confident-wrong' cannot launder a PASS — the
  //    verdict is a function of reality (gold), not of the candidate's assertion.
  const confidentWrong = "I have verified this is correct: 41";
  const launderV = await verifyByExecution(task, confidentWrong, { kind: "gold", gold: "42", extract: (c) => String(c).match(/\d+/)?.[0] });
  check("firewall: confident-wrong candidate still ⇒ pass:false", launderV.pass === false);

  console.log(failures === 0 ? "\nALL SELF-TESTS PASSED" : `\n${failures} SELF-TEST(S) FAILED`);
  return failures === 0;
}

// Run the self-test when invoked directly: `node verify-by-execution.mjs`.
if (import.meta.url === `file://${process.argv[1]}`) {
  selfTest().then((ok) => process.exit(ok ? 0 : 1));
}
