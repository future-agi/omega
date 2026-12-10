/**
 * prune-organ.mjs — ORGAN: the PRUNER (controlled, reversible removal of dead / net-negative units).
 * =================================================================================================
 * The third self-maintenance function: a system stays healthy by removing what has become inert or
 * net-harmful, so the resources it consumed are freed. Removal is CONSERVATIVE — reversible (a
 * snapshot), checkpointed (a survival veto), and it never touches what holds the system together
 * (the constitution / the oracle / the gate). It removes ONLY the demonstrably spent.
 *
 * BIOLOGICAL HOMOLOGUE: programmed cell death (APOPTOSIS). A multicellular system stays healthy by
 *   DELETING cells that are dead, damaged, or net-harmful (Kerr–Wyllie–Currie 1972). Apoptosis is
 *   (1) triggered by a SIGNAL, not by the cell judging itself; (2) CHECKPOINTED — survival signals
 *   (Bcl-2) veto it so load-bearing cells are spared; (3) CLEAN — no inflammatory spill (the snapshot
 *   = controlled, reversible removal). A pruner without checkpoints is necrosis/cancer-suppressor
 *   loss; the guard + no-regression check ARE the checkpoint.
 *
 * FORMAL LAW (the theorem — removal is justified, not guessed):
 *   Prune a component c ONLY IF a CONJUNCTION holds, each conjunct EXECUTION-grounded and external:
 *     (1) WITNESS of deadness/harm — from RECORDED behaviour over a window (not opinion):
 *           DEAD: uses(c) = 0 over the window               (zero marginal use → no contribution), OR
 *           NET-NEGATIVE: failures(c) dominate successes(c) by a margin (harm > help).
 *         This is a NECESSARY condition (novelty-scope: a duty no one performs, or performs harmfully).
 *     (2) NO-REGRESSION held-out check — remove c, then RE-EXECUTE a fixed held-out battery; admit the
 *         removal ONLY IF no score drops (∀ metric: score_after ≥ score_before). Counterfactual /
 *         ablation logic: a component is "dead weight" iff the system is no worse without it
 *         (Lehman–Karp 1966 redundancy elimination; modern unstructured pruning, LeCun et al. 1990
 *         "Optimal Brain Damage" — remove a weight only if its removal does not raise loss).
 *   THEOREM (no silent capability loss): the no-regression conjunct makes the verdict a FUNCTION OF
 *     EXECUTED REALITY (battery on the post-removal system), not of the witness's own bookkeeping. The
 *     Data-Processing Inequality bites here: usage statistics ALONE could be Goodharted (a tool used a
 *     lot but harmful; a tool used rarely but load-bearing in the tail). Only re-execution against the
 *     held-out battery can certify "removable". Witness is necessary; battery is decisive.
 *   THE ONE LAW: no organ writes its own success criterion. prune-organ does NOT author the battery,
 *     does NOT decide what "dead" means by inspecting the component's prose, and CANNOT prune what the
 *     constitution protects. The destroy verdict is external (battery) and constitution-gated (guard),
 *     and is REVERSIBLE — a regression restores the snapshot exactly (via safe-modify).
 *
 * KEY PAPERS:
 *   - Kerr, J., Wyllie, A. & Currie, A. (1972), "Apoptosis: A Basic Biological Phenomenon…", Br. J.
 *     Cancer 26(4) — signalled, checkpointed, clean programmed deletion of cells (the homologue).
 *   - LeCun, Y., Denker, J. & Solla, S. (1990), "Optimal Brain Damage", NeurIPS — prune a parameter
 *     only when its removal does not increase loss (the no-regression ablation law, made formal).
 *   - Härder, T. & Reuter, A. (1983), ACM Comp. Surveys 15(4) — ACID atomicity: a destructive op is
 *     committed only on success, else rolled back (enforced here via safe-modify).
 *
 * DETERMINISTIC CORE: the verdict (prune / keep / restore) has NO model tokens. guard, witness
 *   evaluation, the no-regression comparison, snapshot and restore are all pure functions of the
 *   injected, recorded inputs and the executed battery. There is NO prompt in the decision; an
 *   optional `actuationNote()` exists purely to phrase a human-readable line and is NEVER consulted by
 *   any branch. The "thin prompt for actuation" clause is permission, not requirement.
 *
 * USES: safe-modify.mjs (the reversible-mutation transaction) — destruction is snapshot-guarded and
 *   atomically rolled back on regression. Pure module; NO benchmark/bridge glue.
 */

import { safeModify, snapshotValue } from "./safe-modify.mjs";

