/**
 * acceptance-gate.mjs — the own-scope Enforcer: a PURE, DETERMINISTIC, fail-closed
 * NECESSARY-CONDITION pre-filter placed BEFORE every expensive verifier/oracle.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * GROUNDING (organ: acceptance-constraint-gate; grounded-components.json #6)
 *
 * PRINCIPLE — (principle) : (prefer ones own prescribed duty over imitating another) — "Better one's OWN prescribed duty (own-scope) done
 *   imperfectly than another's duty (foreign-scope) done perfectly; another's duty is
 *   fraught with danger (bhayāvaha)." The deliverable must satisfy the EXACT prescribed
 *   constraint of THIS task — not a look-alike that is locally well-formed for a
 *   DIFFERENT task. A fluent foreign-scope (right magnitude / WRONG units, right number /
 *   WRONG record, right format / WRONG constraint) is bhayāvaha precisely because it is
 *   plausible and slips past a generic verifier. The gate rejects it as bhayāvaha
 *   BEFORE it consumes expensive verification.
 *
 * GROUNDING PRINCIPLE — Pūrva-Mīmāṃsā / Karma-kāṇḍa ritual exactness: role is defined
 *   operationally by VIDHI (the exact prescriptive injunction) paired with NIṢEDHA (the
 *   exact prohibition). A yajña is efficacious only with the exact prescribed dravya,
 *   mantra, measure, and sequence (krama); one substituted material or mispronounced
 *   mantra is a doṣa that voids the phala regardless of the rest. The acceptanceGate is
 *   the ṛtvik auditing the offering against the vidhi at the altar of expensive
 *   verification: one violated injunction = rejection.
 *
 * FORMAL LAW — a SOUND, INCOMPLETE necessary-condition filter (composition of):
 *   (1) Hoare precondition / Design-by-Contract / assume-guarantee: the gate is the
 *       precondition P in {P} expensiveVerify {Q}. If constraint C is NECESSARY for
 *       correctness (correct ⟹ C), then ¬C ⟹ ¬correct, so a rejection is NEVER a false
 *       negative on a correct deliverable — SOUND; passing ≠ correct — INCOMPLETE.
 *   (2) Dimensional homogeneity (Buckingham Π-theorem): a value whose units/dimension
 *       do not match the prescription is provably wrong (the Mars Climate Orbiter mode).
 *   (3) Interval inclusion (Sunaga 1958, Moore 1966, Rump 2010): x ∈ [min,max] is a
 *       guaranteed enclosure; a value outside the plausible interval is rejected.
 *   (4) Refinement / liquid types over a DECIDABLE QF fragment (Freeman-Pfenning 1991,
 *       Liquid Types Rondon 2008): {v:τ | φ(v)} checked by regex/enum/schema/exact.
 *   (5) Cost dominance (Viola-Jones attentional cascade 2001 + Chow error-reject 1957/70):
 *       ordering this O(1) high-recall stage first minimizes E[cost]=Σ(Πpⱼ)cᵢ; rejecting
 *       on a violated necessary constraint (plausibility→0 < Chow threshold) is Bayes-optimal.
 *
 * KEY PAPERS:
 *   • Buckingham, E. (1914). On Physically Similar Systems. Phys. Rev. 4(4):345–376 — Π-theorem / units.
 *   • Moore, R. E. (1966). Interval Analysis. Prentice-Hall — rigorous enclosures / range.
 *   • Hoare, C. A. R. (1969). An Axiomatic Basis for Computer Programming. CACM 12(10):576–580 — {P}S{Q}.
 *   • Chow, C. K. (1970). On Optimum Recognition Error and Reject Tradeoff. IEEE IT 16(1):41–46 — Bayes reject.
 *   • Viola, P. & Jones, M. (2001). Rapid Object Detection… Boosted Cascade. CVPR — cheap-stage-first cost ordering.
 *   • Rondon, Kawaguchi & Jhala (2008). Liquid Types. PLDI — decidable refinement predicates / format.
 *
 * THE ONE LAW it obeys: "no organ writes its own success criterion." The deliverable's
 *   PRODUCER does NOT author its own acceptance criterion — the prescription does. The
 *   gate only CHECKS the compiled contract deterministically. Any model involvement is
 *   UPSTREAM and OFFLINE (compiling the NL prescription into the Constraint[]); the
 *   VERDICT here holds NO model tokens.
 *
 * EXTRACTED FROM: packages/core/src/acceptance-verifier.ts (verifyAcceptance: range +
 *   command/run) — generalized to the grounded constraint set (range / units / format /
 *   type / exact / run) with fail-closed semantics and no-short-circuit full diagnosis.
 *
 * INVARIANTS:
 *   • Deterministic verdict (no model). A thin `run` predicate is injected by the caller
 *     for custom decidable checks; the gate never calls a model itself.
 *   • SOUND: a constraint that throws / is non-evaluable / missing counts as a VIOLATION
 *     in fail-closed mode (default) — never a silent pass.
 *   • NO SHORT-CIRCUIT: every constraint is evaluated and ALL violations are collected so
 *     the caller gets the full diagnosis to fix in one pass.
 *   • PURE module: no benchmark/bridge glue; importable by the org, the bridge, any society.
 * ─────────────────────────────────────────────────────────────────────────────
 */

