/**
 * self-witness.mjs — ORGAN: QA / WATCHER (the impartial witness).
 * =================================================================================================
 * GROUNDING (control theory / measurement)
 * -------------------------------------------------------------------------------------------------
 *   The WATCHER — a read-only observer that is EXTERNAL to the thing it judges. It neither performs
 *   the action nor authors the action's success story; it only WITNESSES the recorded fruit. A
 *   health-check MUST be an INDEPENDENT measurement, never self-report: READ-ONLY, mutating nothing,
 *   sitting OUTSIDE every store/ledger/tool it inspects. The instant the witness
 *   starts eating the fruit — writing the very record it grades — it has become an actor and
 *   the one law is broken. So this organ asserts WIRING from the outside and never repairs it.
 *
 * THE THEOREM (why "self-test passes" is NOT health):
 *   A module's own self-test is a verdict DOWNSTREAM of the module's own belief: V = f(B), so by the
 *   Data-Processing Inequality I(T;V) ≤ I(T;B) — a self-test that the author wired to pass carries no
 *   independent truth-information about whether the module is actually CONNECTED to the running organ.
 *   All three real defects below pass their own self-tests perfectly: an orphaned store still loads
 *   and round-trips; a genesis-only ledger still verifies its (one) hash; a zero-counter tool still
 *   executes. Health is therefore NOT "self-test green" — it is a WIRING fact, observable only from
 *   OUTSIDE the module, against reality: does data flow IN (rows>0), is there a live READER on the
 *   org path, does the record GROW across generations, do the counters MOVE. This is exactly the
 *   self/non-self discrimination of the adaptive immune system (Burnet's clonal-selection / the
 *   Matzinger danger model): the witness recognizes a component that is structurally "present" but
 *   functionally "non-self" — registered yet never engaged — the immune signature of dead wiring.
 *   And it is MAPE-K Monitor+Analyze (Kephart & Chess 2003): a self-managing system needs an external
 *   monitor that senses the live system state and analyzes symptoms, distinct from the executor it
 *   watches — the autonomic manager is not the managed resource.
 *
 * THE ONE LAW (obeyed): no organ writes its own success criterion. The witness's verdict for any
 *   component is a FUNCTION OF REALITY external to that component — the bytes on disk (rows), the
 *   live reader found by scanning the org source, the across-generation growth, the moved counters —
 *   never the component's own claim ("my self-test passed") and never anything this organ itself
 *   produced. self-witness mutates NOTHING: it cannot launder a defect into health by writing.
 *
 * KEY PAPERS:
 *   - Kephart, J. O. & Chess, D. M. (2003), "The Vision of Autonomic Computing", IEEE Computer 36(1):
 *     41–50 — the MAPE-K loop; Monitor + Analyze are the external sensing/diagnosis stages this organ
 *     implements (the autonomic manager is separate from the managed element it observes).
 *   - Burnet, F. M. (1959), "The Clonal Selection Theory of Acquired Immunity" — self/non-self
 *     discrimination: the principle that the system must positively recognize what is genuinely
 *     engaged ("self") and flag the structurally-present-but-functionally-foreign ("non-self").
 *   - Matzinger, P. (1994/2002), "The Danger Model", Science 296:301–305 — recognition keys on
 *     functional signals (damage/engagement), not mere structural presence; a registered-but-inert
 *     component emits no "live" signal and is flagged — the basis of the wired≠working distinction.
 *   - (foundation) Shannon's Data-Processing Inequality — why a downstream self-verdict gains no
 *     truth-information; the formal reason health must be witnessed from outside.
 *
 * DETERMINISTIC CORE: the ENTIRE module. Every verdict (wired/working) is a pure function of file
 *   bytes and a literal substring scan of the org source — byte-reproducible, no wall-clock, no RNG,
 *   and NO model tokens anywhere in any verdict. The FOUNDATION's "thin prompt for actuation" clause
 *   is permission, not a requirement: a witness that ACTS (a prompt) would stop being a witness, so
 *   the correct amount of prompt here is ZERO. The organ reads; it does not write and does not ask a
 *   model.
 *
 * Pure module — importable by the org, the bridge, and any society. NO benchmark/bridge glue inside.
 * Interface: qaHealthCheck({ brain, orgPath }) -> [{ component, wired, working, evidence }]
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

// =================================================================================================
// PRIMITIVES — pure reality-reads (no mutation, no model)
// =================================================================================================

/** Count "rows" in a brain store, deterministically, by structural kind. NEVER throws on a bad file
 *  — a corrupt/absent store reports 0 rows (which is itself a defect signal), not an exception. */
