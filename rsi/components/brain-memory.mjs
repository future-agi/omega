// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// brain-memory-layered — Tier C1 memory organ modelled on the HUMAN multi-store memory system (the RSI brain).
//
// PURE domain logic only (no I/O, no globals, no env, no wall-clock) so it is reusable + unit-testable in isolation.
// The runner owns persistence (load/save the trace stores) and the notion of "now" (the current turn is passed IN).
//
// PRINCIPLE (brain/nature): memory is NOT one flat bag of strings — it is a layered system of specialised stores, and
// retrieval is an ACTIVATION process, not a string match. This module makes the layering and the activation explicit:
//   • WORKING   — small, capacity-limited (Miller 7±2), recency-decaying scratchpad of what is active right now.
//   • EPISODIC  — time-stamped events ("what happened on task T at turn k"); fast-learning, context-bound, forgetful.
//   • SEMANTIC  — consolidated, context-free facts/concepts distilled from many episodes; slow-learning, durable.
//   • PROCEDURAL— skills / tool-use patterns ("how to"); cued by situation, strengthened by successful repetition.
//
// WHY THIS BEATS FLAT BM25 (the headline claim, proven in the selftest): flat lexical retrieval ranks two equally-
// worded memories identically. The brain does not — a memory that was used recently, or that is LINKED to something
// the current query already activated, is more retrievable. So the recall score = BM25 (lexical) + a recency term
// (forgetting curve) + a spreading-activation term (graph). The selftest constructs a case that flat BM25 cannot
// separate (a tie) and shows the layered model correctly reorders it. That reordering is the capability flat BM25
// structurally lacks.
//
// RESEARCH:
//   • Atkinson & Shiffrin (1968)  — multi-store model (sensory → short-term/working → long-term). The four stores.
//   • Miller (1956) "7±2"         — working-memory capacity limit ⇒ workingSetEvict's hard capacity.
//   • Baddeley & Hitch (1974)     — working memory as an active, limited, decaying buffer (not passive storage).
//   • Tulving (1972)              — episodic vs semantic distinction (event traces vs context-free knowledge).
//   • Cohen & Squire (1980)       — procedural / non-declarative memory as a separate "how-to" system.
//   • McClelland, McNaughton & O'Reilly (1995) — Complementary Learning Systems: the hippocampus (fast, episodic)
//                                    interleaves into neocortex (slow, semantic) via REPLAY ⇒ consolidate().
//   • Ebbinghaus (1885)           — forgetting curve R = e^(−t/S): retention decays exponentially with elapsed time.
//   • Robertson & Walker (1994)   — Okapi BM25 (k1 saturation, b length-normalisation); Sparck Jones (1972) IDF;
//                                    Lucene's non-negative IDF ln(1 + (N−df+0.5)/(df+0.5)) keeps scores well-behaved.
//   • Collins & Loftus (1975)     — spreading activation in semantic networks: activation flows along links and
//                                    sums at a node ⇒ scoreRecall's graph term (a node is lifted by active neighbours).
//   • Anderson (1983) ACT-R       — base-level activation decays with time; retrieval = lexical match + spread + recency.
//   • Friston (2010) free-energy  — surprise/salience gates what is worth consolidating ⇒ consolidate()'s salience gate.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const LAYERS = Object.freeze({ WORKING: "working", EPISODIC: "episodic", SEMANTIC: "semantic", PROCEDURAL: "procedural" });

// ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Tokenisation + BM25 (the lexical layer). Pure, deterministic, NaN-guarded.
// ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Lowercase + split on non-alphanumeric. Deterministic, dependency-free. */
export function tokenize(text) {
  return String(text == null ? "" : text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** Term-frequency map for one document's token list. */
function termFreq(tokens) {
  const tf = new Map();
  for (const t of tokens || []) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

/**
 * Build a BM25 index over `docs` ([{ id, tokens }]). Precomputes df, idf (Lucene non-negative form), and avgdl.
 * Guards the degenerate corpus (empty / all-empty docs → avgdl falls back to 1 so no divide-by-zero). Pure.
 */
export function buildBm25Index(docs, opts = {}) {
  const k1 = Number.isFinite(opts.k1) ? opts.k1 : 1.5;   // term-frequency saturation (Okapi default ~1.2–2.0)
  const b = Number.isFinite(opts.b) ? opts.b : 0.75;     // length-normalisation strength (Okapi default 0.75)
  const list = (docs || []).filter((d) => d && d.id != null);
  const N = list.length;
  const df = new Map();
  let totalLen = 0;
  const lengths = new Map();
  for (const d of list) {
    const toks = Array.isArray(d.tokens) ? d.tokens : tokenize(d.text);
    lengths.set(d.id, toks.length);
    totalLen += toks.length;
    for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
  }
  const avgdl = N > 0 && totalLen > 0 ? totalLen / N : 1;   // guard: empty corpus / all-empty docs
  const idf = new Map();
  for (const [t, d] of df) idf.set(t, Math.log(1 + (N - d + 0.5) / (d + 0.5)));   // Lucene: always ≥ 0
  return { k1, b, N, avgdl, df, idf, lengths };
}

/** BM25 score of one document (its token list) against a query token list, using a prebuilt index. NaN-guarded → 0. */
export function bm25Score(queryTokens, docTokens, index) {
  if (!index || !Array.isArray(queryTokens) || !queryTokens.length) return 0;
  const tf = termFreq(docTokens);
  const dl = (Array.isArray(docTokens) ? docTokens.length : 0);
  const { k1, b, avgdl, idf } = index;
  let score = 0;
  for (const q of new Set(queryTokens)) {
    const f = tf.get(q) || 0;
    if (f <= 0) continue;
    const w = idf.get(q);
    if (!Number.isFinite(w) || w <= 0) continue;   // term not in corpus, or non-positive idf → no contribution
    const denom = f + k1 * (1 - b + b * (dl / (avgdl || 1)));
    if (denom <= 0) continue;
    score += w * ((f * (k1 + 1)) / denom);
  }
  return Number.isFinite(score) ? score : 0;
}

// ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Recency (forgetting curve) + spreading activation (graph) — the two layers that beat flat BM25.
// ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Ebbinghaus retention R = e^(−Δ/τ) ∈ (0,1]. Δ = max(0, now − lastUsedTurn). Larger staleness ⇒ lower retention. */
export function recencyRetention(lastUsedTurn, now, tau = 10) {
  const t = Math.max(0, (Number(now) || 0) - (Number(lastUsedTurn) || 0));
  const T = tau > 0 ? tau : 1;
  const r = Math.exp(-t / T);
  return Number.isFinite(r) ? r : 0;
}

/**
 * One-pass-per-hop spreading activation (Collins & Loftus). Each item starts with its own lexical activation
 * (`directActivation`, e.g. its BM25 against the query). A node then PULLS activation from the items it links to,
 * attenuated by `atten` per hop, for `hops` hops (geometric decay). Returns Map<id, spreadBoost> = activation gained
 * from neighbours BEYOND the node's own lexical match. Pure, deterministic, acyclic-safe (fixed hop count).
 *
 *   items: [{ id, links?: id[] }]   directActivation: Map<id, number>
 */
export function spreadActivation(items, directActivation, opts = {}) {
  const atten = Number.isFinite(opts.atten) ? opts.atten : 0.5;
  const hops = Math.max(0, Math.floor(Number.isFinite(opts.hops) ? opts.hops : 1));
  const ids = (items || []).filter((it) => it && it.id != null).map((it) => it.id);
  const linksOf = new Map();
  for (const it of items || []) if (it && it.id != null) linksOf.set(it.id, (Array.isArray(it.links) ? it.links : []).filter((x) => x != null));
  const base = new Map();
  for (const id of ids) base.set(id, Number(directActivation && directActivation.get(id)) || 0);
  const total = new Map(base);   // running sum (own + pulled)
  let frontier = new Map(base);  // activation that arrived on the previous hop
  for (let h = 0; h < hops; h++) {
    const next = new Map();
    for (const id of ids) {
      let pulled = 0;
      for (const nb of linksOf.get(id) || []) pulled += atten * (Number(frontier.get(nb)) || 0);
      if (pulled) next.set(id, pulled);
    }
    for (const [id, v] of next) total.set(id, (total.get(id) || 0) + v);
    frontier = next;
    if (!next.size) break;   // nothing more flowing → done
  }
  const boost = new Map();
  for (const id of ids) boost.set(id, (total.get(id) || 0) - (base.get(id) || 0));
  return boost;
}

/**
 * scoreRecall — the layered retrieval score. final = bm25 + wRecency·recency + wSpread·spreadBoost.
 * Returns items ranked by final score DESC, ties broken deterministically by id ASC (so the ranking is stable and
 * reproducible, never input-order-dependent). Each returned row carries its component scores for transparency.
 *
 *   query: string                 items: [{ id, text, layer?, lastUsedTurn?, links?: id[] }]
 *   opts: { now=0, k1, b, recencyWeight=0.5, spreadWeight=0.5, tau=10, atten=0.5, hops=1, layers?: string[] }
 *   opts.layers restricts retrieval to a subset of stores (memory "accessed by layer"); default = all stores.
 */
export function scoreRecall(query, items, opts = {}) {
  const now = Number(opts.now) || 0;
  const wR = Number.isFinite(opts.recencyWeight) ? opts.recencyWeight : 0.5;
  const wS = Number.isFinite(opts.spreadWeight) ? opts.spreadWeight : 0.5;
  const tau = Number.isFinite(opts.tau) ? opts.tau : 10;
  const layerFilter = Array.isArray(opts.layers) && opts.layers.length ? new Set(opts.layers) : null;

  const all = (items || []).filter((it) => it && it.id != null);
  const pool = layerFilter ? all.filter((it) => layerFilter.has(it.layer)) : all;
  if (!pool.length) return [];

  const qTokens = tokenize(query);
  // BM25 index is built over the SEARCHED pool so idf/avgdl reflect the candidate corpus.
  const docs = pool.map((it) => ({ id: it.id, tokens: tokenize(it.text), text: it.text }));
  const index = buildBm25Index(docs, { k1: opts.k1, b: opts.b });
  const tokById = new Map(docs.map((d) => [d.id, d.tokens]));

  const lexical = new Map();
  for (const it of pool) lexical.set(it.id, bm25Score(qTokens, tokById.get(it.id) || [], index));
  const boost = spreadActivation(pool, lexical, { atten: opts.atten, hops: opts.hops });

  const scored = pool.map((it) => {
    const bm25 = lexical.get(it.id) || 0;
    const recency = recencyRetention(it.lastUsedTurn, now, tau);
    const spread = boost.get(it.id) || 0;
    const final = bm25 + wR * recency + wS * spread;
    return { id: it.id, item: it, bm25, recency, spread, score: Number.isFinite(final) ? final : 0 };
  });
  // DESC by score; deterministic id-ASC tiebreak (string-safe compare).
  scored.sort((a, b) => (b.score - a.score) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  return scored;
}

// ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
// consolidate — Complementary Learning Systems: replay salient/repeated EPISODIC traces into SEMANTIC.
// ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * consolidate(working, episodic, opts) — the hippocampus→neocortex replay step. An episodic trace is promoted into
 * a context-free SEMANTIC fact when it has been REPLAYED/activated enough times AND clears a SALIENCE/SURPRISE gate
 * (Friston free-energy: only what is surprising-or-important enough is worth the cost of consolidation). Working-set
 * activations are folded in as additional recent replays of any episodic trace they reference (`refId`), so what is
 * active now strengthens the matching long-term trace — interleaved replay, not a fire-hose copy.
 *
 *   working:  [{ id, refId?, activation? }]   (refId points at an episodic trace currently active)
 *   episodic: [{ id, text, activationCount?, salience?, consolidated? }]
 *   opts: { minActivations=2, salienceGate=0.6, now=0 }
 * → { semantic: [..promoted facts..], promotedIds: [...], episodic: [..updated, consolidated flags set..] }
 */
export function consolidate(working, episodic, opts = {}) {
  const minA = Number.isFinite(opts.minActivations) ? opts.minActivations : 2;
  const gate = Number.isFinite(opts.salienceGate) ? opts.salienceGate : 0.6;
  const now = Number(opts.now) || 0;

  // Fold working-memory activations into per-episodic replay counts (recent rehearsal strengthens the trace).
  const replayBoost = new Map();
  for (const w of working || []) {
    if (!w || w.refId == null) continue;
    replayBoost.set(w.refId, (replayBoost.get(w.refId) || 0) + Math.max(0, Number(w.activation) || 1));
  }

  const semantic = [];
  const promotedIds = [];
  const updated = (episodic || []).map((e) => {
    if (!e || e.id == null) return e;
    const reps = (Number(e.activationCount) || 0) + (replayBoost.get(e.id) || 0);
    const sal = Number(e.salience) || 0;
    const already = !!e.consolidated;
    const promote = !already && reps >= minA && sal >= gate;
    if (promote) {
      promotedIds.push(e.id);
      semantic.push({
        id: "sem-" + e.id,
        text: e.text,
        layer: LAYERS.SEMANTIC,
        sourceEpisodicId: e.id,
        strength: reps * sal,           // consolidation strength = replays × salience (interleaving + importance)
        consolidatedAt: now,
        lastUsedTurn: now,
      });
    }
    return promote ? { ...e, consolidated: true, consolidatedAt: now } : e;
  });
  // Deterministic order: promoted facts sorted by id.
  semantic.sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  promotedIds.sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
  return { semantic, promotedIds, episodic: updated };
}

// ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
// workingSetEvict — Miller 7±2 capacity. Evict the least-activated / least-recently-used.
// ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * workingSetEvict(items, capacity, opts) — keep at most `capacity` items in working memory; evict the rest.
 * Retention priority = activation first, then recency (lastUsedTurn), then id (deterministic). The LEAST-activated
 * (and among equals, the least-recently-used) is evicted first — the brain's limited active buffer.
 *
 *   items: [{ id, activation?, lastUsedTurn? }]
 * → { kept: [...], evicted: [...] }   (kept.length === min(capacity, items.length))
 */
export function workingSetEvict(items, capacity) {
  const list = (items || []).filter((it) => it && it.id != null);
  const cap = Math.max(0, Math.floor(Number(capacity) || 0));
  // Sort by retention priority DESC: highest activation kept; ties → most recent; ties → id ASC (stable).
  const ranked = [...list].sort((a, b) =>
    ((Number(b.activation) || 0) - (Number(a.activation) || 0)) ||
    ((Number(b.lastUsedTurn) || 0) - (Number(a.lastUsedTurn) || 0)) ||
    (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  return { kept: ranked.slice(0, cap), evicted: ranked.slice(cap) };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// No-spend selftest of the PURE memory logic. No LLM, no I/O, no network.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
export function runBrainMemorySelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  // ── scoreRecall: BM25 ranks an exact match top ─────────────────────────────────────────────────────────────
  const corpus = [
    { id: "exact", text: "neural network gradient descent", layer: LAYERS.SEMANTIC, lastUsedTurn: 0 },
    { id: "partial", text: "neural pathways in biology", layer: LAYERS.SEMANTIC, lastUsedTurn: 0 },
    { id: "off", text: "cooking pasta recipe", layer: LAYERS.SEMANTIC, lastUsedTurn: 0 },
  ];
  const r1 = scoreRecall("neural network gradient descent", corpus, { now: 0 });
  ok("scoreRecall: exact lexical match ranks top", r1[0].id === "exact");
  ok("scoreRecall: off-topic item ranks last", r1[r1.length - 1].id === "off");

  // ── recency breaks a lexical tie (identical text, different lastUsedTurn) ───────────────────────────────────
  const tied = [
    { id: "old", text: "deploy the service", layer: LAYERS.EPISODIC, lastUsedTurn: 0 },
    { id: "new", text: "deploy the service", layer: LAYERS.EPISODIC, lastUsedTurn: 9 },
  ];
  const r2 = scoreRecall("deploy the service", tied, { now: 10, tau: 5 });
  ok("scoreRecall: equal BM25, recent item wins the tie", r2[0].id === "new");
  ok("scoreRecall: the two items have IDENTICAL bm25 (it is a true lexical tie)",
    Math.abs(r2[0].bm25 - r2[1].bm25) < 1e-12);

  // ── HEADLINE: spreading activation reorders what flat BM25 cannot separate ──────────────────────────────────
  // A and B are lexically identical to the query (a tie under flat BM25) and equally recent. A links to a hub that
  // strongly matches the query; B does not. Flat BM25 → tie; layered model → A wins. This is the "beats BM25" proof.
  const graph = [
    { id: "A", text: "see reference", layer: LAYERS.SEMANTIC, lastUsedTurn: 5, links: ["hub"] },
    { id: "B", text: "see reference", layer: LAYERS.SEMANTIC, lastUsedTurn: 5, links: [] },
    { id: "hub", text: "transformer attention mechanism query key value", layer: LAYERS.SEMANTIC, lastUsedTurn: 5 },
  ];
  const flat = scoreRecall("transformer attention mechanism", graph, { now: 5, spreadWeight: 0, recencyWeight: 0 });
  const flatA = flat.find((x) => x.id === "A").bm25, flatB = flat.find((x) => x.id === "B").bm25;
  ok("flat BM25: A and B are an unbreakable tie (same lexical, no graph/recency)", Math.abs(flatA - flatB) < 1e-12);
  const layered = scoreRecall("transformer attention mechanism", graph, { now: 5, spreadWeight: 0.5, hops: 1, atten: 0.5 });
  const rankA = layered.findIndex((x) => x.id === "A"), rankB = layered.findIndex((x) => x.id === "B");
  ok("layered: spreading activation lifts the LINKED item A above the unlinked B", rankA < rankB);
  ok("layered: A's lift comes from spread, not lexical (spread>0, equal bm25)",
    layered.find((x) => x.id === "A").spread > 0 && Math.abs(layered.find((x) => x.id === "A").bm25 - layered.find((x) => x.id === "B").bm25) < 1e-12);

  // ── scoreRecall: layer access restricts the searched store ──────────────────────────────────────────────────
  const mixed = [
    { id: "proc1", text: "run the migration tool", layer: LAYERS.PROCEDURAL, lastUsedTurn: 0 },
    { id: "epi1", text: "run the migration tool", layer: LAYERS.EPISODIC, lastUsedTurn: 0 },
  ];
  const onlyProc = scoreRecall("run the migration", mixed, { now: 0, layers: [LAYERS.PROCEDURAL] });
  ok("scoreRecall: layer filter restricts retrieval to the named store", onlyProc.length === 1 && onlyProc[0].id === "proc1");

  // ── consolidate: salient + repeated episodic trace promotes to semantic; others do not ──────────────────────
  const episodic = [
    { id: "e-hot", text: "API returns 500 on empty body", activationCount: 3, salience: 0.9 },   // repeated + salient → promote
    { id: "e-rare", text: "saw a typo once", activationCount: 1, salience: 0.9 },                 // not repeated → keep
    { id: "e-dull", text: "logged a routine heartbeat", activationCount: 5, salience: 0.2 },      // repeated but dull → gate blocks
  ];
  const cons = consolidate([], episodic, { minActivations: 2, salienceGate: 0.6, now: 7 });
  ok("consolidate: high-salience repeated trace promoted to semantic", cons.promotedIds.includes("e-hot"));
  ok("consolidate: rarely-activated trace NOT promoted", !cons.promotedIds.includes("e-rare"));
  ok("consolidate: low-salience trace blocked by the surprise gate", !cons.promotedIds.includes("e-dull"));
  ok("consolidate: promoted semantic fact carries source + semantic layer",
    cons.semantic.length === 1 && cons.semantic[0].layer === LAYERS.SEMANTIC && cons.semantic[0].sourceEpisodicId === "e-hot");
  ok("consolidate: source episodic trace flagged consolidated", cons.episodic.find((e) => e.id === "e-hot").consolidated === true);
  // working-memory rehearsal can push a borderline trace over the replay threshold
  const cons2 = consolidate([{ id: "w1", refId: "e-border", activation: 2 }],
    [{ id: "e-border", text: "borderline fact", activationCount: 1, salience: 0.8 }],
    { minActivations: 2, salienceGate: 0.6 });
  ok("consolidate: working-set replay lifts a borderline trace over the activation threshold", cons2.promotedIds.includes("e-border"));

  // ── workingSetEvict: capacity respected, least-activated evicted ────────────────────────────────────────────
  const ws = [
    { id: "w-hi", activation: 10, lastUsedTurn: 1 },
    { id: "w-mid", activation: 5, lastUsedTurn: 1 },
    { id: "w-lo", activation: 1, lastUsedTurn: 1 },
    { id: "w-lo2", activation: 1, lastUsedTurn: 9 },   // same low activation, more recent → survives over w-lo
  ];
  const ev = workingSetEvict(ws, 2);
  ok("workingSetEvict: capacity respected (kept == capacity)", ev.kept.length === 2);
  ok("workingSetEvict: highest activation retained", ev.kept[0].id === "w-hi");
  ok("workingSetEvict: least-activated evicted", ev.evicted.some((x) => x.id === "w-lo"));
  ok("workingSetEvict: nothing lost (kept + evicted == input)", ev.kept.length + ev.evicted.length === ws.length);
  // recency tiebreak only decides a KEPT slot when the tie sits AT the capacity boundary (capacity 3 here):
  // w-lo2 and w-lo share activation 1, so the more-recent w-lo2 takes the last slot and w-lo is evicted.
  const evTie = workingSetEvict(ws, 3);
  ok("workingSetEvict: recency breaks an activation tie at the boundary (w-lo2 kept over w-lo)",
    evTie.kept.some((x) => x.id === "w-lo2") && evTie.evicted.some((x) => x.id === "w-lo") && evTie.kept.length === 3);
  const evCap0 = workingSetEvict(ws, 0);
  ok("workingSetEvict: capacity 0 evicts all", evCap0.kept.length === 0 && evCap0.evicted.length === ws.length);

  // ── edge guards: empty / degenerate inputs never throw or NaN ───────────────────────────────────────────────
  ok("scoreRecall: empty items → []", scoreRecall("x", [], { now: 0 }).length === 0);
  ok("scoreRecall: empty query → finite scores, no NaN", scoreRecall("", corpus, { now: 0 }).every((s) => Number.isFinite(s.score)));
  ok("bm25Score: empty corpus index → 0 (no divide-by-zero)", bm25Score(["a"], ["a"], buildBm25Index([])) === 0);

  console.log("[brain-memory-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

// CLI: `node brain-memory-layered.mjs --selftest`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--selftest")) {
    process.exitCode = runBrainMemorySelftest() ? 0 : 1;
  } else {
    console.error("usage: node brain-memory-layered.mjs --selftest");
    process.exitCode = 2;
  }
}
