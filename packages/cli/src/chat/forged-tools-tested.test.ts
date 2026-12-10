/**
 * Lead ruling 108: a tool a society member writes as a FORGED_TOOL marker is saved and attached only after its
 * own tests RAN in the forge sandbox, at least one of them, and every one PASSED. A marker with no test, a malformed test or a
 * failing test is refused with the reason; nothing is saved or attached for it, and the next turn's members are
 * told why. Every forged tool here runs as a REAL node subprocess in a LocalSandbox (no fake runner), except
 * where a recording sandbox proves that nothing ran.
 *
 * Before (e32fc375 and d990da72c): a marker needed only name, description and code. It was saved after the
 * admission check and attached at the next start without any test.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ModelProvider, type ModelRequest } from "@omega/core";
import { MAX_FORGED_TOOL_TESTS, forgedToolTestDigest, forgedToolsAsDefinitions, parseForgedTools, type ForgeSandbox, type ForgedTool } from "./forged-tools.js";
import {
  forgedToolRefusalFeedback,
  forgedToolsNotAttachedNotice,
  forgedToolsRefusedNotice,
  forgedToolsSavedNotice,
  testForgedTools,
  type ForgedToolTestGate
} from "./forged-tool-tests.js";
import { ForgedToolStore, resolveForgedToolStorePath } from "./forged-tools-store.js";
import { SOCIETY_FORGE_GUIDANCE, societyForgeGuidance } from "../society/society-turn.js";
import { runElasticSocietyChatTurn } from "../society/elastic-turn.js";

// A plain directory: this package's own root holds workspace links that the link guard rightly refuses.
const plainRoot = mkdtempSync(path.join(tmpdir(), "omega-forged-tested-"));
afterAll(() => { rmSync(plainRoot, { recursive: true, force: true }); });
const sandbox = (): LocalSandbox => new LocalSandbox({ mode: "local", root: plainRoot, inheritEnv: false });

const SUM = "function run(input){ return input.a + input.b; }";
const ADDS = { name: "adds 2 and 3", input: { a: 2, b: 3 }, expected: 5 };
// Fields may be anything a marker can carry (tests: undefined stands for a marker with no "tests").
const sum2 = (fields: Record<string, unknown> = {}): ForgedTool =>
  ({ name: "sum2", description: "adds a and b", code: SUM, tests: [ADDS], ...fields }) as unknown as ForgedTool;
const NO_TEST = 'it has no test: a FORGED_TOOL marker needs "tests", at least one {"name", "input", "expected"}';
// Every approval here says yes: forged-tools-safety.test.ts covers asking, refusing and headless runs.
const gate: ForgedToolTestGate = { approve: async () => ({ approved: true }) };
/** What the store saves for a tool whose tests passed: the tool and its test-result digest. */
const saved = (tool: ForgedTool): ForgedTool => ({ ...tool, testResultDigest: forgedToolTestDigest(tool) });

describe("parseForgedTools keeps the marker's tests", () => {
  it("one marker format: name, description, code and tests", () => {
    const tools = parseForgedTools(`answer\nFORGED_TOOL: ${JSON.stringify({ name: "sum2", description: "adds a and b", code: SUM, tests: [ADDS] })}`);
    expect(tools).toEqual([{ name: "sum2", description: "adds a and b", code: SUM, tests: [ADDS] }]);
  });

  it("a marker with no tests still parses, so the gate can refuse it by name", () => {
    expect(parseForgedTools(`FORGED_TOOL: ${JSON.stringify({ name: "sum2", description: "d", code: SUM })}`)).toEqual([{ name: "sum2", description: "d", code: SUM }]);
  });
});

