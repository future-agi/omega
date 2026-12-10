/**
 * Tests for the STRONGER ADMISSION gate (test-before-ship) added to the forge's
 * `makeTestExecutingValidator`, plus its pure helpers. The author must NOT be able to self-certify a
 * useless tool with a trivial test — two independent, deterministic checks run on adoption:
 *   1. detectEvalShim     — rejects passthrough/eval-shim bodies (`return eval(input.code)`).
 *   2. admissionProbePasses — requires non-empty output on a realistic probe from the inputSchema.
 *
 * FALSIFIABLE, deterministic, offline. These pin the LIVE FAILURE that motivated the build: the society
 * forged `execute_js_code` = `return eval(input.code)` and it shipped because the author's own test
 * (`eval("1+1")===2`) passed. Both checks below reject exactly that class.
 */

import { describe, expect, it } from "vitest";
import {
  isEmptyResult,
  detectEvalShim,
  admissionProbePasses,
  makeTestExecutingValidator,
  RuntimeToolForge
} from "./runtime-tool-forge.js";
import type { IterativeCodegenPort, IterativeCodegenOutput } from "./tool-forge-loop.js";
import { compileImplementation } from "./forge-compile.js";

// ---------------------------------------------------------------------------
// isEmptyResult — the ONE shared predicate (Part 1 probe + Part 2 health agree)
// ---------------------------------------------------------------------------

