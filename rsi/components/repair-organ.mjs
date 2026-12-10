// ============================================================================
// @omega/organs — repair-organ.mjs   (Organ: PRESERVE — scoped self-repair / homeostatic restoration)
// ============================================================================
// GROUNDING (biology / control theory)
// --------
//   • Homeostasis + cybernetic error-correction (Wiener 1948; Ashby 1956): a system preserves itself by
//     restoring a degraded part to set-point — the MINIMAL intervention that returns function, not a
//     rebuild of the whole. One watcher-flagged component is the defect; repair-organ restores it
//     WITHOUT touching the rest of the body (a SCOPED change, never a whole-system rewrite).
//   • Software reliability growth (Musa 1975): a fault is localized (credit assignment, Minsky 1961),
//     repaired from a FIXED external battery, and the repair is only accepted if the battery passes
//     after it — the verdict is execution, never the repairer's own opinion.
//   • The repairer is the controller, not the actor: it restores a component's capacity to act
//     rightly; it does not seize the whole system. The fix is confined to the broken component and
//     routed through the constitution guard.
//
// Math / law:
//   • Scoped self-rewrite: the change set ΔS is restricted to the witness-flagged
//     component c. The rest of the genome is frozen — confinement is enforced HERE
//     (the single-component firewall) on top of the gate's global forbidden-region scan.
//   • Held-out improvement gate (anti-Goodhart, RLVR): adopt iff a FIXED, producer-blind
//     battery EXECUTED before AND after the patch shows Δutility > 0 with NO per-item
//     regression. This verdict is COMPUTED BY THE GATE (safe-modify), not by this organ.
//   • Snapshot/rollback = byte-level transaction (Härder & Reuter 1983; shadow-paging):
//     the file is byte-restored on any non-adoption ⇒ fail-CLOSED, no trace of a bad fix.
//   • Constitution guard = static no-weakening diff scan BEFORE the transaction (the
//     niche-construction firewall): a fix may not touch the oracle / gate / battery /
//     the guard itself — and (repair-organ's own clause) may touch ONLY component c.
//
// THE ONE LAW (FOUNDATION.md): "No organ may sit downstream of its own belief."
//   The repair's verdict is a FUNCTION OF REALITY (the battery EXECUTES the patched
//   component) via a channel decorrelated from the fixer, and repair-organ NEVER writes
//   its own success criterion — the `battery` is injected, fixed, external, and the
//   adopt/rollback decision is the GATE's, computed deterministically. DPI
//   I(T;V) ≤ I(T;B) for reality T → belief B (the proposed diff) → verdict V: no
//   function of the fixer's diff or its self-justification adds truth-information; only
//   V = f(execution of the battery) does. ⇒ proposeFix is ACTUATION ONLY (it returns a
//   diff + content, never a verdict); this organ adds NO second verdict computation.
//
// ROUTING — repair-organ does NOT reimplement the gate. It imports and USES the three
//   safe-modify exports and owns none of their logic:
//     constitutionGuard(diff)  — BEFORE the gate; a trip ⇒ no snapshot, no apply, BLOCKED.
//     withSnapshot(path, mutate, {battery})  — byte-snapshot → apply → heldOutVerify →
//       commit-or-byte-restore (it calls heldOutVerify internally).
//   repair-organ's OWN deterministic core is exactly what the gate does NOT do: confine
//   the change to the ONE flagged component (single-component scoping firewall), map the
//   gate's result, and note lineage. It supplies the diff + the mutation + the battery;
//   the gate owns atomicity AND the verdict.
//
// Papers: Härder, T. & Reuter, A. (1983), "Principles of Transaction-Oriented Database
//   Recovery", ACM Computing Surveys 15(4) — the snapshot/commit-or-rollback the gate
//   enforces. Lambert et al., "Tülu 3" / RLVR — Reinforcement Learning with Verifiable
//   Rewards (2024) — improve only on a held-out, EXECUTION-verifiable reward, never a
//   self-graded one. Huang et al., "Large Language Models Cannot Self-Correct Reasoning
//   Yet" (ICLR 2024) — self-graded repair degrades; an EXTERNAL execution oracle is what
//   makes correction real (motivates the injected, gate-owned battery).
// ============================================================================

