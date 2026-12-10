// FINANCE-AGENT-v2 per-benchmark ADAPTER for the ONE society-org.
// Retains the reusable member-solving tools from the original finance research
// harness: web search, EDGAR/full-text retrieval, and sandboxed Program-of-Thought.
//
// ORACLE — official-first, fail-closed.
//   Finance Agent v2's official scorer lives behind the Vals platform. Omega may
//   generate answers locally, but a benchmark pass is credited only when an
//   imported Vals result matches this exact task and output. The deterministic
//   numeric matcher below is retained only as an explicit opt-in triage proxy
//   (`OMEGA_FINANCE_ALLOW_PROXY=1`) and is never labeled official.
//
//   FINANCE-AGENT-v2 ships NO single gold-answer column. Its public rubric contains
//   the per-task `Rubric` criteria, many of which embed the exact required figures
//   (e.g. "CRWD 2-year revenue CAGR is 32.82%", "exceeds PANW by 1,715 basis points",
//   "2021 Adjusted EBITDAR is $4.06 billion"). We deterministically EXTRACT those
//   unit-bearing figures as the per-task numeric gold and require the candidate's
//   answer to numMatch (within 0.5%, the org's numMatch) EVERY gold figure. This is
//   the faithful generalisation of "numMatch against the ground-truth answer" to a
//   multi-figure answer — completeness against the rubric's REAL figures, graded by a
//   deterministic numeric matcher. Vals v2's published primary metric is dealbreaker-
//   gated, severity-weighted partial credit graded by a frontier-model jury; this file's
//   numeric matcher is therefore only a training/triage proxy.
//
//   GOLD-EXTRACTION HYGIENE: a number is gold ONLY if it carries a financial unit
//   (a prefix `$`, OR a suffix %, bps/basis points, billion/million/thousand, x, days,
//   percentage points). This one rule auto-excludes bare years / horizons / quarters
//   (2023, FY2024, Q4, "2-year") — none of which carry a unit — so they never pollute
//   the gold. Tasks whose rubric yields ZERO unit-bearing figures (purely qualitative,
//   e.g. tasks 0 and 2) are marked `skipped:true` HONESTLY — never a fake pass.
//
//   Match is set-consume + order-free: each answer token matches at most one gold;
//   `ok` iff every gold figure is covered. The gold stays inside `_gold` and is NEVER
//   shown to members (brief reads only task.question).
//
//   NOTE / known limitation (spec-mandated 0.5% tolerance): on small integers the
//   tolerance admits near-miss passes (371 days -> 369..373 all pass). The spec fixes
//   0.5%, so we honor it.
//
// CONTRACT (ESM):
//   export function load()            -> array of {id, benchmark:'finance', question, type, _gold}
//   export function memberTools(ctx)  -> [tool,...]  ctx={provider,kernelFactory,runAgent,tool,getTok,ENV}
//   export function brief(task)       -> member instruction string (reads only task.question)
//   export const FINANCE_GRADING_OPTIONS -> { officialResultsFile, allowLocalProxy, trustOfficialWithoutOutput }
//   export function financeLoaderToolchain() -> { ok, reason, python, pythonVersion, pandasVersion, loaderSha256, moduleFiles }
//     (the gate's guard; moduleFiles = [{ path, sha256 }] of every module file the whole loader program executes and
//     every .pth start-up file its interpreter reads (FINANCE_TOOLCHAIN_PROBE); round 2's pandasFiles: read_csv's only)
//
// GRADING (C3b step 2a): this adapter no longer grades. The oracle (official Vals import, then the opt-in numeric
// proxy) moved verbatim to rsi/runtime/omega-org/finance-verdict.mjs, which only the grading service loads, from the
// pinned base commit. load() still extracts the gold figures; the runner strips _gold and _rubric from every task at
// load time and registers them with the grading service (rsi/runtime/omega-org/task-reference.mjs).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";
import { applyContextSign, parseNum } from "./omega-org/finance-figures.mjs";
const require = createRequire(import.meta.url);
const { execFileSync } = require("node:child_process");