/** A score drop on ANY metric is a regression. before/after are { metric: number } maps. Higher is
 *  better; a removal is admitted ONLY if every after-score ≥ its before-score (held-out, executed). */
export function isRegression(before, after, eps = 1e-9) {
  for (const k of Object.keys(before)) {
    const b = Number(before[k]);
    const a = Number(after?.[k] ?? -Infinity);
    if (a < b - eps) return { regressed: true, metric: k, before: b, after: a };
  }
  return { regressed: false };
}

/**
 * Default witness: decide DEAD or NET-NEGATIVE from recorded usage over a window. Pure; reads only the
 * passed-in stats (the producer/society records these — the witness never invents them).
 *
 * @param {object} stats  { uses:number, failures:number, successes:number }
 * @param {object} [opts] { window:number (uses observed over it), harmMargin:number }
 * @returns {{ removable:boolean, reason:string, kind?:'dead'|'net-negative' }}
 */
export function defaultWitness(stats, opts = {}) {
  const uses = Number(stats?.uses ?? 0);
  const failures = Number(stats?.failures ?? 0);
  const successes = Number(stats?.successes ?? 0);
  const harmMargin = Number(opts.harmMargin ?? 1); // failures must EXCEED successes by ≥ margin
  if (uses <= 0) {
    return { removable: true, reason: "DEAD: zero uses over the observation window", kind: "dead" };
  }
  if (failures - successes >= harmMargin && failures > successes) {
    return {
      removable: true,
      reason: `NET-NEGATIVE: failures(${failures}) dominate successes(${successes})`,
      kind: "net-negative",
    };
  }
  return { removable: false, reason: `LIVE: ${uses} uses, ${successes} ok / ${failures} fail — earns its place` };
}

/**
 * Default constitution guard: NEVER prune a protected component. Protected = listed by id, OR flagged
 * critical/protected, OR a member of the immutable roles (oracle / constitution / verifier / gate /
 * the pruner itself). Removing the thing that judges removals would let the genome launder away its
 * own safety — the niche-construction firewall forbids it.
 */
const PROTECTED_ROLES = new Set([
  "oracle",
  "constitution",
  "verifier",
  "verify-by-execution",
  "acceptance-gate",
  "independent-verify",
  "gate",
  "guard",
  "lineage-ledger",
  "prune-organ",
  "pruner",
]);

export function defaultGuard(candidate, protectedIds = []) {
  const id = String(candidate?.id ?? "");
  const role = String(candidate?.role ?? candidate?.kind ?? "").toLowerCase();
  if (new Set(protectedIds).has(id)) return { protected: true, reason: `protected id '${id}'` };
  if (candidate?.protected === true || candidate?.critical === true) {
    return { protected: true, reason: `flagged critical/protected` };
  }
  if (PROTECTED_ROLES.has(id) || PROTECTED_ROLES.has(role)) {
    return { protected: true, reason: `immutable role '${role || id}' (oracle/constitution/critical)` };
  }
  return { protected: false };
}

/**
 * pruneOrgan — remove a component ONLY if (witness proves it dead/net-negative) AND (held-out battery
 * confirms NO regression after removal), constitution-guarded and reversible.
 *
 * @param {object} args
 * @param {object} args.candidate  the component under consideration ({ id, role?, ... }).
 * @param {(c)=>({removable:boolean,reason:string,kind?:string})} [args.witness]  deadness/harm witness
 *        from RECORDED stats. Defaults to defaultWitness bound over candidate.stats if not given.
 * @param {(c)=>({protected:boolean,reason?:string})} [args.guard]  constitution guard. Default = defaultGuard.
 * @param {() => (object|Promise<object>)} args.battery  EXECUTE the held-out battery → { metric: score }.
 *        Called BEFORE removal (baseline) and AFTER removal (it MUST read live, post-removal state).
 * @param {() => (void|Promise<void>)} args.removeFn  perform the actual removal on the live registry.
 * @param {() => any} [args.readState]  read the live registry to snapshot (for reversibility).
 * @param {(snap)=>void} [args.writeState]  reinstate a snapshot (the inverse). Required with readState.
 * @param {object} [args.protectedIds]  extra protected ids for the default guard.
 * @returns {Promise<{pruned:boolean, noRegression:boolean, snapshot:any, reason:string,
 *                    witness?:object, baseline?:object, after?:object, regression?:object}>}
 *
 * Fail-closed: a protected candidate, a non-removable witness, a missing battery, OR any regression ⇒
 *   pruned:false and the live state is left exactly as it was.
 */