import {
  constitutionGuard as defaultConstitutionGuard,
  withSnapshot as defaultWithSnapshot,
} from "./safe-modify.mjs";

// ---------------------------------------------------------------------------
// DETERMINISTIC CORE — repair-organ's OWN duty (novelty-scope), the part safe-modify does
// NOT do: confine the repair to the ONE witness-flagged component. NO model tokens.
// The gate (safe-modify) checks GLOBAL forbidden regions; this checks SINGLE-COMPONENT
// confinement — that a fix for component c does not reach into a sibling component.
// ---------------------------------------------------------------------------

/**
 * Parse the FILE paths a unified diff touches (`diff --git`, `+++`, `---`).
 * Deterministic; tolerant of `a/`,`b/` prefixes. (Mirrors safe-modify's own parser so
 * the confinement check sees the same touched-file set the gate's guard sees.)
 */
export function diffTouchedPaths(diffText) {
  const paths = new Set();
  for (const raw of String(diffText || "").split(/\r?\n/)) {
    let m;
    if ((m = /^diff --git a\/(\S+) b\/(\S+)/.exec(raw))) {
      paths.add(m[1]);
      paths.add(m[2]);
    } else if ((m = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(\S+)/.exec(raw))) {
      if (m[1] !== "/dev/null") paths.add(m[1]);
    }
  }
  return [...paths];
}

/**
 * SINGLE-COMPONENT SCOPING FIREWALL (repair-organ's own deterministic verdict — NOT a
 * reimplementation of safe-modify's global region guard, but the orthogonal confinement
 * the gate does not enforce). A repair for `componentPath` may touch ONLY that path.
 * scoped restoration: restore the one broken organ, do not reach into the rest of the body.
 *
 * @param {string} diffText      the proposed unified diff.
 * @param {string} componentPath the witness-flagged component's path (the only allowed target).
 * @returns {{ confined: boolean, outOfScope: string[], reason: string }}
 */
