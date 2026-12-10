// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// verifier-fabric — Tier B (B1 per-step node verification + B2 universal pre-return proof guard) for the RSI society.
//
// PURE domain logic only (no I/O, no globals, no env, no clock, no network) so the verification fabric is reusable +
// unit-testable in isolation. The runner (omega-org.mjs / the bridge verifyNode) owns the I/O and EXECUTION (it runs the
// real check in the sandbox and hands the recorded result in as `evidence`); this module owns only the DECISION LOGIC of
// whether a step / a return / a line / a traveler may be trusted. The verdict is execution-grounded, never opinion.
//
// RESEARCH: (cited, and wired to the function each idea governs — this is a verification FABRIC, not a prompt)
//   • Toyota Production System — JIDOKA ("autonomation": build-in-quality, stop-the-line the instant a defect is
//     detected so it is never passed downstream). Ohno, *Toyota Production System* (1988); Liker, *The Toyota Way* (2004).
//       → andonShouldStop(): the ANDON cord. A sustained defect SIGNAL (failed-verdict rate / run beyond a control limit)
//         halts the line so the society does not keep building on a broken substrate.
//   • POKA-YOKE (mistake-proofing): a step cannot physically advance unless the proof-of-correctness fixture engages;
//     designed-in so the error is impossible, not merely discouraged. Shingo, *Zero Quality Control* (1986).
//       → pokaYokeGate(): a UNIVERSAL pre-return interlock — an action may emit "success" ONLY when an EXECUTED check
//         passed. Missing/empty proof ⇒ blocked. Fail-closed: the default is "deny", success must be EARNED.
//   • Statistical Process Control — SHEWHART control charts (a process is "out of control" when a statistic crosses
//     mean ± k·σ). Shewhart, *Economic Control of Quality* (1931); Wheeler, *Understanding Variation* (1993); the
//     p-chart for a defective PROPORTION (Montgomery, *Statistical Quality Control*).
//       → andonShouldStop() uses a p-chart Upper Control Limit p̄ + k·√(p̄(1−p̄)/n) (with an optional fixed threshold and
//         an opt-in Western-Electric run-rule) so we stop on a SIGNAL, not on common-cause noise.
//   • DEFECT ESCAPE / CONTAINMENT — verify the COMPOSITION, not only the leaves: a defect contained at a sub-step must
//     never escape to the parent's "pass". (Defect-containment / cost-of-escape, classic QE.)
//       → nodeVerdict(): a parent passes ONLY if its own executed proof passed AND every child verdict is ok — a failing
//         descendant is CONTAINED (propagates ok:false up the decomposition tree).
//   • STATION-TRAVELER CHECK SHEET — the job card that rides WITH the work; every required station must stamp a passed
//     check or the unit cannot ship (a skipped station = an un-shippable gap). Ishikawa, *Guide to Quality Control* (1968).
//       → travelerComplete(): ships ONLY if every required station recorded a PASSED check — a skipped station fails.
//   • INDEPENDENT QUALITY ENGINEERING — the inspector must not be the producer, and "looks right" is not "is right":
//     evidence must be EXECUTED against reality, not asserted opinion (Juran's quality-of-conformance; the RSI law that
//     you cannot raise truth by consulting a measure downstream of your own belief).
//       → every gate here counts ONLY evidence of kind:"executed" with ok:true; kind:"opinion"/"asserted"/"reviewed"
//         carry ZERO weight toward a pass. Opinion can never certify a step.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const VERIFIER_FABRIC_PROTOCOL = "omega-verifier-fabric/v0";

// ── internal helpers (pure) ──────────────────────────────────────────────────────────────────────────────────────

/** Normalize an evidence/check list off many shapes: a bare array, or an object carrying `.evidence`/`.checks`. */
function checksOf(x) {
  if (Array.isArray(x)) return x;
  if (x && Array.isArray(x.evidence)) return x.evidence;
  if (x && Array.isArray(x.checks)) return x.checks;
  return [];
}

/** A single check is EXECUTED-and-PASSED — the only evidence that carries weight toward a pass (independent QE). */
function isExecutedPass(e) { return !!e && e.kind === "executed" && e.ok === true; }
/** A single check is EXECUTED-and-FAILED — a detected defect (jidoka signal). */
function isExecutedFail(e) { return !!e && e.kind === "executed" && e.ok === false; }

