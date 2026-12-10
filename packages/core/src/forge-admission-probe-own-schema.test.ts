import { describe, expect, it } from "vitest";
import { admissionProbeInputs, codeProbes, CODE_PROBE_REASON, MAX_CODE_PROBES_IN_PROCESS } from "./forge-admission-probe.js";
import { admissionProbePasses } from "./runtime-tool-forge.js";
import type { ForgedTest } from "./tool-forge-loop.js";
import type { JsonObject, JsonValue } from "./types.js";

function withInherited<T>(key: string, value: unknown, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
  try {
    Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value });
    return run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, key);
    else Object.defineProperty(Object.prototype, key, previous);
  }
}

// The existing forge-admission-real-inputs guarded-eval fixture and its single passing equals test.
const GUARDED_EVAL = "function run_js(input) { if (typeof input.code !== 'string') throw new Error('code must be a string'); return eval(input.code); }";
const evalImpl = new Function(`return (${GUARDED_EVAL})`)() as (input: JsonObject) => unknown;
const ADDS: ForgedTest = { name: "adds", input: { code: "1 + 1" }, assertion: "equals", expected: 2 };
const CODE_SCHEMA: JsonObject = { code: { type: "string" } };
const synthesizeCode = () => ({ code: "a" });
const synthesizeNumber = (_properties: JsonObject, seed: number) => ({ n: seed + 1 });

function probesFor(properties: JsonObject, input: JsonObject) {
  return codeProbes(properties, [], () => input, MAX_CODE_PROBES_IN_PROCESS);
}

describe("NO-PROTO-6 round 4: declared schema fields", () => {
  // At 4b09d12ea8 each pollution makes codeProbes empty and admissionProbePasses return null.
  it.each([["const", "1 + 1"], ["enum", ["1 + 1"]]] as const)("an inherited %s cannot suppress the guarded-eval code probes", (key, value) => {
    const check = () => ({
      count: codeProbes(CODE_SCHEMA, [ADDS], synthesizeCode, MAX_CODE_PROBES_IN_PROCESS).length,
      verdict: admissionProbePasses(evalImpl, CODE_SCHEMA, [ADDS]),
    });
    const clean = check();
    expect(clean.count).toBeGreaterThan(0);
    expect(clean.verdict).toBe(CODE_PROBE_REASON);
    const polluted = withInherited(key, value, check);
    expect(polluted).toEqual(clean);
  });

  it.each([
    ["properties", { source: { const: "fixed" } }, { program: { type: "object" } }, { program: { source: "1 + 1" } }],
    ["items", { enum: ["fixed"] }, { lines: { type: "array" } }, { lines: ["1 + 1"] }],
    ["source", { const: "fixed" }, { program: { type: "object", properties: {} } }, { program: { source: "1 + 1" } }],
  ] satisfies [string, JsonValue, JsonObject, JsonObject][])("ignores inherited nested schema selection through %s", (key, value, properties, input) => {
    const count = () => probesFor(properties, input).length;
    const clean = count();
    expect(clean).toBeGreaterThan(0);
    expect(withInherited(key, value, count)).toBe(clean);
  });

  it.each([
    ["const", 9], ["default", 9], ["examples", [9]], ["enum", [9]],
  ] satisfies [string, JsonValue][])("does not label inherited %s values as declared inputs", (key, value) => {
    const inputs = () => admissionProbeInputs({ n: { type: "number" } }, [], synthesizeNumber);
    const clean = inputs();
    expect(clean).toEqual([{ input: { n: 1 }, source: "synthetic" }, { input: { n: 2 }, source: "synthetic" }]);
    expect(withInherited(key, value, inputs)).toEqual(clean);
  });

  it.each(["examples", "enum"] as const)("does not fill a hole in a declared %s list from Object.prototype", (key) => {
    const list = new Array<JsonValue>(1);
    const inputs = () => admissionProbeInputs({ n: { type: "number", [key]: list } }, [], synthesizeNumber);
    const clean = inputs();
    expect(clean.every((probe) => probe.source === "synthetic")).toBe(true);
    expect(withInherited("0", 9, inputs)).toEqual(clean);
  });

  it.each(["own", "base"] as const)("preserves %s const/enum constraints and declared values", (holder) => {
    const declared = (fields: JsonObject): JsonObject => holder === "own" ? fields : Object.create(fields);
    const constraints: JsonObject[] = [{ const: "fixed" }, { enum: ["fixed"] }];
    for (const constraint of constraints) {
      const schema = { code: declared({ type: "string", ...constraint }) };
      expect(probesFor(schema, { code: "fixed" })).toEqual([]);
    }
    for (const [key, value] of [["const", 9], ["default", 9], ["examples", [9]], ["enum", [9]]] satisfies [string, JsonValue][]) {
      const inputs = admissionProbeInputs({ n: declared({ type: "number", [key]: value }) }, [], synthesizeNumber);
      expect(inputs).toEqual([
        { input: { n: 9 }, source: "declared" },
        { input: { n: 1 }, source: "synthetic" },
        { input: { n: 2 }, source: "synthetic" },
      ]);
    }
    const properties = {
      program: declared({ type: "object", properties: declared({ source: declared({ const: "fixed" }) }) }),
      lines: declared({ type: "array", items: declared({ enum: ["fixed"] }) }),
    };
    expect(probesFor(properties, { program: { source: "fixed" }, lines: ["fixed"] })).toEqual([]);
  });

  it("captures declared values once and preserves keyword priority including falsy constants", () => {
    let constReads = 0;
    let fallbackReads = 0;
    const node: JsonObject = {
      get const() { constReads += 1; return 0; },
      get default() { fallbackReads += 1; return 9; },
      get examples() { fallbackReads += 1; return [10]; },
      get enum() { fallbackReads += 1; return [11]; },
    };
    expect(admissionProbeInputs({ n: node }, [], synthesizeNumber)[0]).toEqual({ input: { n: 0 }, source: "declared" });
    expect(constReads).toBe(1);
    expect(fallbackReads).toBe(0);
    expect(probesFor({ code: node }, { code: "fixed" })).toEqual([]);
    expect(constReads).toBe(2);
    expect(fallbackReads).toBe(0);
  });
});