export function countRows(filePath) {
  if (!existsSync(filePath)) return { exists: false, rows: 0, kind: "absent" };
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return { exists: true, rows: 0, kind: "unreadable" };
  }
  const trimmed = text.trim();
  if (trimmed === "") return { exists: true, rows: 0, kind: "empty" };

  // JSONL: one record per non-blank line.
  if (filePath.endsWith(".jsonl")) {
    let rows = 0;
    for (const line of trimmed.split("\n")) {
      if (line.trim() === "") continue;
      try {
        JSON.parse(line);
        rows += 1;
      } catch {
        /* a non-JSON line is not a row */
      }
    }
    return { exists: true, rows, kind: "jsonl" };
  }

  // JSON: an array → its length; an object holding a single array field (the common store shape,
  // e.g. {verified:[...]}, {nodes:[...]}) → that array's length; otherwise 1 (a single record).
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return { exists: true, rows: parsed.length, kind: "json-array" };
    if (parsed && typeof parsed === "object") {
      const arrayFields = Object.values(parsed).filter(Array.isArray);
      if (arrayFields.length > 0) {
        const rows = Math.max(...arrayFields.map((a) => a.length));
        return { exists: true, rows, kind: "json-object-array" };
      }
      return { exists: true, rows: 1, kind: "json-object" };
    }
    return { exists: true, rows: 1, kind: "json-scalar" };
  } catch {
    return { exists: true, rows: 0, kind: "corrupt" };
  }
}

/** Recursively list source files under an org path (default: code-bearing extensions). Bounded,
 *  deterministic order, skips node_modules / VCS / nested brain dirs (we scan CODE, not data). */
export function listSourceFiles(orgPath, exts = [".mjs", ".js", ".cjs", ".ts", ".py"]) {
  const out = [];
  if (!orgPath || !existsSync(orgPath)) return out;
  const SKIP = new Set(["node_modules", ".git", "omega-brain", "__pycache__", "runs"]);
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let ents;
    try {
      ents = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of ents) {
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!SKIP.has(name)) walk(full, depth + 1);
      } else if (exts.some((e) => name.endsWith(e))) {
        out.push(full);
      }
    }
  };
  // If orgPath is a single file, scan just it.
  try {
    if (statSync(orgPath).isFile()) {
      if (exts.some((e) => orgPath.endsWith(e))) out.push(orgPath);
      return out;
    }
  } catch {
    return out;
  }
  walk(orgPath, 0);
  return out;
}

/** Find live READERS of a store on the org path: source files whose text literally references the
 *  store's basename (the grep). Returns the matching file paths. A store with rows>0 but ZERO
 *  readers is the orphan signature — present, never engaged (immune "non-self"). */
export function findReaders(orgPath, storeBasename, sources) {
  const files = sources ?? listSourceFiles(orgPath);
  const hits = [];
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    if (text.includes(storeBasename)) hits.push(f);
  }
  return hits;
}

const baseOf = (p) => p.split("/").pop();

// =================================================================================================
// PROBE 1 — STORE-WIRED: rows>0 AND ≥1 live reader on the org path.
// =================================================================================================
// A store is HEALTHY only if data flows IN (rows>0) AND something reads it OUT (a reader exists on
// the code path). memory.jsonl with 379 insights and 0 readers is the canonical orphan: wired=false.
const DEFAULT_STORES = ["memory.jsonl", "verified-tree.json", "failed-tree.json", "forged-org-tools.json"];

