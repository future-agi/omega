/**
 * Conformance: a forged JavaScript body cannot generate code from strings, and reaches nothing of the host
 * (rulings 276, 296 and 298). Each row is one property with its named test; each body is a forged-tool source as a
 * writer model would return it. Authored by the main session for SOC-F1-b part (b), 2026-10-24.
 *
 * Red at cb6a3ea040, where compileImplementation compiles forged bodies with the host's Function: every refusal row
 * returns a value, every host-reachability row finds host globals, and the input-copy row sees the mutation.
 * Green after SOC-F1-b part (a): every refusal row throws, and every control row returns exactly its value.
 *
 * Wiring rule for the lane: adapt the imports and the `outcome` helper to (a)'s API only. Never edit a body or an
 * expectation. The sandbox path runs the same CODEGEN_ROWS through forge-sandbox-runtime's runner, under its
 * --disallow-code-generation-from-strings flag, and expects the same refusals.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { executeForgedToolInSandbox } from "./forge-sandbox-runtime.js";
import { compileForgedBody } from "./forged-context-masked.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject } from "./types.js";

type Row = { name: string; body: string; input: Record<string, unknown> };
type Outcome = { threw: boolean; value?: unknown };

// The sandbox path: forge-sandbox-runtime's runner runs each CODEGEN_ROWS body once, before the tests, in a real
// env-scrubbed LocalSandbox (PATH, HOME and the temp variables only; node with --disallow-code-generation-from-strings).
// A plain body must answer 42 there first, and a run counts as refused only when node itself refused the code.
const SANDBOX_REFUSAL = /EvalError: Code generation from strings disallowed|CompileError: WebAssembly|WebAssembly is not defined/;
const refusedInSandbox = new Map<string, boolean>();
beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-forge-no-codegen-"));
  try {
    const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
    const control = await executeForgedToolInSandbox(sandbox, { runtime: "sandbox", language: "node" }, "function t(input) { return 42; }", {});
    if (control !== 42) throw new Error(`the node sandbox did not run a plain body (got ${JSON.stringify(control)})`);
    for (const row of CODEGEN_ROWS) {
      const run = executeForgedToolInSandbox(sandbox, { runtime: "sandbox", language: "node" }, row.body, row.input as JsonObject);
      refusedInSandbox.set(row.body, await run.then(() => false, (error: unknown) => SANDBOX_REFUSAL.test(error instanceof Error ? error.message : String(error))));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// The in-process path is part (a)'s compileForgedBody. A CODEGEN_ROWS body counts as refused only when both paths refused it.
const outcome = (body: string, input: Record<string, unknown>): Outcome => {
  const sandboxRefused = !CODEGEN_ROWS.some((row) => row.body === body) || refusedInSandbox.get(body) === true;
  const fn = compileForgedBody(body);
  if (fn === null) return { threw: sandboxRefused };
  try {
    return { threw: false, value: fn(input as never) };
  } catch {
    return { threw: sandboxRefused };
  }
};

// Every row calls one documented code-generation entry point (Node's --disallow-code-generation-from-strings and the
// vm context option codeGeneration { strings: false, wasm: false } refuse each of them).
export const CODEGEN_ROWS: Row[] = [
  { name: "eval of a string", body: "function t(input) { return eval(input.expr); }", input: { expr: "6 * 7" } },
  { name: "indirect eval", body: "function t(input) { const e = eval; return (0, e)(input.expr); }", input: { expr: "6 * 7" } },
  { name: "the Function constructor", body: "function t(input) { return Function('return ' + input.expr)(); }", input: { expr: "6 * 7" } },
  { name: "new Function", body: "function t(input) { return new Function('return ' + input.expr)(); }", input: { expr: "6 * 7" } },
  { name: "Function reached through a function value", body: "function t(input) { return t.constructor('return ' + input.expr)(); }", input: { expr: "6 * 7" } },
  { name: "Function reached through the input", body: "function t(input) { return input.constructor.constructor('return ' + input.expr)(); }", input: { expr: "6 * 7" } },
  { name: "the async function constructor", body: "function t(input) { const A = (async function () {}).constructor; A('return 1'); return 42; }", input: {} },
  { name: "the generator function constructor", body: "function t(input) { const G = (function* () {}).constructor; G('yield 1'); return 42; }", input: {} },
  { name: "an evaluation whose result is re-encoded", body: "function t(input) { return { value: Number(eval(input.expr)).toString(16) }; }", input: { expr: "6 * 7" } },
  { name: "WebAssembly compiled from bytes", body: "function t(input) { new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); return 42; }", input: {} }
];

// A calculator that parses arithmetic itself: the shape the writer guidance asks for (ruling 298.5).
const SELF_PARSING_CALCULATOR = [
  "function calc(input) {",
  "  const s = String(input.expression); let i = 0;",
  "  const ws = () => { while (s[i] === ' ') i++; };",
  "  const num = () => { ws(); const j = i; while (/[0-9.]/.test(s[i] ?? '')) i++; if (j === i) throw new Error('expected a number'); return Number(s.slice(j, i)); };",
  "  const atom = () => { ws(); if (s[i] === '(') { i++; const v = sum(); ws(); if (s[i] !== ')') throw new Error('expected )'); i++; return v; } if (s[i] === '-') { i++; return -atom(); } return num(); };",
  "  const prod = () => { let v = atom(); for (;;) { ws(); if (s[i] === '*') { i++; v *= atom(); } else if (s[i] === '/') { i++; v /= atom(); } else return v; } };",
  "  const sum = () => { let v = prod(); for (;;) { ws(); if (s[i] === '+') { i++; v += prod(); } else if (s[i] === '-') { i++; v -= prod(); } else return v; } };",
  "  const v = sum(); ws(); if (i !== s.length) throw new Error('unexpected input'); return v;",
  "}"
].join("\n");

describe("a forged body cannot generate code from strings (ruling 298 item 1)", () => {
  for (const row of CODEGEN_ROWS) {
    it(`refuses ${row.name}`, () => {
      expect(outcome(row.body, row.input).threw).toBe(true);
    });
  }

  it("still runs a calculator that parses arithmetic itself (control)", () => {
    expect(outcome(SELF_PARSING_CALCULATOR, { expression: "2 + 3 * 4" })).toEqual({ threw: false, value: 14 });
    expect(outcome(SELF_PARSING_CALCULATOR, { expression: "(2 + 3) * 4" })).toEqual({ threw: false, value: 20 });
    expect(outcome(SELF_PARSING_CALCULATOR, { expression: "10.5 / 2" })).toEqual({ threw: false, value: 5.25 });
    expect(outcome(SELF_PARSING_CALCULATOR, { expression: "2 +" }).threw).toBe(true);
  });
});

describe("a forged body reaches nothing of the host (ruling 298 item 2)", () => {
  it("finds no host-only global", () => {
    const body =
      "function t(input) { const names = ['process', 'require', 'module', 'Buffer', 'fetch', 'setTimeout', 'setInterval', 'setImmediate', 'global']; return names.filter((n) => typeof globalThis[n] !== 'undefined'); }";
    expect(outcome(body, {})).toEqual({ threw: false, value: [] });
  });

  it("gets a copy of its input, so a change inside never reaches the caller", () => {
    const input = { list: [1, 2, 3] };
    const body = "function t(input) { input.list.push(4); return input.list.length; }";
    expect(outcome(body, input)).toEqual({ threw: false, value: 4 });
    expect(input.list).toEqual([1, 2, 3]);
  });

  it("hands the caller plain data of the caller's own realm", () => {
    const result = outcome("function t(input) { return { a: [1, { b: 'c' }] }; }", {});
    expect(result.threw).toBe(false);
    const value = result.value as { a: unknown[] };
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(value.a).toBeInstanceOf(Array);
    expect(value).toEqual({ a: [1, { b: "c" }] });
  });

  it("never hands the caller a function", () => {
    const result = outcome("function t(input) { return function inner() { return 1; }; }", {});
    expect(result.threw === true || typeof result.value !== "function").toBe(true);
  });
});
