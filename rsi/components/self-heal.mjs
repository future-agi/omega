// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// self-heal — the self-maintenance (homeostasis) orchestrator: the society repairs, prunes, and renews itself.
//
// Ties the four self-maintenance organs into ONE plan: a read-only WATCHER flags unhealthy components → REPAIR
// (restore a flagged component) → PRUNE (remove the dead / net-negative) → SYNTHESIZE (forge a new organ for a real
// capability gap). PURE planning only — the runner APPLIES the plan under the constitution guard + reversible
// snapshots (so removal is bounded + undoable). No organ judges its own removal/creation; the verdicts come from
// EXTERNAL, injected deciders (a niche-construction firewall: the thing that produces a result never grades it).
//
// RESEARCH (1920 → today):
//   • PRUNE = controlled apoptosis. Programmed cell death (Kerr, Wyllie & Currie 1972) + developmental synaptic
//     pruning (Huttenlocher 1979) + "Optimal Brain Damage" (LeCun, Denker & Solla 1990): remove low-value units to
//     improve the whole — REVERSIBLY (a byte-snapshot is the checkpoint; unchecked removal is necrosis).
//   • REPAIR = self-stabilizing control. Homeostasis / cybernetic error-correction (Wiener 1948; Ashby 1956) +
//     software reliability growth (Musa 1975): restore a degraded component from a FIXED, external repair battery.
//   • SYNTHESIZE = novelty-gated creation. Compression-progress / artificial curiosity (Schmidhuber 1991→2010) +
//     novelty search (Lehman & Stanley 2011): forge a new organ ONLY for a gap that is novel over the library.
//   • WATCHER = a detached observer. Free-energy / active inference (Friston 2010): a self-organizing system persists
//     by sensing its own surprise and acting to reduce it — the watcher senses (read-only), the others act.
//   • Credit assignment (Minsky 1961) decides WHICH component a fault belongs to.
//
// MATH: PRUNE removes c  ⇔  witness(c).removable ∧ ¬guard(c).protected ∧ ¬regression(before, after)  — a strict
// conjunction with a reversible byte-snapshot. SYNTHESIZE forges g  ⇔  libraryNovelty(g) ≥ θ  (k-NN minimum token
// distance of g over the organ library; 1 = nothing like it exists, 0 = clone). REPAIR draws ONLY from a fixed,
// external battery confined to a single component (V = f(execution of the battery), never the actor's own opinion).
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";
import { defaultWitness, defaultGuard } from "./prune-organ.mjs";
import { libraryNovelty } from "./organ-forge.mjs";

// The FIXED, external repair battery — only KNOWN, deterministic, bounded repairs. A flagged component with no
// matching safe repair is surfaced (not auto-mutated): the society never invents an arbitrary self-patch here (that
// is the gated source-rewrite lane). `safe:true` = applicable without the source gate; `safe:false` = flag-only.
export const SAFE_HEAL_BATTERY = [
  { id: "reseed-lineage", match: /genesis|single node|1 node|genesis-only/i, safe: true, desc: "re-seed a genesis-only lineage ledger from the latest known node (append, not overwrite)" },
  { id: "restore-from-backup", match: /orphan|empty store|corrupt|missing/i, safe: true, desc: "restore a corrupted/empty store from its last backup" },
  { id: "flag-stuck", match: /stuck|zero-move|0 move|not updating|not advancing|frozen/i, safe: false, desc: "flag a stuck counter for inspection (no safe auto-fix — needs the gate/human)" },
];