describe("testForgedTools runs each tool's own tests in the sandbox before anything is saved", () => {
  it("a passing test: the tool passes, with its test count", async () => {
    expect(await testForgedTools(sandbox(), [sum2()], gate)).toEqual({ passed: [{ tool: sum2(), tests: 1 }], refused: [] });
  }, 30_000);

  it.each([
    ["no tests field", { tests: undefined }, NO_TEST],
    ["an empty tests list", { tests: [] }, NO_TEST],
    ["a test with no expected", { tests: [{ name: "x", input: { a: 1, b: 1 } }] }, 'test 1 is malformed: each test needs a "name", an "input" and an "expected"'],
    ["a test with no name", { tests: [ADDS, { input: {}, expected: 1 }] }, 'test 2 is malformed: each test needs a "name", an "input" and an "expected"'],
    ["more tests than run", { tests: Array.from({ length: MAX_FORGED_TOOL_TESTS + 1 }, () => ADDS) }, `it has ${MAX_FORGED_TOOL_TESTS + 1} tests; a marker may carry at most ${MAX_FORGED_TOOL_TESTS}, so none ran`],
    ["a failing test", { tests: [{ ...ADDS, expected: 6 }] }, 'test "adds 2 and 3" failed: expected 6, got 5'],
    ["a tool that throws", { code: "function run(){ throw new Error('kaboom'); }" }, 'test "adds 2 and 3" failed: the tool errored: kaboom']
  ])("%s: refused with the reason", async (_label, fields, reason) => {
    const tool = sum2(fields);
    expect(await testForgedTools(sandbox(), [tool], gate)).toEqual({ passed: [], refused: [{ name: "sum2", reason }] });
  }, 30_000);

  it("stops at the first failing test and names it", async () => {
    const tool = sum2({ tests: [ADDS, { name: "adds 1 and 1", input: { a: 1, b: 1 }, expected: 3 }, { name: "never runs", input: {}, expected: 0 }] });
    expect((await testForgedTools(sandbox(), [tool], gate)).refused).toEqual([{ name: "sum2", reason: 'test "adds 1 and 1" failed: expected 3, got 2' }]);
  }, 30_000);

  it("compares JSON with key order ignored, and an object result in full", async () => {
    const tool = sum2({ code: "function run(input){ return { b: input.b, a: input.a }; }", tests: [{ name: "echoes", input: { a: 1, b: 2 }, expected: { a: 1, b: 2 } }] });
    expect((await testForgedTools(sandbox(), [tool], gate)).passed).toHaveLength(1);
    const wrong = sum2({ code: "function run(input){ return { a: input.a }; }", tests: [{ name: "echoes", input: { a: 1, b: 2 }, expected: { a: 1, b: 2 } }] });
    expect((await testForgedTools(sandbox(), [wrong], gate)).refused).toEqual([{ name: "sum2", reason: 'test "echoes" failed: expected {"a":1,"b":2}, got {"a":1}' }]);
  }, 30_000);

  it("the admission check refuses a secret reader before any test runs", async () => {
    const ran: unknown[] = [];
    const recording: ForgeSandbox = { async run(command) { ran.push(command); return { exitCode: 0, stdout: "5" }; } };
    const result = await testForgedTools(recording, [sum2({ code: "function run(){ return process.env.SECRET; }" })], gate);
    expect(result).toEqual({ passed: [], refused: [{ name: "sum2", reason: "the admission check refused it: rejected: reads secrets / process internals (exfiltration risk)" }] });
    expect(ran).toEqual([]);
  });
});

describe("ForgedToolStore saves only tools whose tests passed, and loads only tested records", () => {
  let dir: string;
  let file: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "omega-forged-tested-store-")); file = resolveForgedToolStorePath(dir); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("add runs the tests: a passing tool is saved with its tests, the others are refused and nothing is saved for them", async () => {
    const store = new ForgedToolStore(file);
    const failing = sum2({ name: "sum3", tests: [{ ...ADDS, expected: 6 }] });
    const untested = sum2({ name: "sum4", tests: undefined });
    const result = await store.add([sum2(), failing, untested], sandbox(), gate);
    expect(result).toEqual({
      saved: [{ name: "sum2", tests: 1 }],
      refused: [{ name: "sum3", reason: 'test "adds 2 and 3" failed: expected 6, got 5' }, { name: "sum4", reason: NO_TEST }]
    });
    expect(new ForgedToolStore(file).load()).toEqual([saved(sum2())]);
    expect(JSON.parse(readFileSync(file, "utf8")).map((t: ForgedTool) => t.name)).toEqual(["sum2"]);
  }, 30_000);

  it("a record an earlier version saved with no test is not loaded, is named in lastNotAttached, and stays in the file", async () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify([{ name: "legacy_sum", description: "saved before tests", code: SUM }, saved(sum2())]), "utf8");
    const store = new ForgedToolStore(file);
    expect(store.load().map((t) => t.name)).toEqual(["sum2"]);
    expect(store.lastNotAttached).toEqual([{ name: "legacy_sum", reason: "no test" }]);
    await store.add([sum2({ name: "sum5" })], sandbox(), gate);
    expect(JSON.parse(readFileSync(file, "utf8")).map((t: ForgedTool) => t.name)).toEqual(["legacy_sum", "sum2", "sum5"]);
  }, 30_000);

  it("takeRefused hands each add's refusals over once", async () => {
    const store = new ForgedToolStore(file);
    await store.add([sum2({ tests: [] })], sandbox(), gate);
    expect(store.takeRefused()).toEqual([{ name: "sum2", reason: NO_TEST }]);
    expect(store.takeRefused()).toEqual([]);
  });

  it("forgedToolsAsDefinitions attaches no tool without a well-formed test and a matching test-result digest", () => {
    const defs = forgedToolsAsDefinitions([saved(sum2()), sum2({ name: "no_digest" }), saved(sum2({ name: "untested", tests: undefined })), saved(sum2({ name: "malformed", tests: [{ name: "x" }] as never }))], sandbox());
    expect(defs.map((d) => d.name)).toEqual(["sum2"]);
  });
});