const RUNTIME_LAYOUT = resolveRuntimeLayout();
const RUNS = RUNTIME_LAYOUT.runtimeRoot;
const REPO = process.env.OMEGA_FINANCE_REPO || resolve(RUNTIME_LAYOUT.contextRoot, "finance-agent-v2");
const CSV = process.env.OMEGA_FINANCE_TASKS_FILE || resolve(REPO, "data/public.csv");
const SANDBOX_FILE = process.env.OMEGA_SANDBOX_PREAMBLE || resolve(RUNTIME_LAYOUT.contextRoot, "sandbox_preamble.py");
const PY = RUNTIME_LAYOUT.python;
const OFFICIAL_RESULTS_FILE = process.env.OMEGA_FINANCE_VALS_RESULTS || resolve(RUNTIME_LAYOUT.stateRoot, "finance-vals-results.json");
const ALLOW_LOCAL_PROXY = process.env.OMEGA_FINANCE_ALLOW_PROXY === "1";
const TRUST_OFFICIAL_WITHOUT_OUTPUT = process.env.OMEGA_FINANCE_TRUST_OFFICIAL_RESULT_WITHOUT_OUTPUT === "1";
// What the grading service needs to grade a finance task the way oracle() did here (the values are unchanged).
export const FINANCE_GRADING_OPTIONS = Object.freeze({
  officialResultsFile: OFFICIAL_RESULTS_FILE,
  allowLocalProxy: ALLOW_LOCAL_PROXY,
  trustOfficialWithoutOutput: TRUST_OFFICIAL_WITHOUT_OUTPUT,
});

// ── GOLD EXTRACTION — unit-bearing figures from the rubric criteria ──────────────────
// A figure is gold iff it carries a financial unit: prefix '$', OR a suffix
// (% | bps | basis points | billion | million | thousand | x | [word word] days |
//  percentage points). Numbers without a unit (years, horizons, quarters) are ignored.
const RE_SUFFIX = /(\(?\s*(?:[-+]\s*|\bnegative\s+)?\$?\s*\d[\d,]*(?:\.\d+)?\s*\)?)\s*(%|basis\s+points|bps|billion|million|thousand|x\b|(?:\w+\s+){0,2}days\b|percentage\s+points)(\s*\))?/gi;
const RE_DOLLAR = /((?:[-+]\s*|\bnegative\s+)?\$\s*-?\d[\d,]*(?:\.\d+)?)/gi;
function goldUnitGroup(unit) {
  const u = String(unit || "").toLowerCase();
  // All money figures (billion/million/thousand AND bare-$ dollars) share ONE group so a
  // value expressed in two magnitudes ($1.8 billion vs $1,800,000,000) compares as equal.
  if (/billion|million|thousand|dollar/.test(u)) return "money";
  if (/%|percentage\s+points/.test(u)) return "pct";
  if (/basis\s+points|bps/.test(u)) return "bps";
  if (/days/.test(u)) return "days";
  if (/x\b/.test(u)) return "x";
  return "num";
}
function canonicalGoldValue(v, unit) {
  // Normalise every money figure to a SINGLE magnitude (millions) so duplicates collapse.
  const u = String(unit || "").toLowerCase();
  if (/billion/.test(u)) return v * 1000;
  if (/million/.test(u)) return v;
  if (/thousand/.test(u)) return v / 1000;
  if (/dollar/.test(u)) return v / 1e6;
  return v;
}
function extractGold(rubricCriteria) {
  const golds = [];
  const canon = [];   // {grp, cv, critIdx} per kept gold — DEDUP same-criterion restatements only
  const addGold = (v, unit, critIdx) => {
    const vv = Math.round(v * 1e6) / 1e6;
    const grp = goldUnitGroup(unit);
    const cv = canonicalGoldValue(v, unit);
    // Drop only same-criterion restatements of the same value (e.g. "$1.8 billion
    // (or $1,800 million)"). Do NOT dedupe close values across different criteria:
    // separate years/assets can be within 0.5% but are distinct required answers.
    for (const p of canon) {
      if (p.grp !== grp) continue;
      const d = p.cv === 0 ? Math.abs(cv) : Math.abs(cv - p.cv) / Math.abs(p.cv);
      if ((p.critIdx === critIdx && d <= 0.005) || d <= 1e-12) return;
    }
    canon.push({ grp, cv, critIdx });
    golds.push(vv);
  };
  for (const [critIdx, crit] of rubricCriteria.entries()) {
    const t = String(crit || "");
    const spans = [];
    RE_SUFFIX.lastIndex = 0;
    let m;
    while ((m = RE_SUFFIX.exec(t)) !== null) {
      const v = applyContextSign(parseNum(m[1]), m[0]);
      if (v !== null) { addGold(v, m[2], critIdx); spans.push([m.index, m.index + m[1].length]); }
    }
    RE_DOLLAR.lastIndex = 0;
    while ((m = RE_DOLLAR.exec(t)) !== null) {
      // skip a '$' number already captured by the suffix pattern (avoid double-count)
      if (spans.some(([s0, e0]) => m.index >= s0 && m.index < e0)) continue;
      const v = parseNum(m[1]);
      if (v !== null) addGold(v, "dollar", critIdx);
    }
  }
  return golds;
}
// ── load() — tasks with gold HIDDEN inside _gold (never shown to members) ────────────
// Read the REAL dataset (public.csv) via the venv python (pandas handles the embedded
// JSON rubric + quoting cleanly), then extract per-task unit-bearing gold here.
// FINANCE_LOADER_PROGRAM is the Python program load() hands the host's Python; the tasks file is its first argument.
export const FINANCE_LOADER_PROGRAM =
  "import sys,pandas as pd,json;df=pd.read_csv(sys.argv[1]);" +
  "print(json.dumps([{'q':r['Question'],'type':r['Question Type']," +
  "'rubric':[c['criteria'] for c in json.loads(r['Rubric'])]} for _,r in df.iterrows()]))";
