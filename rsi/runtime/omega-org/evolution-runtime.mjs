export function createEvolutionRuntime(dependencies, state) {
  const {
    ARC_DIR,
    loadArcTaskFile,
    ARGV,
    BRAIN,
    CTX,
    GENOME,
    GIT_LINEAGE_SMOKE,
    LINEAGE_LEDGER_FILE,
    LIVE_REPO,
    MISSION,
    MODEL,
    POP_REPO,
    POP_WORKTREES,
    ROSTER_IDS,
    SMOKE,
    TEAM_ID,
    THIS_FILE,
    betaBinomialOneSidedBF,
    createGitBranchStore,
    createInMemoryBranchStore,
    ensurePopulationRepo,
    evolveBranchPopulation,
    ex,
    execFileP,
    forgeStore,
    gitOut,
    libraryBaseRate,
    lineageLedger,
    loadJSON,
    mkdirSync,
    provider,
    readFileSync,
    recursivelySelfImprove,
    resolve,
    rmSync,
    runAgent,
    runOrgOnTask,
    safeLineageRef,
    stableKeyHash,
    stampOmegaSchemaVersion,
    toolContribution,
    verifiedMemory,
    withOmegaMemberMemory,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("evolution runtime state is required");

function makeCapabilityResolver() {
  // Map a forged-tool id → {files:[{path:name+'.js', content}], verifyCommand}. The forged tools' code is a
  // single function `function <name>(input){...}`; the verifyCommand requires the file to load (exit 0) =
  // a real fail-closed gate (a syntactically-broken forged tool is DROPPED under requireVerify=true).
  return {
    resolve(capId) {
      const rec = forgeStore.load().find((r) => r.name === capId);
      if (!rec || !rec.code) return undefined;
      const fileName = String(capId).replace(/[^a-z0-9_]/gi, "") + ".js";
      const content = "// forged tool " + capId + "\n" + rec.code + "\nmodule.exports = { name: " + JSON.stringify(capId) + " };\n";
      return { files: [{ path: fileName, content }], verifyCommand: "node -e \"require('./" + fileName + "')\"" };
    },
  };
}

async function runPopulationGeneration(genome, benchBatch, seedFitness) {
  const seedGenome = forgeStore.load().map((r) => r.name);
  const gitInfo = await ensurePopulationRepo(seedGenome);
  const taskTag = benchBatch && benchBatch[0] ? (String(benchBatch[0].benchmark || "task") + "-" + String(benchBatch[0].id || "unknown")) : "task";
  const lineageAgentType = safeLineageRef("omega-org-team" + TEAM_ID + "-pid" + process.pid + "-gen" + state.CURRENT_GENERATION + "-run" + (++state.POP_RUN_SEQ) + "-" + stableKeyHash(taskTag).slice(0, 10));
  const useGitPopulation = !SMOKE || GIT_LINEAGE_SMOKE;

  // SMOKE uses the in-memory branch store (no git); live uses the dedicated git repo.
  const branchStore = useGitPopulation
    ? createGitBranchStore({ repoDir: POP_REPO, worktreeRoot: POP_WORKTREES, resolveCapability: makeCapabilityResolver(), requireVerify: true })
    : createInMemoryBranchStore();

  const seed = [{ id: "gen0", agentType: lineageAgentType, branchRef: state.CURRENT_BRANCH_REF, genome: seedGenome, generation: 0 }];

  // evaluator: maps a branch variant → {successRate, sampleSize}. SMOKE short-circuits deterministically.
  // LIVE: the SEED (the genome we JUST ran in this main()-iteration) uses the REAL measured seedFitness.
  // An OFFSPRING genome INHERITS its parent's toolset + an extra forged tool — re-running the full society
  // here would (a) double live spend and (b) re-enter runOrgOnTask, clobbering this iteration's global
  // CANDIDATES/forge/CURRENT_TASK. So an offspring is conservatively scored at its PARENT's measured fitness
  // (the inherited baseline — NOT a fabricated number; the added tool can only help on FUTURE tasks, which
  // the continuous loop measures when those tasks run). To force a real differentiated offspring evaluation,
  // set OMEGA_ORG_POP_REEVAL=1 (re-runs the society per variant; expensive). The branch fork + verify + DAG
  // are REAL in both modes — only the offspring's fitness estimate differs.
  const REEVAL = process.env.OMEGA_ORG_POP_REEVAL === "1";
  const evalCache = new Map();
  const sig = (v) => [...v.genome].sort().join(",");
  const baseline = seedFitness !== undefined ? seedFitness : 0;
  if (seedFitness !== undefined) evalCache.set(sig(seed[0]), seedFitness);
  const evaluator = {
    async evaluate(variant) {
      if (SMOKE) return { successRate: Math.min(1, 0.4 + 0.1 * variant.genome.length), sampleSize: benchBatch.length || 1 };
      const k = sig(variant);
      if (evalCache.has(k)) return { successRate: evalCache.get(k), sampleSize: benchBatch.length || 1 };
      if (!REEVAL) { evalCache.set(k, baseline); return { successRate: baseline, sampleSize: benchBatch.length || 1 }; }
      let solved = 0;
      for (const task of benchBatch) {
        try { const r = await runOrgOnTask(task); if (r.oracle && r.oracle.ok) solved++; } catch {}
      }
      const sr = benchBatch.length ? solved / benchBatch.length : 0;
      evalCache.set(k, sr);
      return { successRate: sr, sampleSize: benchBatch.length };
    },
  };

  const evo = await evolveBranchPopulation(seed, {
    generations: SMOKE ? 2 : Math.max(2, Number(process.env.OMEGA_ORG_POP_GENERATIONS || 0)),
    evaluator,
    branchStore,
    carryingCapacity: 2,
    offspringPerParent: 1,
    mutate: () => state.FORGED_THIS_ROUND.slice(), // offspring gain the net-new forged tool ids this round
  });

  const adopted = [...(evo.population || [])]
    .sort((a, b) => (b.fitness - a.fitness) || (b.genome.length - a.genome.length) || (b.generation - a.generation))[0] || evo.best;
  const priorBranchRef = state.CURRENT_BRANCH_REF;
  if (adopted && adopted.branchRef) state.CURRENT_BRANCH_REF = adopted.branchRef;
  const gitAfter = !useGitPopulation ? gitInfo : {
    ...gitInfo,
    branches: Number(await gitOut(POP_REPO, ["branch", "--list"]).then((s) => s.split("\n").filter(Boolean).length).catch(() => "0")) || 0,
    commits: Number(await gitOut(POP_REPO, ["rev-list", "--count", "--all"]).catch(() => "0")) || 0,
    head: await gitOut(POP_REPO, ["rev-parse", "--short", "HEAD"]).catch(() => gitInfo.head || ""),
  };

  // Build the tamper-evident lineage from offspringByGeneration via the grounded lineageLedger (organ #6:
  // Merkle/hash-chain + Lamport happened-before + Shapley credit, succession (principle)). commitGeneration
  // seals each genome as ONE hash-DAG node; verify() recomputes every hash from content (tamper-evident).
  // ACCUMULATING per-call ledger (#4 fix: the prior code built a FRESH single-node ledger each call and serialize()
  // OVERWROTE the file → only the genesis ever persisted across N generations, so the hash-chain never GREW).
  // Construct WITH the persistence path so the constructor HYDRATES + verify()s the prior DAG fail-closed (a tampered
  // inheritance throws on load → constructed empty → we re-seed a fresh genesis; tamper-evidence preserved). Then we
  // APPEND a NEW node this call instead of re-committing gen0 (commitGeneration THROWS on a duplicate id, so re-adding
  // "gen0" would never grow the chain). SMOKE stays a fresh in-memory ledger (never touches the durable file).
  let dag;
  try { dag = SMOKE ? lineageLedger() : lineageLedger(LINEAGE_LEDGER_FILE); }
  catch { dag = SMOKE ? lineageLedger() : lineageLedger(); } // tampered/corrupt prior → fresh ledger (re-seeds genesis; the corrupt file is overwritten on serialize)
  const fitnessOf = (id) => { const v = evo.population.find((p) => p.id === id); return v ? v.fitness : 0; };
  const known = new Set(dag.nodes().map((n) => n.id));            // ids ALREADY in the (possibly hydrated) chain
  // GENESIS once — only if the chain is empty (first generation). Subsequent calls inherit the hydrated gen0.
  if (!known.has("gen0")) { try { dag.commitGeneration({ id: "gen0", parents: [], fitness: fitnessOf("gen0") || (evo.bestFitnessByGeneration[0] ?? 0), summary: "genesis: omega-org gen0", meta: { branchRef: state.CURRENT_BRANCH_REF } }); known.add("gen0"); } catch {} }
  // The TIP to chain this generation's node off = the most recently committed node (or gen0). This makes the
  // cross-generation hash-chain GROW: gen0 ← g<n> ← g<n+1> ← ... each commit binds to its parent's hash.
  const priorNodes = dag.nodes();
  let tip = priorNodes.length ? priorNodes[priorNodes.length - 1].id : "gen0";
  // A UNIQUE per-call generation node (tie to CURRENT_GENERATION + branch + chain length so two calls never collide).
  if (known.has("gen0")) {
    const genNodeId = "gen-" + state.CURRENT_GENERATION + "-" + String(state.CURRENT_BRANCH_REF).replace(/[^a-z0-9_-]/gi, "") + "-" + priorNodes.length;
    if (!known.has(genNodeId)) {
      try {
        dag.commitGeneration({ id: genNodeId, parents: [tip], fitness: fitnessOf("gen0") || (evo.bestFitnessByGeneration[0] ?? 0), summary: "generation " + state.CURRENT_GENERATION + " on " + state.CURRENT_BRANCH_REF, meta: { generation: state.CURRENT_GENERATION, branchRef: state.CURRENT_BRANCH_REF } });
        known.add(genNodeId); tip = genNodeId; // offspring this call descend from THIS generation's node
      } catch {}
    }
  }
  // Commit the OFFSPRING produced this call (unique ids guarded), parented to this generation's tip node.
  evo.offspringByGeneration.forEach((gen, gi) => {
    for (const childId of gen) {
      if (known.has(childId)) continue;                          // already in the chain (prior or this call) → skip
      try { dag.commitGeneration({ id: childId, parents: [tip], fitness: fitnessOf(childId), summary: "offspring g" + (gi + 1), meta: { generation: gi + 1 } }); known.add(childId); } catch {}
    }
  });
  // Persist the accumulated tamper-evident chain separately from the v0 summary.
  if (!SMOKE) { try { dag.serialize(LINEAGE_LEDGER_FILE); } catch {} }

  if (useGitPopulation) { try { branchStore.cleanup && branchStore.cleanup(); } catch {} }
  return { evo, dag, git: gitAfter, adoptedBranch: state.CURRENT_BRANCH_REF, priorBranch: priorBranchRef, lineageAgentType };
}

// ============================================================================
// OUTER SELF-VERSIONING (recursivelySelfImprove) — the REAL rebuild+respawn over THIS file.
//
// recursivelySelfImprove owns the gated adopt+version+rollback decision (passes && fitness>prior, gated by
// minFitnessDelta>0 = fail-closed). codegen.improve = a Gemini source-rewriter; consciousness = genome.json.
// CRITICAL (per the plan): the `pnpm build` + re-import + run-a-held-out-slice lives INSIDE evaluator.evaluate
// (it spawns a CHILD process importing the rewritten file) — recursivelySelfImprove cannot self-invoke pnpm.
// Gated conservatively behind OMEGA_ORG_SELF_REWRITE=1 (a full self-rewrite of the orchestrator is high-risk
// to auto-run), but the seam is FULLY WIRED — flipping the flag is the only change.
// ============================================================================
async function runSelfVersioning(genome, heldOutFiles) {
  const PKG = resolve(LIVE_REPO, "packages/core");
  const artifact = {
    readSource: () => readFileSync(THIS_FILE, "utf8"),
    writeSource: (s) => writeFileSync(THIS_FILE, s),
  };
  const codegen = {
    async improve(currentSource, goal, priorFailures) {
      const fails = (priorFailures || []).map((f) => f.phase + ": " + f.reason).join("\n");
      const r = await runAgent(
        withOmegaMemberMemory({ name: "org-source-rewriter", instructions: "You rewrite the omega-org.mjs orchestrator source to improve its benchmark fitness WITHOUT breaking node --check. Output ONLY the complete new file in one ```javascript block.", model: MODEL, tools: [] }, state.CURRENT_TASK && state.CURRENT_TASK.benchmark || "matrix"),
        "GOAL: " + goal + "\n\nPRIOR FAILURES:\n" + (fails || "(none)") + "\n\nCURRENT SOURCE:\n```javascript\n" + currentSource + "\n```\nOutput the COMPLETE improved file.",
        { providers: [provider], maxTurns: 1 }
      );
      const m = ex(r).match(/```(?:javascript|js)?\s*([\s\S]*?)```/);
      return { source: m ? m[1] : currentSource };
    },
  };
  const evaluator = {
    async evaluate(source) {
      // 1) write the candidate source to a TEMP file, 2) rebuild the engine, 3) spawn a CHILD that imports the
      //    rewritten file and runs runRsiGoal over the held-out slice → parse {fitness,passes} from its output.
      const tmp = resolve(CTX, "omega-org.candidate.mjs");
      writeFileSync(tmp, source);
      try { await execFileP("pnpm", ["-C", PKG, "build"], { timeout: 300000, maxBuffer: 5e7 }); } catch (e) { return { passes: false, fitness: 0 }; }
      // node --check first (fail-closed: a candidate that doesn't parse can never adopt).
      try { await execFileP(process.execPath, ["--check", tmp], { timeout: 30000 }); } catch { return { passes: false, fitness: 0 }; }
      try {
        const { stdout } = await execFileP(process.execPath, [tmp, "--eval-slice", JSON.stringify(heldOutFiles)], { timeout: 1800000, maxBuffer: 5e7, env: { ...process.env, OMEGA_ORG_EVAL_CHILD: "1" } });
        const m = String(stdout).match(/EVAL_RESULT\s+(\{.*\})/);
        if (!m) return { passes: false, fitness: 0 };
        const res = JSON.parse(m[1]);
        const fitness = Number(res.fitness) || 0;
        return { passes: fitness >= Number(process.env.OMEGA_ORG_REWRITE_BAR || 0.01), fitness };
      } catch { return { passes: false, fitness: 0 }; }
    },
  };
  const consciousness = {
    generation: genome.generation ?? 0,
    memory: (() => { try { return verifiedMemory.snapshot().verified; } catch { return []; } })(),
    learnings: forgeStore.load(),
    identity: { mission: MISSION, roster: ROSTER_IDS },
  };
  return recursivelySelfImprove(
    { artifact, goal: MISSION, codegen, evaluator, consciousness },
    { maxGenerations: 1, budget: 1, minFitnessDelta: 0.0001, stopWhenInitialPasses: false }
  );
}

// EVAL-CHILD mode: when spawned by the self-versioning evaluator, run the held-out slice and print EVAL_RESULT.
async function runEvalChild() {
  const idx = ARGV.indexOf("--eval-slice");
  const files = idx >= 0 ? JSON.parse(ARGV[idx + 1] || "[]") : [];
  let solved = 0;
  const perTask = {}; // file → 0|1 (for the parent's PAIRED same-task McNemar promotion test)
  for (const file of files) {
    let ok = 0;
    try {
      const r = await runOrgOnTask(loadArcTaskFile(ARC_DIR, file));   // C3b 2a: test outputs go to the grading service
      if (r.oracle && r.oracle.ok) { solved++; ok = 1; }
    } catch {}
    perTask[file] = ok;
  }
  // perTask is additive — the self-versioning evaluator still parses only `fitness` from the same line.
  console.log("EVAL_RESULT " + JSON.stringify({ fitness: files.length ? solved / files.length : 0, solved, total: files.length, perTask }));
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════
// PROMOTION GATE — kernel of staged, execution-proven self-modification (Plane 1: organ-genome).
//   Champion (incumbent genome) vs Challenger (candidate genome) on the SAME held-out batch, head-to-head via the
//   eval-child. The three properties that make it genuine (not flat-fitness theater): (1) CONCURRENT SAME-TASK
//   differential — both variants run the identical files; (2) SAMPLE-AWARE bar — promote only on an exact one-sided
//   McNemar over the PAIRED per-task results (alpha = OMEGA_ORG_PROMOTE_ALPHA, default 0.1), so a 1–2 task win on a
//   small slice is correctly treated as NOISE and HELD; (3) organ-level VERIFIER INDEPENDENCE — the organ can't author
//   the ARC oracle that grades it. A HOLD on no-improvement is the CORRECT fail-closed result; the bar is NEVER tuned
//   down to manufacture a promotion. Reversible: the prior genome.json is backed up before any write.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════
function _binomTailGE(k, n, p = 0.5) {            // P(X >= k) for Binomial(n, p), exact via iterative term ratio
  if (k <= 0) return 1;
  if (k > n) return 0;
  const q = 1 - p;
  let c = 1; for (let i = 0; i < k; i++) c = (c * (n - i)) / (i + 1);   // C(n,k)
  let term = c * Math.pow(p, k) * Math.pow(q, n - k);
  let tail = term;
  for (let i = k; i < n; i++) { term = (term * (n - i)) / (i + 1) * (p / q); tail += term; }
  return Math.min(1, tail);
}
function mcnemarPromote(champPerTask, challPerTask, alpha = 0.1) {
  let b = 0, c = 0, both = 0, neither = 0;        // b = champion solved & challenger didn't; c = challenger solved & champion didn't
  const files = new Set([...Object.keys(champPerTask || {}), ...Object.keys(challPerTask || {})]);
  for (const f of files) {
    const cp = champPerTask[f] ? 1 : 0, ch = challPerTask[f] ? 1 : 0;
    if (cp && ch) both++; else if (!cp && !ch) neither++; else if (cp && !ch) b++; else c++;
  }
  const nd = b + c;                               // discordant pairs — the only ones McNemar uses
  const p = c > b ? _binomTailGE(c, nd, 0.5) : 1; // one-sided: is the challenger's edge beyond chance?
  let promote = c > b && nd > 0 && p <= alpha;
  // D2 (flag-gated default-OFF) — AND an Occam/Bayes-factor + drift-barrier bar onto McNemar. CONJUNCTION ⇒ this can
  // ONLY turn a PROMOTE into a HOLD, never a HOLD into a PROMOTE (the "never weaken the oracle" invariant; proven by
  // --bayes-gate-selftest). When OFF the return object below is byte-identical to the prior behavior.
  let bayes = null;
  if (process.env.OMEGA_ORG_BAYES_GATE !== "0") {
    const K = Number(process.env.OMEGA_ORG_BAYES_K || 10);                       // Jeffreys "strong" evidence bar
    const nMin = Number(process.env.OMEGA_ORG_GATE_MIN_DISCORDANT || 0);         // drift barrier: min discordant pairs
    const bf = betaBinomialOneSidedBF(c, b);                                     // c challenger-favored vs b champion-favored
    bayes = { K, nMin, bf10: bf.bf10 };
    if (promote && !(nd >= nMin && bf.bf10 >= K)) promote = false;               // stricter only
  }
  return { promote, b, c, nd, both, neither, p, alpha, ...(bayes ? { bayes } : {}) };
}
function consolidateLibrary(injStore, injHealth) {   // a candidate CHALLENGER genome: keep reused tools + 1 dedup rep/capability, drop never-reused bloat
  // injStore/injHealth are TEST-ONLY injection points (default = the live store + health ledger) so the wiring (off-path
  // shape, contribution branch, reuseKeep fallback) is unit-provable without a brain — see runConsolidateWiringSelftest.
  const store = (injStore || forgeStore.load()).filter((r) => r && r.name && !r.retired);
  const health = injHealth || state._toolHealthByName();
  const callsOf = (n) => { const h = health.get(n); return h ? (h.calls || 0) : 0; };
  const sigOf = (r) => stableKeyHash(String(r.code || "").replace(/\s+/g, "").slice(0, 4000));
  const repBySig = new Map();
  for (const r of store) { const s = sigOf(r); const cur = repBySig.get(s); if (!cur || callsOf(r.name) > callsOf(cur.name)) repBySig.set(s, r); }
  const reps = new Set([...repBySig.values()].map((r) => r.name));
  const reuseKeep = (r) => callsOf(r.name) > 0 || reps.has(r.name);   // existing reuse-count + dedup-rep signal
  // D1 (flag-gated default-OFF) — replace reuse-COUNT with CONTRIBUTION (causally-attributed win-rate vs library base
  // rate). Apoptosis: a tool demonstrably below base WITH evidence is DROPPED even if reused (the prune power reuse-
  // count lacks — kills passengers/poison); a proven contributor is KEPT; low-data/ambiguous defers to reuseKeep so a
  // newborn is never culled for lack of data. When OFF, `keep` IS `reuseKeep` and no extra fields are returned → byte-
  // identical. Pure decision logic lives in the genome-evolution organ (toolContribution / libraryBaseRate).
  let keep = reuseKeep, contribDropped = 0, contribKept = 0, base = 0, contribOn = process.env.OMEGA_ORG_CONTRIB_PRUNE !== "0";
  const apoptosed = [];   // per-tool kill log (A/B attribution: which tools D1 retired, and on what evidence)
  if (contribOn) {
    base = libraryBaseRate(store);
    const z = Number(process.env.OMEGA_ORG_CONTRIB_Z || 1.96);
    const nMin = Number(process.env.OMEGA_ORG_CONTRIB_NMIN || 4);
    keep = (r) => {
      const v = toolContribution(r, base, { z, nMin });
      // KNOWN BIAS (advisor): verifyNode credits NARROW on a win (tool name must be in the winning code, ~4302) but
      // charges BROAD on a loss (~4330). So a SCAFFOLD used while reasoning but absent from the final program can read
      // as a below-base contributor and be apoptosed. Measured on the real 1839-tool store this fires on only 2 tools,
      // both 0-success task-named dead-ends (not scaffolds) — latent, not active. The refinement (never apoptose a
      // 0-winning-credit tool → pure scaffolds defer) is deferred to AFTER the live A/B. The log below makes any kill auditable.
      if (v.drop) { contribDropped++; apoptosed.push({ name: r.name, s: Number(r.successes) || 0, f: Number(r.failures) || 0, hi: +v.hi.toFixed(3) }); return false; }   // apoptosis — overrides reuse
      if (v.keep) { contribKept++; return true; }        // proven contributor
      return reuseKeep(r);                               // low-data/ambiguous → existing behavior
    };
  }
  const kept = store.filter(keep).map((r) => r.name);
  if (contribOn && apoptosed.length) console.log("[contrib-prune] apoptosed " + apoptosed.length + " below-base tool(s) vs base=" + base.toFixed(3) + ": " + apoptosed.slice(0, 12).map((a) => a.name + "(s" + a.s + "/f" + a.f + ",hi" + a.hi + ")").join(", ") + (apoptosed.length > 12 ? " …+" + (apoptosed.length - 12) : ""));
  return { kept, total: store.length, reused: store.filter((r) => callsOf(r.name) > 0).length, dedupClusters: repBySig.size, dropped: store.length - kept.length, ...(contribOn ? { contribDropped, contribKept, baseRate: base, apoptosed } : {}) };
}
async function _evalVariant(files, allowNames, label) {   // spawn the eval-child on `files`; allowNames=null → full library, else allowlist-restricted
  const env = { ...process.env, OMEGA_ORG_EVAL_CHILD: "1" };
  // PAIRED-COMPARISON ISOLATION (gate correctness): each variant gets its OWN FRESH brain dir seeded with ONLY a COPY of
  // the forge store (the tools under test, allowlist-restricted per variant). Everything else (verified-tree recall,
  // memory.jsonl insights, failed-tree, decompositions, brain.sqlite) is absent, so NONE of the champion's solves carry
  // into the challenger (shared brain + sequential runs → both pass → no discordant pair → the real toolset differential
  // is masked; review catch). The dir is REBUILT every gate so a prior gate's files can't leak either, and the env
  // brain-path overrides that would otherwise bypass OMEGA_BRAIN_DIR are stripped so they re-derive from the fresh dir.
  try {
    const vdir = resolve(CTX, "gate-brain-" + String(label || "v").replace(/[^a-z0-9_-]/gi, "").slice(0, 60));
    try { rmSync(vdir, { recursive: true, force: true }); } catch {}     // REBUILD fresh — no stale brain files from a prior gate
    mkdirSync(vdir, { recursive: true });
    try { writeFileSync(vdir + "/forged-org-tools.json", readFileSync(BRAIN + "/forged-org-tools.json", "utf8")); } catch {}   // share ONLY the tools (the genome under test)
    env.OMEGA_BRAIN_DIR = vdir;
    delete env.OMEGA_BRAIN_SQLITE_DB;   // else the child's brain.sqlite could still point at the live/shared DB
    delete env.OMEGA_FAILMEM_FILE;      // else failed-tree could still point at a shared path
    if (process.env.OMEGA_ORG_GATE_HELDOUT_DIR) env.OMEGA_ARC_DIR = process.env.OMEGA_ORG_GATE_HELDOUT_DIR;   // eval-child reads the DISJOINT held-out ARC set
    env.OMEGA_ORG_EXIT_ON_MEMBER_WALL = "0";   // a member hitting its wall on a HARD held-out task must END THE MEMBER (score 0), NOT process.exit(124) and abort the whole A/B
  } catch {}
  if (allowNames) {
    const joined = allowNames.join(",");
    if (joined.length < 60000) env.OMEGA_ORG_TOOLSET_ALLOW = joined;
    else { const p = resolve(CTX, "genome-allow-" + label + ".json"); writeFileSync(p, JSON.stringify(allowNames)); env.OMEGA_ORG_TOOLSET_ALLOW = "@" + p; }
  } else delete env.OMEGA_ORG_TOOLSET_ALLOW;
  const { stdout } = await execFileP(process.execPath, [THIS_FILE, "--eval-slice", JSON.stringify(files)], { timeout: 1800000, maxBuffer: 5e7, env });
  const m = String(stdout).match(/EVAL_RESULT\s+(\{[\s\S]*\})/);
  if (!m) return { fitness: 0, solved: 0, total: files.length, perTask: {} };
  try { return JSON.parse(m[1]); } catch { return { fitness: 0, solved: 0, total: files.length, perTask: {} }; }
}
async function runPromotionGate({ heldOut, challenger, championAllow = null, label = "consolidate", apply = true }) {
  const alpha = Number(process.env.OMEGA_ORG_PROMOTE_ALPHA || 0.1);
  console.log("[promotion-gate] " + label + ": champion(" + (championAllow ? championAllow.length + " tools" : "full") + ") vs challenger(" + challenger.length + " tools) on " + heldOut.length + " held-out tasks, alpha=" + alpha);
  const champ = await _evalVariant(heldOut, championAllow, label + "-champ");
  const chall = await _evalVariant(heldOut, challenger, label + "-chall");
  const verdict = mcnemarPromote(champ.perTask, chall.perTask, alpha);
  console.log("[promotion-gate] champion " + champ.solved + "/" + champ.total + ", challenger " + chall.solved + "/" + chall.total + " | discordant b(champ-only)=" + verdict.b + " c(chall-only)=" + verdict.c + " McNemar p=" + verdict.p.toFixed(4) + " → " + (verdict.promote ? "PROMOTE" : "HOLD (fail-closed)"));
  let promoted = false, generation = null;
  if (verdict.promote && apply) {
    try {
      const genome = loadJSON(GENOME, { generation: 0, bestScores: {} });
      const bak = GENOME + ".gen" + (genome.generation ?? 0) + ".bak";
      try { writeFileSync(bak, JSON.stringify(genome, null, 1)); } catch {}
      generation = (genome.generation ?? 0) + 1;
      // droppedTools = the evolved-AWAY tools (active store \ keptTools) — the ADDITIVE-denylist ACTUATION payload that
      // applyGenomeToLiveSelection reads so the matrix actually adopts this genome (kept + new forges still pass).
      let droppedTools = [];
      try { const _keptSet = new Set(challenger); droppedTools = forgeStore.load().filter((r) => r && r.name && !r.retired).map((r) => r.name).filter((n) => !_keptSet.has(n)); } catch {}
      const next = stampOmegaSchemaVersion({ ...genome, generation, bestScores: { ...(genome.bestScores || {}), arc: chall.fitness }, keptTools: challenger, droppedTools, promotion: { label, championSolved: champ.solved, challengerSolved: chall.solved, b: verdict.b, c: verdict.c, p: verdict.p, alpha, at: new Date().toISOString(), heldOut: heldOut.length } }, { artifactKind: "omega-org-genome" });
      writeFileSync(GENOME, JSON.stringify(next, null, 1));
      promoted = true;
      console.log("[promotion-gate] PROMOTED → gen " + generation + " (revert: restore " + bak + "); keptTools=" + challenger.length + ", droppedTools=" + droppedTools.length);
    } catch (e) { console.log("[promotion-gate] promote write failed (no state change): " + String(e && e.message).slice(0, 120)); }
  }
  return { ...verdict, championSolved: champ.solved, challengerSolved: chall.solved, championPerTask: champ.perTask, challengerPerTask: chall.perTask, promoted, generation };
}
  return { consolidateLibrary, mcnemarPromote, runEvalChild, runPopulationGeneration, runPromotionGate, runSelfVersioning };
}
