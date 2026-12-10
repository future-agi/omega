import { describe, expect, it } from "vitest";
import { stableKey } from "./forge-admission-key.js";
import {
  admissionProbeSettled, judgeAdmissionProbe,
  type AdmissionProbeInput, type AdmissionProbeObservation,
} from "./forge-admission-probe.js";

function compare(a: unknown, b: unknown) {
  const observed: { probe: AdmissionProbeInput; observation: AdmissionProbeObservation }[] = [a, b].map((value, index) => ({
    probe: { input: { n: index + 1 }, source: "declared" }, observation: { kind: "value", value },
  }));
  return { verdict: judgeAdmissionProbe(observed, []), settled: admissionProbeSettled(observed, []) };
}
function withPrototypeField<T>(prototype: object, key: PropertyKey, value: unknown, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(prototype, key);
  try {
    Object.defineProperty(prototype, key, { configurable: true, writable: true, value });
    return run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(prototype, key);
    else Object.defineProperty(prototype, key, previous);
  }
}
const first = () => "first";
const second = () => "second";
const wraps: readonly [string, (value: unknown) => unknown][] = [
  ["top-level", (value) => value], ["nested", (value) => ({ result: [value] })],
];

describe("NO-PROTO-6 round 2: conversion hooks and own array indices", () => {
  it.each(wraps)("ignores constant/changing inherited function conversion hooks (%s)", (_label, wrap) => {
    const equal = compare(wrap(first), wrap(first));
    const distinct = compare(wrap(first), wrap(second));
    expect(equal.verdict).toContain("output does not depend on input");
    expect(equal.settled).toBe(false);
    expect(distinct).toEqual({ verdict: null, settled: true });
    for (const [prototype, key] of [[Object.prototype, Symbol.toPrimitive], [Function.prototype, "toString"]] as const) {
      let calls = 0;
      const changed = withPrototypeField(prototype, key, () => ++calls, () => compare(wrap(first), wrap(first)));
      expect(changed).toEqual(equal);
      expect(calls).toBe(0);
      const collapsed = withPrototypeField(prototype, key, () => { calls += 1; return "constant"; }, () => compare(wrap(first), wrap(second)));
      expect(collapsed).toEqual(distinct);
      expect(calls).toBe(0);
    }
  });

  it.each(wraps)("does not read even a throwing inherited toPrimitive getter (%s)", (_label, wrap) => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, Symbol.toPrimitive);
    const clean = compare(wrap(first), wrap(second));
    let reads = 0;
    let polluted: ReturnType<typeof compare> | undefined;
    try {
      Object.defineProperty(Object.prototype, Symbol.toPrimitive, { configurable: true, get() {
        reads += 1;
        throw new Error("must not consult inherited conversion");
      } });
      polluted = compare(wrap(first), wrap(second));
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, Symbol.toPrimitive);
      else Object.defineProperty(Object.prototype, Symbol.toPrimitive, previous);
    }
    expect(polluted).toEqual(clean);
    expect(reads).toBe(0);
  });

  it.each(wraps)("retains symbol comparison and bigint refusal without prototype conversion (%s)", (_label, wrap) => {
    const a = Symbol("a");
    const b = Symbol("b");
    const clean = compare(wrap(a), wrap(b));
    expect(clean).toEqual({ verdict: null, settled: true });
    let calls = 0;
    const hook = () => { calls += 1; throw new Error("must not convert"); };
    const polluted = withPrototypeField(Object.prototype, Symbol.toPrimitive, hook, () => compare(wrap(a), wrap(b)));
    expect(polluted).toEqual(clean);
    expect(() => withPrototypeField(Object.prototype, Symbol.toPrimitive, hook, () => compare(wrap(1n), wrap(1n))))
      .toThrow("Do not know how to serialize a BigInt");
    expect(calls).toBe(0);
  });

  // Round-3 contract replaces these three hook-fidelity expectations with fail-closed own-data keys.
  it.each(wraps)("refuses a function's own toJSON, clean and polluted (%s)", (_label, wrap) => {
    let ownCalls = 0;
    const make = (value: string) => Object.assign(() => 0, { toJSON: () => { ownCalls += 1; return { answer: value }; } });
    const a = make("first");
    const b = make("second");
    const clean = compare(wrap(a), wrap(b));
    expect(clean.verdict).toContain("non-canonical observation: own conversion hook");
    expect(clean.settled).toBe(false);
    expect(compare(wrap(a), wrap(make("first")))).toEqual(clean);
    let inheritedCalls = 0;
    const inheritedHook = () => { inheritedCalls += 1; return "polluted"; };
    expect(withPrototypeField(Object.prototype, "toJSON", inheritedHook, () => compare(wrap(a), wrap(b)))).toEqual(clean);
    expect(ownCalls).toBe(0);
    expect(inheritedCalls).toBe(0);
  });

  it("refuses a function hook getter without reading it and ignores a base hook", () => {
    let reads = 0;
    const value = () => 0;
    Object.defineProperty(value, "toJSON", { get() { reads += 1; return () => "declared"; } });
    expect(() => stableKey(value)).toThrow("non-canonical observation: own conversion hook");
    expect(reads).toBe(0);
    const based = () => 0;
    const source = stableKey(based);
    Object.setPrototypeOf(based, { toJSON: () => { reads += 1; return "declared"; } });
    expect(stableKey(based)).toBe(source);
    expect(reads).toBe(0);
  });

  it("refuses own hooks regardless of their result instead of applying JSON hook semantics", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    for (const result of [{ missing: undefined, z: [undefined, , () => 0] }, undefined, cyclic]) {
      let calls = 0;
      const value = Object.assign(() => 0, { toJSON: () => { calls += 1; return result; } });
      const refusal = () => expect(() => stableKey(value)).toThrow("non-canonical observation: own conversion hook");
      refusal();
      withPrototypeField(Object.prototype, "1", "inherited", refusal);
      withPrototypeField(Object.prototype, "toJSON", () => "inherited", refusal);
      expect(calls).toBe(0);
    }
  });

  it.each(wraps)("never fills array holes from Object.prototype or Array.prototype (%s)", (_label, wrap) => {
    const sparse = [, 1];
    const dense = [7, 1];
    const clean = compare(wrap(sparse), wrap(dense));
    expect(clean).toEqual({ verdict: null, settled: true });
    for (const prototype of [Object.prototype, Array.prototype]) {
      expect(withPrototypeField(prototype, "0", 7, () => compare(wrap(sparse), wrap(dense)))).toEqual(clean);
    }
    const equal = compare(wrap(sparse), wrap([, 1]));
    expect(equal.verdict).toContain("output does not depend on input");
    expect(equal.settled).toBe(false);
    expect(withPrototypeField(Object.prototype, "0", 7, () => compare(wrap(sparse), wrap([, 1])))).toEqual(equal);
    expect(withPrototypeField(Object.prototype, "0", 99, () => compare(wrap(dense), wrap([7, 1]))))
      .toEqual(compare(wrap(dense), wrap([7, 1])));
  });

  it("distinguishes a hole from empty arrays and explicit undefined, null, or marker text", () => {
    const hole = new Array<unknown>(1);
    for (const own of [[], [undefined], [null], ["<hole>"]]) {
      expect(compare({ result: hole }, { result: own })).toEqual({ verdict: null, settled: true });
    }
  });

  it("skips inherited indices on a caller-defined array base and never invokes their getter", () => {
    let reads = 0;
    const sparse = [, 1];
    const prototype = Object.create(Array.prototype);
    Object.defineProperty(prototype, "0", { configurable: true, get() { reads += 1; return 7; } });
    Object.setPrototypeOf(sparse, prototype);
    const result = compare(sparse, [7, 1]);
    expect(result).toEqual({ verdict: null, settled: true });
    expect(reads).toBe(0);
  });
});
