import { describe, expect, it } from "vitest";
import {
  admissionProbeInputs, admissionProbeSettled, judgeAdmissionProbe, testsPinInputDependence,
  type AdmissionProbeInput, type AdmissionProbeObservation,
} from "./forge-admission-probe.js";

function observations(a: unknown, b: unknown): { probe: AdmissionProbeInput; observation: AdmissionProbeObservation }[] {
  return [a, b].map((value, index) => ({
    probe: { input: { n: index + 1 }, source: "declared" }, observation: { kind: "value", value },
  }));
}
function compare(a: unknown, b: unknown) {
  const observed = observations(a, b);
  return { verdict: judgeAdmissionProbe(observed, []), settled: admissionProbeSettled(observed, []) };
}
function withInheritedToJSON<T>(toJSON: () => unknown, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
  try {
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, writable: true, value: toJSON });
    return run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "toJSON");
    else Object.defineProperty(Object.prototype, "toJSON", previous);
  }
}

const first = () => "first";
const second = () => "second";
describe("NO-PROTO-6: admission keys only stringify JSON primitives", () => {
  it.each([
    ["function", first, second],
    ["nested function", { result: [first] }, { result: [second] }],
    ["symbol", Symbol("first"), Symbol("second")],
    ["nested symbol", { result: [Symbol("first")] }, { result: [Symbol("second")] }],
    ["JSON object", { z: [1, null, false], a: "first" }, { a: "second", z: [1, null, false] }],
  ])("keeps distinct %s outputs distinct with an inherited constant hook", (_label, a, b) => {
    const clean = compare(a, b);
    expect(clean).toEqual({ verdict: null, settled: true });
    let called = 0;
    const polluted = withInheritedToJSON(() => { called += 1; return "same"; }, () => compare(a, b));
    expect(polluted).toEqual(clean);
    expect(called).toBe(0);
  });

  it.each([
    ["function source", () => 1, () => 1],
    ["symbol description", Symbol("same"), Symbol("same")],
    ["nested function", { result: [first] }, { result: [first] }],
    ["JSON insertion order", { z: [1, null, false], a: "same" }, { a: "same", z: [1, null, false] }],
  ])("preserves equal %s keys with an inherited changing hook", (_label, a, b) => {
    const clean = compare(a, b);
    expect(clean.verdict).toContain("output does not depend on input");
    expect(clean.settled).toBe(false);
    let called = 0;
    const polluted = withInheritedToJSON(() => ++called, () => compare(a, b));
    expect(polluted).toEqual(clean);
    expect(called).toBe(0);
  });

  it.each([1n, { result: [1n] }])("keeps bigint refusal, including nested leaves, without invoking a hook (%s)", (value) => {
    expect(() => compare(value, value)).toThrow(TypeError);
    expect(() => compare(value, value)).toThrow("Do not know how to serialize a BigInt");
    let called = 0;
    expect(() => withInheritedToJSON(() => { called += 1; return "rewritten"; }, () => compare(value, value))).toThrow(TypeError);
    expect(called).toBe(0);
  });

  it("keeps JSON input deduplication and own expected-value comparisons unchanged", () => {
    const inputs = () => admissionProbeInputs({}, [
      { name: "one", input: { a: 1, b: [false, null, "x"] }, assertion: "equals", expected: 1 },
      { name: "same", input: { b: [false, null, "x"], a: 1 }, assertion: "equals", expected: 1 },
    ], () => ({ a: 1, b: [false, null, "x"] }));
    const pins = () => testsPinInputDependence([
      { name: "one", input: { n: 1 }, assertion: "equals", expected: { answer: 1 } },
      { name: "two", input: { n: 2 }, assertion: "equals", expected: { answer: 2 } },
    ]);
    expect(inputs()).toHaveLength(1);
    expect(pins()).toBe(true);
    const clean = { inputs: inputs(), pins: pins() };
    expect(withInheritedToJSON(() => { throw new Error("must not serialize an object"); }, () => ({ inputs: inputs(), pins: pins() }))).toEqual(clean);
    expect(compare(1, "1")).toEqual({ verdict: null, settled: true });
    expect(compare(true, false)).toEqual({ verdict: null, settled: true });
  });
});
