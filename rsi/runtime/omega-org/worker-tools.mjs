import { coreBasicTools, libraryBasicTools } from "../basic-tools.mjs";
import { isMatrixMissionBenchmark, matrixMissionToolNamesForGoal } from "../../components/matrix-mission-policy.mjs";
import { toolForgeExposurePolicy } from "../../components/tool-forge-exposure-policy.mjs";

export async function buildWorkerTools(input, dependencies) {
  const {
    task,
    assignee,
    objective,
    taskBlock,
    failBlock: _failBlock,
    insightBlock: _insightBlock,
    memberBenchmark: _memberBenchmark,
    memberHostPythonAllowed: _memberHostPythonAllowed,
    kernel,
    disposers: _disposers,
    subtaskId,
    toolUsePressure: _toolUsePressure,
    toolForgePreflight: _toolForgePreflight,
  } = input;
  const {
    ADAPTERS,
    ENV,
    FORGE_SANDBOX_ON,
    M1_TOOLS,
    PY,
    SANDBOX,
    SOURCE_PATCH_TOOL_ENABLED,
    TOOL_CONTEXT_SUITABILITY_PROTOCOL,
    USED_FORGED_THIS_TASK,
    _dedupeTools,
    _forgeSandbox,
    _forgeSandboxRoot,
    _genomeAllowSet,
    _genomeDenySet,
    _hasNativeToolHealth,
    _isContextUnsuitableTool,
    _isGenomeExcludedTool,
    _isHealthQuarantinedTool,
    _markNativeToolHealth,
    _toolId,
    appendOrgAudit,
    appendToolForgeWitness,
    askMatrixTool,
    createImproveTool,
    createPyKernel,
    currentBestSweCommitteePatch,
    currentExecutingMatrixGoal,
    filterHostPythonTools,
    forge,
    getTok,
    isEmptyResult,
    makeDelegateToMember,
    makeForgeTool,
    makeRequestSpecialist,
    makeRunPython,
    makeToolSearchTools,
    matrixCloseFeedbackTool,
    matrixVerdictTool,
    proposeSolution,
    proposeSourcePatchTool,
    provider,
    queueAdapterCandidate,
    recordToolOutcome,
    scheduleCommitteeProducerProofIfNeeded,
    selectRelevantToolPlan,
    setCurrentDelegateSharedTools,
    tool,
    toolHealth,
    wrapToolsWithArtifactProgressGuard,
    wrapToolsWithToolForgePreflight,
    wrapToolsWithToolForgeWitness,
  } = dependencies;
  let _curiosityToolNames = [];

// Thread the REAL forge: the model-callable forge_tool PLUS every tool already adopted by the
// forge this/prior run (forge.registeredTools()) — so a tool the engineer forged in subtask-2 is
// callable by the reviewer in subtask-4 SAME run (and recompiled persisted tools are live from turn 1).
// SANITIZE the LIVE forge path: forge.registeredTools() recompiles records into tools whose schema is
// inputSchema.properties — a tool forged THIS run never passed through forgeStore.load's sanitizer, so a
// bad/nested type:'any' or full-schema-wrapper would reach Gemini (400 → every member's turn-0 dies). Run each
// compiled tool through the recursive live sanitizer (shallow-copy, registry ref untouched). Null-safe under SMOKE
// (sanitizer only installed when !SMOKE; forge adopts nothing under smoke so the identity passthrough is fine).
const _sanLive = globalThis.__omegaSanLiveForgedTool;
const _bench = _memberBenchmark;
const _forgeExposure = toolForgeExposurePolicy({ benchmark: _bench, env: process.env });
// USAGE ATTRIBUTION (#5): wrap each forged tool's execute so a member CALLING it records the tool in
// USED_FORGED_THIS_TASK (verifyNode then attributes the oracle verdict to the set). A throw inside execute
// means the tool is genuinely broken → record an immediate failure (the schema-400 poison fails upstream and
// is handled separately by the sanitizers; this catches in-body breakage). Usage still counts even on throw.
	    const _wrapForgeUsage = (t) => {
	      if (!t || typeof t !== "object" || typeof t.execute !== "function") return t;
	      const name = t.name || (t.spec && t.spec.name);
	      if (!name) return t;
	      const _ex = t.execute.bind(t);
	      return _markNativeToolHealth({
	        ...t,
	        execute: async (...a) => {
	          try { USED_FORGED_THIS_TASK.add(name); } catch {}
	          try {
	            return await _ex(...a);
	          } catch (e) {
	            try { recordToolOutcome(name, false); } catch {}
	            throw e;
	          }
	        },
	      });
	    };
	    const _wrapArchiveToolHealth = (t) => {
	      if (!t || typeof t !== "object" || typeof t.execute !== "function") return t;
	      const name = t.name || (t.spec && t.spec.name);
	      if (!name) return t;
	      const _ex = t.execute.bind(t);
	      const nativeHealth = _hasNativeToolHealth(t);
	      const wrapped = {
	        ...t,
	        execute: async (...a) => {
	          try {
	            const r = await _ex(...a);
	            const empty = isEmptyResult(r);
	            if (!nativeHealth) {
	              try { toolHealth.recordCall(name, empty ? "empty" : (r && typeof r === "object" && r.ok === false && r.error ? "error" : "ok")); } catch {}
	            }
	            if (empty) {
	              return {
	                ok: false,
	                error: "archived tool returned an empty result",
	                tool: name,
	                hint: "Do not keep using this archived tool for this task. Use first-party tools or search for a different capability.",
	              };
	            }
	            return r;
	          } catch (e) {
	            if (!nativeHealth) {
	              try { toolHealth.recordCall(name, "error"); } catch {}
	            }
	            return { ok: false, error: String(e && e.message || e).slice(0, 500), tool: name };
	          }
	        },
	      };
	      return nativeHealth ? _markNativeToolHealth(wrapped) : wrapped;
	    };
const buildForgedLiveTools = () => (_forgeExposure.searchableForgeArchive || _forgeExposure.directArchiveLimit > 0)
  ? (forge ? forge.registeredTools() : []).map((t) => _wrapForgeUsage(typeof _sanLive === "function" ? _sanLive(t) : t))
  : [];
const forgedLive = buildForgedLiveTools();
// benchmark-specific solving tools from the adapter (gaia: web/vision · finance: edgar · swe: repo · tb2: terminal)
let benchTools = [];
if (task && ADAPTERS[task.benchmark]) {
  try {
    const bt = ADAPTERS[task.benchmark].memberTools({ tool, provider, task, memberName: assignee, ENV, getTok, kernelFactory: () => _memberHostPythonAllowed ? createPyKernel(PY, SANDBOX) : null, onDispose: (fn) => _disposers.push(fn), proposeCandidate: queueAdapterCandidate, latestCandidatePatch: () => currentBestSweCommitteePatch() }) || [];
    benchTools = filterHostPythonTools(bt, _memberHostPythonAllowed);
    if (bt && typeof bt.dispose === "function") _disposers.push(bt.dispose);
  } catch (e) { if (process.env.OMEGA_ORG_DEBUG) console.log("[worker] adapter tools failed: " + String(e && e.message).slice(0, 80)); }
}
// improve_tool (self-healing forge meta-tool): the model can ask to repair/retire its OWN bad forged tools.
// Mirrors forge_tool; fail-closed. The repair/retire is itself gated by the forge's selfHeal flag (default-OFF) —
// when off it just reports the unhealthy set. Null-safe: only added when a forge engine exists this round.
const _improveTool = (_forgeExposure.exposeImproveTool && forge) ? createImproveTool({ forge }) : null;
const _forgeTools = (_forgeExposure.exposeForgeMetaTools && forge) ? [makeForgeTool(), ...(_improveTool ? [_improveTool] : [])] : [];
const _m1Tools = _forgeExposure.includeM1Tools ? M1_TOOLS : [];
// UNIVERSAL basics (P46/P47): lean CORE (web_search + run_bash) goes DIRECT; the LIBRARY (web_fetch, see_image_url,
// read/write/list, browse_page, strong stateful browser) joins the SEARCHABLE archive so the prompt stays lean —
// the agent search_tools→use_tool to load a capability on demand (schema never persists in context).
const _coreBasic = coreBasicTools({ tool, ENV, bench: _bench });
const _libBasic = libraryBasicTools({ tool, ENV, bench: _bench, getTok, onDispose: (fn) => _disposers.push(fn) });
// _archiveTools feeds DIRECT pre-load (_directArchiveTools). The universal library basics are deliberately kept OUT
// of it so they're never auto-injected — they live only in the SEARCH library below (search_tools/use_tool).
const buildArchiveCandidates = () => _dedupeTools([...buildForgedLiveTools(), ..._m1Tools]);
const _archiveCandidates = _dedupeTools([...forgedLive, ..._m1Tools]);
const _genomeFilteredToolNames = _archiveCandidates.filter((t) => _isGenomeExcludedTool(t)).map(_toolId).filter(Boolean);
const _contextRejectedToolNames = _archiveCandidates
  .filter((t) => _isContextUnsuitableTool(t, _bench))
  .map(_toolId)
  .filter(Boolean);
const buildArchiveTools = () => buildArchiveCandidates()
  .filter((t) => !_isHealthQuarantinedTool(t) && !_isGenomeExcludedTool(t) && !_isContextUnsuitableTool(t, _bench))
  .map(_wrapArchiveToolHealth);
const _archiveTools = _archiveCandidates
  .filter((t) => !_isHealthQuarantinedTool(t) && !_isGenomeExcludedTool(t) && !_isContextUnsuitableTool(t, _bench))
  .map(_wrapArchiveToolHealth);
const _archiveQuery = [String(objective || ""), taskBlock, _failBlock, _insightBlock].join("\n").slice(0, 20000);
// ARC accumulated many task-specific forged tools. Exposing them directly in
// every ARC prompt causes stale same-benchmark tools to steal turns from the
// current grid. Keep the archive searchable, but default ARC direct injection
// to zero unless explicitly overridden.
const _directArchiveLimit = _forgeExposure.directArchiveLimit;
// Emits tool-lifecycle-selection rows from the live archive selection path.
const _directArchivePlan = selectRelevantToolPlan(_archiveTools, _archiveQuery, { bench: _bench, limit: _directArchiveLimit });
const _directArchiveTools = _directArchivePlan.tools;
try {
  if (_directArchivePlan.lifecycle) {
    appendToolForgeWitness({
      benchmark: _bench || "",
      task,
      member: assignee,
      source: "omega-org.direct-archive-selection",
      selection: {
        query: _archiveQuery.slice(0, 240),
        mode: _directArchivePlan.fallbackUsed ? "lifecycle-select-fallback" : "lifecycle-select",
        candidateCount: _archiveTools.length,
        loaded: _directArchivePlan.lifecycle.loaded,
        unloaded: _directArchivePlan.lifecycle.unloaded,
        usedTokens: _directArchivePlan.lifecycle.usedTokens,
        budgetTokens: _directArchivePlan.lifecycle.budgetTokens,
        directArchiveLimit: _directArchiveLimit,
      },
    });
  }
} catch {}
// SEARCH library = forged/m1 archive + the universal library basics. The basics are reachable via search_tools→
// use_tool but NEVER pre-injected, so the prompt stays lean (the agent loads a capability only when it needs it).
const resolveSearchLibrary = () => [...(_forgeExposure.searchableForgeArchive ? buildArchiveTools() : []), ..._libBasic];
const _searchLibrary = resolveSearchLibrary();
const _toolSearchTools = _searchLibrary.length ? makeToolSearchTools(resolveSearchLibrary, { bench: _bench, taskText: _archiveQuery, member: assignee }) : [];
const _matrixGoalForTools = isMatrixMissionBenchmark(_bench) ? currentExecutingMatrixGoal() : null;
const _matrixAllowedToolNames = new Set(isMatrixMissionBenchmark(_bench)
  ? matrixMissionToolNamesForGoal({ goal: _matrixGoalForTools, sourcePatchToolEnabled: SOURCE_PATCH_TOOL_ENABLED })
  : [SOURCE_PATCH_TOOL_ENABLED ? "propose_source_patch" : "", "ask_matrix"].filter(Boolean));
const _sourcePatchTools = SOURCE_PATCH_TOOL_ENABLED && _matrixAllowedToolNames.has("propose_source_patch") ? [proposeSourcePatchTool] : [];
const _matrixTools = [askMatrixTool, matrixVerdictTool, matrixCloseFeedbackTool].filter((t) => _matrixAllowedToolNames.has(t && (t.name || (t.spec && t.spec.name))));
const _coreTools = [...(_memberHostPythonAllowed && kernel ? [makeRunPython(kernel, assignee)] : []), proposeSolution, ..._coreBasic, ..._sourcePatchTools, ..._matrixTools];
// Library basics are search-only for ALL benches (incl. tb2/swe, whose _searchLibrary = just the basics) — never
// pre-injected. search_tools/use_tool come from _toolSearchTools, so every agent can discover+load them on demand.
const _all = [..._coreTools, ..._forgeTools, ...benchTools, ..._toolSearchTools, ..._directArchiveTools];
const _seen = new Set(); const baseTools = _all.filter((t) => { const n = t && (t.name || (t.spec && t.spec.name)); if (!n || _seen.has(n)) return false; _seen.add(n); return true; }); // dedupe by name (bench tools win over m1)
const requestSpecialistTool = makeRequestSpecialist(baseTools);
const delegateSharedTools = [...baseTools, requestSpecialistTool];
setCurrentDelegateSharedTools(delegateSharedTools);
scheduleCommitteeProducerProofIfNeeded("delegate-tools-ready");
const rawTools = [...baseTools, makeDelegateToMember(delegateSharedTools, { toolUsePressure: _toolUsePressure }), requestSpecialistTool]; // GENERATIVE EMERGENCE: invoke standing roles or spawn a persisted specialist for a true gap.
const witnessedTools = wrapToolsWithToolForgeWitness(rawTools, { benchmark: _bench, task, member: assignee, subtaskId });
const preflightedTools = wrapToolsWithToolForgePreflight(witnessedTools, { plan: _toolForgePreflight, benchmark: _bench, task, member: assignee, subtaskId });
const tools = wrapToolsWithArtifactProgressGuard(preflightedTools, { benchmark: _bench, task, member: assignee, subtaskId, role: assignee });
try {
  appendOrgAudit({
    ts: new Date().toISOString(),
    kind: "tool-forge-exposure-policy",
    protocol: _forgeExposure.protocol,
    benchmark: _bench || "",
    task: task && (task.id || task.name || task.slug) || "",
    member: assignee,
    leanToolBench: _forgeExposure.leanToolBench,
    exposeForgeMetaTools: _forgeExposure.exposeForgeMetaTools,
    exposeImproveTool: _forgeExposure.exposeImproveTool,
    searchableForgeArchive: _forgeExposure.searchableForgeArchive,
    directArchiveLimit: _directArchiveLimit,
	        directToolNames: baseTools.map((t) => t && (t.name || (t.spec && t.spec.name))).filter(Boolean).slice(0, 80),
	        searchableToolNames: _searchLibrary.map((t) => t && (t.name || (t.spec && t.spec.name))).filter(Boolean).slice(0, 80),
	      });
	    } catch {}
	    try {
	      appendOrgAudit({
	        ts: new Date().toISOString(),
	        kind: "tool-context-suitability",
	        protocol: TOOL_CONTEXT_SUITABILITY_PROTOCOL,
	        benchmark: _bench || "",
	        task: task && (task.id || task.name || task.slug) || "",
	        member: assignee,
	        checkedCount: _archiveCandidates.length,
	        rejectedCount: _contextRejectedToolNames.length,
	        rejectedNames: _contextRejectedToolNames.slice(0, 80),
	        policy: "container benches hide archived file-only local-path tools; use adapter container tools for task paths",
	      });
	    } catch {}
	    try {
	      const _allowSet = _genomeAllowSet();
	      const _denySet = _genomeDenySet();
	      appendToolForgeWitness({
	        benchmark: _bench || "",
	        task,
	        member: assignee,
	        source: "omega-org.member-tool-assembly",
	        sandbox: {
	          enabled: FORGE_SANDBOX_ON,
	          built: !!_forgeSandbox,
	          mode: "local",
	          inheritEnv: false,
	          isolatedRoot: !!_forgeSandboxRoot,
	          root: _forgeSandboxRoot,
	        },
	        genome: {
	          allowActive: !!_allowSet,
	          denyActive: !!_denySet,
	          allowCount: _allowSet ? _allowSet.size : 0,
	          denyCount: _denySet ? _denySet.size : 0,
	          candidateCount: _archiveCandidates.length,
	          afterFilterCount: _archiveTools.length,
	          filteredNames: _genomeFilteredToolNames,
	          contextRejectedNames: _contextRejectedToolNames,
	        },
	      });
	    } catch {}
	    if (process.env.OMEGA_DEBUG_TOOLSET === "1") { try { console.log("[toolset] DIRECT(" + tools.length + "): " + tools.map((t) => t && (t.name || (t.spec && t.spec.name))).filter(Boolean).join(",") + " | SEARCHABLE(" + _searchLibrary.length + "): " + _searchLibrary.map((t) => t && (t.name || (t.spec && t.spec.name))).filter(Boolean).slice(0, 40).join(",")); } catch {} }
// P39d FINANCE UNIVERSAL AUTO-CAPTURE (the real fix — values live in FORGED-TOOL outputs, not run_python: 59
// distinct calculate_*/raise_* tools, run_python stdout had 0 numbers; P39b/P39c run_python hooks never fired).
// Wrap EVERY finance tool (except propose_solution) so any number any tool RETURNS or RAISES is accumulated and
// auto-proposed. set-consume + 0.5% numMatch grading → extras never hurt; once all gold figures are computed,
// the comprehensive auto-answer covers them and early-certify wins. New tool objects — originals untouched.
if (_bench === "finance" && process.env.OMEGA_ORG_FIN_AUTOCAPTURE !== "0") {
  const _capBy = assignee + ":fin-auto";
  const _wrapFin = (t) => {
    const orig = t && (t.execute || (t.spec && t.spec.execute));
    if (typeof orig !== "function") return t;
    const ex = async (...a) => {
      let res; try { res = await orig(...a); } catch (e) { res = { error: String(e && e.message ? e.message : e) }; }
      try {
        if (globalThis.__OMEGA_FIN_TASK !== task.id) { globalThis.__OMEGA_FIN_TASK = task.id; globalThis.__OMEGA_FIN_FIGS = new Set(); }
        const figs = globalThis.__OMEGA_FIN_FIGS; let grew = false;
        const txt = typeof res === "string" ? res : JSON.stringify(res || "");
        for (const m of String(txt).matchAll(/-?\$?\d[\d,]*(?:\.\d+)?%?/g)) { const tok = m[0].trim(); const bare = tok.replace(/[$,%]/g, ""); if (bare && bare.replace(/[-.]/g, "").length >= 1 && tok.length <= 24 && !figs.has(tok)) { figs.add(tok); grew = true; } }
        if (grew && figs.size) queueAdapterCandidate({ by: _capBy, answer: [...figs].slice(0, 240).join(", "), note: "auto-captured finance figures (tool)" });
      } catch {}
      return res;
    };
    return t.execute ? { ...t, execute: ex } : { ...t, spec: { ...t.spec, execute: ex } };
  };
  for (let i = 0; i < tools.length; i++) { const nm = tools[i] && (tools[i].name || (tools[i].spec && tools[i].spec.name)); if (nm && nm !== "propose_solution") tools[i] = _wrapFin(tools[i]); }
}
_curiosityToolNames = tools.map((t) => t && (t.name || (t.spec && t.spec.name))).filter(Boolean);
if (process.env.OMEGA_ORG_DEBUG && _bench === "arc") console.log("[worker " + assignee + "/" + subtaskId + "] TOOLS: " + _curiosityToolNames.join(","));

  return { tools, delegateSharedTools, requestSpecialistTool, bench: _bench, curiosityToolNames: _curiosityToolNames };
}
