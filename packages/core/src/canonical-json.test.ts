import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import { stableJson } from "./audit-chain-digest.js";

/** Verbatim copy of the pre-fix implementation: the reference for "existing chains still verify". */
function legacyStableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${value.map((i) => legacyStableJson(i)).join(",")}]`;
  const r = value as Record<string, unknown>;
  return `{${Object.keys(r).filter((k) => r[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${legacyStableJson(r[k])}`).join(",")}}`;
}

function rng(seed: number) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function randomValue(r: () => number, depth: number): unknown {
  const k = Math.floor(r() * (depth > 3 ? 6 : 8));
  switch (k) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return Math.floor((r() - 0.5) * 1e6) / (r() < 0.5 ? 1 : 1000);
    case 3: return ["", "a", "é", " ", "quote\"back\\slash", "\n\t", "😀", "zz"][Math.floor(r() * 8)];
    case 4: return r() * 1e21 * (r() < 0.5 ? -1 : 1);
    case 5: return 1e-7 * r();
    case 6: return Array.from({ length: Math.floor(r() * 4) }, () => randomValue(r, depth + 1));
    default: {
      const o: Record<string, unknown> = {};
      for (let i = 0; i < Math.floor(r() * 5); i++) o[["b", "a", "Z", "é", "10", "2", "k"][Math.floor(r() * 7)] + (r() < 0.3 ? "x" : "")] = r() < 0.1 ? undefined : randomValue(r, depth + 1);
      return o;
    }
  }
}

describe("canonicalJson (RFC 8785 style)", () => {
  it("is byte-identical to the legacy form for 5,000 random values the legacy form rendered validly", () => {
    const r = rng(42);
    for (let i = 0; i < 5000; i++) {
      const v = randomValue(r, 0);
      const legacy = legacyStableJson(v);
      expect(canonicalJson(v)).toBe(legacy);
      expect(() => JSON.parse(canonicalJson(v))).not.toThrow();
    }
  });
  it("existing hash chains still verify: a fixture chain built with the legacy form re-hashes identically", () => {
    const events = [{ seq: 0, type: "start", at: "2026-01-01T00:00:00Z", data: { b: 2, a: [1, 2, { z: null, y: "é" }] } }, { seq: 1, type: "tool", at: "x", data: { ok: true, n: -0, big: 1e21, small: 1e-7 } }];
    let prevLegacy = "genesis";
    let prevNew = "genesis";
    for (const e of events) {
      prevLegacy = createHash("sha256").update(legacyStableJson({ ...e, prev: prevLegacy })).digest("hex");
      prevNew = sha256Hex(stableJson({ ...e, prev: prevNew }));
      expect(prevNew).toBe(prevLegacy);
    }
  });
  it("renders undefined array slots as null (legacy emitted invalid [1,,null])", () => {
    expect(canonicalJson({ a: [1, undefined, null] })).toBe('{"a":[1,null,null]}');
    expect(JSON.parse(canonicalJson({ a: [1, undefined, null] }))).toEqual({ a: [1, null, null] });
  });
  it("drops undefined/function/symbol object members instead of emitting 'key:undefined'", () => {
    expect(canonicalJson({ a: undefined, b: () => 1, c: Symbol("s"), d: 1 })).toBe('{"d":1}');
    expect(canonicalJson([() => 1, Symbol("s")])).toBe("[null,null]");
  });
  it("NaN, Infinity -> null; -0 -> 0; nested arrays and key order are canonical", () => {
    expect(canonicalJson([NaN, Infinity, -Infinity, -0])).toBe("[null,null,null,0]");
    expect(canonicalJson({ b: [[1, [2]], []], a: {} })).toBe('{"a":{},"b":[[1,[2]],[]]}');
    expect(canonicalJson({ "\uD83D\uDE00": 1, "\uFF5E": 2 })).toBe('{"\uD83D\uDE00":1,"\uFF5E":2}'); // UTF-16 code-unit order
  });
  it("throws a named TypeError on cycles and BigInt, never a stack overflow", () => {
    const a: Record<string, unknown> = {};
    a["self"] = a;
    expect(() => canonicalJson(a)).toThrow(/circular/i);
    const arr: unknown[] = [];
    arr.push(arr);
    expect(() => canonicalJson(arr)).toThrow(/circular/i);
    expect(() => canonicalJson({ n: 1n })).toThrow(TypeError);
  });
  it("a shared (non-cyclic) reference is not mistaken for a cycle", () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: [shared, shared] })).toBe('{"a":{"x":1},"b":[{"x":1},{"x":1}]}');
  });
  it("stableJson is canonicalJson (one implementation)", () => {
    expect(stableJson).toBe(canonicalJson);
  });
});
