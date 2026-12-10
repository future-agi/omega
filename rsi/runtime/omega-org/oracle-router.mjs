import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

export const SWE_EVAL_REPO_RELATIVE_DIR = ".omega/experiments/rsi-component-proof/runtime/swe-pro-eval";

export function resolveSweEvalDir({
  env = process.env,
  repoRoot = "",
  homeDir = homedir(),
  pathResolver = resolvePath,
} = {}) {
  const explicit = String((env && env.SWE_EVAL_DIR) || "").trim();
  if (explicit) return { dir: explicit, source: "SWE_EVAL_DIR" };
  const root = String(repoRoot || "").trim();
  if (root) return { dir: pathResolver(root, SWE_EVAL_REPO_RELATIVE_DIR), source: "repo-derived" };
  const home = String(homeDir || "").trim();
  if (home) return { dir: pathResolver(home, ".omega", "swe-pro-eval"), source: "home-derived" };
  return { dir: "", source: "unavailable" };
}

// GRADING (C3b step 2a): this router orchestrates and no longer decides. For ARC, GAIA and finance every comparison with
// reference data is a request to the grading service (dependencies.grading, rsi/runtime/omega-org/grading-client.mjs),
// which runs from the pinned base commit in its own process and holds the reference data (the task object carries only
// task.referenceHandle). The router still runs candidate programs (runProg), shapes GAIA answers, runs the ARC
// test-time-augmentation vote and the model-graded no-gold path, and writes the submission harvest. When the service is
// unavailable, or does not hold the task's reference, the verdict is a skip ("NOT a fail").
// SWE-bench and Terminal-Bench (C3b 2b2): the in-run verdict still comes from the adapters' oracles in this process (their
// grade runs docker), but the task they grade is the grading client's view (grading.harnessTaskView: the reference fields
// come from the client's holder, never from the task object), and every artifact they grade is recorded
// (grading.recordHarness). The promote gate grades those artifacts again with its own pinned harness grader and counts
// only that; these verdicts are not counted.
function gradingSkip(benchmark, task, error) {
  const reason = error && error.referenceMissing
    ? "grading reference for " + String(task && task.id) + " is not held by the grading service"
    : String(error && error.message || error).slice(0, 160);
  return { ok: false, reason: benchmark + " grading unavailable (NOT a fail): " + reason, skipped: true };
}