/** Does this look like an already-computed verdict (has a boolean `ok`, no node shape)? vs a tree NODE to recurse into. */
function looksLikeVerdict(c) {
  return !!c && typeof c.ok === "boolean" && !Array.isArray(c.evidence) && c.claim === undefined && !Array.isArray(c.children);
}

/** Treat a windowed entry (verdict object | boolean | anything) as a DEFECT unless it is demonstrably ok (fail-closed). */
function isDefect(v) {
  if (v === true) return false;
  if (v === false) return true;
  if (v && typeof v === "object" && typeof v.ok === "boolean") return v.ok !== true;
  return true;   // malformed / unverifiable entry = a defect (conservative)
}

// ── B1: per-step + composition node verdict ──────────────────────────────────────────────────────────────────────

/**
 * Verdict for ONE decomposition-tree node and (by containment) its subtree.
 *   node: { id, claim, evidence:[{kind, ok, detail}], children:[childVerdict | childNode] }
 *
 * PASS contract (fail-closed): a node is ok ONLY iff
 *   (a) its own `evidence` holds at least one EXECUTED check that PASSED (kind:"executed", ok:true) — execution-grounded,
 *       never opinion. A node with NO executed proof is ok:false "no executed proof" (poka-yoke: unverifiable ⇒ blocked).
 *   (b) EVERY child verdict is ok (defect containment: a failing descendant cannot escape into the parent's pass).
 * Children may be pre-computed verdicts (the literal `children:[childVerdicts]` contract) OR raw child nodes — raw nodes
 * are recursed via nodeVerdict so the fabric verifies the whole composition, not just hand-fed leaf verdicts.
 *
 * opts.failOnExecutedFail (default false): JIDOKA-strict — additionally fail a node that has any EXECUTED check that
 *   FAILED, even if another executed check passed. OFF by default to honor the literal "≥1 executed pass" contract; a
 *   detected-but-not-blocking defect is always surfaced in `reasons` regardless, and the andon layer acts on the rate.
 *
 * Returns { ok, reasons:[string], level, id }. `level` = subtree height (0 = leaf, 1 + max child level otherwise).
 */
export function nodeVerdict(node, opts = {}) {
  const reasons = [];
  if (!node || typeof node !== "object") {
    return { ok: false, reasons: ["malformed node (fail-closed)"], level: 0, id: null };
  }
  const id = node.id ?? null;
  const strict = opts.failOnExecutedFail === true;

  const evidence = Array.isArray(node.evidence) ? node.evidence : [];
  const executedPass = evidence.filter(isExecutedPass).length;
  const executedFail = evidence.filter(isExecutedFail).length;
  const hasExecutedProof = executedPass > 0;

  // (a) execution-grounded proof must exist (poka-yoke / independent QE).
  if (!hasExecutedProof) {
    reasons.push(evidence.length
      ? "no executed proof: " + evidence.length + " evidence item(s) but none kind:'executed' ok:true (opinion ≠ proof)"
      : "no executed proof: node carries zero evidence (fail-closed)");
  }
  if (executedFail > 0) {
    reasons.push("jidoka: " + executedFail + " executed check(s) FAILED" + (strict ? " (failOnExecutedFail → fail)" : " (surfaced; rate handled by andon)"));
  }

  // (b) verify every child (recurse raw nodes; accept pre-computed verdicts as-is) — defect containment.
  const rawChildren = Array.isArray(node.children) ? node.children : [];
  const childVerdicts = rawChildren.map((c) => (looksLikeVerdict(c) ? c : nodeVerdict(c, opts)));
  let childLevel = -1;
  let failedChildren = 0;
  for (const cv of childVerdicts) {
    const cvOk = !!cv && cv.ok === true;
    if (!cvOk) { failedChildren++; reasons.push("contained failing child: " + ((cv && cv.id) ?? "<unknown>")); }
    if (cv && Number.isFinite(cv.level)) childLevel = Math.max(childLevel, cv.level);
  }
  const level = childVerdicts.length ? childLevel + 1 : 0;

  const ok = hasExecutedProof && failedChildren === 0 && (!strict || executedFail === 0);
  if (ok) reasons.push("ok: executed proof passed (" + executedPass + ")" + (childVerdicts.length ? " + " + childVerdicts.length + " child verdict(s) ok" : " (leaf)"));
  return { ok, reasons, level, id };
}

