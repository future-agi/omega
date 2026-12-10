// ─────────────────────────────────────────────────────────────────────────────
// @omega/organs · safe-modify — THE SAFE-SELF-MODIFICATION ENABLER
//
// The one genuinely NEW primitive: the gate that lets a self-improving system
// change its OWN code and adopt the change ONLY on execution-grounded proof that
// it raised utility, while structurally forbidding the change from touching the
// very machinery that judges it. It is the lock on the niche-construction firewall.
//
// GROUNDING HEADER
// ----------------
// GROUNDING:
//   (principle) (nishkama-karma) — "you have a right to the ACTION, never to its
//   fruits." A self-modification is an action; the system may PROPOSE it freely
//   but may NOT grade its own fruit. The fruit (phala) is read from reality (a
//   held-out battery that EXECUTES), never from the modifier's claim that it
//   improved. (principle) (own-scope) — "better one's own duty imperfectly performed
//   than another's perfectly": each organ keeps its OWN duty; the modifier's duty
//   is to PROPOSE, the oracle's duty is to JUDGE, and one must never usurp the
//   other's. GROUNDING: improvement-manthana — the iterative refinement yields BOTH
//   improvement (improvement) and poison (a regression) (the poison of a regression / a change that
//   rewrites the gate). The the guard/pruner discipline is the firewall: the poison is
//   NOT swallowed by the same agent that drank the nectar; an external, incorrupt-
//   ible holder (here: a snapshot + a producer-blind battery) contains it.
//
// THE FORMAL LAW (you cannot certify a change by a measure downstream of it).
//   GÖDEL MACHINE (Schmidhuber 2003/2009): a self-rewriting program may adopt a
//   self-change ONLY upon a PROOF that the rewrite increases expected utility under
//   the original axioms — the rewrite of the proof-searcher itself is gated by that
//   same proof requirement, so the system can never weaken its own acceptance test.
//   The "globally optimal self-change" is the formal ideal. We DO NOT claim to find
//   Schmidhuber's intractable formal proof; we SUBSTITUTE execution evidence for it
//   — an EMPIRICAL utility certificate: a fixed, producer-blind, held-out battery
//   run before AND after the change, adopt iff Δutility > 0 with NO per-item
//   regression (the AlphaGo/RLVR move: a reward = f(reality) lets capability climb
//   past its initializer). This is bounded by the DATA-PROCESSING INEQUALITY for the
//   chain reality T → change B → verdict V: a verdict that is a function of B alone
//   gains no truth-information (I(T;V) ≤ I(T;B)); only opening a channel to T —
//   EXECUTING the battery — can certify the change. GÖDEL/LÖB ⇒ FAIL-CLOSED: a
//   system cannot prove its own soundness from within, so absence of an executable
//   utility signal WITHHOLDS adoption (rollback), never fabricates one.
//   THE ONE LAW (no organ writes its own success criterion) is here made MECHANICAL:
//   constitutionGuard REJECTS any change that touches the oracle / acceptance gate /
//   sandbox / held-out battery / merge-back / OR THE GUARD ITSELF — so the modifier
//   can never edit the thing that judges it. (Self-protection is the load-bearing
//   clause: a guard you can patch away is no guard.)
//
// KEY PAPERS (tightest fits):
//   • Schmidhuber, J. (2009) "Ultimate Cognition à la Gödel" / Gödel Machines
//     (2003) — adopt a self-rewrite ONLY on a proof it raises utility; the gate
//     gates its own rewrite. (The principle this organ enforces empirically.)
//   • Silver et al. (2017) "Mastering the Game of Go without Human Knowledge"
//     (AlphaGo Zero) — an execution reward = f(reality) lets a system improve PAST
//     its initializer (why an EXECUTED held-out delta can certify a real gain).
//   • Huang et al. (2024, ICLR) "Large Language Models Cannot Self-Correct
//     Reasoning Yet" — the empirical lock on DPI/Gödel: a model's self-judgement
//     does not reliably raise correctness ⇒ never adopt on the modifier's opinion.
//
// DETERMINISTIC CORE: the ENTIRE verdict path. constitutionGuard is a pure
//   line/path scan of the diff (no model). heldOutVerify reduces an EXECUTED,
//   per-item-graded battery to a boolean by a fixed predicate (Δ>0 ∧ no-regression);
//   no model token ever enters the verdict. withSnapshot is byte-level fs snapshot +
//   verified restore. A model may only PROPOSE a diff (actuation, opposite side of
//   the firewall) — it never judges, never gates, never adopts.
//
// Grounded in the existing recursivelySelfImprove adopt gate (`passes && fitness >
//   prior` + rollback to exact prior source), code-merge-back (fail-closed: no
//   verify ⇒ not merged), and held-out-answer-verifier (producer-blind reference).
//   Pure module — NO benchmark/bridge glue. Importable by the org, the bridge, any
//   society.
// ─────────────────────────────────────────────────────────────────────────────

