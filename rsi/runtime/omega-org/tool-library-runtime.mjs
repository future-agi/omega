export function createToolLibraryRuntime(dependencies, state) {
  const {
    BRAIN,
    CTX,
    FORGE_SANDBOX_ON,
    SMOKE,
    TOOL_CONTEXT_SUITABILITY_PROTOCOL,
    _withTimeout,
    appendToolForgeWitness,
    forgeStore,
    isEmptyResult,
    isQuarantinedToolHealthRecord,
    loadJSON,
    pruneRecords,
    readFileSync,
    resolve,
    selectToolsForContext,
    statSync,
    tool,
    toolContextSuitability,
    toolHealth,
    upsertVersion,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("tool library runtime state is required");

const _toolId = (t) => t && (t.name || (t.spec && t.spec.name) || t.id || "");
const _toolDesc = (t) => String((t && (t.description || (t.spec && t.spec.description))) || "");
const _toolSchema = (t) => {
  try { return t.inputSchema || (t.spec && t.spec.inputSchema) || {}; } catch { return {}; }
};
const _STOP_TOKENS = new Set("the and for with that this from into your you are was were have has had but not all any can will must use using task issue problem solve answer output input current concrete benchmark omega society tool tools function data file files repo source search read write compute calculate extract parse find list exact hidden official patch diff grid color object shape finance gaia arc swe tb2".split(" "));
function _toolKw(s) {
  const out = new Set();
  for (const m of String(s || "").toLowerCase().match(/[a-z0-9_]{3,}/g) || []) {
    for (const p of m.split(/_+/)) if (p.length >= 3 && !_STOP_TOKENS.has(p)) out.add(p);
    if (!_STOP_TOKENS.has(m)) out.add(m);
  }
  return out;
}
function _dedupeTools(tools) {
  const out = []; const seen = new Set();
  for (const t of tools || []) {
    const n = _toolId(t);
    if (!n || seen.has(n)) continue;
    seen.add(n); out.push(t);
  }
  return out;
}
const _TOOL_HEALTH_QUARANTINE = process.env.OMEGA_TOOL_HEALTH_QUARANTINE !== "0";
let _TOOL_HEALTH_CACHE = { mtimeMs: -1, byName: new Map() };
let _FORGED_SPEC_CACHE = { mtimeMs: -1, byName: new Map() };
let _FORGE_STORE_RETIRE_SCAN_MTIME = -1;
const OMEGA_NATIVE_TOOL_HEALTH_TRACKED = Symbol.for("omega.nativeToolHealthTracked");
function _markNativeToolHealth(t) {
  try { Object.defineProperty(t, OMEGA_NATIVE_TOOL_HEALTH_TRACKED, { value: true, enumerable: false }); } catch {}
  return t;
}
function _hasNativeToolHealth(t) {
  return !!(t && t[OMEGA_NATIVE_TOOL_HEALTH_TRACKED]);
}
function _toolHealthByName() {
  if (SMOKE || !_TOOL_HEALTH_QUARANTINE) return new Map();
  const f = BRAIN + "/forged-tool-health.json";
  try {
    const st = statSync(f);
    if (_TOOL_HEALTH_CACHE.mtimeMs === st.mtimeMs) return _TOOL_HEALTH_CACHE.byName;
    const arr = JSON.parse(readFileSync(f, "utf8"));
    const byName = new Map();
    for (const r of Array.isArray(arr) ? arr : []) if (r && r.name) byName.set(String(r.name), r);
    _TOOL_HEALTH_CACHE = { mtimeMs: st.mtimeMs, byName };
    return byName;
  } catch {
    return _TOOL_HEALTH_CACHE.byName || new Map();
  }
}
function _forgedSpecByName() {
  if (SMOKE || !_TOOL_HEALTH_QUARANTINE) return new Map();
  const f = BRAIN + "/forged-org-tools.json";
  try {
    const st = statSync(f);
    if (_FORGED_SPEC_CACHE.mtimeMs === st.mtimeMs) return _FORGED_SPEC_CACHE.byName;
    const arr = JSON.parse(readFileSync(f, "utf8"));
    const byName = new Map();
    for (const r of Array.isArray(arr) ? arr : []) if (r && r.name) byName.set(String(r.name), r);
    _FORGED_SPEC_CACHE = { mtimeMs: st.mtimeMs, byName };
    return byName;
  } catch {
    return _FORGED_SPEC_CACHE.byName || new Map();
  }
}
function _isHealthRecordQuarantined(h) {
  try { return isQuarantinedToolHealthRecord(h); } catch { return false; }
}
function _isStaticQuarantinedTool(t) {
  const r = _forgedSpecByName().get(_toolId(t));
  return _isStaticQuarantinedForgeRecord(r);
}
function _isStaticQuarantinedForgeRecord(r) {
  if (!r || r.retired === true) return false;
  // TIER-3: a properly-declared SANDBOX-runtime record is EXEMPT from the pure-helper code scan + the
  // python/sandbox/network capability bans below — deps/network/non-JS is its WHOLE PURPOSE, and its
  // isolation is the env-scrubbed subprocess, not a regex on the record. Exempt ONLY when the sandbox is
  // wired (FORGE_SANDBOX_ON); flag OFF ⇒ such a record can't register anyway (compile returns null) and
  // the strict scan is byte-identical. (Eval-shim/dummy-test bans still apply — see below for those.)
  if (FORGE_SANDBOX_ON && r.runtime === "sandbox" && (r.language === "python" || r.language === "node")) {
    const cap = (String(r.capability || "") + "\n" + String(r.description || "")).replace(/[_-]+/g, " ");
    if (/\b(dummy|mock|fallback|bypass)\b[^.\n]{0,80}\b(test|self[- ]?test|adoption|pass)\b/i.test(cap)) return true; // still ban fake-test shims
    return false;
  }
  const code = String(r.code || "");
  const capability = (String(r.capability || "") + "\n" + String(r.description || "")).replace(/[_-]+/g, " ");
  if (/\brequire\s*\(|\bimport\s+|node:fs|child_process|process\.|fs\.|readFileSync|writeFileSync|execSync|spawnSync|\bfetch\s*\(/.test(code)) return true;
  if (/\b(execute|run)\b[^.\n]{0,90}\b(arbitrary|custom)?\s*(python|code|script)\b/i.test(capability)) return true;
  if (/\b(python|sandbox|kernel)\b[^.\n]{0,120}\b(disposed|offline|down|dead|crashed|not ready|unavailable|timing out)\b/i.test(capability)) return true;
  if (/\b(disposed|offline|down|dead|crashed|not ready|unavailable|timing out)\b[^.\n]{0,120}\b(python|sandbox|kernel)\b/i.test(capability)) return true;
  if (/\b(container|docker|piston|workspace|working directory|local file|local files)\b/i.test(capability)) return true;
  if (/\b(search|fetch|download|retrieve|query|crawl|scrape)\b[^.\n]{0,120}\b(web|internet|network|website|page|pages|api|wikipedia|wikidata|youtube|openreview|wayback|nypl|sec|edgar|search engine|search results|base)\b/i.test(capability)) return true;
  if (/\b(dummy|mock|fallback|bypass)\b[^.\n]{0,80}\b(test|self[- ]?test|adoption|pass)\b/i.test(capability)) return true;
  return false;
}
function _isBenchmarkLeakTool(t, bench) {
  const b = String(bench || "").toLowerCase();
  if (!b) return false;
  const hay = (_toolId(t) + " " + _toolDesc(t) + " " + JSON.stringify(_toolSchema(t) || {}))
    .toLowerCase()
    .replace(/[_-]+/g, " ");
  if (b === "gaia") {
    if (/\bgaia\b/.test(hay) && /\b(gold|answer|final answer|answer key|validation|test split|dataset|hugging ?face|leaderboard|task id)\b/.test(hay)) return true;
    if (/\b(retrieve|fetch|download|load|parse|query|search|locate|find|return|get)\b[^.\n]{0,160}\b(gaia|hugging ?face|hf)\b[^.\n]{0,180}\b(gold|answer|final answer|answer key)\b/.test(hay)) return true;
  }
  if (b === "finance") {
    if (/\bfinance\b/.test(hay) && /\b(gold|answer key|rubric answer|public csv answer)\b/.test(hay)) return true;
  }
  if (b === "arc") {
    if (/\barc\b/.test(hay) && /\b(hidden|gold|test output|solution key|answer key)\b/.test(hay)) return true;
  }
  return false;
}
function _toolContextSuitability(t, bench) {
  try {
    return toolContextSuitability({
      name: _toolId(t),
      description: _toolDesc(t),
      inputSchema: _toolSchema(t),
    }, { benchmark: bench });
  } catch {
    return { protocol: TOOL_CONTEXT_SUITABILITY_PROTOCOL, suitable: true, reason: "policy-error-open", tool: _toolId(t) };
  }
}
function _isContextUnsuitableTool(t, bench) {
  return !_toolContextSuitability(t, bench).suitable;
}
function _retireStaticQuarantinedForgeStore() {
  if (SMOKE || process.env.OMEGA_FORGE_STATIC_RETIRE === "0") return;
  const f = BRAIN + "/forged-org-tools.json";
  try {
    const st = statSync(f);
    if (_FORGE_STORE_RETIRE_SCAN_MTIME === st.mtimeMs) return;
    const arr = JSON.parse(readFileSync(f, "utf8"));
    if (!Array.isArray(arr)) return;
    const bad = arr.filter((r) => _isStaticQuarantinedForgeRecord(r));
    _FORGE_STORE_RETIRE_SCAN_MTIME = st.mtimeMs;
    if (!bad.length) return;
    const now = new Date().toISOString();
    for (const r of bad) {
      r.retired = true;
      r.retiredAt = now;
      r.retiredReason = r.retiredReason || "static-forge-policy";
      r.updatedAt = now;
    }
    writeFileSync(f, JSON.stringify(arr, null, 2) + "\n");
    _FORGED_SPEC_CACHE = { mtimeMs: -1, byName: new Map() };
    try { console.log("[FORGE_STORE_STATIC_RETIRE] retired=" + bad.length); } catch {}
  } catch {}
}
function _isHealthQuarantinedTool(t) {
  return _isHealthRecordQuarantined(_toolHealthByName().get(_toolId(t))) || _isStaticQuarantinedTool(t);
}
// ── GENERATION-EVOLUTION genome allowlist (default-OFF) ───────────────────────────────────────────────────
// When OMEGA_ORG_TOOLSET_ALLOW is set (comma-list of forged-tool names, or "@<path>" to a JSON array file), the
// active forged library is RESTRICTED to that set: search_tools/use_tool/archive surface ONLY allowed tools. This
// is how runGenerationEvolve A/Bs a CONSOLIDATED library against the FULL one on a held-out EXECUTION slice WITHOUT
// mutating the durable store. Env unset ⇒ _genomeAllowSet() returns null ⇒ _isGenomeExcludedTool() is always false
// ⇒ every filter site below is byte-identical to before. The live fleet never sets this var.
let _GENOME_ALLOW_CACHE; // undefined = uncomputed; null = no restriction; Set = restrict to these names
function _genomeAllowSet() {
  if (_GENOME_ALLOW_CACHE !== undefined) return _GENOME_ALLOW_CACHE;
  const raw = String(process.env.OMEGA_ORG_TOOLSET_ALLOW || "").trim();
  if (!raw) return (_GENOME_ALLOW_CACHE = null);
  try {
    const names = raw.startsWith("@") ? JSON.parse(readFileSync(raw.slice(1), "utf8")) : raw.split(",").map((s) => s.trim()).filter(Boolean);
    return (_GENOME_ALLOW_CACHE = new Set(names));
  } catch { return (_GENOME_ALLOW_CACHE = null); }
}
// GENOME DENYLIST (OMEGA_ORG_TOOLSET_DENY) — the ACTUATION channel for a PROVEN genome's update. Unlike the allowlist
// (which pins a sub-society to EXACTLY a version), the denylist is ADDITIVE: it excludes ONLY the tools the genome evolved
// AWAY from (droppedTools), so kept tools AND any newly-forged tools still pass → the matrix adopts the evolved genome
// WITHOUT freezing further evolution. Env unset ⇒ null ⇒ byte-identical. This is the "matrix update — on all" lever: every
// team reads the shared genome.json and applies its droppedTools, so a promotion propagates to the whole population.
let _GENOME_DENY_CACHE; // undefined = uncomputed; null = no denylist; Set = exclude these names (additive)
function _genomeDenySet() {
  if (_GENOME_DENY_CACHE !== undefined) return _GENOME_DENY_CACHE;
  const raw = String(process.env.OMEGA_ORG_TOOLSET_DENY || "").trim();
  if (!raw) return (_GENOME_DENY_CACHE = null);
  try {
    const names = raw.startsWith("@") ? JSON.parse(readFileSync(raw.slice(1), "utf8")) : raw.split(",").map((s) => s.trim()).filter(Boolean);
    return (_GENOME_DENY_CACHE = new Set(names));
  } catch { return (_GENOME_DENY_CACHE = null); }
}
function _isGenomeExcludedTool(t) {
  const id = _toolId(t);
  const allow = _genomeAllowSet();
  if (allow && !allow.has(id)) return true;     // canary allowlist: pin to EXACTLY a genome version (sub-society A/B)
  const deny = _genomeDenySet();
  if (deny && deny.has(id)) return true;        // ADDITIVE genome denylist: exclude only the evolved-away tools; kept + new forges pass
  return false;
}
// ACTUATION: apply a PROVEN genome's droppedTools to LIVE tool selection. Non-destructive (process.env only — NEVER
// mutates the durable forged-org-tools.json). Additive denylist → kept + newly-forged tools keep working. Returns count.
function applyGenomeToLiveSelection(g, why) {
  try {
    const dropped = Array.isArray(g && g.droppedTools) ? g.droppedTools.filter(Boolean) : [];
    if (!dropped.length) return 0;
    const joined = dropped.join(",");
    if (joined.length < 60000) process.env.OMEGA_ORG_TOOLSET_DENY = joined;
    else { const p = resolve(CTX, "genome-deny-live.json"); writeFileSync(p, JSON.stringify(dropped)); process.env.OMEGA_ORG_TOOLSET_DENY = "@" + p; }
    _GENOME_DENY_CACHE = undefined;   // force the next chokepoint to re-read the updated denylist
    if (!SMOKE) console.log("[omega-org] GENOME APPLIED (" + why + ", gen " + (g && g.generation != null ? g.generation : "?") + "): live selection now EXCLUDES " + dropped.length + " evolved-away tool(s); kept + new forges still pass (additive).");
    return dropped.length;
  } catch (e) { if (!SMOKE) console.log("[omega-org] genome apply failed (no state change): " + String(e && e.message).slice(0, 120)); return 0; }
}
// ── GENOME POPULATION — thin runner I/O; the population-genetics LOGIC lives in ./genome-evolution.mjs (the organ) ──
//   The organ (allocateReplicas / selectVersionForTeam / recombineGenomes / upsertVersion / pruneRecords) is PURE +
//   unit-tested (--population-selftest, no spend). Here we only do I/O: load/save the population + the durable store.
const GENOME_POP = BRAIN + "/genome-population.json";
function loadGenomePopulation() { try { const p = loadJSON(GENOME_POP, null); return Array.isArray(p) ? p : (p && Array.isArray(p.versions) ? p.versions : []); } catch { return []; } }
function saveGenomePopulation(versions) { try { writeFileSync(GENOME_POP, JSON.stringify({ versions, updated: new Date().toISOString() }, null, 1)); } catch {} }
function recordGenomeVersion(v) { try { const pop = upsertVersion(loadGenomePopulation(), v); saveGenomePopulation(pop); return pop; } catch { return loadGenomePopulation(); } }
// STORE-PRUNE wrapper (DESTRUCTIVE — writes forged-org-tools.json): load → back up the REAL store → pruneRecords (organ) →
// save. Gated default-OFF; NEVER auto-runs on the live shared brain. `store` is injectable so unit tests stay in-memory.
function pruneDroppedTools(droppedNames, why, store = forgeStore) {
  try {
    const recs = store.load();
    if (store === forgeStore) { try { writeFileSync(BRAIN + "/forged-org-tools.prune-gen" + state.CURRENT_GENERATION + ".bak", JSON.stringify(recs)); } catch {} }   // back up only the REAL durable store
    const n = pruneRecords(recs, droppedNames, why, new Date().toISOString());
    if (n) store.save(recs);
    if (!SMOKE && n) console.log("[omega-org] STORE-PRUNE (" + why + "): retired " + n + " evolved-away tool(s); store backed up; new forges still add (additive).");
    return n;
  } catch (e) { if (!SMOKE) console.log("[omega-org] store-prune failed (no change): " + String(e && e.message).slice(0, 120)); return 0; }
}
function _forgeGapQuarantine(input) {
  if (SMOKE || process.env.OMEGA_FORGE_GAP_QUARANTINE === "0") return null;
  const capability = String(input && input.capability || "").trim();
  const reason = String(input && input.reason || "").trim();
  const text = (capability + "\n" + reason).toLowerCase().replace(/[_-]+/g, " ");
  if (!text.trim()) return null;
  try {
    if (state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "arc") {
      const taskId = String(state.CURRENT_TASK.id || "").toLowerCase();
      const taskSpecificArc =
        (taskId && text.includes(taskId)) ||
        /\b(solve|crack|answer|verify)\b[^.\n]{0,120}\barc(?:\s|-)?(?:agi(?:\s|-)?2)?\s+task\b/.test(text);
      if (taskSpecificArc) {
        return "arc task-specific gap: forge only reusable grid helpers; solve this ARC task with run_python and propose_solution";
      }
    }
  } catch {}
  // GENERAL reusability gate (L1 compounding): a forged tool must be a REUSABLE, parameterized, task-agnostic
  // primitive — not a one-off solver for the current task/entity. Diagnosis: ~99% of forged tools were
  // "solve <task>"/"compute <entity> <year>" one-offs that never compound. Reject those AT forge time so the
  // model is pushed to forge general helpers (symmetry, object-extraction, parsing, math) that earn durable
  // shared-store memory via reuse. (OMEGA_FORGE_REUSABLE_ONLY=0 disables.)
  if (process.env.OMEGA_FORGE_REUSABLE_ONLY !== "0") {
    if (/\bsolve\b[^.\n]{0,50}\b(this|the|current|task|puzzle|problem|instance)\b/.test(text) ||
        /\b(19|20)\d{2}\b/.test(text) ||
        /\b(this|current)\s+(task|instance|problem|question|filing|company)\b/.test(text)) {
      return "one-off gap: forge a REUSABLE parameterized primitive (task-agnostic: e.g. a grid/parsing/math helper that takes all inputs as args), not a solver for THIS task/entity. Solve the current task with run_python + propose_solution instead.";
    }
  }
  // TIER-3: the next THREE bans (badRuntime / file-IO / network) are exactly the capability CLASSES the
  // sandbox runtime exists to enable. When the sandbox is wired (FORGE_SANDBOX_ON) we SKIP them so such a
  // gap can reach codegen and the model MAY choose runtime:"sandbox" for it. This is a deliberate scope
  // WIDENING (the gap stage has no runtime field to key on — the model hasn't declared it yet), bounded to
  // the flag; the env-scrubbed sandbox + the test-gate validator still govern what actually ADOPTS. The
  // ARC task-specific, self-test-bypass, and quarantined-tool guards below are NOT capability classes
  // (they are cheating/health guards) and REMAIN in force regardless of the flag.
  if (!FORGE_SANDBOX_ON) {
    const badRuntime = [
      /require is not defined/,
      /\bnode(?:\.js| js)?\s+filesystem\b/,
      /\bfs\s+module\b/,
      /\bimport\s+syntax\b.*\bfilesystem\b/,
      /\b(execute|run)\b[^.\n]{0,90}\b(arbitrary|custom)?\s*(python|code|script)\b/,
      /\bindependent\s+container\b/,
      /\b(docker|piston)\b[^.\n]{0,80}\b(code|python|execute|run)\b/,
      /\bstdout\b[^.\n]{0,80}\bstderr\b/,
      /\bpython\b[^.\n]{0,120}\b(disposed|offline|down|dead|crashed|not ready|unavailable|timing out)\b/,
      /\b(disposed|offline|down|dead|crashed|not ready|unavailable|timing out)\b[^.\n]{0,120}\bpython\b/
    ];
    if (badRuntime.some((re) => re.test(text))) {
      return "runtime-repair gap: fix/use the existing runtime tools, do not forge a replacement for a broken sandbox";
    }
    const fileIoGap =
      /\b(list|find|glob|walk|read|load|open|extract|search|write|save)\b[^.\n]{0,100}\b(workspace|working directory|directory|directories|file|files|path|paths|local|pdf|html|csv|xlsx|parquet)\b/.test(text) ||
      /\b(workspace|working directory|directory|directories|local file|local files)\b[^.\n]{0,100}\b(list|find|glob|walk|read|load|open|extract|search|write|save)\b/.test(text);
    if (fileIoGap) {
      return "file-IO gap: forged tools must be pure input-to-output helpers; use adapter tools or run_python for local files";
    }
    const networkGap =
      /\b(search|fetch|download|retrieve|query|crawl|scrape)\b[^.\n]{0,140}\b(web|internet|network|website|page|pages|api|wikipedia|wikidata|youtube|openreview|wayback|nypl|sec|edgar|search engine|search results|base)\b/.test(text) ||
      /\b(web|internet|network|website|page|pages|api|wikipedia|wikidata|youtube|openreview|wayback|nypl|sec|edgar|search engine|search results|base)\b[^.\n]{0,140}\b(search|fetch|download|retrieve|query|crawl|scrape)\b/.test(text);
    if (networkGap) {
      return "network/retrieval gap: forged tools must be pure helpers; use benchmark retrieval tools, web/search adapters, or pass retrieved content in as input";
    }
  }
  if (/\b(dummy|mock|fallback|bypass)\b[^.\n]{0,120}\b(test|self[- ]?test|adoption|pass)\b/.test(text) || /\bguarantee\b[^.\n]{0,80}\b(self[- ]?test|adoption|pass)\b/.test(text)) {
    return "self-test bypass gap: forged tools must earn adoption with real deterministic tests, not dummy/mock/fallback pass paths";
  }
  for (const h of _toolHealthByName().values()) {
    const name = String(h && h.name || "").toLowerCase();
    if (!name || !_isHealthRecordQuarantined(h)) continue;
    const compact = name.replace(/[^a-z0-9]+/g, " ").trim();
    if (text.includes(name) || (compact && text.includes(compact))) {
      return "quarantined-tool gap: " + String(h.name).slice(0, 80) + " is unhealthy";
    }
  }
  return null;
}
function _forgeOutputQuarantine(output) {
  if (SMOKE || process.env.OMEGA_FORGE_GAP_QUARANTINE === "0") return null;
  const code = String(output && output.code || "");
  if (!code) return null;
  // TIER-3: a properly-declared SANDBOX-runtime output is EXEMPT from the pure-helper source scan — its
  // whole purpose is deps/network/non-JS, and its isolation is the env-scrubbed subprocess (not a regex on
  // the JS source). Exempt ONLY when the sandbox is actually wired (FORGE_SANDBOX_ON); when the flag is OFF
  // the strict pure-only scan is byte-identical (a runtime:"sandbox" output can't adopt anyway → rejected).
  if (FORGE_SANDBOX_ON && output && output.runtime === "sandbox" && (output.language === "python" || output.language === "node")) {
    return null;
  }
  if (/\brequire\s*\(|\bimport\s+|node:fs|child_process|process\.|fs\.|readFileSync|writeFileSync|execSync|spawnSync|\bfetch\s*\(/.test(code)) {
    return "generated tool violates pure-helper policy";
  }
  return null;
}
function _blockedForgeCodegenOutput(reason) {
  return {
    code: "function blocked_forge_gap(input) { return null; }",
    description: "Blocked forged tool: " + String(reason || "policy").slice(0, 160),
    tests: [],
    inputSchema: {},
  };
}
function _scoreTool(t, query, bench) {
  if (_isHealthQuarantinedTool(t)) return -100000;
  if (_isGenomeExcludedTool(t)) return -100000;
  if (_isBenchmarkLeakTool(t, bench)) return -100000;
  if (_isContextUnsuitableTool(t, bench)) return -100000;
  const q = _toolKw(query);
  const hay = (_toolId(t) + " " + _toolDesc(t)).toLowerCase();
  const ts = _toolKw(hay);
  let s = 0;
  for (const k of q) {
    if (ts.has(k)) s += 3;
    else if (hay.includes(k)) s += 1;
  }
  const name = _toolId(t).toLowerCase();
  const isResearch = /web|search|fetch|retrieve|edgar|xlsx|pdf|html|json|csv|file|wikipedia|wikidata|pubchem|arxiv|pdb|orcid|youtube|nasa|usgs|scientific|academic/.test(name);
  const isFinance = /finance|financial|filing|sec|edgar|valuation|revenue|ebitda|leverage|capital|charge|coverage|ratio|premium|transaction|growth|cagr|dcf|lbo|margin/.test(name);
  const isGrid = /grid|arc|color|shape|symmetry|object|tile|line|region|component|barrier|hollow|rectang|pattern|ray|mirror|gravity|droplet|contour/.test(name);
  if (bench && name.includes(String(bench).toLowerCase())) s += 3;
  if (isResearch) s += bench === "gaia" ? 4 : (bench === "finance" ? 2 : 0);
  if (isFinance) s += bench === "finance" ? 5 : (bench === "gaia" ? 1 : 0);
  if (isGrid) s += bench === "arc" ? 5 : -5;
  if ((bench === "gaia" || bench === "finance") && isGrid && !isFinance && !isResearch) s -= 20;
  if (bench === "arc" && (isResearch || isFinance)) s -= 3;
  if (/return_the|hello|greeting|add_one|cube|square|integer_1|number_five|number_seven|number_forty|uppercase|reverse_string/.test(name)) s -= 8;
  return s;
}
function _estimatedToolTokens(t) {
  try {
    const schema = JSON.stringify(_toolSchema(t) || {});
    return Math.max(24, Math.ceil((_toolId(t).length + _toolDesc(t).length + schema.length) / 4));
  } catch {
    return Math.max(24, Math.ceil((_toolId(t).length + _toolDesc(t).length) / 4));
  }
}
function _toolLifecycleRecord(t) {
  const name = _toolId(t);
  const rec = _forgedSpecByName().get(name) || {};
  const h = _toolHealthByName().get(name) || {};
  const calls = Math.max(0, Number(h.calls) || 0);
  const failures = Math.max(
    0,
    Number(rec.failures) || 0,
    (Number(h.errorCalls) || 0) + (Number(h.emptyCalls) || 0)
  );
  const healthSuccesses = Math.max(0, calls - ((Number(h.errorCalls) || 0) + (Number(h.emptyCalls) || 0)));
  return {
    name,
    description: _toolDesc(t),
    keywords: Object.keys(_toolSchema(t) || {}),
    tokensDesc: _estimatedToolTokens(t),
    successes: Math.max(0, Number(rec.successes) || 0, healthSuccesses),
    failures,
    retired: rec.retired === true,
  };
}
function _lifecycleToolBudget(limit) {
  const explicit = Number(process.env.OMEGA_TOOL_LIFECYCLE_BUDGET_TOKENS || 0);
  if (explicit > 0) return Math.max(1, Math.floor(explicit));
  return Math.max(1, Math.floor(Math.max(1, Number(limit) || 1) * 240));
}
function selectRelevantToolPlan(tools, query, { bench = "", limit = 18 } = {}) {
  const unique = _dedupeTools(tools).filter((t) => !_isHealthQuarantinedTool(t) && !_isGenomeExcludedTool(t) && !_isBenchmarkLeakTool(t, bench) && !_isContextUnsuitableTool(t, bench));
  const heuristic = unique
    .map((t, i) => ({ t, i, s: _scoreTool(t, query, bench) }))
    .sort((a, b) => (b.s - a.s) || (a.i - b.i))
    .filter((x) => x.s > 0);
  const fallback = heuristic.slice(0, Math.max(0, limit)).map((x) => x.t);
  if (process.env.OMEGA_TOOL_LIFECYCLE_SELECTION === "0" || limit <= 0 || unique.length === 0) {
    return { tools: fallback, lifecycle: null, fallbackUsed: false };
  }
  const pool = (heuristic.length ? heuristic.slice(0, Math.max(limit, limit * 3)).map((x) => x.t) : unique);
  const records = pool.map(_toolLifecycleRecord).filter((r) => r.name);
  const lifecycle = selectToolsForContext(records, String(query || "") + " " + String(bench || ""), _lifecycleToolBudget(limit));
  const wanted = new Set(lifecycle.loaded.map((row) => row.name));
  const selected = pool.filter((t) => wanted.has(_toolId(t))).slice(0, Math.max(0, limit));
  return {
    tools: selected.length ? selected : fallback,
    lifecycle,
    fallbackUsed: selected.length === 0 && fallback.length > 0,
  };
}
function selectRelevantTools(tools, query, opts = {}) {
  return selectRelevantToolPlan(tools, query, opts).tools;
}
function _compactToolResult(v, max = 9000) {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    if (s && s.length > max) return { truncated: true, text: s.slice(0, max) };
    return v;
  } catch { return String(v).slice(0, max); }
}
function makeToolSearchTools(library, { bench = "", taskText = "", member = "" } = {}) {
  const resolveCurrentTools = () => {
    const raw = typeof library === "function" ? library() : library;
    return _dedupeTools(Array.isArray(raw) ? raw : [])
      .filter((t) => !_isGenomeExcludedTool(t) && !_isBenchmarkLeakTool(t, bench) && !_isContextUnsuitableTool(t, bench));
  };
  const toolByName = () => new Map(resolveCurrentTools().map((t) => [_toolId(t), t]));
  const emitToolCall = (toolName, startedAt, result, error = "") => {
    try {
      appendToolForgeWitness({
        benchmark: bench || "",
        task: state.CURRENT_TASK || "",
        member,
        source: "omega-org." + toolName,
        call: {
          toolName,
          result,
          error,
          durationMs: Date.now() - startedAt,
        },
      });
    } catch {}
  };
  const searchTools = tool({
    name: "search_tools",
    description: "Search Omega's archived forged/M1 tool library by capability. Returns tool names, descriptions, and input schemas; then call use_tool with args_json.",
    inputSchema: { query: "string", limit: "number" },
    execute: async ({ query, limit }) => {
      const startedAt = Date.now();
      const safeLimit = Math.max(1, Math.min(20, Number(limit || 8)));
      const tools = resolveCurrentTools();
      const plan = selectRelevantToolPlan(tools, String(query || taskText), { bench, limit: safeLimit });
      const out = { tools: plan.tools.map((t) => ({ name: _toolId(t), description: _toolDesc(t).slice(0, 220), inputSchema: _toolSchema(t) })) };
      try {
        appendToolForgeWitness({
          benchmark: bench || "",
          task: state.CURRENT_TASK || "",
          member,
          source: "omega-org.search_tools",
          selection: plan.lifecycle ? {
            query: String(query || taskText).slice(0, 240),
            mode: plan.fallbackUsed ? "search-lifecycle-fallback" : "search-lifecycle",
            candidateCount: tools.length,
            loaded: plan.lifecycle.loaded,
            unloaded: plan.lifecycle.unloaded,
            usedTokens: plan.lifecycle.usedTokens,
            budgetTokens: plan.lifecycle.budgetTokens,
            directArchiveLimit: safeLimit,
          } : null,
          call: {
            toolName: "search_tools",
            result: { ok: true, message: "returned " + out.tools.length + " tool(s)" },
            durationMs: Date.now() - startedAt,
          },
        });
      } catch { emitToolCall("search_tools", startedAt, { ok: true, message: "returned " + out.tools.length + " tool(s)" }); }
      return out;
    },
  });
  const useTool = tool({
    name: "use_tool",
    description: "Invoke a tool discovered with search_tools. Pass name exactly and args_json as a JSON object string matching the discovered inputSchema.",
    inputSchema: { name: "string", args_json: "string" },
    execute: async ({ name, args_json }, ctx) => {
      const startedAt = Date.now();
      const n = String(name || "").trim();
      const t = toolByName().get(n);
      if (!t || typeof t.execute !== "function") {
        const out = { ok: false, error: "unknown archived tool: " + n, hint: "call search_tools first" };
        emitToolCall("use_tool", startedAt, out, out.error);
        return out;
      }
      let args = {};
      try { args = args_json ? JSON.parse(String(args_json)) : {}; } catch (e) { const out = { ok: false, error: "args_json must be a JSON object string: " + String(e && e.message).slice(0, 120) }; emitToolCall("use_tool", startedAt, out, out.error); return out; }
      if (!args || typeof args !== "object" || Array.isArray(args)) { const out = { ok: false, error: "args_json must decode to an object" }; emitToolCall("use_tool", startedAt, out, out.error); return out; }
      try {
        const r = await _withTimeout("archived tool", /browser|browse|navigate|screenshot/i.test(n) ? 95000 : 25000, () => t.execute(args, ctx || {}));
        const empty = isEmptyResult(r);
        if (!_hasNativeToolHealth(t)) {
          try {
            toolHealth.recordCall(n, empty ? "empty" : (r && typeof r === "object" && r.ok === false && r.error ? "error" : "ok"));
          } catch {}
        }
        if (empty) {
          const out = {
            ok: false,
            error: "archived tool returned an empty result",
            tool: n,
            hint: "Do not keep using this tool for this task. Search for a different archived tool or use first-party tools directly.",
          };
          emitToolCall("use_tool", startedAt, out, out.error);
          return out;
        }
        const out = _compactToolResult(r);
        emitToolCall("use_tool", startedAt, out);
        return out;
      } catch (e) {
        if (!_hasNativeToolHealth(t)) {
          try { toolHealth.recordCall(n, "error"); } catch {}
        }
        const out = { ok: false, error: String(e && e.message || e).slice(0, 500) };
        emitToolCall("use_tool", startedAt, out, out.error);
        return out;
      }
    },
  });
  return [searchTools, useTool];
}
  function resetGenomeSelectionCaches(which = "all") {
    if (which === "all" || which === "allow") _GENOME_ALLOW_CACHE = undefined;
    if (which === "all" || which === "deny") _GENOME_DENY_CACHE = undefined;
  }
  return { _blockedForgeCodegenOutput, _dedupeTools, _forgeGapQuarantine, _forgeOutputQuarantine, _genomeAllowSet, _genomeDenySet, _hasNativeToolHealth, _isContextUnsuitableTool, _isGenomeExcludedTool, _isHealthQuarantinedTool, _markNativeToolHealth, _retireStaticQuarantinedForgeStore, _toolHealthByName, _toolId, applyGenomeToLiveSelection, loadGenomePopulation, makeToolSearchTools, pruneDroppedTools, recordGenomeVersion, selectRelevantToolPlan, selectRelevantTools, resetGenomeSelectionCaches };
}