// ── B2: universal pre-return poka-yoke guard ─────────────────────────────────────────────────────────────────────

/**
 * Universal pre-return interlock. An `action` may "return success" ONLY if `proof` carries an EXECUTED check that
 * passed; otherwise it is BLOCKED. Fail-closed: missing / empty / non-executed proof ⇒ { allowed:false }.
 *   proof: an array of checks, OR an object with `.evidence` / `.checks` (e.g. a node), where a check is {kind, ok}.
 *   opts.failOnExecutedFail (default false): also block when any executed check FAILED (jidoka), even if one passed.
 * Returns { allowed:boolean, reason:string, action:string|null }.
 */
export function pokaYokeGate(action, proof, opts = {}) {
  const actionName = typeof action === "string" ? action : (action && (action.name ?? action.id)) ?? null;
  const checks = checksOf(proof);
  if (!checks.length) {
    return { allowed: false, reason: "fail-closed: no proof — a success return requires an executed, passed check", action: actionName };
  }
  const anyExecutedPass = checks.some(isExecutedPass);
  const anyExecutedFail = checks.some(isExecutedFail);
  if (!anyExecutedPass) {
    return { allowed: false, reason: "poka-yoke block: proof has no executed check that passed (opinion ≠ proof)", action: actionName };
  }
  if (opts.failOnExecutedFail === true && anyExecutedFail) {
    return { allowed: false, reason: "jidoka block: an executed check failed (failOnExecutedFail)", action: actionName };
  }
  return { allowed: true, reason: "allowed: executed proof present and passing", action: actionName };
}

// ── B2: andon — stop-the-line on an out-of-control defect signal ──────────────────────────────────────────────────

/**
 * ANDON: decide whether to STOP THE LINE given recent verdicts. Default signal = a Shewhart p-chart Upper Control Limit
 * on the failed-verdict PROPORTION (so we react to a SIGNAL, not common-cause noise). A failed/malformed entry is a
 * defect (fail-closed). Exactly ONE trigger is active by default so the "don't stop on a healthy line" case is robust:
 *   • DEFAULT (no opts.maxFailRate): p-chart — UCL = p̄ + k·√(p̄(1−p̄)/n), p̄ = opts.baselineFailRate, k = opts.k. Stop
 *     when the windowed failRate EXCEEDS the UCL.
 *   • opts.maxFailRate given: a simple fixed THRESHOLD — stop when failRate > maxFailRate (UCL path is then skipped).
 *   • opts.runRule (opt-in): Western-Electric run rule — also stop on a run of `runRule` consecutive defects at the tail.
 *   recentVerdicts: array of verdicts ({ok}) | booleans, oldest→newest. opts.window caps how many tail entries count.
 *   opts: { window=all, baselineFailRate=0.1, k=3, minSamples=1, maxFailRate=undefined, runRule=undefined }.
 * Returns { stop:boolean, reason, failRate, ucl, fails, n }.
 */