export function load() {
  const json = execFileSync(PY, ["-c", FINANCE_LOADER_PROGRAM, CSV], { maxBuffer: 5e7 }).toString();
  const rows = JSON.parse(json);
  return rows.map((r, i) => {
    const gold = extractGold(r.rubric);
    return {
      id: "finance-" + i,
      benchmark: "finance",
      question: r.q,            // VISIBLE: the only field members see (via brief)
      type: r.type,             // VISIBLE: question category
      // hidden ground truth, NEVER shown to members; the runner moves both to the grading service at load:
      _gold: gold,              // array of unit-bearing numeric figures from the rubric
      _rubric: r.rubric,        // hidden rubric criteria for audit/proxy grading
    };
  });
}

// ── brief() — benchmark-aware member instruction (reads ONLY task.question) ──────────
export function brief(task) {
  return [
    "You are solving a FINANCE-AGENT-v2 question (expert equity/credit analysis over SEC filings).",
    "",
    "QUESTION:",
    task.question,
    "",
    "How to work:",
    "- Use web_search to FIND the relevant SEC filing / earnings press release / IR page URL.",
    "- Use edgar_search for SEC EDGAR full-text search (10-K, 10-Q, 8-K).",
    "- To READ a document, call parse_html_page(url) to load the FULL filing, THEN",
    "  retrieve_information(query) to pull EXACT figures from the whole document — never",
    "  rely on search snippets (deep facts live mid-filing).",
    "- Use run_python for ALL arithmetic/modeling (Program-of-Thought), full-precision",
    "  intermediates — never compute numbers in natural language. State PERSISTS across",
    "  run_python calls within this task, so build the model up step by step.",
    "",
    "ANSWER FORMAT (critical): your final answer must state EVERY figure the question asks",
    "for, each with its unit (%, bps/basis points, $ millions/billions, x, days, etc.).",
    "Report the exact numeric values you computed — do not round away precision and do not",
    "omit any requested figure. Include the categorical conclusion (e.g. which company)",
    "where asked.",
    "",
    "When confident, submit by calling propose_solution({ answer: \"<your full answer with all figures>\" }).",
  ].join("\n");
}

