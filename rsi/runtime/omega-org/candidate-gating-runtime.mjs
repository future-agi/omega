export function createCandidateGatingRuntime(dependencies, state) {
  const {
    ADAPTERS,
    SMOKE,
    SOURCE_ROOT,
    _latestAnswer,
    _latestPatch,
    acceptanceConstraintsForProfile,
    acceptanceGate,
    appendFileSync,
    arcPredictionProgram,
    createModelAdversarialVerifier,
    createOracleRouter,
    dirname,
    existsSync,
    grading,
    isGradingUnavailable,
    mkdirSync,
    provider,
    readFileSync,
    runAgentBounded,
    runProg,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("candidate gating runtime state is required");

async function gradeNoGold(benchmark, task, answer, by) {
  if (!provider || typeof provider.generate !== "function") {
    return { ok: false, reason: benchmark.toUpperCase() + ": no gold + no model verifier available (withheld)", skipped: true };
  }
  try {
    const generate = async (prompt) => {
      const r = await provider.generate({ messages: [{ role: "user", content: String(prompt) }] });
      return String((r && r.content) || "");
    };
    const verifier = createModelAdversarialVerifier({ generate, onError: "block" });
    const taskText = (() => { try { return state.briefText(task); } catch { return ""; } })()
      || String(task.question || task.problem || task.id || "").slice(0, 3000);
    const v = await verifier.verify({ task: taskText, claimedSolution: String(answer).slice(0, 4000) });
    if (v.accept) return { ok: true, reason: benchmark.toUpperCase() + ": no gold — model-graded oracle ACCEPTED (" + v.verdict + ", " + v.protocol + ")", by, answer };
    return { ok: false, reason: benchmark.toUpperCase() + ": no gold — model-graded oracle REFUTED (" + v.verdict + "): " + String(v.refutation || "").slice(0, 120), by };
  } catch (e) {
    // Fail-closed: verifier could not be consulted ⇒ withhold, never a fake pass.
    return { ok: false, reason: benchmark.toUpperCase() + ": no-gold model-graded oracle unavailable (NOT a fail): " + String(e && e.message).slice(0, 80), skipped: true };
  }
}
// The opt-in local finance shadow judge (gradeFinanceLocalRubric, OMEGA_FINANCE_LOCAL_LLM_JUDGE=1) was removed (C3b 2a
// follow-up, ruling 55): it sent the task's rubric to a model from this process, so reference data left the grading
// service. It never credited a task. finance-local-judge.jsonl is no longer written.

const ORACLES = createOracleRouter({
  ADAPTERS,
  SMOKE,
  SOURCE_ROOT,
  _latestAnswer,
  _latestPatch,
  appendFileSync,
  arcPredictionProgram,
  dirname,
  existsSync,
  gradeNoGold,
  grading,
  isGradingUnavailable,
  mkdirSync,
  provider,
  readFileSync,
  runAgentBounded,
  runProg,
  withOmegaMemberMemory: (...args) => state.withOmegaMemberMemory(...args),
  writeFileSync,
}, {
  get INFRA_SKIP_THIS_TASK() { return state.INFRA_SKIP_THIS_TASK; },
  set INFRA_SKIP_THIS_TASK(value) { state.INFRA_SKIP_THIS_TASK = value; },
  get IN_EARLY_CERTIFY() { return state.IN_EARLY_CERTIFY; },
  set IN_EARLY_CERTIFY(value) { state.IN_EARLY_CERTIFY = value; },
  get _arcTtaGem() { return state._arcTtaGem; },
  set _arcTtaGem(value) { state._arcTtaGem = value; },
  get arcMaxPredict() { return state.arcMaxPredict; },
  set arcMaxPredict(value) { state.arcMaxPredict = value; },
});

// ── CHEAP ACCEPTANCE GATE (organ #2, own-scope 3.35) — pure-deterministic necessary-condition filter
//    run on each candidate BEFORE the expensive oracle. A malformed candidate (no code / no answer / no
//    patch in the prescribed shape) is dropped without paying for execution; its violations are recorded.
//    LOOSE necessary conditions ONLY (non-empty + the prescribed field present in the right type/format) —
//    they must NEVER reject a well-formed candidate the oracle could grade (no semantic judgement here).
function acceptanceConstraintsFor(benchmark, candidate = null) {
  return acceptanceConstraintsForProfile(benchmark || "prompt", candidate);
}
// Gate the candidate set: return the accepted subset + the collected violations. Fail-OPEN on the gate itself
// (a gate error must never block a candidate from reaching the ground-truth oracle).
async function gateCandidates(benchmark, candidates) {
  const accepted = [], violations = [];
  for (const cand of candidates) {
    const useC = acceptanceConstraintsFor(benchmark, cand);
    let r; try { r = await acceptanceGate(cand, useC); } catch { accepted.push(cand); continue; }
    if (r.accepted) accepted.push(cand);
    else violations.push({ by: cand && cand.by, violations: r.violations });
  }
  return { accepted, violations };
}
  return { ORACLES, gateCandidates };
}