export function andonShouldStop(recentVerdicts, opts = {}) {
  const all = Array.isArray(recentVerdicts) ? recentVerdicts : [];
  const win = Number.isFinite(opts.window) ? Math.max(0, Math.floor(opts.window)) : all.length;
  const sample = win > 0 ? all.slice(-win) : [];
  const n = sample.length;
  const fails = sample.reduce((s, v) => s + (isDefect(v) ? 1 : 0), 0);
  const failRate = n > 0 ? fails / n : 0;

  const minSamples = Math.max(1, Math.floor(Number(opts.minSamples ?? 1)));
  if (n < minSamples) {
    return { stop: false, reason: "insufficient samples (" + n + " < " + minSamples + ") — no signal", failRate, ucl: null, fails, n };
  }

  // opt-in Western-Electric run rule: a tail run of consecutive defects is itself an out-of-control signal.
  const runRule = Number.isFinite(opts.runRule) ? Math.max(1, Math.floor(opts.runRule)) : 0;
  if (runRule > 0 && n >= runRule) {
    let tailRun = 0;
    for (let i = sample.length - 1; i >= 0 && isDefect(sample[i]); i--) tailRun++;
    if (tailRun >= runRule) {
      return { stop: true, reason: "andon: run of " + tailRun + " consecutive defects ≥ runRule " + runRule, failRate, ucl: null, fails, n };
    }
  }

  // fixed-threshold mode (when caller pins a max acceptable defect rate).
  if (Number.isFinite(opts.maxFailRate)) {
    const thr = Number(opts.maxFailRate);
    const stop = failRate > thr;
    return { stop, reason: stop ? "andon: failRate " + failRate.toFixed(3) + " > threshold " + thr : "in control: failRate " + failRate.toFixed(3) + " ≤ threshold " + thr, failRate, ucl: thr, fails, n };
  }

  // default: Shewhart p-chart Upper Control Limit.
  const p0 = Math.min(1, Math.max(0, Number(opts.baselineFailRate ?? 0.1)));
  const k = Number(opts.k ?? 3);
  const sigma = Math.sqrt((p0 * (1 - p0)) / n);
  const ucl = Math.min(1, p0 + k * sigma);
  const stop = failRate > ucl;
  return { stop, reason: stop ? "andon: failRate " + failRate.toFixed(3) + " > UCL " + ucl.toFixed(3) + " (p̄=" + p0 + ", k=" + k + ", n=" + n + ")" : "in control: failRate " + failRate.toFixed(3) + " ≤ UCL " + ucl.toFixed(3), failRate, ucl, fails, n };
}

// ── B1: station-traveler check sheet ─────────────────────────────────────────────────────────────────────────────

/**
 * STATION-TRAVELER: the job card that must be fully stamped before the unit ships. Returns ok ONLY if EVERY required
 * station recorded a PASSED check — a skipped (un-stamped) station or a failed station blocks the ship (fail-closed).
 *   stations: [{ id|name, required=true, ...result }] where a station's result is read as PASSED when any of:
 *     `passed===true` | `ok===true` | `status` in {pass,passed,ok} | `check.ok===true`. A station with NONE of those
 *     fields present is SKIPPED (no record). `required:false` marks an optional station (absence allowed).
 *   An empty traveler is fail-closed (a blank sheet is not a completed one).
 * Returns { ok, reasons:[string], skipped:[id], failed:[id], passed:[id] }.
 */
