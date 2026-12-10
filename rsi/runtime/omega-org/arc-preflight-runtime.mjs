export function createArcPreflightRuntime(dependencies, state) {
  const {
    ARC_EXEC,
    ARC_EXEC_CHILD_SECS,
    ARC_EXEC_MS,
    MODEL,
    PY,
    SANDBOX,
    SOL_DIR,
    _withTimeout,
    arcDeterministicCandidates,
    ex,
    execFileP,
    extractCode,
    extractSolveProgram,
    provider,
    queueAdapterCandidate,
    runAgentBounded,
    traceSink,
    unlinkSync,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("ARC preflight runtime state is required");

async function runProg(code, grids) {
  const idd = process.hrtime()[1] + "_" + Math.random().toString(36).slice(2);
  const tf = SOL_DIR + "/prog_" + idd + ".py", gf = SOL_DIR + "/grids_" + idd + ".json";
  try {
    writeFileSync(tf, SANDBOX + "\n" + code);
    writeFileSync(gf, JSON.stringify(grids));
    const { stdout } = await execFileP(PY, [ARC_EXEC, tf, gf], { timeout: ARC_EXEC_MS, maxBuffer: 5e6, env: { ...process.env, OMEGA_ARC_EXEC_CHILD_SECS: String(ARC_EXEC_CHILD_SECS) } });
    const j = JSON.parse(stdout);
    return Array.isArray(j) ? j : null;
  } catch { return null; } finally { try { unlinkSync(tf); unlinkSync(gf); } catch {} }
}

async function runArcDeterministicPreflight(task) {
  if (!task || task.benchmark !== "arc" || process.env.OMEGA_ORG_ARC_DETERMINISTIC_PREFLIGHT === "0") return null;
  const trainInputs = task.train.map((p) => p.input);
  const stats = { generated: 0, trainPass: 0, queued: 0 };
  for (const cand of arcDeterministicCandidates(task)) {
    stats.generated += 1;
    const trainOut = await runProg(cand.code, trainInputs);
    if (!trainOut || !task.train.every((p, i) => trainOut[i] && JSON.stringify(trainOut[i]) === JSON.stringify(p.output))) continue;
    stats.trainPass += 1;
    const q = queueAdapterCandidate({ by: "arc-deterministic:" + cand.name, code: cand.code, note: "arc-deterministic-preflight" });
    if (q && q.accepted && !q.duplicate) stats.queued += 1;
  }
  if (!stats.queued) {
    if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] ARC DETERMINISTIC-PREFLIGHT no-queue — " + task.id + " stats=" + JSON.stringify(stats));
    return null;
  }
  console.log("[omega-org] ARC DETERMINISTIC-PREFLIGHT queued " + stats.queued + " train-passing candidate(s) for " + task.id + "; stats=" + JSON.stringify(stats));
  const oldTta = process.env.OMEGA_ORG_ARC_TTA;
  process.env.OMEGA_ORG_ARC_TTA = "0";
  try {
    const vv = await state.verifyNode();
    if (vv && vv.ok) return { ...vv, reason: "deterministic-preflight " + vv.reason };
    console.log("[omega-org] ARC DETERMINISTIC-PREFLIGHT held-out miss — " + task.id + "; falling through to TTA/society.");
    return null;
  } finally {
    if (oldTta == null) delete process.env.OMEGA_ORG_ARC_TTA;
    else process.env.OMEGA_ORG_ARC_TTA = oldTta;
  }
}

async function runArcPreflightCodegen(task) {
  if (!task || task.benchmark !== "arc" || process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN === "0") return null;
  const seeds = Math.max(0, Number(process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_SEEDS || 2));
  if (!seeds) return null;
  console.log("[omega-org] ARC PREFLIGHT-CODEGEN — " + task.id + " attempting direct train-filtered codegen before TTA/society.");
  const visibleTests = (task.test || []).map((p, i) => ({ index: i, input: p.input }));
  const trainInputs = task.train.map((p) => p.input);
  const perSeedMs = Math.max(15000, Number(process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_MS || 90000));
  const repairRounds = Math.max(1, Number(process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_ROUNDS || 1));
  const gridText = (g) => (g || []).map((r) => (r || []).join("")).join("\n");
  const trainText = task.train.map((p, i) => "Example " + (i + 1) + " INPUT:\n" + gridText(p.input) + "\nOUTPUT:\n" + gridText(p.output)).join("\n\n");
  const testText = visibleTests.map((p) => "Test " + p.index + " INPUT:\n" + gridText(p.input)).join("\n\n");
  const stats = { seeds, repairRounds, modelCalls: 0, modelErrors: 0, noCode: 0, execNull: 0, trainMismatch: 0, trainPass: 0, seedTimeouts: 0 };
  const seedJobs = [...Array(seeds)].map((_, seed) => () => _withTimeout("ARC PREFLIGHT-CODEGEN seed " + seed + " " + task.id, perSeedMs, async () => {
    let feedback = "";
    for (let round = 0; round < repairRounds; round += 1) {
      const prompt =
        "Solve this ARC-AGI grid puzzle by writing Python `def solve(grid):`.\n" +
        "The function must reproduce every TRAIN output exactly and generalize to the TEST inputs.\n" +
        "Prefer the simplest rule that fits. Do not hardcode hidden test outputs.\n" +
        "Approach seed " + (seed + 1) + ", repair round " + (round + 1) + ".\n\n" +
        "DIGIT GRID VIEW:\n" + trainText + "\n\n" + testText + "\n\n" +
        "JSON DATA:\nTRAIN PAIRS:\n" + JSON.stringify(task.train) + "\n\n" +
        "TEST INPUTS (outputs withheld):\n" + JSON.stringify(visibleTests) + "\n\n" +
        feedback +
        "Return ONLY a Python code block containing `def solve(grid):`.";
      let out;
      try {
        stats.modelCalls += 1;
        const callMs = Math.max(10000, Math.min(perSeedMs, Number(process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_AGENT_MS || 75000)));
        if (process.env.OMEGA_ORG_ARC_PREFLIGHT_DIRECT !== "0" && provider && typeof provider.generate === "function") {
          const gen = await _withTimeout("ARC PREFLIGHT-CODEGEN direct " + task.id + ":" + seed + ":" + round, callMs, () =>
            provider.generate({ messages: [{ role: "user", content: "You are an expert ARC solver. Return ONLY a Python code block containing `def solve(grid)`. No prose.\n\n" + prompt }] }));
          out = { content: String((gen && gen.content) || "") };
        } else {
          out = await runAgentBounded("arc-preflight-codegen:" + task.id + ":" + seed + ":" + round, callMs, state.withOmegaMemberMemory({ name: "ARCPreflight", instructions: "You are an expert ARC solver. Output only a python code block with def solve(grid).", model: MODEL, tools: [] }, "arc"), prompt, { providers: [provider], maxTurns: 1, ...(traceSink ? { trace: traceSink } : {}) });
        }
      } catch (e) {
        stats.modelErrors += 1;
        if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] ARC PREFLIGHT-CODEGEN model error — " + task.id + " seed=" + seed + " round=" + round + " " + String(e && e.message ? e.message : e).slice(0, 120));
        feedback = "Previous model call failed; try a simpler deterministic rule.\n";
        continue;
      }
      const code = extractSolveProgram(ex(out)) || extractCode(ex(out));
      if (!code) {
        stats.noCode += 1;
        if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] ARC PREFLIGHT-CODEGEN no-code — " + task.id + " seed=" + seed + " round=" + round);
        feedback = "Previous answer did not contain a valid `def solve(grid)`. Return code only.\n";
        continue;
      }
      const trainOut = await runProg(code, trainInputs);
      if (!trainOut) {
        stats.execNull += 1;
        if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] ARC PREFLIGHT-CODEGEN exec-null — " + task.id + " seed=" + seed + " round=" + round + " codeChars=" + code.length);
        feedback = "Previous program did not execute cleanly on the TRAIN inputs. Return a pure deterministic `def solve(grid)` using only Python builtins.\n";
        continue;
      }
      if (trainOut && task.train.every((p, i) => trainOut[i] && JSON.stringify(trainOut[i]) === JSON.stringify(p.output))) {
        stats.trainPass += 1;
        console.log("[omega-org] ARC PREFLIGHT-CODEGEN train-pass — " + task.id + " seed=" + seed + " round=" + round + " codeChars=" + code.length);
        return { code, by: "arc-preflight-codegen-" + seed, chars: code.length };
      }
      stats.trainMismatch += 1;
      if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] ARC PREFLIGHT-CODEGEN train-mismatch — " + task.id + " seed=" + seed + " round=" + round + " codeChars=" + code.length);
      feedback = "Previous program did not reproduce all TRAIN outputs. Diagnose the failed train pair and fix the transformation rule.\n";
    }
    return null;
  }).catch(() => { stats.seedTimeouts += 1; return null; }));
  const found = [];
  const seedConc = Math.max(1, Math.min(seedJobs.length, Number(process.env.OMEGA_ORG_ARC_PREFLIGHT_CODEGEN_CONC || 1)));
  let nextSeed = 0;
  await Promise.all([...Array(seedConc)].map(async () => {
    for (;;) {
      const i = nextSeed++;
      if (i >= seedJobs.length) return;
      const r = await seedJobs[i]();
      if (r) found.push(r);
    }
  }));
  let queued = 0;
  for (const cand of found.sort((a, b) => a.chars - b.chars)) {
    const q = queueAdapterCandidate({ by: cand.by, code: cand.code, note: "arc-preflight-codegen" });
    if (q && q.accepted && !q.duplicate) queued += 1;
  }
  if (!queued) {
    console.log("[omega-org] ARC PREFLIGHT-CODEGEN miss — " + task.id + " no train-passing candidate; stats=" + JSON.stringify(stats));
    return null;
  }
  console.log("[omega-org] ARC PREFLIGHT-CODEGEN queued " + queued + " train-passing candidate(s) for " + task.id + "; stats=" + JSON.stringify(stats));
  const oldTta = process.env.OMEGA_ORG_ARC_TTA;
  process.env.OMEGA_ORG_ARC_TTA = "0";
  try {
    const vv = await state.verifyNode();
    if (vv && vv.ok) return { ...vv, reason: "preflight-codegen " + vv.reason };
    console.log("[omega-org] ARC PREFLIGHT-CODEGEN held-out miss — " + task.id + "; falling through to TTA/society.");
    return null;
  } finally {
    if (oldTta == null) delete process.env.OMEGA_ORG_ARC_TTA;
    else process.env.OMEGA_ORG_ARC_TTA = oldTta;
  }
}
  return { runArcDeterministicPreflight, runArcPreflightCodegen, runProg };
}
