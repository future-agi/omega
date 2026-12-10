import { describe, expect, it } from "vitest";
import {
  createIterativeCodegenFromProvider,
  createDiagnoseFromProvider
} from "./iterative-codegen-from-provider.js";
import type { ToolCapabilityGap } from "./tool-forge.js";
import type { SkillLibraryEntry } from "./skill-library.js";
import { ForgeCodegenUnparseableError } from "./forge-failure.js";
import type { ForgeAttempt } from "./tool-forge-loop.js";
import { OMEGA_SKILL_LIBRARY_PROTOCOL } from "./skill-library.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const AGENT: AgentSpec = {
  id: "codegen-agent",
  name: "Codegen Agent",
  instructions: "forge tools",
  model: "test-model"
};

const GAP: ToolCapabilityGap = {
  capability: "csv_row_count",
  reason: "no existing tool counts rows in a CSV string",
  taskContext: { sample: "a,b\n1,2\n3,4" }
};

/** Provider that returns a fixed content payload and records the last request. */
function makeRecordingProvider(content: string | (() => string)): {
  provider: ModelProvider;
  lastRequest: () => ModelRequest | undefined;
} {
  let last: ModelRequest | undefined;
  const provider: ModelProvider = {
    id: "rec-provider",
    supports: ["text"] as const,
    async generate(req: ModelRequest): Promise<ModelResponse> {
      last = req;
      return { content: typeof content === "function" ? content() : content };
    }
  };
  return { provider, lastRequest: () => last };
}

function makeThrowingProvider(): ModelProvider {
  return {
    id: "throw-provider",
    supports: ["text"] as const,
    async generate(_req: ModelRequest): Promise<ModelResponse> {
      throw new Error("network down");
    }
  };
}

/** Pull the single user prompt string out of a recorded ModelRequest. */
function promptOf(req: ModelRequest | undefined): string {
  const content = req?.messages[0]?.content;
  return typeof content === "string" ? content : "";
}

const PEER_SKILL: SkillLibraryEntry = {
  protocol: OMEGA_SKILL_LIBRARY_PROTOCOL,
  libraryKey: "peer:1",
  toolName: "csv_column_count",
  description: "Counts the number of columns in a CSV header row",
  implementationRef: "ref:peer-1",
  inputSchema: { csv: { type: "string" } },
  embedding: [0.1, 0.2],
  createdAtRef: "0",
  scope: "private",
  authorAgentId: "agent-x"
};

// A well-formed model payload: a parameterized tool + one out-of-band test + schema.
const GOOD_PAYLOAD = JSON.stringify({
  code: "function csvRowCount(input) { return input.csv.split('\\n').length; }",
  description: "Counts newline-delimited rows in a CSV string",
  tests: [
    {
      name: "two-rows",
      input: { csv: "a,b\n1,2" },
      assertion: "equals",
      expected: 2
    },
    // A deliberately malformed test (missing a valid assertion) — must be DROPPED,
    // not throw, proving fail-soft coercion at the per-test granularity.
    { name: "bad-test", input: { csv: "x" }, assertion: "not-a-real-assertion", expected: 1 }
  ],
  inputSchema: { csv: { type: "string" } }
});

// ---------------------------------------------------------------------------
// createIterativeCodegenFromProvider — deep parse path
// ---------------------------------------------------------------------------