export function probeStoresWired({ brain, orgPath, stores = DEFAULT_STORES, sources }) {
  const files = sources ?? listSourceFiles(orgPath);
  const results = [];
  for (const store of stores) {
    const filePath = join(brain, store);
    const { exists, rows, kind } = countRows(filePath);
    const readers = findReaders(orgPath, store, files);
    const hasData = rows > 0;
    const hasReader = readers.length > 0;
    const wired = exists && hasReader; // wired = the store is connected to a live reader on the org
    const working = hasData && hasReader; // working = data actually flows in AND out
    const readerNames = readers.map(baseOf);
    results.push({
      component: `store:${store}`,
      wired,
      working,
      evidence:
        `rows=${rows} (${kind}); readers=${readers.length}` +
        (readerNames.length ? ` [${readerNames.slice(0, 4).join(", ")}]` : "") +
        (!exists ? "; STORE ABSENT" : "") +
        (!hasReader && exists ? "; ORPHAN: no live reader on org path (present but non-self)" : "") +
        (hasData && hasReader ? "; engaged" : ""),
    });
  }
  return results;
}

// =================================================================================================
// PROBE 2 — LEDGER-LIVE: lineage node-count GROWS across generations AND it is the file the org
// APPENDS to (not create-fresh-overwrite each generation).
// =================================================================================================
// A genesis-only ledger (one node, "gen0") that the org REWRITES every generation is dead lineage:
// it verifies its own (single) hash perfectly yet records no succession. The witness flags it two
// ways: (a) too few generation-nodes to be growing, and (b) the org WRITER rewrites the whole node
// set (overwrite) instead of appending — both observable from outside, deterministically.

/** Extract the lineage nodes from a ledger file (supports the DAG-summary shape {nodes:[...]} and a
 *  JSONL append-log). Returns { nodes, generations } where generations = distinct generation levels
 *  evidenced (genesis + mutations). */
export function readLedgerNodes(filePath) {
  if (!existsSync(filePath)) return { exists: false, nodes: [], generations: 0 };
  let text;
  try {
    text = readFileSync(filePath, "utf8").trim();
  } catch {
    return { exists: true, nodes: [], generations: 0 };
  }
  if (text === "") return { exists: true, nodes: [], generations: 0 };
  let nodes = [];
  if (filePath.endsWith(".jsonl")) {
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        nodes.push(JSON.parse(line));
      } catch {
        /* skip */
      }
    }
  } else {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) nodes = parsed;
      else if (parsed && Array.isArray(parsed.nodes)) nodes = parsed.nodes;
      else if (parsed && typeof parsed === "object") nodes = [parsed];
    } catch {
      return { exists: true, nodes: [], generations: 0 };
    }
  }
  // Count distinct generations: a node with no parents is genesis; any node WITH parents (or a
  // distinct gen/generation field) is a later generation. We count distinct generation evidence.
  const gens = new Set();
  let sawChild = false;
  for (const n of nodes) {
    if (n == null || typeof n !== "object") continue;
    if (typeof n.gen === "number") gens.add(n.gen);
    else if (typeof n.generation === "number") gens.add(n.generation);
    const parents = n.parents;
    if (Array.isArray(parents) && parents.length > 0) sawChild = true;
  }
  let generations = gens.size;
  if (generations === 0) generations = nodes.length; // jsonl/no-gen-field: one record per generation
  // A DAG with children but a single node-array still grows iff >1 node OR a child edge exists.
  if (generations <= 1 && sawChild) generations = 2;
  return { exists: true, nodes, generations };
}

/** Does the org's WRITER append to this ledger, or overwrite it fresh each generation? Heuristic,
 *  deterministic: a fresh-overwrite writer serializes the WHOLE current node set in one
 *  writeFileSync (e.g. `writeFileSync(LINEAGE..., ...nodes())`), whereas an append writer uses
 *  appendFileSync / flag:"a". We scan the org source that references the ledger basename. */