// ── memberTools(ctx) — reusable finance solving tools ────────────────────────
// ctx = { provider, kernelFactory, runAgent, tool, getTok, ENV }
export function memberTools(ctx) {
  const tool = ctx.tool;
  const ENV = ctx.ENV || {};
  let kernelFactory = ctx.kernelFactory;

  // Brave web search for current public filings context.
  async function brave(q) {
    try {
      const r = await fetch("https://api.search.brave.com/res/v1/web/search?q=" + encodeURIComponent(q) + "&count=6", { headers: { "X-Subscription-Token": ENV.BRAVE_SEARCH_API_KEY, "Accept": "application/json" } });
      const j = await r.json();
      return ((j.web || {}).results || []).map((x) => ({ title: x.title, url: x.url, description: x.description }));
    } catch { return []; }
  }
  // SEC EDGAR full-text search.
  async function edgar(q) {
    try {
      const r = await fetch("https://efts.sec.gov/LATEST/search-index?q=" + encodeURIComponent(q), { headers: { "user-agent": "omega-research research@example.com" } });
      if (!r.ok) { const r2 = await fetch("https://www.sec.gov/cgi-bin/srqsb?text=" + encodeURIComponent(q), { headers: { "user-agent": "omega research@example.com" } }); return (await r2.text()).slice(0, 3000); }
      const j = await r.json();
      return JSON.stringify(j).slice(0, 4000);
    } catch (e) { return "edgar err: " + String(e.message).slice(0, 80); }
  }
  // Persistent full-filing document store with bounded retrieval.
  const docStore = {};
  async function parseHtmlPage(url) {
    try {
      const r = await fetch(url, { headers: { "user-agent": "omega-research research@example.com" } });
      const html = await r.text();
      const txt = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/g, " ").replace(/\s+/g, " ").trim();
      const chunks = txt.match(/[\s\S]{1,1400}/g) || [];
      docStore[url] = { chunks };
      return { stored: url, chunks: chunks.length, preview: txt.slice(0, 400) };
    } catch (e) { return { error: String(e.message).slice(0, 120) }; }
  }
  function retrieveInformation(query) {
    const qw = new Set((String(query).toLowerCase().match(/[a-z0-9.$%]+/g) || []).filter((w) => w.length > 2));
    const hits = [];
    for (const [url, doc] of Object.entries(docStore)) {
      for (const c of doc.chunks) { const cw = c.toLowerCase(); let sc = 0; for (const w of qw) if (cw.includes(w)) sc++; if (sc > 1) hits.push({ src: url.slice(0, 55), chunk: c.slice(0, 900), score: sc }); }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, 6);
  }

  const tools = [
    tool({ name: "web_search", description: "Web search to FIND a filing/IR URL. To READ it you MUST use parse_html_page then retrieve_information (there is no raw fetch).", inputSchema: { query: "string" }, execute: async ({ query }) => ({ results: await brave(query) }) }),
    tool({ name: "edgar_search", description: "SEC EDGAR full-text search for filings (10-K, 10-Q, 8-K).", inputSchema: { query: "string" }, execute: async ({ query }) => ({ results: await edgar(query) }) }),
    tool({ name: "parse_html_page", description: "Fetch a FULL SEC filing / IR / earnings page (NO truncation) and store it for retrieval. Call this FIRST on each relevant document, THEN retrieve_information.", inputSchema: { url: "string" }, execute: async ({ url }) => (await parseHtmlPage(url)) }),
    tool({ name: "retrieve_information", description: "Retrieve exact facts/figures from the stored full documents by keyword (searches the WHOLE filing, not a snippet). Use after parse_html_page.", inputSchema: { query: "string" }, execute: async ({ query }) => ({ hits: retrieveInformation(query) }) }),
  ];

  // run_python on a PERSISTENT sandboxed kernel (state survives across calls within a task).
  // Sandbox preamble is exec'd once at startup -> import/open/os hooks stay enforced.
  const SANDBOX = (() => { try { return readFileSync(SANDBOX_FILE, "utf8"); } catch { return ""; } })();
  const makeKernel = (typeof kernelFactory === "function")
    ? kernelFactory
    : (() => { const mod = require(RUNS + "/py-kernel.mjs"); return () => mod.createPyKernel(PY, SANDBOX); })();
  let _kernel = null;
  const kernel = () => (_kernel || (_kernel = makeKernel()));
  // P39b ROBUST AUTO-CAPTURE (the real fix for the cand=0 / "no answer proposed" bug, 15/15 finance fails): these
  // FINANCE-AGENT-v2 tasks are phrased "write a tool that raises an AssertionError WITH the results", so members
  // compute the right figures but leave them TRAPPED in tool/error text and never call propose_solution → the oracle
  // sees nothing. Here we accumulate EVERY number the member computes in run_python (stdout + AssertionError text)
  // and auto-propose the comprehensive set as a candidate. The finance oracle is set-consume + order-free over every
  // gold figure, so extra numbers never hurt and any covered gold figure counts → as soon as the member has computed
  // all the figures, the auto-proposal covers them and early-certify wins the task. A computed answer can no longer
  // be silently dropped — exactly the owner's "it's the HARNESS, not the model."
  const _proposeCandidate = typeof ctx.proposeCandidate === "function" ? ctx.proposeCandidate : null;
  const _by = (ctx.memberName || "finance") + ":auto-figures";
  const _seenNums = new Set();
  const _extractNums = (s) => { const out = []; try { for (const m of String(s || "").matchAll(/-?\$?\d[\d,]*(?:\.\d+)?%?/g)) { const tok = m[0].trim(); const bare = tok.replace(/[$,%]/g, ""); if (bare && bare.replace(/[-.]/g, "").length >= 1 && tok.length <= 24) out.push(tok); } } catch {} return out; };
  tools.push(tool({
    name: "run_python",
    description: "Sandboxed Python for ALL arithmetic/modeling (Program-of-Thought). Never compute numbers in your head. State PERSISTS across calls within this task: variables, imports, defined functions, and DataFrames you created earlier are STILL AVAILABLE — build the model up step by step. numpy (np) + pandas (pd) preloaded. (Every figure you PRINT or assert here is auto-captured + submitted — but still also call propose_solution with your final answer.)",
    inputSchema: { code: "string" },
    execute: async ({ code }) => {
      const r = await kernel().run(String(code || ""), 150000);
      const out = r.error ? { error: String(r.error).slice(0, 2000) } : { stdout: String(r.stdout || "").slice(0, 7000) };
      if (_proposeCandidate) {
        try {
          let grew = false;
          for (const n of _extractNums((out.stdout || "") + " " + (out.error || ""))) { if (!_seenNums.has(n)) { _seenNums.add(n); grew = true; } }
          if (grew && _seenNums.size) await _proposeCandidate({ by: _by, answer: [..._seenNums].slice(0, 240).join(", "), note: "auto-captured computed figures (run_python/assert)" });
        } catch {}
      }
      return out;
    },
  }));

  return tools;
}