describe("createIterativeCodegenFromProvider", () => {
  it("parses real-shaped output into a valid IterativeCodegenOutput", async () => {
    const { provider } = makeRecordingProvider(GOOD_PAYLOAD);
    const port = createIterativeCodegenFromProvider(provider, AGENT);

    const out = await port.generate(GAP, [PEER_SKILL], []);

    expect(out.code).toBe("function csvRowCount(input) { return input.csv.split('\\n').length; }");
    expect(out.description).toBe("Counts newline-delimited rows in a CSV string");
    expect(out.inputSchema).toEqual({ csv: { type: "string" } });
    // The well-formed test is kept; the malformed one is dropped (fail-soft per test).
    expect(out.tests).toHaveLength(1);
    expect(out.tests[0]?.name).toBe("two-rows");
    expect(out.tests[0]?.assertion).toBe("equals");
    expect(out.tests[0]?.expected).toBe(2);
  });

  // A real Gemini run (2026-10) often answered with a whole JSON Schema object instead of the asked-for
  // property map. Kept as-is, the forge advertised and probed the keys `type`/`properties`/`required` as
  // the tool's inputs, so a correct percentile tool was refused ("empty output on every probe").
  it.each([
    ["{ type: object, properties, required }", { type: "object", properties: { numbers: { type: "array", items: { type: "number" } }, p: { type: "number" } }, required: ["numbers"] }],
    ["{ properties, required } with no type", { properties: { numbers: { type: "array", items: { type: "number" } }, p: { type: "number" } }, required: ["numbers", "p"] }]
  ])("unwraps a whole JSON Schema object %s into its property map", async (_label, schema) => {
    const payload = JSON.stringify({ ...JSON.parse(GOOD_PAYLOAD), inputSchema: schema });
    const port = createIterativeCodegenFromProvider(makeRecordingProvider(payload).provider, AGENT);
    const out = await port.generate(GAP, [], []);
    expect(out.inputSchema).toEqual({ numbers: { type: "array", items: { type: "number" } }, p: { type: "number" } });
  });

  it("keeps a property map whose own fields are named type or properties", async () => {
    const map = { type: { type: "string" }, properties: { type: "object" } };
    const payload = JSON.stringify({ ...JSON.parse(GOOD_PAYLOAD), inputSchema: map });
    const port = createIterativeCodegenFromProvider(makeRecordingProvider(payload).provider, AGENT);
    expect((await port.generate(GAP, [], [])).inputSchema).toEqual(map);
  });

  it("conditions the prompt on the gap, retrieved peer skills, and prior failures (DGM history-of-what-failed)", async () => {
    const { provider, lastRequest } = makeRecordingProvider(GOOD_PAYLOAD);
    const port = createIterativeCodegenFromProvider(provider, AGENT);

    await port.generate(GAP, [PEER_SKILL], [
      "round 1: fix-tool: off-by-one on trailing newline (tests: two-rows)"
    ]);

    const prompt = promptOf(lastRequest());
    // Gap is present.
    expect(prompt).toContain("csv_row_count");
    expect(prompt).toContain("no existing tool counts rows in a CSV string");
    // Retrieved peer skill is present (ADAS/Voyager priming).
    expect(prompt).toContain("csv_column_count");
    // Prior failure is present (DGM-style what-previously-failed).
    expect(prompt).toContain("off-by-one on trailing newline");
    expect(prompt).toContain("do NOT repeat these dead ends");
  });

  // Fail-closed: a reply the writer cannot use throws ForgeCodegenUnparseableError, and nothing is made up in its
  // place. (It used to return an identity stub with no tests, which the forge adopted as test-gated and passed.)
  it.each([
    ["not JSON", "this is not json at all {{{", "not-json"],
    ["empty", "", "empty"],
    ["only whitespace", "  \n ", "empty"],
    ["JSON without `code`", JSON.stringify({ description: "no code here", tests: [], inputSchema: {} }), "no-code"],
    ["a JSON array", "[1, 2]", "not-json"]
  ])("fails closed on a reply that is %s: ForgeCodegenUnparseableError (%s)", async (_label, reply, detail) => {
    const port = createIterativeCodegenFromProvider(makeRecordingProvider(reply).provider, AGENT);
    const failure = await Promise.resolve(port.generate(GAP, [], [])).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ForgeCodegenUnparseableError);
    expect(failure).toMatchObject({ name: "ForgeCodegenUnparseableError", code: "forge_codegen_unparseable", detail, capability: GAP.capability });
  });

  it("fails closed when the provider throws: ForgeCodegenUnparseableError (no-reply) with the provider's error as its cause", async () => {
    const port = createIterativeCodegenFromProvider(makeThrowingProvider(), AGENT);
    const failure = await Promise.resolve(port.generate(GAP, [], [])).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ForgeCodegenUnparseableError);
    expect((failure as ForgeCodegenUnparseableError).detail).toBe("no-reply");
    expect((failure as Error).cause).toBeInstanceOf(Error);
  });

  it("returns a reply with code and no tests as it is: the forge loop fails it (ForgeNoTestsError), as for any writer", async () => {
    const payload = JSON.stringify({ code: "function t(input) { return input.x; }", description: "x", tests: [], inputSchema: {} });
    const out = await createIterativeCodegenFromProvider(makeRecordingProvider(payload).provider, AGENT).generate(GAP, [], []);
    expect(out.code).toBe("function t(input) { return input.x; }");
    expect(out.tests).toEqual([]);
  });

  it("parses output from a ```json fenced block", async () => {
    const fenced = "Here is the tool:\n```json\n" + GOOD_PAYLOAD + "\n```\nDone.";
    const { provider } = makeRecordingProvider(fenced);
    const port = createIterativeCodegenFromProvider(provider, AGENT);
    const out = await port.generate(GAP, [], []);
    expect(out.tests).toHaveLength(1);
    expect(out.code).toContain("csvRowCount");
  });

  // TIER-3: the parser must thread the model's optional runtime/language/deps through (else a model-driven
  // sandbox tool can never adopt — the fields would be silently dropped and the body hits the pure path).
  it("threads runtime/language/deps from the model JSON into the output", async () => {
    const payload = JSON.stringify({
      code: "import math\ndef tool(input):\n    return math.isqrt(input['n'])",
      description: "integer sqrt via python stdlib",
      tests: [{ name: "isqrt", input: { n: 16 }, assertion: "equals", expected: 4 }],
      inputSchema: { n: { type: "number" } },
      runtime: "sandbox",
      language: "python",
      deps: ["numpy"]
    });
    const { provider } = makeRecordingProvider(payload);
    const port = createIterativeCodegenFromProvider(provider, AGENT);
    const out = await port.generate(GAP, [], []);
    expect(out.runtime).toBe("sandbox");
    expect(out.language).toBe("python");
    expect(out.deps).toEqual(["numpy"]);
  });

  // Lead rulings 375 and 426 (3): the writer is told, in these words, that a sandboxed node body starts without WebAssembly.
  it("tells the writer a sandboxed node body starts without WebAssembly and to use node:http or node:https", async () => {
    const { provider, lastRequest } = makeRecordingProvider(GOOD_PAYLOAD);
    await createIterativeCodegenFromProvider(provider, AGENT).generate(GAP, [], []);
    const prompt = promptOf(lastRequest());
    expect(prompt).toContain("A node body runs with code generation from strings turned off too (node --disallow-code-generation-from-strings).\nA sandboxed node body starts without WebAssembly; use node:http or node:https.\n");
    expect(prompt).not.toContain("fetch and WebSocket can fail");
  });

  it("OMITS the runtime fields for a normal (pure) payload — default path unchanged", async () => {
    const { provider } = makeRecordingProvider(GOOD_PAYLOAD);
    const port = createIterativeCodegenFromProvider(provider, AGENT);
    const out = await port.generate(GAP, [], []);
    expect(out.runtime).toBeUndefined();
    expect(out.language).toBeUndefined();
    expect(out.deps).toBeUndefined();
  });

  it("ignores an invalid language / non-array deps (fail-safe: omit rather than pass garbage)", async () => {
    const payload = JSON.stringify({
      code: "function t(input){return input.x;}",
      description: "x",
      tests: [],
      inputSchema: {},
      runtime: "sandbox",
      language: "ruby", // unsupported → dropped
      deps: "not-an-array" // invalid → dropped
    });
    const { provider } = makeRecordingProvider(payload);
    const port = createIterativeCodegenFromProvider(provider, AGENT);
    const out = await port.generate(GAP, [], []);
    expect(out.runtime).toBe("sandbox");
    expect(out.language).toBeUndefined();
    expect(out.deps).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// createDiagnoseFromProvider — explain-then-patch
// ---------------------------------------------------------------------------

const FAILED_ATTEMPT: ForgeAttempt = {
  round: 1,
  implementationRef: "forge-loop:round-1:csv_row_count",
  code: "function csvRowCount(input) { return input.csv.split('\\n').length; }",
  tests: [
    { name: "two-rows", input: { csv: "a,b\n1,2" }, assertion: "equals", expected: 2 }
  ],
  sandboxResult: { ok: false, reason: "expected 2 got 3" },
  failedTests: ["two-rows"],
  verdict: "fail"
};

describe("createDiagnoseFromProvider", () => {
  it("parses a fix-tool diagnosis into a revised direction with patched code", async () => {
    const payload = JSON.stringify({
      kind: "fix-tool",
      explanation: "trailing newline inflated the count",
      patchedCode: "function csvRowCount(input) { return input.csv.split('\\n').filter(Boolean).length; }"
    });
    const { provider, lastRequest } = makeRecordingProvider(payload);
    const diagnose = createDiagnoseFromProvider(provider, AGENT);

    const out = await diagnose(FAILED_ATTEMPT);

    expect(out.kind).toBe("fix-tool");
    expect(out.explanation).toContain("trailing newline");
    expect(out.patchedCode).toContain("filter(Boolean)");
    expect(out.patchedTests).toBeUndefined();

    // The prompt is conditioned on the failing round (explain-then-patch).
    const prompt = promptOf(lastRequest());
    expect(prompt).toContain("two-rows");
    expect(prompt).toContain("expected 2 got 3");
    expect(prompt).toContain("Forged JavaScript runs with code generation from strings off");
    expect(prompt).toContain("in-process `import()` is also refused");
    expect(prompt).toContain("Python is unchanged by these JavaScript settings");
  });

  it("parses a fix-call diagnosis with patched tests", async () => {
    const payload = JSON.stringify({
      kind: "fix-call",
      explanation: "the test expected the wrong count",
      patchedCode: FAILED_ATTEMPT.code,
      patchedTests: [
        { name: "two-rows", input: { csv: "a,b\n1,2" }, assertion: "equals", expected: 3 }
      ]
    });
    const { provider } = makeRecordingProvider(payload);
    const diagnose = createDiagnoseFromProvider(provider, AGENT);

    const out = await diagnose(FAILED_ATTEMPT);

    expect(out.kind).toBe("fix-call");
    expect(out.patchedTests).toHaveLength(1);
    expect(out.patchedTests?.[0]?.expected).toBe(3);
  });

  it("fails soft on unparseable diagnosis: re-emits the prior code as a no-op patch", async () => {
    const { provider } = makeRecordingProvider("not json {{{");
    const diagnose = createDiagnoseFromProvider(provider, AGENT);
    const out = await diagnose(FAILED_ATTEMPT);
    expect(out.kind).toBe("fix-tool");
    expect(out.patchedCode).toBe(FAILED_ATTEMPT.code);
    expect(out.patchedTests).toBeUndefined();
  });

  it("fails soft when the provider throws", async () => {
    const diagnose = createDiagnoseFromProvider(makeThrowingProvider(), AGENT);
    const out = await diagnose(FAILED_ATTEMPT);
    expect(out.patchedCode).toBe(FAILED_ATTEMPT.code);
  });
});
