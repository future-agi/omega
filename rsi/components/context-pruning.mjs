// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// context-pruning — Tier C2: fight "context rot" by pruning the working context the way a human clears their desk to
// think fresh. PURE domain logic only (no I/O, no globals, no env, no wall-clock); "now" (the current turn) is passed IN.
//
// PRINCIPLE (brain/nature): attention and working memory are SCARCE. A human does not reason against an ever-growing
// transcript — they keep a small, high-value set in mind and let the rest fade (and re-derive it on demand). LLMs have
// the same failure mode: as the context window fills with low-value tokens, the model degrades — it loses the thread,
// over-weights middle filler, and drifts off task ("context rot" / lost-in-the-middle). The fix is the brain's fix:
// keep a MINIMAL high-value subset within a budget, decay what is stale, and NEVER drop silently — report what was cut.
//
// EXPLICIT ALGORITHM (not a vibe):
//   • pruneContext = pinned-set ∪ greedy value-density selection. Density = salience / tokens. Greedy-by-density is the
//     exact optimum for the FRACTIONAL knapsack (Dantzig) and the standard high-quality heuristic for 0/1 knapsack —
//     it maximises retained salience per token, which is precisely "keep the most signal per unit of context budget."
//   • decayAndForget = Ebbinghaus forgetting curve salience·e^(−Δ/τ): salience falls exponentially with staleness Δ.
//   • summarizeBudget = an explicit prune REPORT (kept/dropped/token accounting) so nothing is lost silently.
//
// RESEARCH:
//   • Ebbinghaus (1885)            — forgetting curve R = e^(−t/S): exponential decay of retention with elapsed time.
//   • Miller (1956) "7±2"          — working memory is a small, capacity-limited buffer; the budget is real, not optional.
//   • Broadbent (1958); Treisman (1964) — selective-attention filter / attenuation: irrelevant input is gated out, not
//                                    processed equally. Pruning is that filter for the context window.
//   • Sweller (1988) cognitive load— extraneous load degrades reasoning; reducing it frees capacity for the actual task.
//   • Cowan (2001)                 — focus of attention holds ~4 chunks; aggressive pruning matches the true active set.
//   • Dantzig (1957) knapsack      — value-density (value/weight) greedy: optimal fractional, strong 0/1 heuristic.
//   • Liu et al. (2023) "Lost in the Middle" — LLM accuracy drops as relevant info is buried in long context ⇒ the
//                                    operational motive: prune the low-value middle so the signal is not crowded out.
//   • Anderson & Schooler (1991)   — memory retention tracks the statistics of need; recency/usage predicts future use,
//                                    so lastUsedTurn is the right staleness clock for decay.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

/** Salience density = salience per token. Zero/negative tokens → 0 (guard; a 0-token item carries no context cost). */
export function salienceDensity(item) {
  const sal = Number(item && item.salience) || 0;
  const tok = Number(item && item.tokens) || 0;
  if (tok <= 0) return 0;
  const d = sal / tok;
  return Number.isFinite(d) ? d : 0;
}

/**
 * pruneContext(items, opts) — select a minimal high-value subset within `tokenBudget` that maximises retained salience.
 * Pinned items are ALWAYS kept (a hard constraint: e.g. the system prompt, the task spec, the current goal). Remaining
 * budget is filled greedily by salience-density (salience/tokens), highest first — the most signal per unit of context.
 *
 *   items: [{ id, tokens, salience, lastUsedTurn?, pinned? }]
 *   opts: { tokenBudget=Infinity }
 * → { kept, dropped, keptTokens, droppedTokens, budget, overBudget }
 *
 * INVARIANTS: kept ∪ dropped === items (no silent loss). Pinned ⊆ kept. The NON-pinned kept tokens never exceed the
 * budget remaining after pinned. `overBudget` is reported true iff pinned alone exceeds the budget (an honest signal —
 * pinned is a hard floor that may legitimately blow the budget; we never silently drop pinned to fake compliance).
 */
