import { describe, expect, it } from "vitest";
import { stableKey } from "./forge-admission-key.js";
import { admissionProbeSettled, judgeAdmissionProbe, type AdmissionProbeInput, type AdmissionProbeObservation } from "./forge-admission-probe.js";
import type { ForgedTest } from "./tool-forge-loop.js";

const wraps: readonly [string, (value: unknown) => unknown][] = [
  ["direct", (value) => value], ["nested", (value) => ({ result: [value] })],
];
function observations(value: unknown) {
  return [1, 2].map((n): { probe: AdmissionProbeInput; observation: AdmissionProbeObservation } => ({
    probe: { input: { n }, source: "declared" }, observation: { kind: "value", value },
  }));
}
function refusal(value: unknown, reason: string) {
  const observed = observations(value);
  // No-test and pinned-test early success paths must not bypass canonical validation.
  const pinned: ForgedTest[] = [
    { name: "one", input: { n: 1 }, assertion: "equals", expected: 1 },
    { name: "two", input: { n: 2 }, assertion: "equals", expected: 2 },
  ];
  for (const tests of [undefined, [], pinned]) {
    expect(judgeAdmissionProbe(observed, tests)).toContain(`admission probe: non-canonical observation: ${reason}`);
    expect(admissionProbeSettled(observed, tests)).toBe(false);
  }
}
function withInherited<T>(key: PropertyKey, value: unknown, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
  try {
    Object.defineProperty(Object.prototype, key, Object.assign(Object.create(null), { configurable: true, writable: true, value }));
    return run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, key);
    else Object.defineProperty(Object.prototype, key, Object.assign(Object.create(null), previous));
  }
}

