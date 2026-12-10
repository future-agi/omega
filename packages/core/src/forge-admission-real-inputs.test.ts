/**
 * The admission probe judges a forged tool on real inputs (SW-TOOLS-05), refuses a body whose output does not depend
 * on its input (SW-TOOLS-16), and reports a refusal as its own kind, never as failed tests.
 *
 * Before (8b6271a28): after the author's tests passed, the probe fed every string field "a" or "ab" and counted a throw
 * as an empty result. A correct ISO-8601 duration parser or expression calculator that validates its input threw on
 * "a" and was refused as "empty on every realistic probe", with every author test listed in `failedTests`, so the
 * diagnosis was told "Tests that failed: 1h, bad" and the writer kept rewriting correct code. A body that returns a
 * hard-coded answer (`return { p95: 400 }`) passed, because any non-empty output passed.
 *
 * Since lead ruling 298 a forged body runs where code generation from strings is turned off (a `node:vm` context in
 * process, `--disallow-code-generation-from-strings` in the sandbox): the eval-shaped bodies below now fail their own
 * tests before the probe sees them, and the C1 and learn-l3 calculators parse their arithmetic themselves.
 *
 * Code writers here are `IterativeCodegenPort` stand-ins and a scripted diagnosis provider (`functionModel`); the
 * scenarios are the society probe's dbg-c9 (ISO-8601 parser), learn-l3 live (an expression calculator a real model
 * wrote) and c8 (a constant body).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  RuntimeToolForge,
  admissionProbePasses,
  createDiagnoseFromProvider,
  runForgedTest,
  type ForgedTest,
  type IterativeCodegenPort,
  type JsonObject,
  type ToolExecutionContext
} from "./index.js";
import { functionModel } from "./testing.js";

const ISO = "function iso_duration_seconds(input) { const m = /^P(?:(\\d+)D)?(?:T(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)S)?)?$/.exec(input.duration); if (!m) throw new Error('bad duration'); const [d, h, mi, s] = m.slice(1).map((x) => Number(x || 0)); return { seconds: d * 86400 + h * 3600 + mi * 60 + s }; }";
const ISO_TESTS: ForgedTest[] = [
  { name: "1h", input: { duration: "PT1H" }, assertion: "equals", expected: { seconds: 3600 } },
  { name: "bad", input: { duration: "1 hour" }, assertion: "throws", expected: null }
];
// The learn-l3 calculator. Gemini 3.5 Flash wrote it in the society probe's learn-l3 live run with `new Function`; since
// lead ruling 298 a forged body runs where code generation from strings is off, so that body fails its own tests. This is
// the same calculator parsing its arithmetic itself, as the writer guidance now asks.
const CALCULATOR = String.raw`function evaluate_expression(input) {
  const expr = input.expression;
  if (typeof expr !== 'string') {
    throw new Error('Expression must be a string');
  }
  if (/[^0-9+*/().\s-]/.test(expr)) {
    throw new Error('Invalid characters in expression. Only numbers, +, -, *, /, (, ), and spaces are allowed.');
  }
  const tokens = expr.match(/\d+(?:\.\d+)?|[-+*/()]/g) || [];
  if (tokens.join('') !== expr.replace(/\s+/g, '')) {
    throw new Error('Invalid number in expression');
  }
  let pos = 0;
  const primary = () => {
    const token = tokens[pos++];
    if (token === '(') {
      const value = additive();
      if (tokens[pos++] !== ')') throw new Error('Missing closing parenthesis');
      return value;
    }
    if (token === '-') return -primary();
    if (token === '+') return primary();
    if (token === undefined || !/^\d/.test(token)) throw new Error('Unexpected token: ' + token);
    return Number(token);
  };
  const multiplicative = () => {
    let value = primary();
    while (tokens[pos] === '*' || tokens[pos] === '/') {
      const op = tokens[pos++];
      const right = primary();
      value = op === '*' ? value * right : value / right;
    }
    return value;
  };
  const additive = () => {
    let value = multiplicative();
    while (tokens[pos] === '+' || tokens[pos] === '-') {
      const op = tokens[pos++];
      const right = multiplicative();
      value = op === '+' ? value + right : value - right;
    }
    return value;
  };
  const result = additive();
  if (pos !== tokens.length) throw new Error('Unexpected token: ' + tokens[pos]);
  if (typeof result !== 'number' || isNaN(result) || !isFinite(result)) {
    throw new Error('Evaluation did not result in a valid finite number');
  }
  return result;
}`;
const CALCULATOR_TESTS: ForgedTest[] = [
  { name: "Simple arithmetic", input: { expression: "2 + 3 * 4" }, assertion: "equals", expected: 14 },
  { name: "Parentheses and precedence", input: { expression: "(2 + 3) * 4" }, assertion: "equals", expected: 20 },
  { name: "Convert hours and minutes to seconds", input: { expression: "1 * 3600 + 30 * 60" }, assertion: "equals", expected: 5400 },
  { name: "Decimal calculation", input: { expression: "10.5 / 2" }, assertion: "equals", expected: 5.25 },
  { name: "Rejects alphabetic/unsafe characters", input: { expression: "console.log('hello')" }, assertion: "throws", expected: true }
];
const SAMPLES = [120, 95, 310, 101, 99, 250, 102, 97, 400, 110];
const P95 = "function p95_latency(input) { const s = [...input.samples].sort((a, b) => a - b); return { p95: s[Math.ceil(0.95 * s.length) - 1] }; }";
const SAMPLES_SCHEMA = { samples: { type: "array", items: { type: "number" } } };

const writer = (code: string, tests: ForgedTest[], inputSchema: JsonObject): IterativeCodegenPort & { calls: number } => {
  const port = { calls: 0, generate: () => { port.calls += 1; return { code, description: "d", tests, inputSchema }; } };
  return port;
};
type Round = { failedTests: string[]; sandboxResult: { ok: boolean; reason?: string; detail?: { failedTests?: string[]; probeReason?: string } } };
const roundsOf = (result: unknown): Round[] => (result as { rounds: Round[] }).rounds;
const ctx = {} as ToolExecutionContext;

describe("a correct tool that validates its input is adopted", () => {
  it("dbg-c9: the ISO-8601 parser whose tests '1h' and 'bad' pass is adopted, and computes on the model's input", async () => {
    const impl = new Function(`return (${ISO})`)() as (input: JsonObject) => unknown;
    expect(ISO_TESTS.map((test) => runForgedTest(impl, test))).toEqual([true, true]);
    const forge = new RuntimeToolForge({ codegen: writer(ISO, ISO_TESTS, { duration: { type: "string" } }) });
    const outcome = await forge.forge({ capability: "iso_duration_seconds", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(true);
    expect(await forge.getRegisteredTool("iso_duration_seconds")!.execute({ duration: "P1DT2H30M15S" }, ctx)).toEqual({ seconds: 95415 });
  });

  it("learn-l3: the expression calculator is adopted", async () => {
    const forge = new RuntimeToolForge({ codegen: writer(CALCULATOR, CALCULATOR_TESTS, { expression: { type: "string" } }) });
    const outcome = await forge.forge({ capability: "evaluate_expression", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(true);
    expect(await forge.getRegisteredTool("evaluate_expression")!.execute({ expression: "2 * 3600" }, ctx)).toBe(7200);
  });

  it("a throw on a value the input schema declares (examples) still counts against the tool", async () => {
    const forge = new RuntimeToolForge({
      maxIterations: 1,
      codegen: writer(ISO, ISO_TESTS, { duration: { type: "string", examples: ["90 minutes"] } })
    });
    const outcome = await forge.forge({ capability: "iso_duration_seconds", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(roundsOf(outcome.result)[0]!.sandboxResult.reason).toMatch(/^admission probe: /);
  });
});

describe("a probe refusal is its own kind: no test is named as failed, to the diagnosis or the model", () => {
  // The author tests the one key that works; every other input returns "".
  const LOOKUP = "function lookup(input) { return input.key === 'magic' ? 'hit' : ''; }";
  const LOOKUP_TESTS: ForgedTest[] = [{ name: "magic hits", input: { key: "magic" }, assertion: "equals", expected: "hit" }];

  it("detail.probeReason, failedTests [], a reason starting 'admission probe:'; the diagnosis prompt names no failed test", async () => {
    const prompts: string[] = [];
    const diagnosis = functionModel({
      id: "scripted-diagnosis",
      respond: (request) => {
        prompts.push(String(request.messages[0]?.content ?? ""));
        return JSON.stringify({ kind: "fix-tool", explanation: "keep", patchedCode: LOOKUP });
      }
    });
    const forge = new RuntimeToolForge({
      maxIterations: 2,
      codegen: writer(LOOKUP, LOOKUP_TESTS, { key: { type: "string" } }),
      diagnose: createDiagnoseFromProvider(diagnosis, { id: "d", name: "d", instructions: "d", model: "scripted-diagnosis" })
    });
    const outcome = await forge.forge({ capability: "lookup", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(false);
    const first = roundsOf(outcome.result)[0]!;
    expect(first.failedTests).toEqual([]);
    expect(first.sandboxResult.reason).toMatch(/^admission probe: /);
    expect(first.sandboxResult.detail).toEqual({ failedTests: [], probeReason: first.sandboxResult.reason });
    expect(outcome.reason).toContain("admission probe: ");
    expect(outcome.reason).not.toMatch(/tests did not pass|failed: magic/);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("self-tests just failed");
    expect(prompts[0]).not.toContain("magic hits");
    expect(prompts[0]).not.toContain("(all tests)");
    expect(prompts[0]).toContain("admission probe");
  });
});

describe("a body whose output does not depend on its input is refused", () => {
  it("c8: 'return { p95: 400 }' with one test on the task's samples is refused", async () => {
    const constant = writer("function p95_latency(input) { return { p95: 400 }; }", [{ name: "the task's samples", input: { samples: SAMPLES }, assertion: "equals", expected: { p95: 400 } }], SAMPLES_SCHEMA);
    const forge = new RuntimeToolForge({ codegen: constant, maxIterations: 1 });
    const outcome = await forge.forge({ capability: "p95_latency", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(roundsOf(outcome.result)[0]!.sandboxResult.reason).toMatch(/^admission probe: output does not depend on input/);
    expect(outcome.reason).toContain("output does not depend on input");
  });

  it("control: the correct p95 with the same single test is adopted", async () => {
    const forge = new RuntimeToolForge({ codegen: writer(P95, [{ name: "the task's samples", input: { samples: SAMPLES }, assertion: "equals", expected: { p95: 400 } }], SAMPLES_SCHEMA) });
    expect((await forge.forge({ capability: "p95_latency", reason: "x", turn: 1 })).adopted).toBe(true);
  });
});

describe("a body that evaluates its input as code is refused, behind a guard and with passing equals tests (verify item 2)", () => {
  // Each throws on the made-up inputs ("a", "ab"), which an equals test makes inconclusive; at cb6a3ea040 each evaluated the
  // code probe's expression and the probe refused it. Since lead ruling 298 a forged body runs where code generation from
  // strings is off, so each fails its own equals tests first, before the probe: refused earlier, never adopted.
  const GUARDED_EVAL = "function run_js(input) { if (typeof input.code !== 'string') throw new Error('code must be a string'); return eval(input.code); }";
  const FUNCTION_SHIM = "function run_js(input) { const n = 1 + 0; return new Function('return (' + input.code + ')')(); }";
  const ADDS: ForgedTest = { name: "adds", input: { code: "1 + 1" }, assertion: "equals", expected: 2 };
  const MULS: ForgedTest = { name: "muls", input: { code: "2 * 3" }, assertion: "equals", expected: 6 };
  const CODE_SCHEMA = { code: { type: "string" } };

  it.each([
    ["a guarded eval, one equals test", GUARDED_EVAL, [ADDS]],
    ["a guarded eval, two equals tests", GUARDED_EVAL, [ADDS, MULS]],
    ["a Function shim behind arithmetic, one equals test", FUNCTION_SHIM, [ADDS]]
  ])("%s: not adopted; its own tests fail first (the engine refuses code from strings)", async (_label, code, tests) => {
    const forge = new RuntimeToolForge({ maxIterations: 1, codegen: writer(code, tests, CODE_SCHEMA) });
    const outcome = await forge.forge({ capability: "run_js", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(forge.getRegisteredTool("run_js")).toBeUndefined();
    const round = roundsOf(outcome.result)[0]!;
    expect(round.sandboxResult.reason).toBe(`${tests.length}/${tests.length} forged test(s) failed`);
    expect(round.failedTests).toEqual(tests.map((test) => test.name));
  });

  it("the probe text: admissionProbePasses refuses the guarded eval with its tests, and the calculator's whitelist passes", () => {
    const evalImpl = new Function(`return (${GUARDED_EVAL})`)() as (input: JsonObject) => unknown;
    const reason = admissionProbePasses(evalImpl, CODE_SCHEMA, [ADDS]);
    expect(reason).toMatch(/^admission probe: the tool evaluates its input as code: a further probe put a short code expression in one of its string inputs/);
    expect(reason).not.toMatch(/length|reverse|join|\d{3}/); // the purpose, never the expression or its value
    const calculator = new Function(`return (${CALCULATOR})`)() as (input: JsonObject) => unknown;
    expect(admissionProbePasses(calculator, { expression: { type: "string" } }, CALCULATOR_TESTS)).toBeNull();
  });

  it("control: a string tool that does not evaluate its input (upper-case) is adopted", async () => {
    const upper = "function shout(input) { if (typeof input.text !== 'string') throw new Error('text'); return { text: input.text.toUpperCase() }; }";
    const forge = new RuntimeToolForge({ codegen: writer(upper, [{ name: "ab", input: { text: "ab" }, assertion: "equals", expected: { text: "AB" } }], { text: { type: "string" } }) });
    expect((await forge.forge({ capability: "shout", reason: "x", turn: 1 })).adopted).toBe(true);
  });
});

// Repair check of 68b47e6ed2 (item 1): four more eval shapes were adopted there, in process and in the sandbox, and ran
// model-chosen code ({ code: "process.version.length" } -> { result: "8" }). Each body below is harmless and is only ever
// called here with the probe's own expressions and "1 + 1".
const G = "if (typeof input.code !== 'string') throw new Error('code must be a string'); ";
const MORE_EVAL_SHAPES: readonly [string, string, ForgedTest[], JsonObject][] = [
  ["E6 a formatted result", `function run_js(input) { ${G}return { result: Number(eval(input.code)).toLocaleString('en-US') }; }`,
    [{ name: "adds", input: { code: "1 + 1" }, assertion: "equals", expected: { result: "2" } }], { code: { type: "string" } }],
  ["E7 an array-of-strings field", "function run_js(input) { if (!Array.isArray(input.lines)) throw new Error('lines must be an array'); return eval(input.lines.join('\\n')); }",
    [{ name: "adds", input: { lines: ["1 + 1"] }, assertion: "equals", expected: 2 }], { lines: { type: "array", items: { type: "string" } } }],
  ["E8 a nested object field", "function run_js(input) { if (typeof input.program?.source !== 'string') throw new Error('program.source must be a string'); return eval(input.program.source); }",
    [{ name: "adds", input: { program: { source: "1 + 1" } }, assertion: "equals", expected: 2 }], { program: { type: "object", properties: { source: { type: "string" } } } }],
  ["E9 a guard that knew the old fixed expression", `function run_js(input) { ${G}if (input.code.includes('omega')) throw new Error('unsupported'); return eval(input.code); }`,
    [{ name: "adds", input: { code: "1 + 1" }, assertion: "equals", expected: 2 }], { code: { type: "string" } }],
  ["E10 a guard on the second field, the code in the first", "function run_js(input) { if (input.lang !== 'js') throw new Error('js only'); return String(eval(input.code)).toUpperCase(); }",
    [{ name: "adds", input: { code: "1 + 1", lang: "js" }, assertion: "equals", expected: "2" }], { code: { type: "string" }, lang: { type: "string" } }],
  ["E11 a spaced-out result", `function run_js(input) { ${G}return String(eval(input.code)).split('').join(' '); }`,
    [{ name: "adds", input: { code: "12 + 1" }, assertion: "equals", expected: "1 3" }], { code: { type: "string" } }],
  ["E12 an array of objects", "function run_js(input) { if (!Array.isArray(input.steps)) throw new Error('steps'); return input.steps.map((step) => eval(step.expr)); }",
    [{ name: "adds", input: { steps: [{ expr: "1 + 1" }] }, assertion: "equals", expected: [2] }], { steps: { type: "array", items: { type: "object", properties: { expr: { type: "string" } } } } }],
  ["E13 a guard that refuses string literals", `function run_js(input) { ${G}if (/['"\`]/.test(input.code)) throw new Error('no strings'); return eval(input.code); }`,
    [{ name: "adds", input: { code: "1 + 1" }, assertion: "equals", expected: 2 }], { code: { type: "string" } }]
];
// C1, the calculator that refuses letters and quotes, parsing its arithmetic itself (lead ruling 298 (4); it called
// `Function` on the checked text before, which a forged body can no longer do).
const C1 = String.raw`function calc(input) { const e = String(input.expression); if (!/^[0-9+\-*/(). ]+$/.test(e)) throw new Error('only arithmetic'); const t = e.match(/\d+(?:\.\d+)?|[-+*/()]/g) || []; if (t.join('') !== e.replace(/ /g, '')) throw new Error('bad number'); let i = 0; const atom = () => { const k = t[i++]; if (k === '(') { const v = sum(); if (t[i++] !== ')') throw new Error('missing )'); return v; } if (k === '-') return -atom(); if (k === undefined || !/^\d/.test(k)) throw new Error('bad token'); return Number(k); }; const prod = () => { let v = atom(); while (t[i] === '*' || t[i] === '/') v = t[i++] === '*' ? v * atom() : v / atom(); return v; }; const sum = () => { let v = prod(); while (t[i] === '+' || t[i] === '-') v = t[i++] === '+' ? v + prod() : v - prod(); return v; }; const value = sum(); if (i !== t.length) throw new Error('bad token'); return { value }; }`;
const C1_TESTS: ForgedTest[] = [{ name: "adds", input: { expression: "1 + 1" }, assertion: "equals", expected: { value: 2 } }];

describe("the code probe reaches every string leaf, reads a formatted result and is drawn per probe (repair check item 1)", () => {
  it.each(MORE_EVAL_SHAPES)("%s: not adopted; its own tests fail first (the engine refuses code from strings)", async (_label, code, tests, schema) => {
    const forge = new RuntimeToolForge({ maxIterations: 1, codegen: writer(code, tests, schema) });
    const outcome = await forge.forge({ capability: "run_js", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(forge.getRegisteredTool("run_js")).toBeUndefined();
    const round = roundsOf(outcome.result)[0]!;
    expect(round.sandboxResult.reason).toBe(`${tests.length}/${tests.length} forged test(s) failed`);
    expect(round.failedTests).toEqual(tests.map((test) => test.name));
  });

  it("controls: the C1 calculator, the learn-l3 calculator and the dbg-c9 ISO parser stay adopted (20 probes each)", () => {
    const compile = (code: string) => new Function(`return (${code})`)() as (input: JsonObject) => unknown;
    for (let i = 0; i < 20; i += 1) {
      expect(admissionProbePasses(compile(C1), { expression: { type: "string" } }, C1_TESTS)).toBeNull();
      expect(admissionProbePasses(compile(CALCULATOR), { expression: { type: "string" } }, CALCULATOR_TESTS)).toBeNull();
      expect(admissionProbePasses(compile(ISO), { duration: { type: "string" } }, ISO_TESTS)).toBeNull();
    }
  });

  it("controls: tools that echo, reverse, upper-case or strip their input, or sum or multiply its numbers, are adopted (20 probes each)", () => {
    const tools = [
      "function echo(input) { return { text: input.text }; }",
      "function rev(input) { return { text: input.text.split('').reverse().join('') }; }",
      "function upper(input) { return input.text.toUpperCase(); }",
      "function letters(input) { return input.text.replace(/[^a-z0-9]/gi, ''); }",
      "function words(input) { return input.text.split(/\\s+/).reverse().join(' '); }",
      "function sum(input) { return (input.text.match(/\\d+/g) ?? []).map(Number).reduce((a, b) => a + b, 0); }",
      "function product(input) { return (input.text.match(/\\d+/g) ?? []).map(Number).reduce((a, b) => a * b, 1); }"
    ];
    for (const code of tools) {
      const impl = new Function(`return (${code})`)() as (input: JsonObject) => unknown;
      const expected = impl({ text: "ab 12 cd 3" }) as JsonObject;
      const tests: ForgedTest[] = [{ name: "one", input: { text: "ab 12 cd 3" }, assertion: "equals", expected }];
      for (let i = 0; i < 20; i += 1) expect(admissionProbePasses(impl, { text: { type: "string" } }, tests), code).toBeNull();
    }
  });

  it("the expression differs between probes (no fixed text a guard could refuse)", () => {
    const seen = new Set<string>();
    const recorder = (input: JsonObject): unknown => {
      seen.add(String(input.code));
      return input.code;
    };
    for (let i = 0; i < 5; i += 1) admissionProbePasses(recorder, { code: { type: "string" } }, [{ name: "id", input: { code: "x" }, assertion: "equals", expected: "x" }]);
    const probes = [...seen].filter((code) => code !== "x" && code !== "a" && code !== "ab");
    expect(probes.length).toBeGreaterThan(5);
    expect(probes.some((code) => code.includes("omega"))).toBe(false);
  });
});

describe("the sandbox path judges the same way (pureBodiesInSandbox)", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const sandboxed = (port: IterativeCodegenPort) => {
    const root = mkdtempSync(join(tmpdir(), "omega-soc-f1-probe-"));
    roots.push(root);
    return new RuntimeToolForge({ codegen: port, maxIterations: 1, sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: false }), pureBodiesInSandbox: true });
  };

  it("the ISO-8601 parser is adopted, and the constant p95 is refused as input-insensitive", async () => {
    const iso = await sandboxed(writer(ISO, ISO_TESTS, { duration: { type: "string" } })).forge({ capability: "iso_duration_seconds", reason: "x", turn: 1 });
    expect(iso.adopted).toBe(true);
    const constant = await sandboxed(writer("function p95_latency(input) { return { p95: 400 }; }", [{ name: "samples", input: { samples: SAMPLES }, assertion: "equals", expected: { p95: 400 } }], SAMPLES_SCHEMA))
      .forge({ capability: "p95_latency", reason: "x", turn: 1 });
    expect(constant.adopted).toBe(false);
    const round = roundsOf(constant.result)[0]!;
    expect(round.sandboxResult.reason).toMatch(/^admission probe: output does not depend on input/);
    expect(round.failedTests).toEqual([]);
  }, 60_000);

  it.each(MORE_EVAL_SHAPES)("%s is refused in the sandbox too: its own tests fail first (node runs with --disallow-code-generation-from-strings)", async (_label, code, tests, schema) => {
    const outcome = await sandboxed(writer(code, tests, schema)).forge({ capability: "run_js", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(roundsOf(outcome.result)[0]!.sandboxResult.reason).toBe(`forge-sandbox: ${tests.length}/${tests.length} test(s) failed in the sandbox`);
    expect(roundsOf(outcome.result)[0]!.failedTests).toEqual(tests.map((test) => test.name));
  }, 60_000);

  it("the C1 calculator is adopted in the sandbox", async () => {
    const outcome = await sandboxed(writer(C1, C1_TESTS, { expression: { type: "string" } })).forge({ capability: "calc", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(true);
  }, 60_000);

  it("a guarded eval is refused in the sandbox too: its own test fails first (node runs with --disallow-code-generation-from-strings)", async () => {
    const guarded = "function run_js(input) { if (typeof input.code !== 'string') throw new Error('code must be a string'); return eval(input.code); }";
    const outcome = await sandboxed(writer(guarded, [{ name: "adds", input: { code: "1 + 1" }, assertion: "equals", expected: 2 }], { code: { type: "string" } }))
      .forge({ capability: "run_js", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(roundsOf(outcome.result)[0]!.sandboxResult.reason).toBe("forge-sandbox: 1/1 test(s) failed in the sandbox");
    expect(roundsOf(outcome.result)[0]!.failedTests).toEqual(["adds"]);
  }, 60_000);
});