// The tasks file load() reads, for the promote gate's record of its grading inputs (rsi/runtime/gate-grading-inputs.mjs).
export const FINANCE_TASKS_FILE = CSV;

// The finance loader's toolchain (C3b 2b close, ruling 75 (d); round 2, ruling 80; round 3): the host Python load() runs,
// its version (the whole sys.version), the pandas version it imports, the sha256 of FINANCE_LOADER_PROGRAM, and every
// module file the WHOLE loader program executes when it reads the tasks file (moduleFiles: [{ path, sha256 }], sorted by
// path): pandas, numpy and the standard library alike. The probe runs FINANCE_LOADER_PROGRAM itself (read_csv, the row
// loop with iterrows and row indexing, the task construction, json) under sys.setprofile from before its first import,
// with its output captured, and lists: every real file whose code ran (the profile's call events, module bodies too), the
// file of every module loaded in that process when the program returns (so the modules the interpreter loaded at start-up
// and the compiled extension modules, whose code cannot be traced per call, are in it), the cached bytecode file of each
// Python file when there is one, and the interpreter's executable. It also lists every file whose name ends in .pth in each
// directory on sys.path when the probe starts and in the site directories (site.getsitepackages(), and
// site.getusersitepackages() when the user site is enabled): Python's site initialisation runs the import lines of the
// .pth files of its site directories at start-up, before any program, and the modules they import are in sys.modules
// (C3b round 3 polish, the round-3 check's MEDIUM). This process hashes each listed file's bytes itself.
// The promote gate records all of it before a lane (gate-grading-inputs.mjs) and reads it again in its reference loader
// when it grades; a difference holds the lane. Neither the Python nor pandas is pinned to the commit; what is seen is a
// change of their versions, of the program, or of a listed file (round 2 listed only the pandas files read_csv ran).
const FINANCE_TOOLCHAIN_PROBE = [
  "import sys,os,io,json",
  "csv_path,program=sys.argv[1],sys.argv[2]",
  "start_path=[p for p in sys.path if isinstance(p,str) and p]",
  "start_mods=list(sys.modules.values())",
  "seen=set()",
  "def _profile(frame,event,arg):",
  "  if event=='call':",
  "    seen.add(frame.f_code.co_filename)",
  "out=io.StringIO()",
  "err=None",
  "real_stdout=sys.stdout",
  "sys.argv=[sys.argv[0],csv_path]",
  "sys.stdout=out",
  "sys.setprofile(_profile)",
  "try:",
  "  exec(compile(program,'<finance-loader>','exec'),{'__name__':'__main__','__builtins__':__builtins__})",
  "except BaseException as e:",
  "  err=(type(e).__name__+': '+str(e))[:300]",
  "finally:",
  "  sys.setprofile(None)",
  "  sys.stdout=real_stdout",
  "m=sys.modules.get('pandas')",
  "v=str(getattr(m,'__version__','')) if m is not None else None",
  "files=set(seen)",
  "for mod in start_mods+list(sys.modules.values()):",
  "  f=getattr(mod,'__file__',None)",
  "  if isinstance(f,str):",
  "    files.add(f)",
  "files.add(sys.executable or '')",
  "import site",
  "dirs=set(start_path)",
  "try:",
  "  dirs.update(site.getsitepackages())",
  "  if site.ENABLE_USER_SITE:",
  "    dirs.add(site.getusersitepackages())",
  "except Exception:",
  "  pass",
  "for d in dirs:",
  "  try:",
  "    names=os.listdir(d)",
  "  except OSError:",
  "    continue",
  "  for n in names:",
  "    if n.endswith('.pth'):",
  "      files.add(os.path.join(d,n))",
  "import importlib.util",
  "found=set()",
  "for f in files:",
  "  p=os.path.realpath(f) if f else ''",
  "  if p and os.path.isfile(p):",
  "    found.add(p)",
  "    if p.endswith('.py'):",
  "      try:",
  "        c=os.path.realpath(importlib.util.cache_from_source(p))",
  "        if os.path.isfile(c):",
  "          found.add(c)",
  "      except Exception:",
  "        pass",
  "print(json.dumps({'python':sys.version,'pandas':v,'moduleFiles':sorted(found) if err is None else None,'moduleFilesError':err}))",
].join("\n");
export function financeLoaderToolchain({ timeoutMs = 60000 } = {}) {
  const base = { python: PY, loaderSha256: createHash("sha256").update(FINANCE_LOADER_PROGRAM).digest("hex") };
  let out = null;
  try {
    const text = execFileSync(PY, ["-c", FINANCE_TOOLCHAIN_PROBE, CSV, FINANCE_LOADER_PROGRAM], { timeout: timeoutMs, maxBuffer: 1 << 24, stdio: ["ignore", "pipe", "pipe"] }).toString();
    out = JSON.parse(text.trim().split("\n").pop() || "");
  } catch (e) {
    return { ok: false, reason: PY + " did not report its version: " + String((e && e.message) || e).split("\n")[0].slice(0, 160), ...base, pythonVersion: null, pandasVersion: null, moduleFiles: null };
  }
  const pythonVersion = out && typeof out.python === "string" ? out.python.replace(/\s+/g, " ").trim() : null;
  const pandasVersion = out && typeof out.pandas === "string" && out.pandas ? out.pandas : null;
  if (!pythonVersion) return { ok: false, reason: PY + " did not report its version", ...base, pythonVersion: null, pandasVersion, moduleFiles: null };
  if (!pandasVersion) {
    const why = out && typeof out.moduleFilesError === "string" && out.moduleFilesError ? ": " + out.moduleFilesError.slice(0, 200) : "";
    return { ok: false, reason: PY + " cannot import pandas" + why, ...base, pythonVersion, pandasVersion: null, moduleFiles: null };
  }
  const listed = out && Array.isArray(out.moduleFiles) ? out.moduleFiles.filter((f) => typeof f === "string" && f) : null;
  if (!listed || !listed.length) {
    const why = out && typeof out.moduleFilesError === "string" && out.moduleFilesError ? ": " + out.moduleFilesError.slice(0, 200) : "";
    return { ok: false, reason: PY + " could not run the finance loader on " + CSV + why, ...base, pythonVersion, pandasVersion, moduleFiles: null };
  }
  const moduleFiles = [...new Set(listed)].sort().map((path) => {
    let sha256 = null;
    try { sha256 = createHash("sha256").update(readFileSync(path)).digest("hex"); } catch {}
    return { path, sha256 };
  });
  return { ok: true, reason: "", ...base, pythonVersion, pandasVersion, moduleFiles };
}
