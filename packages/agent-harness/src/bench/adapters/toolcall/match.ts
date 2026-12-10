// Toolcall grader — one concern: PURE, deterministic scoring of a recorded call sequence against an
// expected one. No I/O, no clock, no model — this is the grader, so it is exhaustively unit-tested.
//
// Argument comparison works on already-parsed JSON objects (no AST): canonical deep equality with
// key-order-independent objects, order-sensitive arrays, and Number()-normalized numbers. Per-key
// match modes let a task tolerate model latitude ("subset"/"any") where the task doesn't pin a value.

import type { ArgMatchMode, ToolcallExpectedCall } from "./dataset.js";

/** One recorded tool call — what a stub captured (callId already stripped by the recorder). */
export interface CallRecord {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface SequenceMatchOptions {
  /** Default true: recorded calls must match `expected` positionally / as an in-order subsequence. */
  readonly orderMatters?: boolean;
  /** Default false: recorded calls beyond `expected` fail; true tolerates them (subsequence / superset). */
  readonly allowExtraCalls?: boolean;
  /** Valid tool names for the task; a recorded call outside this set is always a "hallucinated tool" fail. */
  readonly toolNames?: readonly string[];
}

export interface SequenceMatchResult {
  readonly pass: boolean;
  readonly mismatches: string[];
}

/**
 * Deep structural equality with canonical semantics:
 *  - numbers compared via Number() normalization (1 and 1.0 are equal, -0 and 0 are equal);
 *  - objects compared key-order-independently (keys are set-compared);
 *  - arrays compared position-sensitively.
 */
export function canonicalEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Number(a) === Number(b);
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr || bArr) {
    if (!aArr || !bArr || a.length !== b.length) return false;
    return a.every((value, i) => canonicalEqual(value, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao).sort();
  const bk = Object.keys(bo).sort();
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    if (ak[i] !== bk[i]) return false;
  }
  return ak.every((key) => canonicalEqual(ao[key], bo[key]));
}

/**
 * "subset" containment: an expected OBJECT must be recursively contained in the actual value (every
 * expected key present and contained); arrays and primitives fall back to full canonical equality.
 */
function subsetContained(actual: unknown, expected: unknown): boolean {
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    const ao = actual as Record<string, unknown>;
    const eo = expected as Record<string, unknown>;
    return Object.keys(eo).every(
      (key) => Object.prototype.hasOwnProperty.call(ao, key) && subsetContained(ao[key], eo[key])
    );
  }
  return canonicalEqual(actual, expected);
}

/**
 * Match one call's arguments against the expected arguments, per-key:
 *  - "exact" (default): the key exists and its value canonically equals the expected value;
 *  - "subset": the expected value is canonically contained in the actual value;
 *  - "any": the key merely has to be present (value ignored).
 * Every expected key must satisfy its mode. Actual keys NOT in `expected` are allowed — models
 * legitimately add optional parameters, and pinning their absence would grade tool-selection on noise.
 */
export function matchArguments(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
  argMatch?: Record<string, ArgMatchMode>
): boolean {
  for (const key of Object.keys(expected)) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    const mode: ArgMatchMode = argMatch?.[key] ?? "exact";
    if (mode === "any") continue;
    if (mode === "subset") {
      if (!subsetContained(actual[key], expected[key])) return false;
    } else if (!canonicalEqual(actual[key], expected[key])) {
      return false;
    }
  }
  return true;
}

/**
 * Score a recorded call sequence against the expected one. Returns every mismatch found (not just the
 * first) so failure-pattern analysis has substance. A hallucinated tool (name outside the task's tool
 * set) is ALWAYS a mismatch, independent of ordering / extra-call policy.
 */
export function matchCallSequence(
  recorded: readonly CallRecord[],
  expected: readonly ToolcallExpectedCall[],
  options: SequenceMatchOptions = {}
): SequenceMatchResult {
  const orderMatters = options.orderMatters ?? true;
  const allowExtraCalls = options.allowExtraCalls ?? false;
  const mismatches: string[] = [];

  if (options.toolNames !== undefined) {
    const valid = new Set(options.toolNames);
    for (const call of recorded) {
      if (!valid.has(call.name)) {
        mismatches.push(`hallucinated tool "${call.name}" (not in task tools: ${[...valid].join(", ")})`);
      }
    }
  }

  const matches = (r: CallRecord, e: ToolcallExpectedCall): boolean =>
    r.name === e.name && matchArguments(r.arguments, e.arguments, e.argMatch);

  if (orderMatters && allowExtraCalls) {
    // expected must appear as an in-order subsequence of recorded (extras may sit between matches).
    let ri = 0;
    for (const e of expected) {
      let found = false;
      while (ri < recorded.length) {
        const r = recorded[ri];
        ri += 1;
        if (r !== undefined && matches(r, e)) {
          found = true;
          break;
        }
      }
      if (!found) mismatches.push(`expected call ${describe(e)} not found in order after prior matches`);
    }
  } else if (orderMatters) {
    // recorded must equal expected exactly: same length, positional match.
    if (recorded.length !== expected.length) {
      mismatches.push(`expected exactly ${expected.length} call(s), recorded ${recorded.length}`);
    }
    const n = Math.min(recorded.length, expected.length);
    for (let i = 0; i < n; i += 1) {
      const r = recorded[i];
      const e = expected[i];
      if (r !== undefined && e !== undefined && !matches(r, e)) {
        mismatches.push(`call ${i}: recorded ${describeRec(r)} does not match expected ${describe(e)}`);
      }
    }
  } else {
    // unordered multiset match: each expected consumes one distinct recorded call.
    const used = recorded.map(() => false);
    for (const e of expected) {
      const idx = recorded.findIndex((r, i) => used[i] !== true && matches(r, e));
      if (idx === -1) mismatches.push(`expected call ${describe(e)} had no matching recorded call`);
      else used[idx] = true;
    }
    if (!allowExtraCalls) {
      recorded.forEach((r, i) => {
        if (used[i] !== true) mismatches.push(`unexpected extra call ${describeRec(r)}`);
      });
    }
  }

  return { pass: mismatches.length === 0, mismatches };
}

function describe(call: ToolcallExpectedCall): string {
  return `${call.name}(${safeJson(call.arguments)})`;
}

function describeRec(call: CallRecord): string {
  return `${call.name}(${safeJson(call.arguments)})`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "<unserializable>";
  }
}