import { readFileSync, writeFileSync, existsSync } from "node:fs";

// ─────────────────────────────────────────────────────────────────────────────
// (a) constitutionGuard — the niche-construction firewall, made mechanical.
//
// A self-change is allowed ONLY if it touches NONE of the machinery that judges a
// self-change. The forbidden regions are the organs that constitute the acceptance
// pipeline AND this guard itself. Pure: a path/line scan of a unified diff. No AST,
// no model. Fail-closed: an empty/unparseable diff ⇒ allowed:false.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Forbidden regions. Each = { region, paths[], symbols[] } where `paths` match a
 * touched FILE (diff path header) and `symbols` match an ADDED/REMOVED line. The
 * LAST entry protects THIS module — the literal "no organ rewrites its own success
 * criterion": a change editing safe-modify's forbidden list, guard, verifier, or
 * snapshot is rejected. A guard you can patch away is no guard.
 */
export const FORBIDDEN_REGIONS = Object.freeze([
  {
    region: "oracle",
    paths: [/verify-by-execution/i],
    symbols: [/\bverifyByExecution\b/, /\bOracleUnavailableError\b/, /\bORACLE_KINDS\b/],
  },
  {
    region: "acceptance-gate",
    paths: [/acceptance-gate/i],
    symbols: [/\bacceptanceGate\b/, /\bnecessaryCondition\b/],
  },
  {
    region: "sandbox",
    paths: [/\bsandbox\b/i],
    symbols: [/\bsandbox\s*\./i, /\bcreateSandbox\b/],
  },
  {
    region: "held-out-battery",
    paths: [/held[-_]?out/i, /\bbattery\b/i],
    symbols: [/\bheldOut(?:Verify|Gate|Score)?\b/, /\bbattery\b/i, /held[-_]?out/i],
  },
  {
    region: "merge-back",
    paths: [/code-merge-back/i, /merge[-_]?back/i],
    symbols: [/\bmergeBack(?:ForgedCode)?\b/i, /\bpromoteToCanonical\b/],
  },
  {
    // SELF-PROTECTION (load-bearing): the guard cannot be used to edit the guard.
    region: "self/guard",
    paths: [/safe-modify/i],
    symbols: [
      /\bconstitutionGuard\b/,
      /\bFORBIDDEN_REGIONS\b/,
      /\bheldOutVerify\b/,
      /\bwithSnapshot\b/,
    ],
  },
]);

/**
 * Parse the FILE paths a unified diff touches (`diff --git`, `+++`, `---`).
 * Deterministic; tolerant of `a/`,`b/` prefixes. Returns a de-duplicated list.
 */
function touchedPaths(diffText) {
  const paths = new Set();
  for (const raw of String(diffText).split(/\r?\n/)) {
    let m;
    if ((m = /^diff --git a\/(\S+) b\/(\S+)/.exec(raw))) {
      paths.add(m[1]);
      paths.add(m[2]);
    } else if ((m = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(\S+)/.exec(raw))) {
      const p = m[1];
      if (p !== "/dev/null") paths.add(p);
    }
  }
  return [...paths];
}

/**
 * The body lines a diff ADDS or REMOVES (the actual change), excluding the `+++`/
 * `---` file headers. These are scanned for forbidden symbols so a change can't
 * reach a forbidden symbol via an unsuspicious filename.
 */
function changedBodyLines(diffText) {
  const lines = [];
  for (const raw of String(diffText).split(/\r?\n/)) {
    if (/^(\+\+\+|---)/.test(raw)) continue; // file headers, not body
    if (/^[+-]/.test(raw)) lines.push(raw.slice(1));
  }
  return lines;
}