describe("NO-PROTO-6 canonical own-data admission", () => {
  it.each(wraps)("refuses all own conversion-hook classes without calling them (%s)", (_label, wrap) => {
    for (const field of ["toJSON", Symbol.toPrimitive, "valueOf", "toString"]) {
      for (const make of [() => ({ answer: 1 }), () => [1], () => () => 0]) {
        let calls = 0;
        const value = make();
        Object.defineProperty(value, field, { value: () => { calls += 1; return "converted"; } });
        refusal(wrap(value), "own conversion hook");
        expect(calls).toBe(0);
      }
      // Mere presence is non-canonical; even a non-callable hook must not be silently ignored.
      refusal(wrap({ [field]: undefined, answer: 1 }), "own conversion hook");
    }
  });

  it.each(wraps)("refuses every boxed primitive class (%s)", (_label, wrap) => {
    for (const value of [Object(1), Object("x"), Object(false), Object(1n), Object(Symbol("x"))]) {
      refusal(wrap(value), "boxed primitive");
    }
  });

  it.each(wraps)("refuses accessor properties, including hidden/symbol fields, without reading them (%s)", (_label, wrap) => {
    for (const field of ["answer", "error", Symbol("hidden")]) {
      for (const enumerable of [true, false]) {
        let reads = 0;
        const value = Object.defineProperty({ kept: 1 }, field, { enumerable, get() { reads += 1; return 7; } });
        refusal(wrap(value), "accessor property");
        expect(reads).toBe(0);
      }
    }
    let writes = 0;
    const setterOnly = Object.defineProperty({ kept: 1 }, "answer", { set() { writes += 1; } });
    refusal(wrap(setterOnly), "accessor property");
    expect(writes).toBe(0);
  });

  it("refuses growth, shrinkage and key-deletion getters without their side effects", () => {
    for (const mutate of [(a: number[]) => a.push(3), (a: number[]) => { a.length = 0; }]) {
      const array = [1, 2];
      let reads = 0;
      Object.defineProperty(array, "0", { get() { reads += 1; mutate(array); return 1; } });
      refusal(array, "accessor property");
      expect(reads).toBe(0);
      expect(array.length).toBe(2);
    }
    const value: { a?: unknown; z?: number } = { z: 1 };
    let reads = 0;
    Object.defineProperty(value, "a", { enumerable: true, get() { reads += 1; delete value.z; return 1; } });
    const clean = judgeAdmissionProbe(observations(value), []);
    const polluted = withInherited("z", 99, () => judgeAdmissionProbe(observations(value), []));
    expect(polluted).toBe(clean);
    expect(clean).toContain("accessor property");
    expect(value.z).toBe(1);
    expect(reads).toBe(0);
  });

  it("snapshots the own array length once before reading index descriptors", () => {
    for (const shrink of [false, true]) {
      const target = [1, 2];
      let lengthReads = 0;
      const value = new Proxy(target, {
        getOwnPropertyDescriptor(object, key) {
          if (key === "length") lengthReads += 1;
          if (key === "0") {
            if (shrink) object.length = 1;
            else object.push(3);
          }
          return Object.getOwnPropertyDescriptor(object, key);
        },
      });
      expect(stableKey(value)).toBe(shrink ? "[1,<hole>]" : "[1,2]");
      expect(lengthReads).toBe(1);
    }
  });

  it.each(["object", "array"] as const)("uses descriptors, not inherited Proxy get traps, for %s keys", (kind) => {
    const target = kind === "object" ? { answer: 1 } : [1];
    const value = new Proxy(target, {});
    const expected = stableKey(value);
    let reads = 0;
    const trap = (object: object, key: PropertyKey, receiver: unknown) => {
      if (key === "answer" || key === "0") { reads += 1; return reads; }
      return Reflect.get(object, key, receiver);
    };
    const result = withInherited("get", trap, () => ({
      key: stableKey(value), verdict: judgeAdmissionProbe(observations(value), []), settled: admissionProbeSettled(observations(value), []),
    }));
    expect(result.key).toBe(expected);
    expect(result.verdict).toContain("output does not depend on input");
    expect(result.settled).toBe(false);
    expect(reads).toBe(0);
  });

  it("ignores inherited hooks on plain objects/arrays/functions and rejects own hooks before they return boxes", () => {
    const values = [{ a: 1 }, [1], () => 0];
    const expected = values.map(stableKey);
    let calls = 0;
    for (const field of ["toJSON", Symbol.toPrimitive, "valueOf", "toString"]) {
      const keys = withInherited(field, () => { calls += 1; return "polluted"; }, () => values.map(stableKey));
      expect(keys).toEqual(expected);
    }
    for (const box of [Object(0), Object("")]) {
      const value = Object.assign(() => 0, { toJSON: () => { calls += 1; return box; } });
      refusal(value, "own conversion hook");
    }
    expect(calls).toBe(0);
  });

  it("keeps equal-source functions, symbol descriptions, bigint throwing, and distinct primitive types", () => {
    const make = () => () => 0;
    expect(stableKey(make())).toBe(stableKey(make()));
    expect(stableKey(Symbol("same"))).toBe(stableKey(Symbol("same")));
    for (const value of [1n, [1n], { a: 1n }]) expect(() => stableKey(value)).toThrow("Do not know how to serialize a BigInt");
    const values = [null, "null", 1, "1", false, "false", undefined, "undefined", NaN, Infinity, -Infinity];
    expect(new Set(values.map(stableKey)).size).toBe(values.length);
    expect(new Set([[], new Array(1), [undefined], [null], ["<hole>"]].map(stableKey)).size).toBe(5);
    refusal(new Date(0), "non-plain object");
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    refusal(cycle, "cyclic data");
  });

  it("matches JSON.stringify byte-for-byte for plain JSON data in canonical key order", () => {
    const fixtures = [null, true, false, 0, -0, 1.25, 1e30, "quotes\"\n\\", [], {},
      [1, null, false, { a: "x", b: [2, 3] }], { a: { b: 1, c: [] }, z: [true] },
      Object.assign(Object.create(null), { a: 1, z: 2 })];
    for (const value of fixtures) expect(stableKey(value)).toBe(JSON.stringify(value));
    // Sorting is intentional, not a claim that raw insertion-order JSON text is canonical.
    // JSON's sorted property-list replacer supplies an independent reference, including numeric keys.
    const unordered = { z: [{ "2": 2, "10": 10, a: 1 }], a: { z: 3, a: 4 } };
    expect(stableKey(unordered)).toBe(JSON.stringify(unordered, ["10", "2", "a", "z"]));
    expect(stableKey(unordered)).toBe(stableKey({ a: { a: 4, z: 3 }, z: [{ a: 1, "10": 10, "2": 2 }] }));
  });
});
