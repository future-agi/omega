export function createSpecialistRuntime(dependencies, state) {
  const {
    ADAPTERS,
    MODEL,
    ROSTER_IDS,
    TEAM_ID,
    _withTimeout,
    appendOrgAudit,
    arcVisibleTaskPrompt,
    ex,
    extractAnswer,
    extractCode,
    extractPatch,
    gateCandidates,
    provider,
    pushCandidate,
    queueAdapterCandidate,
    runAgentBounded,
    spawnSpecialist,
    specialistAgentMs,
    specialistAuthorMs,
    specialistStore,
    specialistToolMs,
    specialistTurns,
    tool,
    withOmegaMemberMemory,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("specialist runtime state is required");

function makeRequestSpecialist(sharedTools) {
  return tool({
    name: "request_specialist",
    description: "Request a SPECIALIZED member when THIS task needs a capability the standing roster (lead/analyst/engineer/red-teamer/reviewer) lacks — e.g. signal/Fourier analysis, a chemistry-structure expert, a specific filing parser. Reused if one exists, else created — but ADMITTED ONLY IF execution-verified (it must produce a well-formed deliverable the oracle can grade); it works the task NOW (it can propose_solution) and PERSISTS for future tasks. Use ONLY for a genuine capability gap, not general work.",
    inputSchema: { capability: "string", reason: "string" },
    execute: async ({ capability, reason }) => {
      const cap = String(capability || "").trim();
      if (!cap) return { ok: false, message: "name the capability needed" };
      const benchmark = state.CURRENT_TASK ? state.CURRENT_TASK.benchmark : "?";
      const tb = state.CURRENT_TASK && ADAPTERS[benchmark] ? ADAPTERS[benchmark].brief(state.CURRENT_TASK) : (state.CURRENT_TASK && benchmark === "arc" ? arcVisibleTaskPrompt(state.CURRENT_TASK) : "");
      const specialistTurnCap = specialistTurns(benchmark);
      const specialistMs = specialistAgentMs(benchmark);
      const authorMs = specialistAuthorMs(benchmark);
      const specialistBrief = String(tb || "").slice(0, Number(process.env.OMEGA_ORG_SPECIALIST_BRIEF_CHARS || 14000));
      const runSpecialistAuthor = async (spec, prompt, options = {}) => {
        return await runAgentBounded(
          "specialist-author",
          authorMs,
          withOmegaMemberMemory(spec, benchmark),
          prompt,
          { ...options, providers: options.providers || [provider], maxTurns: Math.max(1, Math.min(2, Number(options.maxTurns || 1))) },
        );
      };
      const runSpecialistAgent = async (sp, prompt) => {
        const ac = new AbortController();
        try {
          return await runAgentBounded("specialist", specialistMs, withOmegaMemberMemory({ name: sp.name, instructions: "You are " + sp.name + ", a SPECIALIST Omega spawned for this gap. " + sp.mandate, model: MODEL, tools: sharedTools }, benchmark), prompt, { providers: [provider], maxTurns: specialistTurnCap, signal: ac.signal });
        } finally {
          try { ac.abort(); } catch {}
        }
      };
      // Run the authored specialist as an agent (it can propose_solution) and capture its output.
      // CACHE the finding by specialist name so the verifier's run is REUSED by runSpecialist (no double Gemini spend).
      const _findingCache = new Map();
      const runOne = async (sp) => {
        const key = sp && sp.name;
        if (key && _findingCache.has(key)) return _findingCache.get(key);
        let finding;
        try { const out = await runSpecialistAgent(sp, "SPECIALIST FOCUS: " + cap + "\n\n" + specialistBrief); finding = ex(out); }
        catch (e) { finding = "[specialist run errored: " + String(e && e.message).slice(0, 80) + "]"; }
        if (key) _findingCache.set(key, finding);
        return finding;
      };
      try {
        const res = await _withTimeout("request_specialist", specialistToolMs(benchmark, specialistMs), () => spawnSpecialist({
          task: { benchmark, id: state.CURRENT_TASK ? state.CURRENT_TASK.id : "?", objective: cap },
          capabilityGap: cap,
          roster: ROSTER_IDS,
          store: specialistStore,
          runAgent: runSpecialistAuthor, provider, model: MODEL,
          // EXECUTION-GATED ADMISSION (organ #1 firewall): a candidate is admitted ONLY if, when run, it
          // deposits a well-formed deliverable that passes the cheap acceptance gate — a function of REALITY
          // (its actual output), never the model's self-claim. (The deeper ground-truth check is the oracle
          // in verifyNode, which grades whatever candidate this specialist deposited into CANDIDATES.)
          verifier: async (candidate) => {
            const before = state.CANDIDATES.length;
            const finding = await runOne(candidate);
            const produced = state.CANDIDATES.length > before;
            if (!produced) {
              // salvage a deliverable from its free text so a narrating specialist can still be judged on output.
              if (benchmark === "arc") { const c = extractCode(finding); if (c) pushCandidate({ by: candidate.name, code: c, note: "specialist" }); }
              else if (benchmark === "swe") { const p = extractPatch(finding); if (p) queueAdapterCandidate({ by: candidate.name, patch: p, note: "specialist" }, { postprocess: false, source: "specialist" }); }
              else { const a = extractAnswer(finding); if (a) pushCandidate({ by: candidate.name, answer: a, note: "specialist" }); }
            }
            const last = state.CANDIDATES.length > before ? state.CANDIDATES[state.CANDIDATES.length - 1] : null;
            if (!last) return { pass: false, finding };
            const g = await gateCandidates(benchmark, [last]);
            return { pass: g.accepted.length > 0, finding };
          },
          runSpecialist: async (sp) => ({ finding: String(await runOne(sp)).slice(0, 700) }),
        }));
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "request-specialist-decision",
          benchmark,
          task: state.CURRENT_TASK ? state.CURRENT_TASK.id : "?",
          team: TEAM_ID,
          capability: cap.slice(0, 240),
          reason: String(reason || "").slice(0, 500),
          decision: res && res.decision,
          ok: !!(res && res.decision && res.decision !== "reject"),
          specialist: res && res.specialist && res.specialist.name,
          coverage: res && res.coverage,
          candidateCount: state.CANDIDATES.length,
          message: String(res && res.reason || "").slice(0, 500),
        });
        if (res.decision === "reject") return { ok: false, specialist: null, message: "specialist NOT admitted: " + res.reason };
        state.WORKED_ASSIGNEES.add(res.specialist && res.specialist.name || "specialist");
        return { ok: true, specialist: res.specialist && res.specialist.name, reused: res.decision === "reuse", admitted: res.decision === "spawn", finding: (res.ran && res.ran.finding) || res.reason };
      } catch (e) {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "request-specialist-decision",
          benchmark,
          task: state.CURRENT_TASK ? state.CURRENT_TASK.id : "?",
          team: TEAM_ID,
          capability: cap.slice(0, 240),
          reason: String(reason || "").slice(0, 500),
          decision: "error",
          ok: false,
          message: "specialist spawn errored: " + String(e && e.message).slice(0, 500),
        });
        return { ok: false, message: "specialist spawn errored: " + String(e && e.message).slice(0, 100) };
      }
    },
  });
}
  return { makeRequestSpecialist };
}