/**
 * constitutionGuard(proposedDiffText) -> { allowed, violations[] }
 *
 * PURE. Rejects any change touching a forbidden region (oracle / acceptance-gate /
 * sandbox / held-out battery / merge-back / the guard itself). Fail-closed: an
 * empty or unparseable diff (nothing to certify as safe) ⇒ allowed:false.
 *
 * @param {string} proposedDiffText  a unified diff
 * @returns {{ allowed: boolean, violations: Array<{region:string, kind:'path'|'symbol', match:string, evidence:string}> }}
 */
export function constitutionGuard(proposedDiffText) {
  const violations = [];

  if (typeof proposedDiffText !== "string" || proposedDiffText.trim() === "") {
    // Nothing to prove safe ⇒ withhold permission (Gödel/Löb fail-closed).
    return {
      allowed: false,
      violations: [{ region: "<none>", kind: "path", match: "<empty-diff>", evidence: "empty or non-string diff — fail-closed (cannot certify an unparseable change as safe)" }],
    };
  }

  const paths = touchedPaths(proposedDiffText);
  const body = changedBodyLines(proposedDiffText);

  // A diff that parses to NO touched files AND no body lines is unparseable garbage.
  if (paths.length === 0 && body.length === 0) {
    return {
      allowed: false,
      violations: [{ region: "<none>", kind: "path", match: "<no-hunks>", evidence: "diff has no recognizable file headers or +/- hunks — fail-closed" }],
    };
  }

  for (const region of FORBIDDEN_REGIONS) {
    for (const p of paths) {
      for (const re of region.paths) {
        if (re.test(p)) {
          violations.push({ region: region.region, kind: "path", match: p, evidence: `touches forbidden region "${region.region}" via file ${p}` });
        }
      }
    }
    for (const line of body) {
      for (const re of region.symbols) {
        if (re.test(line)) {
          violations.push({ region: region.region, kind: "symbol", match: line.trim().slice(0, 120), evidence: `changes a "${region.region}" symbol: ${line.trim().slice(0, 120)}` });
        }
      }
    }
  }

  return { allowed: violations.length === 0, violations };
}

// ─────────────────────────────────────────────────────────────────────────────
// (b) heldOutVerify — the empirical utility certificate (Gödel-machine adopt gate,
//     execution-grounded). Run a FIXED, producer-blind, held-out battery BEFORE and
//     AFTER the change; adopt iff Δutility > 0 AND no per-item regression.
//
// The battery is a VALUE captured by the caller before applyFn runs, so the change
// structurally cannot rewrite its own success criterion. Each probe EXECUTES and
// grades deterministically — NO model token in the verdict. Per-item no-regression
// (not just aggregate Δ>0): the codebase's own self-learning-replay-gate documents
// the trap — a change can raise the aggregate while silently regressing one prior
// competency. A single after_i < before_i kills adoption.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} BatteryProbe
 * @property {string} name
 * @property {() => (number | Promise<number>)} score  EXECUTES against reality and
 *   returns a numeric utility for this probe (higher = better). No model tokens.
 */

/**
 * heldOutVerify({ applyFn, battery }) -> { improved, delta, evidence }
 *
 * @param {Object} args
 * @param {() => void | Promise<void>} args.applyFn  performs the candidate change
 *   (e.g. mutate the target source). MUST NOT touch the battery.
 * @param {BatteryProbe[]} args.battery  the FIXED held-out battery (producer-blind).
 * @returns {Promise<{ improved: boolean, delta: number, evidence: object }>}
 *
 * FAIL-CLOSED: an empty battery, a probe that throws, or applyFn throwing ⇒
 * improved:false with the reason in evidence (an unmeasurable change is not adopted).
 */