export function travelerComplete(stations, opts = {}) {
  const list = Array.isArray(stations) ? stations : [];
  const reasons = [], skipped = [], failed = [], passed = [];
  if (!list.length) {
    return { ok: false, reasons: ["fail-closed: empty traveler (no stations recorded)"], skipped, failed, passed };
  }
  for (let i = 0; i < list.length; i++) {
    const s = list[i] || {};
    const id = s.id ?? s.name ?? ("station-" + i);
    const required = s.required !== false;   // default: required
    const hasRecord = s.passed !== undefined || s.ok !== undefined || s.status !== undefined || (s.check && s.check.ok !== undefined);
    const isPass = s.passed === true || s.ok === true || s.status === "pass" || s.status === "passed" || s.status === "ok" || (s.check && s.check.ok === true);
    if (!hasRecord) {
      if (required) { skipped.push(id); reasons.push("skipped required station: " + id); }
      continue;
    }
    if (isPass) { passed.push(id); }
    else if (required) { failed.push(id); reasons.push("failed required station: " + id); }
  }
  const ok = skipped.length === 0 && failed.length === 0;
  if (ok) reasons.push("ok: all " + passed.length + " required station(s) stamped pass");
  return { ok, reasons, skipped, failed, passed };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// No-spend selftest of the PURE verification fabric. No LLM, no I/O, no clock, no network — logic + assertions only.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

export function runVerifierFabricSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  // ── B1 nodeVerdict ──────────────────────────────────────────────────────────────────────────────────────────
  // 1) no executed evidence ⇒ fail-closed (poka-yoke).
  const vNoProof = nodeVerdict({ id: "n0", claim: "x", evidence: [], children: [] });
  ok("node: no evidence ⇒ ok:false (fail-closed)", vNoProof.ok === false);
  ok("node: no evidence ⇒ reason 'no executed proof'", vNoProof.reasons.some((r) => /no executed proof/.test(r)));

  // 1b) only OPINION evidence ⇒ still fail (opinion ≠ proof — independent QE).
  const vOpinion = nodeVerdict({ id: "n1", claim: "x", evidence: [{ kind: "opinion", ok: true, detail: "looks right" }], children: [] });
  ok("node: opinion-only ok:true ⇒ ok:false (opinion ≠ proof)", vOpinion.ok === false);

  // 2) own executed check passes but a CHILD fails ⇒ parent fails (defect containment / composition).
  const childFail = nodeVerdict({ id: "c-bad", claim: "sub", evidence: [{ kind: "opinion", ok: true }], children: [] });
  const vCompFail = nodeVerdict({ id: "p", claim: "compose", evidence: [{ kind: "executed", ok: true, detail: "ran" }], children: [childFail] });
  ok("node: own proof ok but failing child ⇒ ok:false (containment)", vCompFail.ok === false);
  ok("node: failing child surfaced in reasons", vCompFail.reasons.some((r) => /contained failing child/.test(r)));

  // 3) a fully-passing tree passes (parent executed-proof + all children executed-proof), via RECURSION on raw nodes.
  const goodLeafA = { id: "leafA", claim: "a", evidence: [{ kind: "executed", ok: true }], children: [] };
  const goodLeafB = { id: "leafB", claim: "b", evidence: [{ kind: "executed", ok: true }], children: [] };
  const vTreeOk = nodeVerdict({ id: "root", claim: "root", evidence: [{ kind: "executed", ok: true }], children: [goodLeafA, goodLeafB] });
  ok("node: fully-passing tree ⇒ ok:true", vTreeOk.ok === true);
  ok("node: subtree height level=1 for one child layer", vTreeOk.level === 1);

  // 3b) dual-mode children: PRE-COMPUTED verdicts (the literal children:[childVerdicts] contract) also compose.
  const vFromVerdicts = nodeVerdict({ id: "root2", claim: "root", evidence: [{ kind: "executed", ok: true }], children: [{ ok: true, id: "pre-ok" }, { ok: true, id: "pre-ok2" }] });
  ok("node: pre-computed child verdicts ok ⇒ ok:true", vFromVerdicts.ok === true);
  const vFromVerdictsBad = nodeVerdict({ id: "root3", claim: "root", evidence: [{ kind: "executed", ok: true }], children: [{ ok: true, id: "pre-ok" }, { ok: false, id: "pre-bad" }] });
  ok("node: pre-computed failing child verdict ⇒ ok:false", vFromVerdictsBad.ok === false);

  // 3c) jidoka-strict opt: a passed AND a failed executed check ⇒ default keeps (≥1 pass), strict fails.
  const mixed = { id: "mix", claim: "m", evidence: [{ kind: "executed", ok: true }, { kind: "executed", ok: false }], children: [] };
  ok("node: mixed exec (pass+fail) default ⇒ ok:true (literal ≥1-pass contract)", nodeVerdict(mixed).ok === true);
  ok("node: mixed exec + failOnExecutedFail ⇒ ok:false (jidoka-strict)", nodeVerdict(mixed, { failOnExecutedFail: true }).ok === false);

  // 3d) malformed node ⇒ fail-closed.
  ok("node: malformed (null) ⇒ ok:false", nodeVerdict(null).ok === false);

  // ── B2 pokaYokeGate ─────────────────────────────────────────────────────────────────────────────────────────
  ok("gate: missing proof ⇒ blocked", pokaYokeGate("finalize", undefined).allowed === false);
  ok("gate: empty proof array ⇒ blocked (fail-closed)", pokaYokeGate("finalize", []).allowed === false);
  ok("gate: opinion-only proof ⇒ blocked", pokaYokeGate("finalize", [{ kind: "opinion", ok: true }]).allowed === false);
  ok("gate: executed-passed proof ⇒ allowed", pokaYokeGate("finalize", [{ kind: "executed", ok: true }]).allowed === true);
  ok("gate: reads proof off node.evidence shape", pokaYokeGate("finalize", { evidence: [{ kind: "executed", ok: true }] }).allowed === true);
  ok("gate: executed-failed only ⇒ blocked", pokaYokeGate("finalize", [{ kind: "executed", ok: false }]).allowed === false);
  ok("gate: pass+fail default ⇒ allowed (≥1 executed pass)", pokaYokeGate("finalize", [{ kind: "executed", ok: true }, { kind: "executed", ok: false }]).allowed === true);
  ok("gate: pass+fail + failOnExecutedFail ⇒ blocked (jidoka)", pokaYokeGate("finalize", [{ kind: "executed", ok: true }, { kind: "executed", ok: false }], { failOnExecutedFail: true }).allowed === false);

  // ── B2 andonShouldStop ──────────────────────────────────────────────────────────────────────────────────────
  // healthy line (1/10 fail) stays running under the default p-chart UCL (p̄=0.1,k=3,n=10 ⇒ UCL≈0.385).
  const healthy = Array.from({ length: 10 }, (_, i) => ({ ok: i !== 0 }));   // 1 fail of 10
  const aHealthy = andonShouldStop(healthy);
  ok("andon: healthy line (failRate 0.1) ⇒ no stop (default p-chart)", aHealthy.stop === false);
  // broken line (7/10 fail) crosses the UCL ⇒ stop.
  const broken = Array.from({ length: 10 }, (_, i) => ({ ok: i >= 7 }));     // 7 fail of 10
  const aBroken = andonShouldStop(broken);
  ok("andon: broken line (failRate 0.7) ⇒ stop (UCL crossed)", aBroken.stop === true);
  // fixed-threshold mode: same broken window, explicit maxFailRate.
  ok("andon: threshold mode stop (0.7 > 0.5)", andonShouldStop(broken, { maxFailRate: 0.5 }).stop === true);
  ok("andon: threshold mode no-stop (0.1 ≤ 0.5)", andonShouldStop(healthy, { maxFailRate: 0.5 }).stop === false);
  // boolean entries + malformed treated as defects (fail-closed counting).
  ok("andon: malformed/undefined entries count as defects", andonShouldStop([undefined, undefined, undefined, undefined], { maxFailRate: 0.5 }).stop === true);
  // opt-in run rule: a tail run of 3 consecutive defects trips even when overall rate is low.
  const tailRun = [{ ok: true }, { ok: true }, { ok: true }, { ok: true }, { ok: false }, { ok: false }, { ok: false }];
  ok("andon: run-rule trips on 3 consecutive tail defects", andonShouldStop(tailRun, { runRule: 3, baselineFailRate: 0.5, k: 3 }).stop === true);
  ok("andon: same tail without run-rule stays in control", andonShouldStop(tailRun, { baselineFailRate: 0.5, k: 3 }).stop === false);
  // window cap: only the last `window` entries count.
  ok("andon: window caps to recent tail", andonShouldStop([{ ok: true }, { ok: true }, { ok: false }, { ok: false }], { window: 2, maxFailRate: 0.5 }).stop === true);

  // ── B1 travelerComplete ─────────────────────────────────────────────────────────────────────────────────────
  ok("traveler: all required stations passed ⇒ ok:true",
    travelerComplete([{ id: "s1", passed: true }, { id: "s2", status: "pass" }, { id: "s3", check: { ok: true } }]).ok === true);
  const skippedT = travelerComplete([{ id: "s1", passed: true }, { id: "s2" /* no record = skipped */ }, { id: "s3", passed: true }]);
  ok("traveler: a skipped required station ⇒ ok:false", skippedT.ok === false);
  ok("traveler: skipped station named in result", skippedT.skipped.includes("s2"));
  ok("traveler: a failed required station ⇒ ok:false",
    travelerComplete([{ id: "s1", passed: true }, { id: "s2", passed: false }]).ok === false);
  ok("traveler: optional (required:false) absent station ⇒ ok:true",
    travelerComplete([{ id: "s1", passed: true }, { id: "s2", required: false }]).ok === true);
  ok("traveler: empty traveler ⇒ ok:false (fail-closed)", travelerComplete([]).ok === false);
  ok("protocol id is stable", VERIFIER_FABRIC_PROTOCOL === "omega-verifier-fabric/v0");

  console.log("[verifier-fabric-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

// ── CLI guard (only when run directly; --selftest is no-spend) ────────────────────────────────────────────────────
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--selftest") || process.argv.includes("verifier-fabric-selftest")) {
    process.exitCode = runVerifierFabricSelftest() ? 0 : 1;
  } else {
    console.log("verifier-fabric.mjs — pure Tier-B verification fabric. Run: node verifier-fabric.mjs --selftest");
  }
}