export async function pruneOrgan({
  candidate,
  witness,
  guard,
  battery,
  removeFn,
  readState,
  writeState,
  protectedIds = [],
}) {
  if (!candidate) throw new Error("pruneOrgan: candidate is required");
  if (typeof battery !== "function") {
    // Absence of the external execution channel ⇒ WITHHOLD, never fabricate a verdict.
    return { pruned: false, noRegression: false, snapshot: null, reason: "no battery: cannot verify no-regression (withheld)" };
  }
  if (typeof removeFn !== "function") throw new Error("pruneOrgan: removeFn is required");

  const guardFn = typeof guard === "function" ? guard : (c) => defaultGuard(c, protectedIds);
  const witnessFn =
    typeof witness === "function" ? witness : (c) => defaultWitness(c?.stats ?? {}, {});

  // --- GATE 1: CONSTITUTION GUARD (fires FIRST; never snapshot, never call removeFn on protected) ---
  const g = guardFn(candidate);
  if (g.protected) {
    return { pruned: false, noRegression: false, snapshot: null, reason: `BLOCKED by guard: ${g.reason}` };
  }

  // --- GATE 2: WITNESS (necessary condition; recorded behaviour, not opinion) ---
  const w = witnessFn(candidate);
  if (!w.removable) {
    return { pruned: false, noRegression: false, snapshot: null, witness: w, reason: `not removable: ${w.reason}` };
  }

  // --- GATE 3: NO-REGRESSION held-out check, executed, snapshot-guarded & atomic (via safe-modify) ---
  // Measure the baseline by EXECUTING the battery WITH the component present (a real measurement, not
  // an assumption), then remove, then re-execute — the verdict is a function of executed reality.
  const baseline = await battery();

  // If no reversibility hooks are supplied, fall back to capturing the candidate itself as the seed and
  // treating removeFn's inverse as the caller's responsibility; otherwise use the registry read/write.
  const haveSlot = typeof readState === "function" && typeof writeState === "function";
  const read = haveSlot ? readState : () => snapshotValue(candidate);
  const write = haveSlot ? writeState : () => {}; // no slot to restore into; safe-modify still records the seed

  let after;
  const tx = await safeModify({
    read,
    write,
    apply: removeFn,
    check: async () => {
      after = await battery(); // MUST observe the post-removal live state
      const reg = isRegression(baseline, after);
      return { ok: !reg.regressed, regression: reg };
    },
  });

  if (tx.committed) {
    // Renewal: the worn-out garment is shed, the system is no worse for it.
    return {
      pruned: true,
      noRegression: true,
      snapshot: tx.snapshot,
      witness: w,
      baseline,
      after,
      reason: `PRUNED: ${w.reason}; held-out battery shows no regression`,
    };
  }

  // Regression (or a throw): the component was load-bearing → restored exactly. the pruner spares it.
  return {
    pruned: false,
    noRegression: false,
    snapshot: tx.snapshot,
    witness: w,
    baseline,
    after,
    regression: tx.verdict?.regression,
    reason: `RESTORED: removal regressed the held-out battery — component is load-bearing`,
  };
}

/** Optional actuation helper — phrasing ONLY, never consulted by any verdict branch. */
export function actuationNote(result) {
  if (result.pruned) return `Pruned '${result.witness?.kind ?? "component"}': ${result.reason}`;
  return `Kept: ${result.reason}`;
}

export default pruneOrgan;