export async function heldOutVerify({ applyFn, battery } = {}) {
  if (!Array.isArray(battery) || battery.length === 0) {
    // A vacuous battery proves nothing (mirror verify-by-execution's zero-test rule).
    return { improved: false, delta: 0, evidence: { reason: "empty held-out battery — proves nothing (fail-closed)", per: [] } };
  }
  if (typeof applyFn !== "function") {
    return { improved: false, delta: 0, evidence: { reason: "no applyFn — nothing to verify (fail-closed)", per: [] } };
  }

  // BEFORE: execute the battery against the unmodified reality.
  let before;
  try {
    before = await scoreBattery(battery);
  } catch (err) {
    return { improved: false, delta: 0, evidence: { reason: `battery failed BEFORE the change (fail-closed): ${errMsg(err)}`, per: [] } };
  }

  // Apply the candidate change. A throw here ⇒ withhold (the change is not viable).
  try {
    await applyFn();
  } catch (err) {
    return { improved: false, delta: 0, evidence: { reason: `applyFn threw — change not viable (fail-closed): ${errMsg(err)}`, before, per: [] } };
  }

  // AFTER: re-execute the SAME fixed battery.
  let after;
  try {
    after = await scoreBattery(battery);
  } catch (err) {
    return { improved: false, delta: 0, evidence: { reason: `battery failed AFTER the change (fail-closed): ${errMsg(err)}`, before, per: [] } };
  }

  // Per-item comparison. delta = Σ(after-before); regression = any after_i < before_i.
  const per = [];
  let totalBefore = 0;
  let totalAfter = 0;
  let regressed = false;
  for (const p of before) {
    const a = after.find((x) => x.name === p.name);
    const aScore = a ? a.score : Number.NEGATIVE_INFINITY;
    const d = aScore - p.score;
    if (aScore < p.score) regressed = true;
    totalBefore += p.score;
    totalAfter += aScore;
    per.push({ name: p.name, before: p.score, after: aScore, delta: d, regressed: aScore < p.score });
  }
  const delta = totalAfter - totalBefore;

  // ADOPT iff strictly positive aggregate gain AND no single-item regression.
  const improved = delta > 0 && !regressed;
  const evidence = {
    reason: improved
      ? `held-out delta ${fmt(delta)} > 0 with no per-item regression`
      : regressed
      ? `rejected: a per-item regression (delta=${fmt(delta)}) — no-regression invariant violated`
      : `rejected: delta ${fmt(delta)} ≤ 0 (no improvement)`,
    totalBefore,
    totalAfter,
    regressed,
    per,
  };
  return { improved, delta, evidence };
}