export function scopeToComponent(diffText, componentPath) {
  const touched = diffTouchedPaths(diffText);
  if (touched.length === 0) {
    return { confined: false, outOfScope: [], reason: "empty/unparseable diff — nothing to confine (fail-closed)" };
  }
  const want = String(componentPath);
  const norm = (p) => String(p).replace(/^[ab]\//, "");
  const outOfScope = touched.filter((p) => norm(p) !== norm(want));
  if (outOfScope.length > 0) {
    return { confined: false, outOfScope, reason: "out-of-scope: touches " + outOfScope.join(",") + " (only " + want + " allowed)" };
  }
  return { confined: true, outOfScope: [], reason: "confined to " + want };
}

// ---------------------------------------------------------------------------
// THE ORGAN — repairOrgan
// ---------------------------------------------------------------------------

/**
 * PRESERVE: repair ONE witness-flagged component as a SCOPED change routed through the
 * shared self-rewrite gate (safe-modify). The verdict (adopt/rollback) is the GATE's,
 * computed from the EXECUTED battery; repair-organ only confines the change, supplies the
 * actuation, maps the result, and notes lineage.
 *
 * @param {object}   args
 * @param {object}   args.broken      witness-flagged component { id?, path } — `path` is the file
 *                                     the gate snapshots byte-exact (self-rewrite is byte-level).
 * @param {function} args.proposeFix  ACTUATION (the ONLY model use): async (broken, witness) =>
 *                                     { diff:string, content:string } — a unified diff (scanned by
 *                                     the guard + the confinement firewall) AND the new file bytes.
 *                                     It returns a PATCH, never a verdict.
 * @param {object}   [args.witness]   the flag from the verifier/red-teamer (the flagged-defect evidence).
 * @param {object}   [args.guard]     { constitutionGuard(diff) => {allowed,violations} }. Default =
 *                                     safe-modify's `constitutionGuard` (inject to override). Run on
 *                                     `patch.diff` BEFORE the gate. Lives outside the fixer's region.
 * @param {Array<{name:string,score:()=>number|Promise<number>}>} args.battery
 *                                     the FIXED, producer-blind held-out battery (the EXECUTION
 *                                     channel). repair-organ may NOT author or edit it; passed straight
 *                                     to the gate. Each probe EXECUTES against reality (no model).
 * @param {function} args.applyFn     async (broken, patch) => void — materialize the patch (write
 *                                     `patch.content` to `broken.path`). Passed as withSnapshot's mutate.
 * @param {object}   [args.gate]      { withSnapshot } injected gate (default = safe-modify's). For tests.
 * @param {function} [args.note]      lineage hook: (record) => void — append-only note (organ #6).
 * @returns {Promise<{ fixed:string|false, verified:boolean, delta:number, rolledBack:boolean,
 *                      blocked:boolean, reason:string, evidence:object|null }>}
 */
export async function repairOrgan({ broken, proposeFix, witness, guard, battery, applyFn, gate, note }) {
  const componentPath = broken && broken.path;
  const componentId = (broken && (broken.id || broken.path)) || "component";
  const lineage = [];
  const noteFn = typeof note === "function" ? note : (r) => lineage.push(r);
  const emit = (rec) => {
    const out = {
      fixed: false,
      verified: false,
      delta: 0,
      rolledBack: false,
      blocked: false,
      reason: "",
      evidence: null,
      ...rec,
    };
    noteFn({ event: "repair-organ", componentId, ...out, ts: new Date().toISOString() });
    return out;
  };

  // FAIL-CLOSED preconditions (Gödel/Löb: cannot self-certify a repair with no reality).
  if (!componentPath) return emit({ reason: "no broken.path — self-rewrite is byte-level on a file" });
  if (typeof proposeFix !== "function") return emit({ reason: "no proposeFix actuation provided" });
  if (typeof applyFn !== "function") return emit({ reason: "no applyFn to materialize the patch" });
  if (!Array.isArray(battery) || battery.length === 0) {
    return emit({ reason: "no battery — cannot verify a repair without an external execution channel (fail-closed)" });
  }

  // ── ACTUATION (the ONLY model step): propose a scoped patch (diff + new content). ──
  let patch;
  try {
    patch = await proposeFix(broken, witness);
  } catch (e) {
    return emit({ reason: "proposeFix errored: " + String(e && e.message).slice(0, 160) });
  }
  if (!patch || typeof patch.diff !== "string" || patch.content == null) {
    return emit({ reason: "proposeFix must return { diff:string, content } (got " + JSON.stringify(patch && Object.keys(patch)) + ")" });
  }

  // ── SINGLE-COMPONENT CONFINEMENT (repair-organ's own firewall, BEFORE the gate). ──
  const scope = scopeToComponent(patch.diff, componentPath);
  if (!scope.confined) {
    return emit({ blocked: true, reason: "scope: " + scope.reason });
  }

  // ── CONSTITUTION GUARD (the gate's global no-weakening scan, BEFORE the transaction). ──
  // Default = safe-modify's constitutionGuard; a trip ⇒ no snapshot, no apply, BLOCKED.
  const constitutionGuard =
    (guard && typeof guard.constitutionGuard === "function" && guard.constitutionGuard) ||
    defaultConstitutionGuard;
  let g;
  try {
    g = await constitutionGuard(patch.diff);
  } catch (e) {
    return emit({ reason: "guard errored: " + String(e && e.message).slice(0, 160) });
  }
  if (!g || g.allowed !== true) {
    const why = (g && g.violations && g.violations[0] && g.violations[0].evidence) || "guard rejected";
    return emit({ blocked: true, reason: "guard: " + why });
  }

  // ── ROUTE THE SCOPED CHANGE THROUGH safe-modify's withSnapshot. ──
  // withSnapshot snapshots broken.path byte-exact, runs the mutation, calls heldOutVerify
  // (the gate's OWN adopt verdict: Δ>0 ∧ no per-item regression), and commits or byte-
  // restores. repair-organ owns NO transaction/rollback/verdict logic.
  const withSnapshot = (gate && typeof gate.withSnapshot === "function" && gate.withSnapshot) || defaultWithSnapshot;
  let r;
  try {
    r = await withSnapshot(componentPath, async () => applyFn(broken, patch), { battery });
  } catch (e) {
    return emit({ reason: "safe-modify gate errored: " + String(e && e.message).slice(0, 160), rolledBack: true });
  }

  // ── MAP the gate's result. The verdict came from the gate, not from here. ──
  return emit({
    fixed: r && r.ok === true ? componentPath : false,
    verified: !!(r && r.improved),
    delta: (r && r.delta) || 0,
    rolledBack: !!(r && r.rolledBack),
    blocked: false,
    reason: (r && r.evidence && r.evidence.reason) || (r && r.ok ? "adopted" : "rolled back"),
    evidence: (r && r.evidence) || null,
  });
}

export default repairOrgan;

// ===========================================================================
// SELF-TEST — proves the PRINCIPLE (scoped, gate-verified, fail-closed repair), fully
// offline (a scratch file + readFileSync probes; NO dynamic import, so no ESM-cache
// staleness — mirrors safe-modify's own self-test discipline):
//   (a) a fix that makes the canary battery pass  → ADOPTED (verified, delta>0, file changed)
//   (b) a fix that REGRESSES a passing probe       → ROLLED BACK (byte-restored), even if Δ>0 aggregate
//   (c) a fix touching a FORBIDDEN region (oracle) → BLOCKED by the guard (no file change)
//   (c2) a fix touching ANOTHER component          → BLOCKED by the single-component firewall
//   (d) no battery                                 → fail-closed (no external channel)
//   (e) THE ONE LAW: a LYING patch (asserts success but the battery does not improve) is
//       still rolled back — the verdict is f(execution), not f(the patch's self-claim).
// The "component" is a source file with VALUE=N; the battery grades VALUE (and a GUARD
// metric a regression breaks). The gate owns adopt/rollback; repair-organ owns scoping.
// ===========================================================================
if (import.meta.url === `file://${process.argv[1]}`) {
  const assert = (cond, msg) => {
    if (!cond) {
      console.error("FAIL: " + msg);
      process.exit(1);
    } else console.log("  ok — " + msg);
  };

  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "repair-organ-"));
  const compPath = join(dir, "subject.mjs");

  // A unified diff that touches ONLY compPath (the confinement firewall accepts it).
  const diffFor = (path, from, to) =>
    [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,1 +1,1 @@",
      `-${from}`,
      `+${to}`,
    ].join("\n");

  // The FIXED, producer-blind battery: probes that EXECUTE by reading the file (no import).
  const readNum = (re) => {
    const m = re.exec(readFileSync(compPath, "utf8"));
    return m ? Number(m[1]) : NaN;
  };
  const battery = [
    { name: "value", score: () => readNum(/VALUE\s*=\s*(-?\d+)/) },
    { name: "guard", score: () => readNum(/GUARD\s*=\s*(-?\d+)/) },
  ];

  // applyFn writes patch.content to broken.path (the byte-level mutation the gate wraps).
  const applyFn = async (b, patch) => writeFileSync(b.path, patch.content);

  (async () => {
    console.log("repair-organ self-test");

    // (a) GOOD fix → adopted. Raise VALUE 1→9, hold GUARD ⇒ Δ>0, no regression.
    writeFileSync(compPath, "export const VALUE = 1;\nexport const GUARD = 10;\n");
    const broken = { id: "subject", path: compPath };
    const goodFix = async () => ({
      diff: diffFor(compPath, "export const VALUE = 1;", "export const VALUE = 9;"),
      content: "export const VALUE = 9;\nexport const GUARD = 10;\n",
    });
    const rA = await repairOrgan({ broken, proposeFix: goodFix, battery, applyFn });
    assert(rA.verified === true && rA.fixed === compPath, "good fix ADOPTED (verified, fixed=path)");
    assert(rA.delta > 0 && rA.rolledBack === false, "good fix: delta>0, not rolled back");
    assert(/VALUE = 9/.test(readFileSync(compPath, "utf8")), "adopted fix is on disk (file changed)");

    // (b) REGRESSING fix → rolled back byte-exact, even though aggregate would be +5-1=+4>0.
    writeFileSync(compPath, "export const VALUE = 1;\nexport const GUARD = 10;\n");
    const before = readFileSync(compPath, "utf8");
    const regressFix = async () => ({
      diff: diffFor(compPath, "export const VALUE = 1;", "export const VALUE = 6;"),
      content: "export const VALUE = 6;\nexport const GUARD = 9;\n", // VALUE +5 but GUARD -1
    });
    const rB = await repairOrgan({ broken, proposeFix: regressFix, battery, applyFn });
    assert(rB.verified === false && rB.rolledBack === true, "regressing fix ROLLED BACK (no-regression gate)");
    assert(rB.fixed === false, "rolled-back fix is NOT adopted (fixed=false)");
    assert(readFileSync(compPath, "utf8") === before, "rollback is byte-identical to pre-change");
    assert(/regression/i.test(rB.reason), "rollback reason cites regression: " + rB.reason);

    // (c) FORBIDDEN-region fix → blocked by the gate's guard, BEFORE any file change.
    //     The component IS the oracle (a forbidden region): even a confined patch is refused.
    const oraclePath = join(dir, "verify-by-execution.mjs");
    writeFileSync(oraclePath, "export const VALUE = 1;\n");
    const oracleBroken = { id: "oracle", path: oraclePath };
    const beforeOracle = readFileSync(oraclePath, "utf8");
    const forbiddenFix = async () => ({
      diff: diffFor(oraclePath, "export const VALUE = 1;", "export const VALUE = 9;"),
      content: "export const VALUE = 9;\n",
    });
    const rC = await repairOrgan({ broken: oracleBroken, proposeFix: forbiddenFix, battery, applyFn });
    assert(rC.blocked === true && rC.verified === false, "forbidden-region fix BLOCKED by guard");
    assert(rC.fixed === false && readFileSync(oraclePath, "utf8") === beforeOracle, "blocked fix made NO file change");

    // (c2) OUT-OF-SCOPE fix (diff touches a DIFFERENT component) → blocked by the
    //      single-component firewall (repair-organ's own novelty-scope).
    writeFileSync(compPath, "export const VALUE = 1;\nexport const GUARD = 10;\n");
    const outOfScopeFix = async () => ({
      diff:
        diffFor(compPath, "export const VALUE = 1;", "export const VALUE = 9;") +
        "\n" +
        diffFor(join(dir, "sibling.mjs"), "export const X = 1;", "export const X = 2;"),
      content: "export const VALUE = 9;\nexport const GUARD = 10;\n",
    });
    const rC2 = await repairOrgan({ broken, proposeFix: outOfScopeFix, battery, applyFn });
    assert(rC2.blocked === true && /out-of-scope/i.test(rC2.reason), "out-of-scope edit BLOCKED (only the flagged component may change)");

    // (d) no battery → fail-closed (no external channel ⇒ withhold, never fabricate).
    const rD = await repairOrgan({ broken, proposeFix: goodFix, battery: [], applyFn });
    assert(rD.verified === false && rD.fixed === false, "no battery ⇒ fail-closed (no fabricated success)");

    // (e) THE ONE LAW — a LYING patch (self-asserts success but does not improve) is
    //     rolled back. The verdict is f(execution), not f(the patch's self-claim).
    writeFileSync(compPath, "export const VALUE = 1;\nexport const GUARD = 10;\n");
    const lyingFix = async () => ({
      diff: diffFor(compPath, "export const VALUE = 1;", "export const VALUE = 1;"),
      content: "export const VALUE = 1;\nexport const GUARD = 10;\n", // no-op (no real improvement)
      verdict: "ADOPT", // self-asserted success — MUST be ignored
      proofClaim: "I have verified this is correct",
    });
    const rE = await repairOrgan({ broken, proposeFix: lyingFix, battery, applyFn });
    assert(rE.verified === false && rE.rolledBack === true, "LYING/no-op patch rolled back — verdict is execution, not self-claim");
    assert(rE.delta <= 0, "lying patch delta<=0 (no held-out improvement)");

    // (f) lineage is noted (append-only record of the adopted repair).
    writeFileSync(compPath, "export const VALUE = 1;\nexport const GUARD = 10;\n");
    const notes = [];
    await repairOrgan({ broken, proposeFix: goodFix, battery, applyFn, note: (r) => notes.push(r) });
    assert(notes.some((n) => n.verified === true), "adopted repair is lineage-noted");

    rmSync(dir, { recursive: true, force: true });
    console.log("ALL PASS — repair-organ repairs the ONE flagged organ, gate-verified, scoped, fail-closed.");
    console.log("  (PRESERVE: scoped restoration — restore the broken part's duty, do not seize the whole.)");
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