export function pruneContext(items, opts = {}) {
  const budget = Number.isFinite(opts.tokenBudget) ? opts.tokenBudget : Infinity;
  const list = (items || []).filter((it) => it && it.id != null);

  const pinned = list.filter((it) => it.pinned);
  const free = list.filter((it) => !it.pinned);
  const tok = (it) => Math.max(0, Number(it.tokens) || 0);
  const pinnedTokens = pinned.reduce((s, it) => s + tok(it), 0);

  // Greedy by salience-density DESC; ties → higher absolute salience, then fewer tokens, then id (deterministic).
  const ranked = [...free].sort((a, b) =>
    (salienceDensity(b) - salienceDensity(a)) ||
    ((Number(b.salience) || 0) - (Number(a.salience) || 0)) ||
    (tok(a) - tok(b)) ||
    (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));

  const remaining = budget === Infinity ? Infinity : Math.max(0, budget - pinnedTokens);
  const keptFree = [];
  const dropped = [];
  let usedFree = 0;
  for (const it of ranked) {
    const t = tok(it);
    if (usedFree + t <= remaining) { keptFree.push(it); usedFree += t; }
    else dropped.push(it);
  }

  const kept = [...pinned, ...keptFree];
  const keptTokens = pinnedTokens + usedFree;
  const droppedTokens = dropped.reduce((s, it) => s + tok(it), 0);
  return {
    kept,
    dropped,
    keptTokens,
    droppedTokens,
    budget,
    overBudget: budget !== Infinity && pinnedTokens > budget,   // pinned hard-floor exceeded the budget (reported, not hidden)
  };
}

/**
 * decayAndForget(items, currentTurn, opts) — apply the Ebbinghaus forgetting curve to each item's salience based on
 * staleness Δ = max(0, currentTurn − lastUsedTurn): decayedSalience = salience · e^(−Δ/τ). Items whose decayed salience
 * falls below `floor` are marked `forgettable` (eligible for removal). Pinned items NEVER decay and are NEVER
 * forgettable (a permanent anchor). Pure, deterministic. Returns a NEW array (no mutation of the input items).
 *
 *   opts: { tau=10, floor=0.05 }
 * → [{ ...item, decayedSalience, staleness, forgettable }]   (monotone: larger staleness ⇒ lower decayedSalience)
 */
export function decayAndForget(items, currentTurn, opts = {}) {
  const tau = (Number.isFinite(opts.tau) && opts.tau > 0) ? opts.tau : 10;
  const floor = Number.isFinite(opts.floor) ? opts.floor : 0.05;
  const now = Number(currentTurn) || 0;
  return (items || []).filter((it) => it && it.id != null).map((it) => {
    const sal = Number(it.salience) || 0;
    if (it.pinned) {
      return { ...it, decayedSalience: sal, staleness: 0, forgettable: false };   // anchors never fade
    }
    const staleness = Math.max(0, now - (Number(it.lastUsedTurn) || 0));
    const factor = Math.exp(-staleness / tau);
    const decayedSalience = sal * (Number.isFinite(factor) ? factor : 0);
    return { ...it, decayedSalience, staleness, forgettable: decayedSalience < floor };
  });
}

/**
 * summarizeBudget(items, budget) — run the prune and return an EXPLICIT report so a caller can see exactly what was
 * cut (no silent truncation). Mirrors a human saying "I set these N notes aside" rather than them vanishing.
 *
 * → { budget, totalItems, totalTokens, keptCount, droppedCount, keptTokens, droppedTokens, prunedFraction,
 *     overBudget, kept, dropped }
 */