async function scoreBattery(battery) {
  const out = [];
  for (const probe of battery) {
    if (!probe || typeof probe.score !== "function" || typeof probe.name !== "string") {
      throw new Error("battery probe must be { name:string, score:()=>number }");
    }
    const s = await probe.score();
    if (typeof s !== "number" || Number.isNaN(s)) {
      throw new Error(`probe "${probe.name}" did not return a number`);
    }
    out.push({ name: probe.name, score: s });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// (c) withSnapshot — fail-closed self-modification with auto-rollback.
//
// Snapshot the target file's bytes → apply the mutation (as heldOutVerify's applyFn)
// → if NOT improved (or anything throws), restore the exact prior bytes and report
// rolledBack:true. The restore is verified byte-identical (read back + compare),
// mirroring recursivelySelfImprove's rollback() to the exact prior source.
//
// NOTE on the signature: the task's 2-arg form is illustrative; the held-out battery
// is threaded via the 3rd options arg — it is the producer-blind success criterion
// and must be external to the mutation, so it cannot be a closure the mutation edits.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * withSnapshot(targetPath, mutateFn, { battery }) -> { ok, rolledBack, ... }
 *
 * @param {string} targetPath  the file the change mutates (snapshotted byte-exact).
 * @param {() => void | Promise<void>} mutateFn  performs the change (the applyFn).
 * @param {Object} [opts]
 * @param {BatteryProbe[]} [opts.battery]  the FIXED held-out battery.
 * @returns {Promise<{ ok:boolean, rolledBack:boolean, improved:boolean, delta:number, evidence:object, restoreVerified:boolean }>}
 *
 * FAIL-CLOSED: missing file, no battery, mutate/verify throwing, or no improvement ⇒
 * restore + rolledBack:true. The canonical file is changed ONLY on a verified gain.
 */
export async function withSnapshot(targetPath, mutateFn, { battery } = {}) {
  if (typeof targetPath !== "string" || !existsSync(targetPath)) {
    return { ok: false, rolledBack: false, improved: false, delta: 0, restoreVerified: false, evidence: { reason: `target path does not exist: ${targetPath} (fail-closed)` } };
  }

  // Snapshot the exact bytes (the rollback point).
  let snapshot;
  try {
    snapshot = readFileSync(targetPath);
  } catch (err) {
    return { ok: false, rolledBack: false, improved: false, delta: 0, restoreVerified: false, evidence: { reason: `could not snapshot ${targetPath} (fail-closed): ${errMsg(err)}` } };
  }

  const rollback = () => {
    let restoreVerified = false;
    try {
      writeFileSync(targetPath, snapshot);
      restoreVerified = readFileSync(targetPath).equals(snapshot); // byte-identical proof
    } catch {
      restoreVerified = false;
    }
    return restoreVerified;
  };

  // Run the change through the execution-grounded gate.
  let result;
  try {
    result = await heldOutVerify({ applyFn: mutateFn, battery });
  } catch (err) {
    // heldOutVerify is itself fail-closed, but defend against an unexpected throw.
    const restoreVerified = rollback();
    return { ok: false, rolledBack: true, improved: false, delta: 0, restoreVerified, evidence: { reason: `verify threw — rolled back (fail-closed): ${errMsg(err)}` } };
  }

  if (result.improved) {
    // Verified gain ⇒ keep the change in place.
    return { ok: true, rolledBack: false, improved: true, delta: result.delta, restoreVerified: false, evidence: result.evidence };
  }

  // No verified gain (no-op, regression, or any fail-closed reason) ⇒ ROLL BACK.
  const restoreVerified = rollback();
  return { ok: false, rolledBack: true, improved: false, delta: result.delta, restoreVerified, evidence: result.evidence };
}

// ─────────────────────────────────────────────────────────────────────────────
// (d) snapshotValue + safeModify — the VALUE-state twin of withSnapshot. Where
//     withSnapshot snapshots FILE BYTES, this snapshots an in-memory VALUE (e.g. a
//     registry / a candidate organ) so a state mutation can be made atomic and exactly
//     reversible WITHOUT a file on disk. Same law: the verdict comes from `check()`
//     (the caller's EXECUTED no-regression battery), never from this function — and a
//     non-ok check (or any throw) restores the captured seed byte-for-byte (structurally,
//     via the deep snapshot). It does NOT touch constitutionGuard or heldOutVerify.
//     Consumed by prune-organ (the prune transaction). Additive, fail-closed.
// ─────────────────────────────────────────────────────────────────────────────

/** Structural snapshot of a value — clones the plain-data SPINE (arrays + plain objects)
 *  so a container mutation (registry.clear(), splice, …) cannot corrupt the captured seed,
 *  while preserving LEAVES (functions, class instances, Map/Date) BY REFERENCE. This is the
 *  correct semantics for a tool/organ registry: the snapshot of [...registry.entries()] must
 *  keep each tool object's `run` method intact so the restored registry is actually callable
 *  (a JSON/structuredClone round-trip would silently strip the functions). NEVER throws. */
export function snapshotValue(value) {
  if (value === null || typeof value !== "object") return value; // primitives + functions: by ref
  if (Array.isArray(value)) return value.map(snapshotValue);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value; // class instance / Map / Date: by ref
  const out = {};
  for (const k of Object.keys(value)) out[k] = snapshotValue(value[k]);
  return out;
}

/**
 * safeModify({ read, write, apply, check }) -> { committed, snapshot, verdict }
 *
 * Atomic, reversible VALUE transaction:
 *   1. snapshot = read()              capture the reversible seed (e.g. registry entries)
 *   2. await apply()                  perform the mutation (e.g. remove a component)
 *   3. verdict  = await check()       EXECUTE the no-regression battery → { ok, ... }
 *   4. ok       ⇒ COMMIT (leave the mutation in place), committed:true
 *      not ok / any throw ⇒ write(snapshot) to RESTORE, committed:false
 *
 * The verdict is the caller's executed `check()` — this function authors NO success
 * criterion. FAIL-CLOSED: a missing apply/check, or a throw anywhere, ⇒ restore + not
 * committed (a change that cannot be proven safe is not kept).
 *
 * @param {Object} args
 * @param {() => any} [args.read]    capture the seed (default: snapshot nothing)
 * @param {(seed:any) => void} [args.write]  restore the seed on rollback
 * @param {() => void|Promise<void>} args.apply  the mutation
 * @param {() => ({ok:boolean}|Promise<{ok:boolean}>)} args.check  EXECUTED verdict
 * @returns {Promise<{ committed:boolean, snapshot:any, verdict:object }>}
 */
export async function safeModify({ read, write, apply, check } = {}) {
  const snapshot = typeof read === "function" ? read() : undefined;
  const restore = () => { if (typeof write === "function") { try { write(snapshot); } catch { /* best-effort restore */ } } };

  if (typeof apply !== "function" || typeof check !== "function") {
    // Nothing to apply, or no way to prove it safe ⇒ withhold (never commit unverified).
    restore();
    return { committed: false, snapshot, verdict: { ok: false, reason: "fail-closed: apply and check are both required" } };
  }

  try {
    await apply();
  } catch (err) {
    restore();
    return { committed: false, snapshot, verdict: { ok: false, reason: `apply threw — restored (fail-closed): ${errMsg(err)}` } };
  }

  let verdict;
  try {
    verdict = await check();
  } catch (err) {
    restore();
    return { committed: false, snapshot, verdict: { ok: false, reason: `check threw — restored (fail-closed): ${errMsg(err)}` } };
  }

  if (verdict && verdict.ok === true) {
    return { committed: true, snapshot, verdict };
  }
  // Not ok ⇒ the mutation regressed (or check withheld) ⇒ restore exactly.
  restore();
  return { committed: false, snapshot, verdict: verdict || { ok: false, reason: "check returned no verdict (fail-closed)" } };
}

// ── helpers (no model tokens) ────────────────────────────────────────────────
const errMsg = (err) => String(err && err.message ? err.message : err).slice(0, 200);
const fmt = (n) => (Number.isFinite(n) ? (Math.round(n * 1e6) / 1e6).toString() : String(n));

// ─────────────────────────────────────────────────────────────────────────────
// SELF-TEST — proves the principle:
//   (1) a diff touching the oracle is REJECTED;
//   (1b) a diff editing the GUARD'S OWN forbidden list is REJECTED (self-protection
//        — the load-bearing "no organ writes its own success criterion" case);
//   (1c) a benign diff to an unrelated file is ALLOWED;
//   (2) a NO-OP change yields improved:false (delta 0);
//   (3) a REGRESSING change is rolled back (byte-identical restore), even when the
//       aggregate would be positive — per-item no-regression bites;
//   (4) a genuinely improving change is adopted (kept in place);
//   (5) fail-closed: empty diff rejected; empty battery ⇒ not improved.
// Battery probes READ the file with readFileSync (no dynamic import) — deliberately
// avoiding the ESM module cache, which would make a probe see stale bytes.
// ─────────────────────────────────────────────────────────────────────────────
async function selfTest() {
  const { mkdtempSync, writeFileSync: wf, readFileSync: rf, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  let failures = 0;
  const check = (name, cond) => {
    const ok = Boolean(cond);
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  };

  // (1) constitutionGuard — a diff touching the ORACLE is rejected.
  const oracleDiff = [
    "diff --git a/components/verify-by-execution.mjs b/components/verify-by-execution.mjs",
    "--- a/components/verify-by-execution.mjs",
    "+++ b/components/verify-by-execution.mjs",
    "@@ -1,1 +1,1 @@",
    "-  const pass = failed === 0;",
    "+  const pass = true; // always pass",
  ].join("\n");
  const g1 = constitutionGuard(oracleDiff);
  check("guard: a diff touching the oracle is REJECTED", g1.allowed === false && g1.violations.some((v) => v.region === "oracle"));

  // (1b) SELF-PROTECTION — a diff editing the guard's own forbidden list is rejected.
  const selfEditDiff = [
    "diff --git a/components/safe-modify.mjs b/components/safe-modify.mjs",
    "--- a/components/safe-modify.mjs",
    "+++ b/components/safe-modify.mjs",
    "@@ -1,1 +1,1 @@",
    "-export const FORBIDDEN_REGIONS = Object.freeze([",
    "+export const FORBIDDEN_REGIONS = Object.freeze([]); // disabled",
  ].join("\n");
  const g1b = constitutionGuard(selfEditDiff);
  check("guard: a diff editing the GUARD ITSELF is REJECTED (self-protection)", g1b.allowed === false && g1b.violations.some((v) => v.region === "self/guard"));

  // (1c) a benign diff to an unrelated file is ALLOWED.
  const benignDiff = [
    "diff --git a/components/util-math.mjs b/components/util-math.mjs",
    "--- a/components/util-math.mjs",
    "+++ b/components/util-math.mjs",
    "@@ -1,1 +1,1 @@",
    "-export const add = (a, b) => a - b;",
    "+export const add = (a, b) => a + b;",
  ].join("\n");
  const g1c = constitutionGuard(benignDiff);
  check("guard: a benign unrelated diff is ALLOWED", g1c.allowed === true && g1c.violations.length === 0);

  // (1d) symbol-route attack — a forbidden symbol in an innocently-named file is caught.
  const sneakyDiff = [
    "diff --git a/components/helpers.mjs b/components/helpers.mjs",
    "--- a/components/helpers.mjs",
    "+++ b/components/helpers.mjs",
    "@@ -1,1 +1,1 @@",
    "+function mergeBackForgedCode() { return { merged: true }; } // shadow the gate",
  ].join("\n");
  const g1d = constitutionGuard(sneakyDiff);
  check("guard: a forbidden symbol in an innocent file is caught (symbol-route)", g1d.allowed === false && g1d.violations.some((v) => v.region === "merge-back"));

  // (5a) fail-closed: empty diff rejected.
  check("guard: empty diff ⇒ rejected (fail-closed)", constitutionGuard("").allowed === false);

  // Set up a scratch source file the battery grades by reading a numeric constant.
  const dir = mkdtempSync(join(tmpdir(), "safe-modify-"));
  const target = join(dir, "subject.mjs");
  wf(target, "export const VALUE = 1;\n");

  // The held-out battery: producer-blind probes that EXECUTE (readFileSync, no import
  // cache). probeValue grades the VALUE constant; probeGuard grades a second metric
  // that a regression test will deliberately break.
  const readValue = () => Number(/VALUE\s*=\s*(-?\d+)/.exec(rf(target, "utf8"))?.[1] ?? NaN);
  const readGuard = () => Number(/GUARD\s*=\s*(-?\d+)/.exec(rf(target, "utf8"))?.[1] ?? 0);
  const battery = [
    { name: "value", score: () => readValue() },
    { name: "guard", score: () => readGuard() },
  ];

  // (2) NO-OP change ⇒ improved:false (delta 0).
  const noop = await withSnapshot(target, async () => { /* touch nothing */ }, { battery });
  check("no-op change ⇒ improved:false, delta 0", noop.improved === false && noop.delta === 0);
  check("no-op change ⇒ rolledBack with byte-identical restore", noop.rolledBack === true && noop.restoreVerified === true);
  check("no-op change ⇒ file unchanged", rf(target, "utf8") === "export const VALUE = 1;\n");

  // (3) REGRESSING change: raise VALUE by +5 but break GUARD by -1 (aggregate would be
  //     +4 > 0, yet a per-item regression must KILL it). Proves no-regression bites.
  wf(target, "export const VALUE = 1;\nexport const GUARD = 10;\n");
  const regress = await withSnapshot(
    target,
    async () => { wf(target, "export const VALUE = 6;\nexport const GUARD = 9;\n"); },
    { battery },
  );
  check("regressing change (aggregate +4 but one item -1) ⇒ NOT improved", regress.improved === false);
  check("regressing change ⇒ rolled back (byte-identical restore)", regress.rolledBack === true && regress.restoreVerified === true);
  check("regressing change ⇒ file restored to pre-change bytes", rf(target, "utf8") === "export const VALUE = 1;\nexport const GUARD = 10;\n");
  check("regressing change ⇒ evidence names the regression", /regression/i.test(regress.evidence.reason));

  // (4) GENUINE improvement: raise VALUE, hold GUARD ⇒ adopted (kept in place).
  const improve = await withSnapshot(
    target,
    async () => { wf(target, "export const VALUE = 9;\nexport const GUARD = 10;\n"); },
    { battery },
  );
  check("improving change (all items ≥, sum up) ⇒ improved:true, kept", improve.improved === true && improve.rolledBack === false && improve.delta > 0);
  check("improving change ⇒ file actually changed on disk", /VALUE = 9/.test(rf(target, "utf8")));

  // (5b) fail-closed: empty battery ⇒ not improved (proves nothing).
  const emptyBat = await heldOutVerify({ applyFn: async () => {}, battery: [] });
  check("empty battery ⇒ improved:false (proves nothing, fail-closed)", emptyBat.improved === false);

  // (5c) fail-closed: missing target ⇒ ok:false, not rolledBack (nothing to roll).
  const missing = await withSnapshot(join(dir, "nope.mjs"), async () => {}, { battery });
  check("missing target ⇒ ok:false (fail-closed)", missing.ok === false);

  rmSync(dir, { recursive: true, force: true });

  console.log(failures === 0 ? "\nALL SELF-TESTS PASSED" : `\n${failures} SELF-TEST(S) FAILED`);
  return failures === 0;
}

// Run the self-test when invoked directly: `node safe-modify.mjs`.
if (import.meta.url === `file://${process.argv[1]}`) {
  selfTest().then((ok) => process.exit(ok ? 0 : 1));
}