export function detectLedgerAppend(orgPath, ledgerBasename, sources) {
  const isLineageLedger = /^lineage-ledger(?:-team\d+)?\.json$/.test(ledgerBasename);
  const isLineageDag = /^lineage-dag(?:-team\d+)?\.json$/.test(ledgerBasename);
  const needles = [ledgerBasename];
  if (isLineageLedger) needles.push("LINEAGE_LEDGER_FILE", "lineage-ledger");
  if (isLineageDag) needles.push("LINEAGE_DAG_FILE", "lineage-dag");
  const files = (sources ?? listSourceFiles(orgPath)).filter((f) => {
    try {
      const text = readFileSync(f, "utf8");
      return needles.some((needle) => text.includes(needle));
    } catch {
      return false;
    }
  });
  let appends = false;
  let overwrites = false;
  let accumulates = false;
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    if (/appendFileSync|flag:\s*["']a["']|createWriteStream\([^)]*\{[^}]*flags:\s*["']a["']/.test(text))
      appends = true;
    // writeFileSync of the ledger that serializes the full node set = fresh overwrite each call.
    if (isLineageLedger) {
      if (/dag\.serialize\([^)]*LINEAGE_LEDGER_FILE/.test(text)) accumulates = true;
      if (/writeFileSync\([^)]*LINEAGE_LEDGER_FILE[^)]*\)/.test(text)) overwrites = true;
    } else if (isLineageDag) {
      if (/lineageLedger\([^)]*LINEAGE_LEDGER_FILE/.test(text) && /dag\.nodes\(\)/.test(text)) accumulates = true;
      if (/writeFileSync\([^)]*LINEAGE_DAG_FILE[^)]*\)/.test(text)) overwrites = true;
    } else if (/writeFileSync\([^)]*(LINEAGE|lineage)[^)]*\)/.test(text) || /writeFileSync\([^)]*nodes\(\)/.test(text)) {
      overwrites = true;
    }
  }
  return { appends, overwrites, accumulates };
}

const DEFAULT_LEDGERS = ["lineage.jsonl", "lineage-dag.json", "lineage-ledger.json", "lineage-ledger.jsonl", "ledger.jsonl"];

export function probeLedgerLive({ brain, orgPath, ledgers = DEFAULT_LEDGERS, sources }) {
  const files = sources ?? listSourceFiles(orgPath);
  const ledgerSet = new Set(ledgers);
  try {
    for (const name of readdirSync(brain)) {
      if (/^lineage-(?:ledger|dag)(?:-team\d+)?\.json$/.test(name)) ledgerSet.add(name);
    }
  } catch {}
  // Inspect each candidate ledger; the "live" verdict is per-ledger so a genesis-only DAG is flagged
  // even when a separate growth-log exists.
  const results = [];
  for (const ledger of ledgerSet) {
    const filePath = join(brain, ledger);
    if (!existsSync(filePath)) continue;
    const { generations, nodes } = readLedgerNodes(filePath);
    const { appends, overwrites, accumulates } = detectLedgerAppend(orgPath, ledger, files);
    const grows = generations >= 2;
    // It is the file the org appends to iff a writer appends to it (not a whole-set overwrite).
    // Current omega-org also supports an accumulating snapshot protocol: hydrate prior lineageLedger,
    // append nodes in memory, then serialize the whole hash-chain / DAG summary. That is live if it grows.
    const isAppendTarget = appends && !overwrites;
    const isAccumulatingSnapshot = accumulates && grows;
    const wired = isAppendTarget || isAccumulatingSnapshot; // wired = the org genuinely preserves generations here
    const working = grows && wired; // working = it grows and has an append or accumulate writer (live succession)
    results.push({
      component: `ledger:${ledger}`,
      wired,
      working,
      evidence:
        `nodes=${nodes.length}, generations=${generations}; ` +
        `writer={append:${appends}, overwrite:${overwrites}, accumulate:${accumulates}}` +
        (!grows ? "; GENESIS-ONLY (does not grow across generations)" : "") +
        (overwrites && !appends && !isAccumulatingSnapshot ? "; OVERWRITTEN FRESH each generation (not appended)" : "") +
        (working ? "; live succession" : ""),
    });
  }
  const hasModernWorking = results.some((r) => /^ledger:lineage-(?:ledger|dag)(?:-team\d+)?\.json$/.test(r.component) && r.working);
  if (hasModernWorking) {
    return results.filter((r) => r.component !== "ledger:lineage.jsonl" || r.working);
  }
  if (results.length === 0) {
    results.push({
      component: "ledger:(none)",
      wired: false,
      working: false,
      evidence: `no lineage ledger found in brain among [${ledgers.join(", ")}]`,
    });
  }
  return results;
}