/**
 * @typedef {Object} RangeConstraint        interval membership (Sunaga/Moore)
 * @property {'range'} kind
 * @property {string} path                  dotted path into the deliverable
 * @property {number} min
 * @property {number} max
 * @property {boolean} [closed]             default true ([min,max]); false ⇒ open (min,max)
 * @property {boolean} [integer]            require an integer value
 * @property {string} [label]
 *
 * @typedef {Object} UnitsConstraint        dimensional homogeneity (Buckingham/Bridgman)
 * @property {'units'} kind
 * @property {string} path                  dotted path to the declared unit/dimension string
 * @property {string} expected             the prescribed unit/dimension token (exact match)
 * @property {string} [label]
 *
 * @typedef {Object} FormatConstraint        refinement type {v | φ} (regex / enum)
 * @property {'format'} kind
 * @property {string} path
 * @property {string|RegExp} [pattern]      regex the (stringified) value must match
 * @property {ReadonlyArray<unknown>} [enum] the value must be one of these
 * @property {string} [label]
 *
 * @typedef {Object} TypeConstraint
 * @property {'type'} kind
 * @property {string} path
 * @property {'number'|'integer'|'string'|'boolean'|'array'|'object'} jsType
 * @property {boolean} [finite]             for number/integer: require Number.isFinite
 * @property {string} [label]
 *
 * @typedef {Object} ExactConstraint         the exact-prescribed offering (Mīmāṃsā vidhi)
 * @property {'exact'} kind
 * @property {string} path
 * @property {unknown} value                deep-equal prescribed value
 * @property {string} [label]
 *
 * @typedef {Object} RunConstraint           injected decidable predicate (re-checksum, re-parse)
 * @property {'run'} kind
 * @property {(deliverable:unknown)=>({ok:boolean,detail?:string}|Promise<{ok:boolean,detail?:string}>)} run
 * @property {string} label
 *
 * @typedef {RangeConstraint|UnitsConstraint|FormatConstraint|TypeConstraint|ExactConstraint|RunConstraint} Constraint
 *
 * @typedef {Object} GateResult
 * @property {boolean} accepted             true ⇔ violations is empty
 * @property {string[]} violations          specific, actionable reasons (empty ⇒ pass-through)
 * @property {number} gatedAtMs             wall-clock cost of the gate (cost-cascade telemetry)
 */

/** Resolve a dotted path into the deliverable; returns the SENTINEL when any hop is absent. */
const MISSING = Symbol("missing");
function valueAtPath(obj, path) {
  return String(path)
    .split(".")
    .reduce((acc, key) => {
      if (acc !== null && acc !== undefined && typeof acc === "object" && key in acc) {
        return acc[key];
      }
      // array index support
      if (Array.isArray(acc) && /^\d+$/.test(key) && Number(key) < acc.length) {
        return acc[Number(key)];
      }
      return MISSING;
    }, obj);
}

/** Structural deep equality (order-sensitive for arrays, key-set-sensitive for objects). */
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => k in b && deepEqual(a[k], b[k]));
}