// PURE: given the watcher report + the live tool records + the organ library, produce the self-maintenance PLAN. No
// I/O — the runner executes prune/repair/synthesize under the guard + snapshots. opts.prune tunes the witness
// (harmMargin), opts.noveltyThreshold tunes synthesis, opts.gaps are candidate capability gaps for forging.
export function planSelfHeal({ healthReport = [], toolRecords = [], organLibrary = [], protectedIds = [], gaps = [], opts = {} } = {}) {
  // ── PRUNE: remove dead / net-negative forged tools — witness decides removable, guard protects, reversible ──
  const prune = [];
  for (const t of toolRecords || []) {
    if (!t || !t.name || t.retired) continue;
    const su = Number(t.successes) || 0, fa = Number(t.failures) || 0;
    const verdict = defaultWitness({ uses: su + fa, successes: su, failures: fa }, opts.prune || opts.prune || {});
    if (!verdict.removable) continue;
    if (defaultGuard({ id: t.name, role: t.role }, protectedIds).protected) continue;
    prune.push({ name: t.name, kind: verdict.kind, reason: verdict.reason });
  }
  // ── REPAIR: restore watcher-flagged components from the FIXED battery, one component each ──
  const repair = [];
  for (const r of healthReport || []) {
    if (!r || (r.wired && r.working)) continue;
    const ev = String(r.evidence || "") + " " + String(r.component || "");
    const entry = SAFE_HEAL_BATTERY.find((b) => b.match.test(ev));
    repair.push({ component: r.component, action: entry ? entry.id : "no-safe-fix", safe: !!(entry && entry.safe), desc: entry ? entry.desc : "watcher-flagged; no known safe auto-repair (needs the gate / a human)" });
  }
  // ── SYNTHESIZE: forge a NEW organ only for a NOVEL capability gap (don't duplicate an existing organ's job) ──
  const forge = [];
  const theta = Number(opts.noveltyThreshold ?? 0.6);
  for (const gap of gaps || []) {
    const text = typeof gap === "string" ? gap : String((gap && (gap.capability || gap.gap || gap.name)) || "");
    if (!text) continue;
    const nov = libraryNovelty(text, organLibrary);
    if (nov >= theta) forge.push({ gap: text, novelty: Number(nov.toFixed(3)) });
  }
  const flagged = (healthReport || []).filter((r) => r && (!r.wired || !r.working)).length;
  const watcher = { components: (healthReport || []).length, flagged };
  return { watcher, witness: watcher, prune, repair, forge };
}

export function runSelfHealSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  const tools = [
    { name: "dead_tool", successes: 0, failures: 0 },          // PRUNE: zero uses → removable (dead)
    { name: "harmful_tool", successes: 1, failures: 9 },        // PRUNE: net-negative → removable
    { name: "good_tool", successes: 9, failures: 1 },           // earns its place → keep
    { name: "retired_tool", successes: 0, failures: 0, retired: true }, // already retired → skip
    { name: "acceptance-gate", successes: 0, failures: 0, role: "gate" }, // protected role → never prune
  ];
  const report = [
    { component: "verified-tree", wired: true, working: true, evidence: "ok" },
    { component: "lineage-ledger", wired: true, working: false, evidence: "genesis-only: 1 node" }, // → reseed (safe)
    { component: "forge-counter", wired: true, working: false, evidence: "stuck: 0 move in 66 tools" }, // → flag (not safe)
    { component: "mystery", wired: false, working: false, evidence: "??" }, // → no-safe-fix
  ];
  const organs = [{ name: "decompose-tree", capability: "decompose a task into verifiable nodes" }];
  const plan = planSelfHeal({
    healthReport: report, toolRecords: tools, organLibrary: organs,
    gaps: ["a brand new audio-spectrogram capability nothing covers", "decompose a task into verifiable nodes"],
  });

  // PRUNE
  const pruned = new Set(plan.prune.map((p) => p.name));
  ok("prune: removes the DEAD (zero-use) tool", pruned.has("dead_tool"));
  ok("prune: removes the NET-NEGATIVE tool", pruned.has("harmful_tool"));
  ok("prune: keeps the tool that earns its place", !pruned.has("good_tool"));
  ok("prune: never removes a retired tool", !pruned.has("retired_tool"));
  ok("prune: never removes a protected role (gate)", !pruned.has("acceptance-gate"));
  // REPAIR
  const rep = Object.fromEntries(plan.repair.map((r) => [r.component, r]));
  ok("repair: genesis-only → safe reseed-lineage", rep["lineage-ledger"] && rep["lineage-ledger"].action === "reseed-lineage" && rep["lineage-ledger"].safe === true);
  ok("repair: stuck counter → flag (NOT a safe auto-fix)", rep["forge-counter"] && rep["forge-counter"].action === "flag-stuck" && rep["forge-counter"].safe === false);
  ok("repair: unknown flag → no-safe-fix (never invents a patch)", rep["mystery"] && rep["mystery"].action === "no-safe-fix");
  ok("repair: does NOT touch a healthy component", !rep["verified-tree"]);
  // SYNTHESIZE
  const forged = plan.forge.map((f) => f.gap);
  ok("synthesize: forges the NOVEL gap", forged.some((g) => /audio-spectrogram/.test(g)));
  ok("synthesize: does NOT forge a duplicate of an existing organ", !forged.some((g) => /verifiable nodes/.test(g)));
  // watcher summary
  ok("watcher: counts flagged components (3 of 4)", plan.watcher.flagged === 3 && plan.watcher.components === 4);
  ok("compat: witness aliases watcher summary", plan.witness === plan.watcher && plan.witness.flagged === 3);

  console.log("[self-heal-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelfHealSelftest() ? 0 : 1;
}