describe("the notices give the real reason", () => {
  it("saved, refused, not attached, and the feedback the next turn's members read", () => {
    expect(forgedToolsSavedNotice([{ name: "sum2", tests: 1 }, { name: "sum3", tests: 2 }]))
      .toBe("🔧 forged + saved 2 tool(s) whose tests passed in the sandbox: sum2 (1 test), sum3 (2 tests) — available next start (sandboxed, approval-gated).");
    expect(forgedToolsRefusedNotice([{ name: "sum2", reason: NO_TEST }, { name: "sum3", reason: 'test "t" failed: expected 6, got 5' }]))
      .toBe(`🔧 forged tool(s) refused, nothing saved for them:\n- sum2: ${NO_TEST}\n- sum3: test "t" failed: expected 6, got 5`);
    expect(forgedToolsNotAttachedNotice([{ name: "legacy_sum", reason: "no test" }]))
      .toBe("🔧 forged tool(s) not attached; they stay in .omega/forged-tools.json:\n- legacy_sum: no test\nA team-written tool is attached only while the test-result digest saved when its tests passed matches the record; its tests are not run again at start.");
    expect(forgedToolRefusalFeedback([{ name: "sum2", reason: NO_TEST }]))
      .toBe(`Your team's last FORGED_TOOL marker(s) were refused, and nothing was saved for them:\n- sum2: ${NO_TEST}\nA refused tool may be offered again in a later turn, with tests that pass.`);
  });
});

describe("the member instructions ask for the test in the marker, and a refusal reaches the next turn's members", () => {
  it("SOCIETY_FORGE_GUIDANCE shows the one marker format, with tests", () => {
    expect(SOCIETY_FORGE_GUIDANCE).toContain('FORGED_TOOL: {"name":"snake_case_name","description":"what it does","code":"function run(input){ /* sync or async */ return /* JSON-serializable */; }","tests":[{"name":"what it checks","input":{"text":"a b"},"expected":2}]}');
    expect(SOCIETY_FORGE_GUIDANCE).toContain(`"tests" MUST hold 1 to ${MAX_FORGED_TOOL_TESTS} tests`);
    expect(SOCIETY_FORGE_GUIDANCE).toContain("a tool with no test, or one that fails, is refused");
  });

  it("societyForgeGuidance appends the feedback, and is the plain guidance without one", () => {
    expect(societyForgeGuidance(undefined)).toBe(SOCIETY_FORGE_GUIDANCE);
    expect(societyForgeGuidance("REFUSED_FEEDBACK")).toBe(`${SOCIETY_FORGE_GUIDANCE}\nREFUSED_FEEDBACK`);
  });

  it("an elastic turn gives forgeFeedback to its members", async () => {
    const seen: string[] = [];
    const provider: ModelProvider = {
      id: "elastic-fixture",
      supports: ["text"],
      async generate(request: ModelRequest) {
        seen.push(`${request.agent.id} ${JSON.stringify(request.messages)}`);
        if (request.agent.id === "elastic-decomposer") return { content: JSON.stringify(["unit one", "unit two"]) };
        if (request.agent.id === "elastic-joiner") return { content: "MERGED" };
        return { content: "solved" };
      }
    };
    await runElasticSocietyChatTurn({ text: "two things", provider, forgeFeedback: "UNIQUE_FORGE_FEEDBACK_108" });
    expect(seen.filter((s) => s.startsWith("elastic-member ")).every((s) => s.includes("UNIQUE_FORGE_FEEDBACK_108"))).toBe(true);
    expect(seen.some((s) => s.startsWith("elastic-member "))).toBe(true);
  });
});