// =================================================================================================
// PROBE 3 — COUNTER-LIVE: a forged tool with successes+failures>0, OR a counter-WRITER code-path in
// the org.
// =================================================================================================
// Forged tools whose usage counters are all zero are dead weight: forged, registered, but never
// observed to fire. The witness passes the probe iff EITHER reality shows a moved counter (a tool
// with successes+failures>0) OR the org source contains a code-path that writes those counters
// (so the wiring exists even if no run has fired yet). All-zero counters AND no writer = defect.

/** Read forged tools and sum their usage counters. Supports {successes,failures} per tool. */
export function readForgedCounters(filePath) {
  if (!existsSync(filePath)) return { exists: false, tools: 0, totalSucc: 0, totalFail: 0, moved: 0 };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return { exists: true, tools: 0, totalSucc: 0, totalFail: 0, moved: 0 };
  }
  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tools) ? parsed.tools : [];
  let totalSucc = 0;
  let totalFail = 0;
  let moved = 0;
  for (const t of arr) {
    const s = Number(t?.successes ?? 0) || 0;
    const f = Number(t?.failures ?? 0) || 0;
    totalSucc += s;
    totalFail += f;
    if (s + f > 0) moved += 1;
  }
  return { exists: true, tools: arr.length, totalSucc, totalFail, moved };
}

/** Detect an org code-path that WRITES forged-tool usage counters (recordOutcome / .successes++ /
 *  bumping failures). Deterministic source scan. */
export function detectCounterWriter(orgPath, sources) {
  const files = sources ?? listSourceFiles(orgPath);
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    if (
      /\.successes\s*(\+\+|\+=|=)/.test(text) ||
      /\.failures\s*(\+\+|\+=|=)/.test(text) ||
      /recordOutcome|recordToolOutcome|bumpCounter|tallyForged|noteToolUse/.test(text)
    ) {
      return { writer: true, file: baseOf(f) };
    }
  }
  return { writer: false, file: null };
}

export function probeCounterLive({ brain, orgPath, forgedFile = "forged-org-tools.json", sources }) {
  const files = sources ?? listSourceFiles(orgPath);
  const filePath = join(brain, forgedFile);
  const c = readForgedCounters(filePath);
  const w = detectCounterWriter(orgPath, files);
  const anyMoved = c.moved > 0;
  const wired = w.writer; // wired = a counter-writer code-path exists in the org
  const working = anyMoved; // working = reality shows at least one counter that actually moved
  return [
    {
      component: `counters:${forgedFile}`,
      wired: wired || working,
      working,
      evidence:
        `tools=${c.tools}, succ=${c.totalSucc}, fail=${c.totalFail}, toolsWithMovedCounter=${c.moved}; ` +
        `writer=${w.writer ? `yes (${w.file})` : "NONE"}` +
        (!anyMoved && !w.writer ? "; DEAD: all counters 0 and no writer code-path" : "") +
        (!anyMoved && w.writer ? "; writer present but no counter has moved yet" : "") +
        (anyMoved ? "; counters live" : ""),
    },
  ];
}

// =================================================================================================
// PUBLIC INTERFACE — the witness runs all three probes, READ-ONLY.
// =================================================================================================

/**
 * qaHealthCheck — the watcher. Witnesses the wiring health of an org's brain from OUTSIDE it.
 * READ-ONLY: mutates nothing. Returns one row per component:
 *   { component, wired, working, evidence }
 *   - wired:   the connection exists (reader / append-writer / counter-writer present)
 *   - working: data actually flows through it (rows engaged / grows & appended / counter moved)
 * Health is a WIRING fact, NOT "self-test passes" — all three known-broken modules pass their own
 * self-tests yet are flagged here.
 *
 * @param {{ brain: string, orgPath: string, stores?: string[], ledgers?: string[], forgedFile?: string }} args
 * @returns {Array<{component:string, wired:boolean, working:boolean, evidence:string}>}
 */
export function qaHealthCheck({ brain, orgPath, stores, ledgers, forgedFile }) {
  if (!brain) throw new Error("qaHealthCheck: brain path is required");
  if (!orgPath) throw new Error("qaHealthCheck: orgPath is required (the witness reads org source to find live wiring)");
  // Scan the org source ONCE and share it across probes (deterministic, no double I/O).
  const sources = listSourceFiles(orgPath);
  return [
    ...probeStoresWired({ brain, orgPath, stores, sources }),
    ...probeLedgerLive({ brain, orgPath, ledgers, sources }),
    ...probeCounterLive({ brain, orgPath, forgedFile, sources }),
  ];
}