export function summarizeBudget(items, budget) {
  const list = (items || []).filter((it) => it && it.id != null);
  const totalTokens = list.reduce((s, it) => s + Math.max(0, Number(it.tokens) || 0), 0);
  const res = pruneContext(list, { tokenBudget: budget });
  return {
    budget,
    totalItems: list.length,
    totalTokens,
    keptCount: res.kept.length,
    droppedCount: res.dropped.length,
    keptTokens: res.keptTokens,
    droppedTokens: res.droppedTokens,
    prunedFraction: totalTokens > 0 ? res.droppedTokens / totalTokens : 0,
    overBudget: res.overBudget,
    kept: res.kept,
    dropped: res.dropped,
  };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// No-spend selftest of the PURE pruning logic. No LLM, no I/O, no network.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
export function runContextPruningSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  // ── pruneContext: respects the token budget (no pinned overflow) ───────────────────────────────────────────
  const items = [
    { id: "dense", tokens: 10, salience: 9 },    // density 0.90 — best
    { id: "good", tokens: 20, salience: 12 },    // density 0.60
    { id: "bulky", tokens: 100, salience: 8 },   // density 0.08 — worst, big
    { id: "small", tokens: 5, salience: 3 },     // density 0.60
  ];
  const p1 = pruneContext(items, { tokenBudget: 40 });
  ok("pruneContext: kept non-pinned tokens within budget", p1.keptTokens <= 40);
  ok("pruneContext: not over budget when nothing pinned and budget fits", p1.overBudget === false);
  ok("pruneContext: keeps the highest salience-density item", p1.kept.some((x) => x.id === "dense"));
  ok("pruneContext: drops the low-density bulky item first", p1.dropped.some((x) => x.id === "bulky"));
  ok("pruneContext: kept ∪ dropped == all items (no silent loss)", p1.kept.length + p1.dropped.length === items.length);
  ok("pruneContext: token accounting closes (kept+dropped == total)",
    p1.keptTokens + p1.droppedTokens === items.reduce((s, it) => s + it.tokens, 0));

  // ── greedy density actually maximises retained salience vs a naive "keep biggest salience first" ────────────
  // Budget 15: greedy density keeps {dense(10,9), small(5,3)} = salience 12 in 15 tokens; naive-by-salience would
  // grab good(20,12) → does not even fit, or dense alone. Density picks the better-packed set.
  const p2 = pruneContext(items, { tokenBudget: 15 });
  ok("pruneContext: density packing keeps {dense,small} under a tight budget", p2.kept.some((x) => x.id === "dense") && p2.kept.some((x) => x.id === "small"));
  ok("pruneContext: retained salience is the dense pair (=12) within 15 tokens",
    p2.kept.reduce((s, it) => s + it.salience, 0) === 12 && p2.keptTokens <= 15);

  // ── never drops pinned, even when its density is terrible ──────────────────────────────────────────────────
  const withPin = [
    { id: "sys", tokens: 30, salience: 0.1, pinned: true },   // awful density, but pinned ⇒ must stay
    { id: "dense", tokens: 10, salience: 9 },
    { id: "filler", tokens: 50, salience: 1 },
  ];
  const p3 = pruneContext(withPin, { tokenBudget: 45 });
  ok("pruneContext: pinned item always kept despite worst density", p3.kept.some((x) => x.id === "sys"));
  ok("pruneContext: high-density item kept alongside pinned within budget", p3.kept.some((x) => x.id === "dense"));
  ok("pruneContext: low-value filler dropped to honour budget", p3.dropped.some((x) => x.id === "filler"));
  ok("pruneContext: non-pinned kept tokens fit the budget remaining after pinned", (p3.keptTokens - 30) <= (45 - 30));

  // ── pinned exceeding budget: kept (never silently dropped) AND honestly flagged overBudget ──────────────────
  const p4 = pruneContext([{ id: "huge", tokens: 100, salience: 1, pinned: true }], { tokenBudget: 40 });
  ok("pruneContext: pinned over budget is NOT dropped", p4.kept.some((x) => x.id === "huge"));
  ok("pruneContext: pinned over budget is honestly reported overBudget=true", p4.overBudget === true);

  // ── decayAndForget: Ebbinghaus decay lowers stale salience monotonically ───────────────────────────────────
  const aging = [
    { id: "fresh", tokens: 5, salience: 1.0, lastUsedTurn: 100 },
    { id: "stale", tokens: 5, salience: 1.0, lastUsedTurn: 80 },
    { id: "ancient", tokens: 5, salience: 1.0, lastUsedTurn: 40 },
    { id: "anchor", tokens: 5, salience: 1.0, lastUsedTurn: 0, pinned: true },
  ];
  const d1 = decayAndForget(aging, 100, { tau: 20, floor: 0.05 });
  const get = (id) => d1.find((x) => x.id === id);
  ok("decayAndForget: fresher item keeps higher salience than staler (monotone)",
    get("fresh").decayedSalience > get("stale").decayedSalience && get("stale").decayedSalience > get("ancient").decayedSalience);
  ok("decayAndForget: decayed salience never exceeds original", d1.every((x) => x.decayedSalience <= (x.salience + 1e-12)));
  ok("decayAndForget: fresh (Δ=0) retains full salience", Math.abs(get("fresh").decayedSalience - 1.0) < 1e-12);
  ok("decayAndForget: ancient item falls below the floor → forgettable", get("ancient").forgettable === true);
  ok("decayAndForget: pinned anchor never decays and is never forgettable",
    get("anchor").decayedSalience === 1.0 && get("anchor").forgettable === false && get("anchor").staleness === 0);
  ok("decayAndForget: returns a NEW array (input not mutated)", aging[0].decayedSalience === undefined);
  // strict monotonicity across a sweep of staleness
  const sweep = [0, 5, 10, 20, 40].map((d) => decayAndForget([{ id: "x", tokens: 1, salience: 1, lastUsedTurn: 0 }], d, { tau: 10 })[0].decayedSalience);
  ok("decayAndForget: strictly decreasing over a staleness sweep", sweep.every((v, i) => i === 0 || v < sweep[i - 1]));

  // ── summarizeBudget: reports the dropped set + counts (no silent loss) ──────────────────────────────────────
  const rep = summarizeBudget(items, 40);
  ok("summarizeBudget: counts reconcile (kept+dropped == total items)", rep.keptCount + rep.droppedCount === items.length);
  ok("summarizeBudget: tokens reconcile (kept+dropped == total tokens)", rep.keptTokens + rep.droppedTokens === rep.totalTokens);
  ok("summarizeBudget: reports a non-empty dropped set when over budget", rep.droppedCount >= 1 && rep.dropped.length === rep.droppedCount);
  ok("summarizeBudget: prunedFraction in [0,1] and matches dropped/total",
    rep.prunedFraction >= 0 && rep.prunedFraction <= 1 && Math.abs(rep.prunedFraction - rep.droppedTokens / rep.totalTokens) < 1e-12);
  const repAll = summarizeBudget(items, Infinity);
  ok("summarizeBudget: infinite budget drops nothing", repAll.droppedCount === 0 && repAll.prunedFraction === 0);

  // ── edge guards ─────────────────────────────────────────────────────────────────────────────────────────────
  ok("pruneContext: empty items → empty kept/dropped, 0 tokens", (() => { const r = pruneContext([], { tokenBudget: 10 }); return r.kept.length === 0 && r.dropped.length === 0 && r.keptTokens === 0; })());
  ok("salienceDensity: zero-token item → 0 (no divide-by-zero)", salienceDensity({ salience: 5, tokens: 0 }) === 0);
  ok("decayAndForget: empty items → []", decayAndForget([], 5).length === 0);

  console.log("[context-pruning-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

// CLI: `node context-pruning.mjs --selftest`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--selftest")) {
    process.exitCode = runContextPruningSelftest() ? 0 : 1;
  } else {
    console.error("usage: node context-pruning.mjs --selftest");
    process.exitCode = 2;
  }
}