describe("isEmptyResult — not falsy-based (0/false/NaN are real outputs)", () => {
  it("treats only null/undefined/''/{}/[]  as empty", () => {
    expect(isEmptyResult(null)).toBe(true);
    expect(isEmptyResult(undefined)).toBe(true);
    expect(isEmptyResult("")).toBe(true);
    expect(isEmptyResult({})).toBe(true);
    expect(isEmptyResult([])).toBe(true);
  });

  it("treats 0, false, NaN, and non-empty containers as REAL (non-empty) values", () => {
    expect(isEmptyResult(0)).toBe(false);
    expect(isEmptyResult(false)).toBe(false);
    expect(isEmptyResult(Number.NaN)).toBe(false);
    expect(isEmptyResult("x")).toBe(false);
    expect(isEmptyResult({ a: 1 })).toBe(false);
    expect(isEmptyResult([1])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// detectEvalShim — shape-match, not substring (no false positive on legit `eval`)
// ---------------------------------------------------------------------------

describe("detectEvalShim — rejects the eval-shim class, spares legitimate tools", () => {
  it("REJECTS the exact live-failure body (return eval(input.code))", () => {
    expect(detectEvalShim("function execute_js_code(input){ return eval(input.code); }")).not.toBeNull();
  });

  it("REJECTS a new Function(...) passthrough", () => {
    expect(
      detectEvalShim("const run = (input) => new Function('return ' + input.expr)();")
    ).not.toBeNull();
  });

  it("SPARES a tool that merely mentions 'eval' in a comment or string (substring, not shape)", () => {
    // The word eval appears, but the body does real domain work and never dynamically evals input.
    const legit =
      "function rate(input){ /* do not eval untrusted input */ const msg = 'evaluation done'; return input.x * 2 + msg.length; }";
    expect(detectEvalShim(legit)).toBeNull();
  });

  it("SPARES a real expression evaluator that PARSES (control flow + arithmetic), even if it also evals", () => {
    const realParser =
      "function calc(input){ let total = 0; for (const t of input.tokens) { total += Number(t); } return total; }";
    expect(detectEvalShim(realParser)).toBeNull();
  });

  it("returns null when there is no dynamic eval at all", () => {
    expect(detectEvalShim("function add(input){ return input.a + input.b; }")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// admissionProbePasses — non-empty on a realistic synthesized input
// ---------------------------------------------------------------------------

describe("admissionProbePasses — the author can't self-certify a useless tool", () => {
  it("PASSES a real tool that returns a non-empty value on the synthesized probe", () => {
    const impl = compileImplementation("function add(input){ return input.a + input.b; }")!;
    expect(admissionProbePasses(impl, { a: { type: "number" }, b: { type: "number" } })).toBeNull();
  });

  it("PASSES a tool whose legitimate output is 0 (not falsy-rejected)", () => {
    const impl = compileImplementation("function zero(input){ return input.a - input.a; }")!;
    expect(admissionProbePasses(impl, { a: { type: "number" } })).toBeNull();
  });

  it("REJECTS a tool that returns undefined on every realistic probe (the eval-shim symptom)", () => {
    // eval('a') throws / eval of a non-expression returns undefined → empty on both probes.
    const impl = compileImplementation("function shim(input){ try { return eval(input.code); } catch { return undefined; } }")!;
    expect(admissionProbePasses(impl, { code: { type: "string" } })).not.toBeNull();
  });

  it("REJECTS a tool that returns an empty object/array/string on every probe", () => {
    const implObj = compileImplementation("function e(input){ return {}; }")!;
    expect(admissionProbePasses(implObj, { x: { type: "string" } })).not.toBeNull();
    const implArr = compileImplementation("function e(input){ return []; }")!;
    expect(admissionProbePasses(implArr, { x: { type: "string" } })).not.toBeNull();
  });

  // A real Gemini run (2026-10) forged this correct percentile tool. Its `percentiles` accepts a number
  // or an array, so the schema node had no single string `type`; the probe fed it the string "a", the
  // tool threw, and the forge refused it as "empty on every probe".
  const PERCENTILES = compileImplementation(
    "function calculate_percentiles(input) { const sorted = [...input.numbers].sort((a, b) => a - b); const N = sorted.length;" +
      " const at = (p) => { if (typeof p !== 'number' || p < 0 || p > 100) throw new Error('bad percentile'); if (N === 1) return sorted[0];" +
      " const r = (p / 100) * (N - 1); const i = Math.floor(r); return i >= N - 1 ? sorted[N - 1] : sorted[i] + (r - i) * (sorted[i + 1] - sorted[i]); };" +
      " if (Array.isArray(input.percentiles)) return input.percentiles.map(at); if (typeof input.percentiles === 'number') return at(input.percentiles);" +
      " throw new Error('percentiles must be a number or an array of numbers'); }"
  )!;
  const NUMBERS = { type: "array", items: { type: "number" } };

  it.each([
    ["a type list", { type: ["number", "array"], items: { type: "number" } }],
    ["anyOf", { anyOf: [{ type: "number" }, { type: "array", items: { type: "number" } }] }],
    ["oneOf", { oneOf: [{ type: "array", items: { type: "number" } }, { type: "number" }] }]
  ])("PASSES a real tool whose input node is %s (synthesizes a value from the first usable branch)", (_label, node) => {
    expect(admissionProbePasses(PERCENTILES, { numbers: NUMBERS, percentiles: node })).toBeNull();
  });

  it("PASSES a real tool whose string input is an enum (synthesizes an allowed value)", () => {
    const impl = compileImplementation(
      "function pick(input){ if (input.method !== 'nearest' && input.method !== 'linear') throw new Error('unknown method'); return input.method + ':' + input.x; }"
    )!;
    expect(admissionProbePasses(impl, { x: { type: "number" }, method: { type: "string", enum: ["nearest", "linear"] } })).toBeNull();
  });

  it("PASSES a real tool that reads typed array items and nested object properties", () => {
    const impl = compileImplementation(
      "function total(input){ return input.order.lines.reduce((sum, line) => { if (typeof line.qty !== 'number') throw new Error('qty'); return sum + line.qty; }, 0); }"
    )!;
    const order = { type: "object", properties: { lines: { type: "array", items: { type: "object", properties: { qty: { type: "number" } } } } } };
    expect(admissionProbePasses(impl, { order })).toBeNull();
  });

  it("still REJECTS the eval shim when its input node is a type list or anyOf", () => {
    const impl = compileImplementation("function shim(input){ try { return eval(input.code); } catch { return undefined; } }")!;
    expect(admissionProbePasses(impl, { code: { type: ["string", "null"] } })).not.toBeNull();
    expect(admissionProbePasses(impl, { code: { anyOf: [{ type: "string" }] } })).not.toBeNull();
  });

  it("FAILS-OPEN when no usable schema is present (defers to author tests)", () => {
    const impl = compileImplementation("function e(input){ return undefined; }")!;
    expect(admissionProbePasses(impl, {})).toBeNull();
  });

  it("treats an async/thenable result as inconclusive (fail-open, not counted non-empty)", () => {
    const impl = compileImplementation("const f = async (input) => undefined;")!;
    expect(admissionProbePasses(impl, { x: { type: "string" } })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// End-to-end through the validator + the real forge: the shim does NOT adopt
// ---------------------------------------------------------------------------

describe("makeTestExecutingValidator — admission rejects a shim even when author tests pass", () => {
  it("rejects an eval-shim whose author test trivially passes", () => {
    const validator = makeTestExecutingValidator();
    const result = validator(
      {
        proposedName: "execute_js_code",
        proposedDescription: "runs js",
        proposedInputSchema: { type: "object", properties: { code: { type: "string" } } },
        metadata: {
          code: "function execute_js_code(input){ return eval(input.code); }",
          // The gameable author test: eval('1+1') === 2 passes, "proving" a useless tool.
          tests: [{ name: "evals 1+1", input: { code: "1+1" }, assertion: "equals", expected: 2 }] as unknown as never
        }
      } as never,
      undefined as never
    );
    expect((result as { ok: boolean }).ok).toBe(false);
  });

  it("rejects a tool that passes its author test but returns empty on the schema probe", () => {
    // The author tests only the ONE input where it happens to work; the realistic probe finds it empty.
    const validator = makeTestExecutingValidator();
    const result = validator(
      {
        proposedName: "lookup",
        proposedDescription: "returns a cached value for a specific key only",
        proposedInputSchema: { type: "object", properties: { key: { type: "string" } } },
        metadata: {
          code: "function lookup(input){ return input.key === 'magic' ? 'hit' : ''; }",
          tests: [{ name: "magic hits", input: { key: "magic" }, assertion: "equals", expected: "hit" }] as unknown as never
        }
      } as never,
      undefined as never
    );
    expect((result as { ok: boolean }).ok).toBe(false);
  });

  it("still ADOPTS a genuinely useful tool (no false rejection)", () => {
    const validator = makeTestExecutingValidator();
    const result = validator(
      {
        proposedName: "add",
        proposedDescription: "adds",
        proposedInputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
        metadata: {
          code: "function add(input){ return input.a + input.b; }",
          tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 }] as unknown as never
        }
      } as never,
      undefined as never
    );
    expect((result as { ok: boolean }).ok).toBe(true);
  });
});

describe("RuntimeToolForge — an eval-shim codegen does NOT adopt (full loop)", () => {
  const shimCodegen: IterativeCodegenPort = {
    generate: (): IterativeCodegenOutput => ({
      code: "function execute_js_code(input){ return eval(input.code); }",
      description: "Execute arbitrary JS",
      tests: [{ name: "evals", input: { code: "1+1" }, assertion: "equals", expected: 2 }],
      inputSchema: { code: { type: "string" } }
    })
  };

  it("abandons rather than adopting the generic JS-eval tool", async () => {
    const forge = new RuntimeToolForge({ codegen: shimCodegen, maxIterations: 2 });
    const result = await forge.forge({ capability: "execute_js_code", reason: "run arbitrary js", turn: 1 });
    expect(result.adopted).toBe(false);
    expect(forge.getRegisteredTool("execute_js_code")).toBeUndefined();
  });
});