export function createOracleRouter(dependencies, state) {
  const {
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
    withOmegaMemberMemory,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("oracle router state is required");
  if (!grading || typeof grading.grade !== "function") throw new TypeError("oracle router needs the grading service client");
  const unavailable = (e) => (typeof isGradingUnavailable === "function" && isGradingUnavailable(e)) || !!(e && e.referenceMissing);
  // One grade decision by the service; a reference the service does not hold is thrown as a skip.
  async function decide(kind, payload) {
    const result = await grading.grade(kind, payload);
    if (result && result.referenceMissing) { const e = new Error("reference missing"); e.referenceMissing = true; throw e; }
    return result;
  }

const ORACLES = {
  // ARC oracle — fully wired, execution-grounded. The final PASS verdict is routed through the
  // grounded verify-by-execution organ (DPI firewall), in the grading service: PASS is ONLY ever returned with an
  // execution EvidenceTrace, and the gold never leaves the service (the producer never reads it).
	  async arc(task, candidates) {
	   try {
	    if (!candidates.length) {
	      if (state.INFRA_SKIP_THIS_TASK) return { ok: false, reason: "ARC attempt skipped (NOT a solve fail): " + String(state.INFRA_SKIP_THIS_TASK).slice(0, 140), skipped: true };
	      // Still continue into the ARC TTA fallback below. The old early return meant
      // "no candidate" bypassed the independent D4/color-vote rescue path entirely.
    }
    let anyTrainPassing = false;
    // Check EVERY candidate (do not short-circuit on a train-passing-but-test-failing one — a later
    // candidate may fully pass). The first candidate that passes train AND test wins.
    for (const cand of candidates) {
      const code = cand.code;
      if (!code) continue;
      // 1) MUST reproduce ALL train outputs (the producer's OWN correctness gate — execution-grounded, KEPT).
      const trainOut = await runProg(code, task.train.map((p) => p.input));
      const trainVerdict = await decide("arc-train", { handle: task.referenceHandle, trainOut });
      if (!trainVerdict.trainPass) continue;
      anyTrainPassing = true;
      // 2) HELD-OUT generalisation, routed through verifyByExecution (organ #1) in the grading service. The candidate's
      //    TEST output is EXECUTED here (runProg = reality), then handed to a `gold` oracle whose gold the service
      //    holds (producer-independent). verifyByExecution returns PASS only with the actual comparison
      //    EvidenceTrace — the firewall. The train check (step 1) also runs there, against the service's train copy.
      const testOut = await runProg(code, task.test.map((p) => p.input));
      // The gold lives in the grading service, never on the producer. Fail-closed there: reality could not be
      // consulted (OracleUnavailableError) ⇒ pass:false with the error kind, never a fake pass.
      const verdict = await decide("arc-test", { handle: task.referenceHandle, task: { benchmark: "arc", id: task.id }, got: testOut, oracleId: "arc:held-out:" + task.id, errorDetail: true });
      if (verdict.pass) return { ok: true, reason: "ARC oracle: reproduces ALL train outputs AND verify-by-execution PROVEN held-out (gold-match, oracleId=" + verdict.oracleId + ")", by: cand.by, code, evidence: verdict.evidence };
    }
    // ── TEST-TIME AUGMENTATION FALLBACK (the +10pt lever) — only when NO member candidate proved out. arcMaxPredict
    //    runs D4+color augmentations + plurality vote and returns the voted top-2 prediction grids PER test index
    //    (it NEVER reads gold — the firewall holds). We assemble two full attempt-arrays (top-1 then top-2 per index)
    //    and grade EACH through the SAME verifyByExecution gold oracle the member path uses (in the grading service).
    //    PASS is still only ever returned with an execution EvidenceTrace. Fail-soft: any error ⇒ fall through to the
    //    normal failure returns below (never a fake pass). Default-ON; OMEGA_ORG_ARC_TTA=0 disables.
    const allowEarlyTrainPassTta = state.IN_EARLY_CERTIFY && anyTrainPassing && process.env.OMEGA_ORG_ARC_TTA_EARLY_ON_TRAIN_PASS !== "0";
    if (!SMOKE && state.arcMaxPredict && state._arcTtaGem && process.env.OMEGA_ORG_ARC_TTA !== "0" &&
      (!state.IN_EARLY_CERTIFY || process.env.OMEGA_ORG_ARC_TTA_EARLY === "1" || allowEarlyTrainPassTta)) {
      try {
        if (allowEarlyTrainPassTta && process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] ARC EARLY-TTA after train-pass/held-out miss (" + task.id + ").");
        const seeds = Number(process.env.OMEGA_ORG_ARC_TTA_SEEDS || process.env.ARC_SEEDS || 3);
        const ttaAgentMs = Math.max(10000, Number(process.env.OMEGA_ORG_ARC_TTA_AGENT_MS || 45000));
        const ttaRunAgent = (spec, prompt, options = {}) => runAgentBounded("arc-tta:" + task.id, ttaAgentMs, withOmegaMemberMemory(spec, "arc"), prompt, options);
        const pred = await state.arcMaxPredict(task, seeds, { gem: state._arcTtaGem, runAgent: ttaRunAgent, provider, runProg });
        try {
          const slots = pred.top2.map((cell) => (cell || []).filter((g) => g != null).length).join(",");
          console.log("[omega-org] ARC TTA vote — " + task.id + " nCand=" + pred.nCand + " agree=" + pred.agree + " top2Slots=" + slots);
        } catch {}
        // ARC allows 2 attempts: attempt 0 = top-1 per index, attempt 1 = top-2 per index (parsed grids; null where absent).
        for (let attempt = 0; attempt < 2; attempt++) {
          const got = pred.top2.map((cell) => (cell && cell[attempt] != null ? cell[attempt] : (cell && cell[0] != null ? cell[0] : null)));
          if (got.every((g) => g == null)) continue;                       // nothing voted for this attempt
          const verdict = await decide("arc-test", { handle: task.referenceHandle, task: { benchmark: "arc", id: task.id }, got, oracleId: "arc:tta:" + task.id + ":a" + attempt, errorDetail: false });
          if (verdict.pass) {
            const code = arcPredictionProgram(task, got);
            return { ok: true, reason: "ARC oracle: test-time-augmentation (D4+color vote, attempt " + (attempt + 1) + "/2, " + pred.nCand + " cand) PROVEN held-out (gold-match, oracleId=" + verdict.oracleId + ")", by: "arc-tta", code, evidence: verdict.evidence };
          }
        }
      } catch (e) {
        if (unavailable(e)) throw e;   // no grade could be made: the whole verdict is a skip, not the fall-through fail
        console.log("[omega-org] ARC TTA fallback error (NOT a fail): " + String(e && e.message).slice(0, 90));
      }
    }
    if (anyTrainPassing) return { ok: false, reason: "ARC oracle: a program reproduced all TRAIN outputs but FAILED on held-out TEST (did not generalise) — change the transformation rule", trainPassing: true };
    if (!candidates.length) return { ok: false, reason: "no candidate proposed yet (members must call propose_solution with def solve(grid)); ARC TTA fallback also did not prove a held-out answer" };
    return { ok: false, reason: "ARC oracle: no proposed program reproduced all train outputs — the transformation rule is wrong" };
	   } catch (e) {
	     if (unavailable(e)) return gradingSkip("ARC", task, e);
	     throw e;
	   }
  },
  // ── gaia/finance → CLEAN gold/numeric oracles in the grading service: the PASS verdict goes through
  //    verifyByExecution (organ #1 firewall) with a `gold` oracle whose gold the service holds (the producer never
  //    reads it) and whose eq is the PROVEN predicate (gaiaScore — NOT weakened). PASS is then only ever returned with
  //    an execution EvidenceTrace. The adapter still owns brief()/memberTools()/shapeAnswer; this router owns the
  //    no-candidate and no-gold paths. ──
  async gaia(task, candidates) {
    if (!ADAPTERS.gaia) return { ok: false, reason: "gaia adapter not loaded" };
    // ALL candidates that carry a non-empty answer (do NOT discard an earlier correct one by grading only the last).
    const answered = [...(candidates || [])].filter((c) => c && c.answer != null && String(c.answer).trim());
    if (!answered.length) {
      if (state.INFRA_SKIP_THIS_TASK) return { ok: false, reason: "GAIA provider/tool infra unavailable (NOT a solve fail): " + String(state.INFRA_SKIP_THIS_TASK).slice(0, 140), skipped: true };
      return { ok: false, reason: "no answer proposed yet (propose_solution with `answer`)" };
    }
    const a = answered[answered.length - 1];   // last answer drives the no-gold path + the failure-reason text
    // ANSWER-SHAPING: if deterministic formatting is applied, grade and store the shaped string itself. That keeps
    // local passes aligned with what a later GAIA JSONL submission would put in `model_answer`.
    const _shapeGaia = (got) => { try { const s = ADAPTERS.gaia.shapeAnswer; return s ? s(task.question, got) : got; } catch { return got; } };
    let graded, submittedAnswers;
    try {
      // Grade EVERY answered candidate against gold; the FIRST exact-match wins (mirrors the ARC candidate loop).
      submittedAnswers = answered.map((cand) => String(_shapeGaia(cand.answer)));
      graded = await decide("gaia", { handle: task.referenceHandle, task: { benchmark: "gaia", id: task.id }, answers: submittedAnswers.map((answer) => ({ answer })) });
    } catch (e) {
      if (unavailable(e)) return gradingSkip("GAIA", task, e);
      return { ok: false, reason: "GAIA oracle unavailable (NOT a fail): " + String(e && e.message).slice(0, 80), skipped: true };
    }
    if (graded.noGold) {
      // SUBMISSION HARVEST (test split): no gold to grade against → capture the society's best answer for the
      // leaderboard submission REGARDLESS of the interim model-graded verifier (the real leaderboard grades it).
      if (process.env.OMEGA_GAIA_SUBMISSION_FILE) {
        try {
          let shaped = a.answer;
          try { shaped = ADAPTERS.gaia && ADAPTERS.gaia.shapeAnswer ? ADAPTERS.gaia.shapeAnswer(task.question, a.answer) : a.answer; } catch {}
          appendFileSync(process.env.OMEGA_GAIA_SUBMISSION_FILE, JSON.stringify({ task_id: task.id, model_answer: String(shaped), reasoning_trace: "Omega society (Gemini-3.5-flash; decomposition + grounded search + run_python)", by: a.by, ts: new Date().toISOString() }) + "\n");
        } catch {}
      }
      return await gradeNoGold("gaia", task, a.answer, a.by);   // no gold ⇒ model-graded (fail-closed), no longer a blind skip
    }
    // Gold lives in the grading service (producer never reads it) and gaiaScore stays exact — a wrong answer still fails.
    if (graded.pass) {
      const cand = answered[graded.index];
      return { ok: true, reason: "GAIA official-scorer match vs gold (verify-by-execution, oracleId=" + graded.oracleId + ")", by: cand.by, answer: submittedAnswers[graded.index], rawAnswer: cand.answer, evidence: graded.evidence, officialAligned: true };
    }
    return { ok: false, reason: "GAIA: '" + String(a.answer).slice(0, 60) + "' != gold (exact-match miss)", by: a.by };
  },
  async finance(task, candidates) {
    if (!ADAPTERS.finance) return { ok: false, reason: "finance adapter not loaded" };
    const answered = [...(candidates || [])].filter((c) => c && c.answer != null && String(c.answer).trim());
    if (!answered.length) {
      if (state.INFRA_SKIP_THIS_TASK) return { ok: false, reason: "Finance provider/tool infra unavailable (NOT a solve fail): " + String(state.INFRA_SKIP_THIS_TASK).slice(0, 140), skipped: true };
      return { ok: false, reason: "no answer proposed yet (propose_solution with `answer`)" };
    }
    try {
      // The finance grade (official Vals import, then the opt-in numeric proxy) runs in the grading service with the
      // gold it holds; the options are the adapter's own (results file, proxy and trust switches).
      const r = await decide("finance", {
        handle: task.referenceHandle,
        task: { id: task.id, question: task.question },
        candidates: (candidates || []).map((c) => (c && typeof c === "object" ? { answer: c.answer, by: c.by } : null)),
        options: ADAPTERS.finance.FINANCE_GRADING_OPTIONS || {},
      });
      // The opt-in local finance shadow judge (OMEGA_FINANCE_LOCAL_LLM_JUDGE=1) was removed (C3b 2a follow-up, ruling 55):
      // it needed the rubric outside the grading service, in this process, and the service never calls a model.
      return r;
    } catch (e) {
      if (unavailable(e)) return { ...gradingSkip("Finance", task, e), officialAligned: false, officialMetric: "finance-official-unavailable" };
      return { ok: false, reason: "Finance oracle unavailable (NOT a fail): " + String(e && e.message).slice(0, 80), skipped: true, officialAligned: false, officialMetric: "finance-official-unavailable" };
    }
  },
  // ── swe/tb2 → the adapters' oracles (environment/test oracles: swebench docker, the TB2 harness), on the grading
  //    client's graded view; infra-absent is thrown by the adapter and caught here as skipped (never a fake pass or a
  //    false fail). Each graded artifact is recorded; the promote gate re-grades it (C3b 2b2). ──
  async swe(task, candidates) {
    if (!((candidates || []).some((c) => c && c.patch != null && String(c.patch).trim())) && state.INFRA_SKIP_THIS_TASK) {
      return { ok: false, reason: "SWE provider/tool infra unavailable (NOT a solve fail): " + String(state.INFRA_SKIP_THIS_TASK).slice(0, 140), skipped: true, officialAligned: false, officialMetric: "swe-bench-pro-infra-skip-local" };
    }
    // The graded view: the reference fields from the grading client's holder (C3b 2b2). No reference, no grade (a skip).
    const view = typeof grading.harnessTaskView === "function" ? grading.harnessTaskView(task) : null;
    if (!view) return { ...gradingSkip("SWE", task, { referenceMissing: true }), officialAligned: false, officialMetric: "swe-bench-pro-infra-skip-local" };
    const recordGraded = (artifact, reply) => grading.recordHarness("swe", { handle: task.referenceHandle, artifact }, reply);
    const originalMemoryEnv = process.env.SWE_PRO_CONTAINER_MEMORY;
    const sweEvalDir = resolveSweEvalDir({ env: process.env, repoRoot: SOURCE_ROOT });
    if (!sweEvalDir.dir) {
      return { ok: false, reason: "SWE eval directory unavailable: set SWE_EVAL_DIR or provide a repository/home-derived runtime root.", skipped: true, officialAligned: false, officialMetric: "swe-bench-pro-infra-skip-local" };
    }
    const evalDir = sweEvalDir.dir;
    const limitFile = evalDir + "/memory_limits.json";
    try {
      if (existsSync(limitFile)) {
        const limits = JSON.parse(readFileSync(limitFile, "utf8"));
        if (limits && limits[task.id]) {
          process.env.SWE_PRO_CONTAINER_MEMORY = limits[task.id];
        }
      }
    } catch {}
    try {
      const r = await ADAPTERS.swe.oracle(view, candidates, { recordGraded });
      if (r && r.ok && r.patch == null) {
        const p = _latestPatch(candidates);
        if (p && p.patch != null) return { ...r, patch: p.patch };
      }
      return r;
    } catch (e) {
      const msg = String(e && e.message).slice(0, 500);
      if (/infra failure|produced no output\.json|driver crashed|unparseable verdict/i.test(msg)) {
        try {
          const currentLimit = process.env.SWE_PRO_CONTAINER_MEMORY || (String(task.id).toLowerCase().includes("openlibrary") ? "12g" : "8g");
          const m = parseInt(currentLimit, 10);
          const nextLimit = (isNaN(m) ? 16 : Math.min(24, m + 8)) + "g";
          const limits = existsSync(limitFile) ? JSON.parse(readFileSync(limitFile, "utf8")) : {};
          limits[task.id] = nextLimit;
          mkdirSync(dirname(limitFile), { recursive: true });
          writeFileSync(limitFile, JSON.stringify(limits, null, 2));
        } catch {}
      }
      if (process.env.OMEGA_SWE_OFFICIAL_INFRA_FAIL === "1") {
        return { ok: false, reason: "SWE official-mode eval infra/no-output counted unresolved: " + msg, officialAligned: true, officialMetric: "swe-bench-pro-official-unresolved-infra" };
      }
      return { ok: false, reason: "SWE eval infra unavailable (NOT a fail): " + msg, skipped: true, officialAligned: false, officialMetric: "swe-bench-pro-infra-skip-local" };
    } finally {
      if (originalMemoryEnv === undefined) {
        delete process.env.SWE_PRO_CONTAINER_MEMORY;
      } else {
        process.env.SWE_PRO_CONTAINER_MEMORY = originalMemoryEnv;
      }
    }
  },
  async tb2(task, candidates) {
    if (!((candidates || []).some((c) => (c && c.answer != null && String(c.answer).trim()) || (c && c.workContainer))) && state.INFRA_SKIP_THIS_TASK) {
      return { ok: false, reason: "TB2 provider/tool infra unavailable (NOT a solve fail): " + String(state.INFRA_SKIP_THIS_TASK).slice(0, 140), skipped: true };
    }
    const view = typeof grading.harnessTaskView === "function" ? grading.harnessTaskView(task) : null;
    if (!view) return gradingSkip("TB2", task, { referenceMissing: true });
    const recordGraded = (artifact, reply) => grading.recordHarness("tb2", { handle: task.referenceHandle, artifact }, reply);
    // In a lane the gate grades (answers recorded), a live work container is committed to an image first, so the gate
    // can grade the same filesystem in a fresh container.
    const snapshotContainers = typeof grading.recordsAnswers === "function" && grading.recordsAnswers();
    try {
      const r = await ADAPTERS.tb2.oracle(view, candidates, { recordGraded, snapshotContainers });
      if (r && r.ok && r.answer == null && r.patch == null) {
        const a = _latestAnswer(candidates), p = _latestPatch(candidates);
        if (p && p.patch != null) return { ...r, patch: p.patch };
        if (a && a.answer != null) return { ...r, answer: a.answer };
      }
      return r;
    } catch (e) { return { ok: false, reason: "TB2 harness unavailable (NOT a fail): " + String(e && e.message).slice(0, 80), skipped: true }; }
  },
};
  return ORACLES;
}

export function runOracleRouterSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass++;
    else {
      fail++;
      console.error("[oracle-router-selftest] FAIL " + name);
    }
  };
  const explicit = resolveSweEvalDir({
    env: { SWE_EVAL_DIR: "/var/lib/omega/swe" },
    repoRoot: "/repo",
    homeDir: "/home/omega",
  });
  ok("SWE_EVAL_DIR overrides derived locations", explicit.source === "SWE_EVAL_DIR" && explicit.dir === "/var/lib/omega/swe");

  const repoDerived = resolveSweEvalDir({ env: {}, repoRoot: "/repo", homeDir: "/home/omega" });
  ok("repository fallback is portable", repoDerived.source === "repo-derived" && repoDerived.dir === resolvePath("/repo", SWE_EVAL_REPO_RELATIVE_DIR));
  ok("repository fallback contains no personal default", !repoDerived.dir.includes("/" + "Users" + "/"));

  const homeDerived = resolveSweEvalDir({ env: {}, repoRoot: "", homeDir: "/home/omega" });
  ok("home fallback is portable", homeDerived.source === "home-derived" && homeDerived.dir === "/home/omega/.omega/swe-pro-eval");

  const unavailable = resolveSweEvalDir({ env: {}, repoRoot: "", homeDir: "" });
  ok("missing root is explicit", unavailable.source === "unavailable" && unavailable.dir === "");
  console.log("[oracle-router-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runOracleRouterSelftest() ? 0 : 1;
}