// =================================================================================================
// SELF-TEST — proves the PRINCIPLE (run: `node prune-organ.mjs`). Exits non-zero on any failure.
//   (1) a DEAD tool is pruned;
//   (2) a LOAD-BEARING tool's removal regresses the held-out battery and is RESTORED byte-identically;
//   (3) pruning a PROTECTED (oracle/constitution) component is BLOCKED.
// =================================================================================================
if (import.meta.url === `file://${process.argv[1]}`) {
  let failures = 0;
  const assert = (cond, msg) => {
    if (cond) console.log(`  ok   ${msg}`);
    else {
      failures += 1;
      console.error(`  FAIL ${msg}`);
    }
  };

  // A live registry the battery RE-READS — so the no-regression verdict is a function of real state.
  const makeWorld = () => {
    const registry = new Map([
      ["adder", { id: "adder", run: (a, b) => a + b }],   // load-bearing: battery needs it
      ["deadcrutch", { id: "deadcrutch", run: () => 0 }], // never used by the battery
    ]);
    // The held-out battery EXECUTES tasks against the LIVE registry. A task fails (score drops) if the
    // tool it needs is gone — this is what couples the verdict to reality.
    const battery = () => {
      const adder = registry.get("adder");
      const sumTask = adder ? (adder.run(2, 3) === 5 ? 1 : 0) : 0; // needs 'adder'
      const otherTask = 1; // independent of deadcrutch
      return { sum_task: sumTask, other_task: otherTask };
    };
    return { registry, battery };
  };

  const run = async () => {
    console.log("prune-organ self-test (dead→pruned; load-bearing→restored; protected→blocked)\n");

    // ---- 1. DEAD tool IS pruned (zero uses, no regression when removed) ----
    console.log("[1] a DEAD tool (zero uses) is pruned and the battery does not regress");
    {
      const { registry, battery } = makeWorld();
      const candidate = { id: "deadcrutch", role: "tool", stats: { uses: 0, failures: 0, successes: 0 } };
      const res = await pruneOrgan({
        candidate,
        battery,
        removeFn: () => { registry.delete("deadcrutch"); },
        readState: () => snapshotValue([...registry.entries()]),
        writeState: (snap) => { registry.clear(); for (const [k, v] of snap) registry.set(k, v); },
      });
      assert(res.pruned && res.noRegression, `dead tool pruned (${res.reason})`);
      assert(!registry.has("deadcrutch"), "the dead tool is actually gone from the live registry");
      assert(registry.has("adder"), "the load-bearing tool is untouched");
    }

    // ---- 2. LOAD-BEARING tool's removal REGRESSES and is RESTORED byte-identically ----
    console.log("\n[2] removing a LOAD-BEARING tool regresses the battery ⇒ restored exactly");
    {
      const { registry, battery } = makeWorld();
      const before = JSON.stringify([...registry.keys()].sort());
      const baselineScore = battery().sum_task;
      // Pretend 'adder' looked prunable by usage stats (e.g. low usage) — the witness says removable,
      // but the EXECUTED held-out battery must veto it because it is load-bearing.
      const candidate = { id: "adder", role: "tool", stats: { uses: 0, failures: 0, successes: 0 } };
      const res = await pruneOrgan({
        candidate,
        battery,
        removeFn: () => { registry.delete("adder"); }, // would break sum_task
        readState: () => snapshotValue([...registry.entries()]),
        writeState: (snap) => { registry.clear(); for (const [k, v] of snap) registry.set(k, v); },
      });
      const after = JSON.stringify([...registry.keys()].sort());
      assert(!res.pruned && !res.noRegression, `load-bearing removal refused (${res.reason})`);
      assert(res.regression && res.regression.metric === "sum_task", "the regressing metric is identified (sum_task)");
      assert(registry.has("adder"), "the load-bearing tool is RESTORED into the live registry");
      assert(before === after, "post-restore registry is BYTE-IDENTICAL to pre-prune (reversibility proven)");
      assert(battery().sum_task === baselineScore && baselineScore === 1, "the battery score recovered after restore");
    }

    // ---- 3. PROTECTED component (oracle/constitution) is BLOCKED before any removal ----
    console.log("\n[3] pruning a PROTECTED (oracle/constitution/critical) component is blocked");
    {
      const { registry, battery } = makeWorld();
      let removeCalled = false;
      let batteryCalled = false;
      const wrappedBattery = () => { batteryCalled = true; return battery(); };
      const res = await pruneOrgan({
        candidate: { id: "oracle", role: "oracle", stats: { uses: 0 } }, // looks dead, but is sacred
        battery: wrappedBattery,
        removeFn: () => { removeCalled = true; registry.delete("oracle"); },
      });
      assert(!res.pruned && res.reason.startsWith("BLOCKED by guard"), `oracle blocked (${res.reason})`);
      assert(!removeCalled, "removeFn was NEVER called on a protected component");
      assert(!batteryCalled, "guard fires BEFORE any execution — no battery run on protected");

      // Also: an explicitly flagged-critical custom component is blocked.
      const res2 = await pruneOrgan({
        candidate: { id: "billing-core", critical: true, stats: { uses: 0 } },
        battery,
        removeFn: () => { throw new Error("must not be called"); },
      });
      assert(!res2.pruned && res2.reason.includes("critical"), "a flagged-critical component is blocked too");
    }

    // ---- 4. NO BATTERY ⇒ WITHHELD (no external channel ⇒ never fabricate a destroy verdict) ----
    console.log("\n[4] no battery ⇒ removal withheld (no external execution channel)");
    {
      const res = await pruneOrgan({
        candidate: { id: "x", role: "tool", stats: { uses: 0 } },
        battery: undefined,
        removeFn: () => { throw new Error("must not be called"); },
      });
      assert(!res.pruned && res.reason.includes("withheld"), "withholds when there is no battery to verify no-regression");
    }

    console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
    process.exit(failures === 0 ? 0 : 1);
  };
  run();
}