function jsTypeOf(v) {
  if (Array.isArray(v)) return "array";
  if (v === null) return "null";
  return typeof v; // number|string|boolean|object|undefined|function|...
}

/** Evaluate ONE constraint deterministically. Returns a violation string or null. fail-closed. */
function evalConstraint(deliverable, c, failClosed) {
  const label = (c && c.label) || (c && c.path) || (c && c.kind) || "constraint";
  const fail = (msg) => `${label}: ${msg}`;

  if (!c || typeof c !== "object" || typeof c.kind !== "string") {
    return failClosed ? fail("malformed constraint (no kind)") : null;
  }

  switch (c.kind) {
    case "range": {
      const raw = valueAtPath(deliverable, c.path);
      if (raw === MISSING) return failClosed ? fail(`missing path — expected a number in [${c.min}, ${c.max}]`) : null;
      const num = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(num)) {
        return fail(`missing or non-numeric (got ${safeJson(raw)}) — expected a number in [${c.min}, ${c.max}]`);
      }
      if (c.integer && !Number.isInteger(num)) {
        return fail(`${num} is not an integer (prescribed integer in [${c.min}, ${c.max}])`);
      }
      const closed = c.closed !== false;
      const out = closed ? num < c.min || num > c.max : num <= c.min || num >= c.max;
      if (out) {
        const lo = closed ? "[" : "(";
        const hi = closed ? "]" : ")";
        return fail(`${num} is outside the plausible range ${lo}${c.min}, ${c.max}${hi} — the method/units are likely wrong (e.g. a conversion was not applied)`);
      }
      return null;
    }

    case "units": {
      const raw = valueAtPath(deliverable, c.path);
      if (raw === MISSING) return failClosed ? fail(`missing unit — expected dimension "${c.expected}"`) : null;
      const got = typeof raw === "string" ? raw.trim() : String(raw);
      if (got !== String(c.expected)) {
        return fail(`unit "${got}" ≠ prescribed "${c.expected}" — dimensionally non-homogeneous, provably wrong`);
      }
      return null;
    }

    case "format": {
      const raw = valueAtPath(deliverable, c.path);
      if (raw === MISSING) return failClosed ? fail("missing value for format check") : null;
      if (Array.isArray(c.enum)) {
        if (!c.enum.some((e) => deepEqual(e, raw))) {
          return fail(`${safeJson(raw)} is not one of the prescribed values ${safeJson(c.enum)}`);
        }
      }
      if (c.pattern !== undefined) {
        let re;
        try {
          re = c.pattern instanceof RegExp ? c.pattern : new RegExp(c.pattern);
        } catch (err) {
          return fail(`invalid format pattern — ${errMsg(err)}`);
        }
        const s = typeof raw === "string" ? raw : safeJson(raw);
        if (!re.test(s)) {
          return fail(`"${s}" does not match the prescribed format ${re}`);
        }
      }
      return null;
    }

    case "type": {
      const raw = valueAtPath(deliverable, c.path);
      if (raw === MISSING) return failClosed ? fail(`missing value — expected type ${c.jsType}`) : null;
      const t = jsTypeOf(raw);
      if (c.jsType === "integer") {
        if (typeof raw !== "number" || !Number.isInteger(raw)) {
          return fail(`expected integer, got ${t} (${safeJson(raw)})`);
        }
      } else if (t !== c.jsType) {
        return fail(`expected ${c.jsType}, got ${t} (${safeJson(raw)})`);
      }
      if ((c.jsType === "number" || c.jsType === "integer") && c.finite && !Number.isFinite(raw)) {
        return fail(`expected a finite number, got ${safeJson(raw)}`);
      }
      return null;
    }

    case "exact": {
      const raw = valueAtPath(deliverable, c.path);
      if (raw === MISSING) return failClosed ? fail(`missing value — expected exactly ${safeJson(c.value)}`) : null;
      if (!deepEqual(raw, c.value)) {
        return fail(`${safeJson(raw)} ≠ exactly-prescribed ${safeJson(c.value)} (vidhi/doṣa: one mismatch voids the offering)`);
      }
      return null;
    }

    case "run":
      // handled asynchronously by the caller loop (see acceptanceGate); kept here for completeness
      return null;

    default:
      return failClosed ? fail(`unknown constraint kind "${c.kind}"`) : null;
  }
}