export default qaHealthCheck;

// =================================================================================================
// SELF-TEST — proves the PRINCIPLE (run: `node self-witness.mjs`). Exits non-zero on any failure.
//   It MUST flag the THREE real wiring bugs, each of which PASSES its own self-test:
//     (1) memory.jsonl orphaned — 379 rows, 0 readers on the org path.
//     (2) lineage overwritten — genesis-only DAG the org rewrites fresh each generation.
//     (3) forged-tool counters all 0 — tools forged but never observed to fire, no writer.
//   Fixtures are built in a throwaway tmp dir (the witness writes NOTHING of its own).
// =================================================================================================
if (import.meta.url === `file://${process.argv[1]}`) {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");

  let failures = 0;
  const assert = (cond, msg) => {
    if (cond) console.log(`  ok   ${msg}`);
    else {
      failures += 1;
      console.error(`  FAIL ${msg}`);
    }
  };
  const row = (rows, name) => rows.find((r) => r.component === name);

  console.log("self-witness self-test (the watcher flags WIRING defects that pass their own self-tests)\n");

  const root = mkdtempSync(join(tmpdir(), "self-witness-"));
  const brain = join(root, "brain");
  const org = join(root, "org");
  mkdirSync(brain, { recursive: true });
  mkdirSync(org, { recursive: true });

  // ---- BUILD THE BROKEN BRAIN (reproduces the 3 real defects) --------------------------------
  // (1) memory.jsonl: 379 rows, but NO org file references it → orphaned.
  writeFileSync(
    join(brain, "memory.jsonl"),
    Array.from({ length: 379 }, (_, i) => JSON.stringify({ summary: `insight ${i}`, insight: "x" })).join("\n"),
    "utf8",
  );
  // verified-tree.json: rows>0 AND a reader exists (the HEALTHY control).
  writeFileSync(join(brain, "verified-tree.json"), JSON.stringify({ verified: [{ a: 1 }, { a: 2 }] }), "utf8");
  // forged-org-tools.json: 3 tools, ALL counters 0 → dead counters.
  writeFileSync(
    join(brain, "forged-org-tools.json"),
    JSON.stringify([
      { name: "t1", successes: 0, failures: 0 },
      { name: "t2", successes: 0, failures: 0 },
      { name: "t3", successes: 0, failures: 0 },
    ]),
    "utf8",
  );
  // lineage-dag.json: GENESIS-ONLY — one node, no children. The org REWRITES it fresh each gen.
  writeFileSync(
    join(brain, "lineage-dag.json"),
    JSON.stringify({ protocol: "omega-org-lineage/v0", nodes: [{ id: "gen0", parents: [], kind: "genesis" }] }),
    "utf8",
  );

  // ---- BUILD THE BROKEN ORG SOURCE -----------------------------------------------------------
  // Reads verified-tree (healthy) but NOT memory.jsonl (orphan). OVERWRITES lineage-dag.json with the
  // full node set every generation (no append). NO forged-tool counter writer anywhere.
  writeFileSync(
    join(org, "omega-org.mjs"),
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'const tree = JSON.parse(readFileSync(BRAIN + "/verified-tree.json"));',
      "// rewrite the whole DAG fresh each generation (the bug):",
      'writeFileSync(BRAIN + "/lineage-dag.json", JSON.stringify({ nodes: dag.nodes() }));',
      "// NOTE: the insight store is never read here; no counter writer; no append — all orphaned.",
    ].join("\n"),
    "utf8",
  );

  // ---- WITNESS THE BROKEN BRAIN --------------------------------------------------------------
  console.log("[A] broken brain — the witness must FLAG all 3 defects (each passes its own self-test)");
  const broken = qaHealthCheck({ brain, orgPath: org });

  // (1) orphaned store: rows>0 but wired=false (no reader).
  const mem = row(broken, "store:memory.jsonl");
  assert(mem && mem.working === false && mem.wired === false, `memory.jsonl flagged ORPHAN (${mem?.evidence})`);
  assert(mem && /rows=379/.test(mem.evidence), "memory.jsonl rows=379 witnessed (data present, just unread)");

  // healthy control passes (proves the probe is not a blanket fail).
  const vt = row(broken, "store:verified-tree.json");
  assert(vt && vt.wired === true && vt.working === true, `verified-tree.json HEALTHY control passes (${vt?.evidence})`);

  // failed-tree.json: absent → flagged not-wired (absent store is a defect, not a crash).
  const ft = row(broken, "store:failed-tree.json");
  assert(ft && ft.wired === false, "absent failed-tree.json flagged not-wired (no crash)");

  // (2) genesis-only overwritten ledger: wired=false (overwritten, not appended), working=false.
  const led = row(broken, "ledger:lineage-dag.json");
  assert(led && led.working === false && led.wired === false, `lineage-dag.json flagged DEAD (${led?.evidence})`);
  assert(led && /GENESIS-ONLY|OVERWRITTEN FRESH/.test(led.evidence), "ledger evidence names the overwrite/genesis-only defect");

  // (3) dead counters: working=false, wired=false (no writer), all counters 0.
  const ctr = row(broken, "counters:forged-org-tools.json");
  assert(ctr && ctr.working === false && ctr.wired === false, `forged counters flagged DEAD (${ctr?.evidence})`);
  assert(ctr && /succ=0, fail=0/.test(ctr.evidence), "counters evidence shows succ=0, fail=0 across all tools");

  // ---- NOW REPAIR THE WIRING (not the self-tests) AND RE-WITNESS ------------------------------
  console.log("\n[B] repaired wiring — the same probes must now PASS (proves they track wiring, not self-tests)");
  // Repair (1): give memory.jsonl a live reader on the org path.
  // Repair (2): grow the lineage AND switch the writer to append.
  writeFileSync(
    join(brain, "lineage.jsonl"),
    [
      JSON.stringify({ gen: 0, parents: [] }),
      JSON.stringify({ gen: 1, parents: ["gen0"] }),
      JSON.stringify({ gen: 2, parents: ["gen1"] }),
    ].join("\n"),
    "utf8",
  );
  // Repair (3): one forged tool now shows a moved counter.
  writeFileSync(
    join(brain, "forged-org-tools.json"),
    JSON.stringify([
      { name: "t1", successes: 4, failures: 1 },
      { name: "t2", successes: 0, failures: 0 },
    ]),
    "utf8",
  );
  // Repaired org: reads memory.jsonl, APPENDS to lineage.jsonl, writes .successes.
  writeFileSync(
    join(org, "omega-org.mjs"),
    [
      'import { readFileSync, appendFileSync } from "node:fs";',
      'const insights = readFileSync(BRAIN + "/memory.jsonl", "utf8").split("\\n");',
      'const tree = JSON.parse(readFileSync(BRAIN + "/verified-tree.json"));',
      'appendFileSync(BRAIN + "/lineage.jsonl", JSON.stringify(node) + "\\n");',
      "tool.successes += 1; // counter writer",
    ].join("\n"),
    "utf8",
  );

  const fixed = qaHealthCheck({ brain, orgPath: org });
  assert(row(fixed, "store:memory.jsonl").working === true, "memory.jsonl now WIRED (reader added) — orphan cleared");
  const fixedLed = row(fixed, "ledger:lineage.jsonl");
  assert(fixedLed && fixedLed.working === true, `lineage.jsonl now LIVE — grows + appended (${fixedLed?.evidence})`);
  assert(row(fixed, "counters:forged-org-tools.json").working === true, "forged counters now LIVE — a counter moved");

  // ---- READ-ONLY INVARIANT: the witness mutated NOTHING of its own ---------------------------
  console.log("\n[C] read-only invariant — the witness (watcher) writes nothing");
  {
    const before = new Set(["memory.jsonl", "verified-tree.json", "forged-org-tools.json", "lineage-dag.json", "lineage.jsonl"]);
    const after = new Set(readdirSync(brain));
    // Every file in `after` is one we (the test) wrote; the witness added none.
    const unexpected = [...after].filter((f) => !before.has(f));
    assert(unexpected.length === 0, `witness wrote no files of its own (unexpected: ${JSON.stringify(unexpected)})`);
  }

  rmSync(root, { recursive: true, force: true });
  console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
}