function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
function errMsg(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * acceptanceGate — run ALL constraints against the deliverable. Pure-deterministic for
 * range/units/format/type/exact; `run` constraints await their injected predicate. The
 * deliverable is ACCEPTED only if EVERY constraint passes. No short-circuit: all
 * violations are collected. Fail-closed by default (non-evaluable ⇒ violation).
 *
 * @param {unknown} deliverable
 * @param {ReadonlyArray<Constraint>} constraints
 * @param {{ mode?: 'fail-closed'|'warn' }} [opts]
 * @returns {Promise<GateResult>}  always a Promise (may contain async `run` checks)
 */
export async function acceptanceGate(deliverable, constraints, opts = {}) {
  const started = Date.now();
  const failClosed = opts.mode !== "warn";
  const list = Array.isArray(constraints) ? constraints : [];
  /** @type {string[]} */
  const violations = [];

  for (const c of list) {
    if (c && c.kind === "run") {
      const label = c.label || "run";
      let outcome;
      try {
        outcome = await c.run(deliverable);
      } catch (err) {
        outcome = { ok: false, detail: `check threw: ${errMsg(err)}` };
      }
      if (!outcome || outcome.ok !== true) {
        violations.push(`${label}: FAILED${outcome && outcome.detail ? ` — ${outcome.detail}` : ""}`);
      }
      continue;
    }
    const v = evalConstraint(deliverable, c, failClosed);
    if (v !== null) violations.push(v);
  }

  return {
    accepted: violations.length === 0,
    violations,
    gatedAtMs: Date.now() - started,
  };
}

/**
 * Render violations into an actionable feedback block to hand back to the solver loop
 * before it re-attempts (mirrors the extracted acceptanceFeedback).
 * @param {GateResult} result
 * @returns {string}
 */
export function acceptanceFeedback(result) {
  if (!result || result.accepted) return "";
  const lines = result.violations.map((v) => `  • ${v}`);
  return `DELIVERABLE REJECTED by the acceptance gate (own-scope Enforcer) — fix EACH of these and re-verify before finalizing:\n${lines.join("\n")}\n`;
}

export { valueAtPath, deepEqual };
export default acceptanceGate;

// ─────────────────────────────────────────────────────────────────────────────
// SELF-TEST — proves the PRINCIPLE: a fluent foreign-scope (right magnitude / WRONG
// units, out-of-range, wrong format, wrong exact record) is REJECTED, while the
// conformant own-scope offering is ACCEPTED; and SOUNDNESS — a missing/non-evaluable
// constraint fails CLOSED (never a silent pass). Run: `node acceptance-gate.mjs`
// ─────────────────────────────────────────────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  let passed = 0;
  let failed = 0;
  const check = (name, cond) => {
    if (cond) {
      passed++;
      console.log(`  ok  — ${name}`);
    } else {
      failed++;
      console.error(`  FAIL — ${name}`);
    }
  };

  await (async () => {
    // (A) RANGE: the Raman bug — a fit on the RAW axis (3745) is outside the Raman-shift range → REJECT.
    const ramanWrong = await acceptanceGate({ x0: 3745 }, [
      { kind: "range", path: "x0", min: 100, max: 3500, label: "Raman shift x0 (cm^-1)" },
    ]);
    check("out-of-range value REJECTED (Raman raw-axis fit)", ramanWrong.accepted === false && ramanWrong.violations.length === 1);

    // and the conformant value (after the conversion) is ACCEPTED.
    const ramanRight = await acceptanceGate({ x0: 1580 }, [
      { kind: "range", path: "x0", min: 100, max: 3500, label: "Raman shift x0 (cm^-1)" },
    ]);
    check("in-range value ACCEPTED", ramanRight.accepted === true && ramanRight.violations.length === 0);

    // (B) UNITS: right magnitude, WRONG units (the bhayāvaha foreign-scope / Mars Climate Orbiter) → REJECT.
    const wrongUnits = await acceptanceGate({ value: 17, unit: "lbf·s" }, [
      { kind: "units", path: "unit", expected: "N·s", label: "impulse unit" },
    ]);
    check("wrong units REJECTED (dimensionally non-homogeneous)", wrongUnits.accepted === false);
    const rightUnits = await acceptanceGate({ value: 17, unit: "N·s" }, [
      { kind: "units", path: "unit", expected: "N·s", label: "impulse unit" },
    ]);
    check("correct units ACCEPTED", rightUnits.accepted === true);

    // (C) FORMAT: prescribed "City, City" / enum / nearest-1000 string class.
    const wrongFormat = await acceptanceGate({ answer: "Paris-London" }, [
      { kind: "format", path: "answer", pattern: /^[A-Za-z ]+, [A-Za-z ]+$/, label: "answer must be 'City, City'" },
    ]);
    check("wrong format REJECTED", wrongFormat.accepted === false);
    const rightFormat = await acceptanceGate({ answer: "Paris, London" }, [
      { kind: "format", path: "answer", pattern: /^[A-Za-z ]+, [A-Za-z ]+$/, label: "answer must be 'City, City'" },
    ]);
    check("right format ACCEPTED", rightFormat.accepted === true);

    const enumBad = await acceptanceGate({ label: "maybe" }, [
      { kind: "format", path: "label", enum: ["yes", "no"], label: "verdict enum" },
    ]);
    check("value not in enum REJECTED", enumBad.accepted === false);

    // (D) TYPE: prescribed integer, got a float → REJECT.
    const typeBad = await acceptanceGate({ n: 3.5 }, [
      { kind: "type", path: "n", jsType: "integer", label: "count must be integer" },
    ]);
    check("non-integer REJECTED for integer type", typeBad.accepted === false);

    // (E) EXACT: wrong prescribed record (right number, WRONG record) → REJECT; right ⇒ ACCEPT.
    const exactBad = await acceptanceGate({ id: "ABC-002" }, [
      { kind: "exact", path: "id", value: "ABC-001", label: "record id" },
    ]);
    check("wrong exact record REJECTED", exactBad.accepted === false);
    const exactGood = await acceptanceGate({ id: "ABC-001" }, [
      { kind: "exact", path: "id", value: "ABC-001", label: "record id" },
    ]);
    check("right exact record ACCEPTED", exactGood.accepted === true);

    // (F) SOUNDNESS / fail-closed: a missing path is a VIOLATION, never a silent pass.
    const missing = await acceptanceGate({}, [
      { kind: "range", path: "x0", min: 0, max: 10, label: "x0" },
    ]);
    check("missing path fails CLOSED (sound)", missing.accepted === false);
    // ...but in warn mode a missing non-evaluable constraint does NOT block.
    const missingWarn = await acceptanceGate({}, [
      { kind: "range", path: "x0", min: 0, max: 10, label: "x0" },
    ], { mode: "warn" });
    check("missing path passes in warn mode", missingWarn.accepted === true);

    // (G) NO SHORT-CIRCUIT: all violations collected in one pass for full diagnosis.
    const multi = await acceptanceGate({ x0: 9999, unit: "wrong" }, [
      { kind: "range", path: "x0", min: 0, max: 100, label: "x0" },
      { kind: "units", path: "unit", expected: "Hz", label: "unit" },
    ]);
    check("all violations collected (no short-circuit)", multi.accepted === false && multi.violations.length === 2);

    // (H) RUN: injected decidable predicate (re-checksum) — fail-closed when it throws.
    const runThrow = await acceptanceGate({ csv: "a,b" }, [
      { kind: "run", label: "checksum", run: () => { throw new Error("parse error"); } },
    ]);
    check("injected run that throws fails CLOSED", runThrow.accepted === false && /checksum: FAILED/.test(runThrow.violations[0]));
    const runOk = await acceptanceGate({ sum: 42 }, [
      { kind: "run", label: "checksum", run: (d) => ({ ok: d.sum === 42 }) },
    ]);
    check("injected run that passes ACCEPTS", runOk.accepted === true);

    // (I) feedback rendering is actionable and empty on accept.
    check("acceptanceFeedback empty on accept", acceptanceFeedback(rightUnits) === "");
    check("acceptanceFeedback lists violations on reject", acceptanceFeedback(multi).includes("•"));

    console.log(`\nacceptance-gate self-test: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  })();
}
