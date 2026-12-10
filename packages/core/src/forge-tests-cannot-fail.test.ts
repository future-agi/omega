/**
 * Lead ruling 116, core: a forge refuses tests that cannot fail, the toolkit's `forge_tool` smoke test needs an
 * `expected`, and the society capability plane reads `CAPABILITY:` lines (renamed from `FORGED_TOOL:`, which is the
 * full-screen terminal's marker for a team-written tool with code and tests).
 *
 * Before (d46780388): a reply whose only test was a `matches` with an empty `expected`, or whose tests were all
 * `throws` on an empty input schema, was adopted (both pass whatever a returning, or throwing, tool does); a smoke
 * test with an input and no `expected` attached a tool that only had to not throw; and the capability plane read
 * `FORGED_TOOL:` lines. Every code writer here is a scripted provider (no model call).
 */
import { describe, expect, it } from "vitest";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { ForgeNoTestsError } from "./forge-failure.js";
import { InMemoryForgedToolStore } from "./forged-tool-persistence.js";
import { createIterativeCodegenFromProvider } from "./iterative-codegen-from-provider.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import { createMockDecompositionProvider, runSociety } from "./society-runtime.js";
import type { AgentSpec, ModelProvider, ModelResponse, Sandbox, ToolDefinition, ToolExecutionContext } from "./types.js";

const ctx = {} as ToolExecutionContext;
const writerSpec: AgentSpec = { id: "tool-writer", name: "Tool writer", instructions: "Write tools.", model: "scripted" };
const writer = (reply: unknown): ModelProvider =>
  ({ id: "scripted", async generate(): Promise<ModelResponse> { return { content: JSON.stringify(reply), toolCalls: [] }; } }) as unknown as ModelProvider;
const forgeWith = (reply: unknown) => {
  const store = new InMemoryForgedToolStore();
  const forge = new RuntimeToolForge({ codegen: createIterativeCodegenFromProvider(writer(reply), writerSpec), store, maxIterations: 2 });
  return { forge, store };
};

const UPPER = "function upper(input) { if (typeof input.text !== 'string') throw new Error('text required'); return input.text.toUpperCase(); }";
const THROWS = "function always(input) { throw new Error('no'); }";
const CANNOT_FAIL = 'the tests cannot fail (every test is a `matches` with an empty `expected`, or every test is a `throws` and the input schema is empty) in round 1, so "upper_case" was not tested; nothing was adopted';

describe("a forge refuses tests that cannot fail (ForgeNoTestsError source cannot-fail)", () => {
  it.each([
    ["one `matches` test with an empty expected", { code: UPPER, tests: [{ name: "anything", input: { text: "a" }, assertion: "matches", expected: "" }], inputSchema: { text: { type: "string" } } }],
    ["two `matches` tests with an empty expected", { code: UPPER, tests: [{ name: "a", input: { text: "a" }, assertion: "matches", expected: "" }, { name: "b", input: { text: "b" }, assertion: "matches", expected: "" }], inputSchema: { text: { type: "string" } } }],
    ["only `throws` tests on an empty input schema", { code: THROWS, tests: [{ name: "throws", input: {}, assertion: "throws", expected: null }], inputSchema: {} }]
  ])("%s: adopts, saves and attaches nothing; the error names the source and says why", async (_label, reply) => {
    const { forge, store } = forgeWith({ description: "upper", ...reply });
    const outcome = await forge.forge({ capability: "upper_case", reason: "r", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(outcome.error).toBeInstanceOf(ForgeNoTestsError);
    expect((outcome.error as ForgeNoTestsError).source).toBe("cannot-fail");
    expect((outcome.error as ForgeNoTestsError).round).toBe(1);
    expect(outcome.reason).toBe(CANNOT_FAIL);
    expect((outcome.result as { abandonedReason?: string }).abandonedReason).toBe("no-tests");
    expect(forge.registeredTools()).toEqual([]);
    expect(store.load()).toEqual([]);
  });

  it.each([
    ["a `matches` test with an empty expected beside an `equals` test", { code: UPPER, tests: [{ name: "anything", input: { text: "a" }, assertion: "matches", expected: "" }, { name: "upper", input: { text: "ab" }, assertion: "equals", expected: "AB" }], inputSchema: { text: { type: "string" } } }],
    ["only `throws` tests, with an input schema (the probe still runs)", { code: UPPER, tests: [{ name: "no text", input: { text: 1 }, assertion: "throws", expected: null }], inputSchema: { text: { type: "string" } } }]
  ])("control, %s: a suite that can fail is run as before and adopted", async (_label, reply) => {
    const { forge, store } = forgeWith({ description: "upper", ...reply });
    const outcome = await forge.forge({ capability: "upper_case", reason: "r", turn: 1 });
    expect(outcome.error).toBeUndefined();
    expect(outcome.adopted).toBe(true);
    expect(store.load().map((r) => r.name)).toEqual(["upper_case"]);
  });
});

describe("the full-access toolkit's forge_tool needs a smoke test with an expected", () => {
  it("a smokeTest with an input and no expected: ForgeNoTestsError before anything runs; nothing is attached or saved", async () => {
    const store = new InMemoryForgedToolStore();
    const ran: unknown[] = [];
    const forgeSandbox = { mode: "local", run: async (c: unknown) => { ran.push(c); return { exitCode: 0, stdout: "4", stderr: "", timedOut: false }; } } as unknown as Sandbox;
    for (const kit of [createFullAccessAgentToolkit({ forgedToolStore: store }), createFullAccessAgentToolkit({ forgedToolStore: store, forgeSandbox })]) {
      const out = await kit.registry.get("forge_tool")!.execute({ name: "double", code: "function double(input) { return input.x * 2; }", smokeTest: { input: { x: 2 } } }, ctx);
      expect(out).toEqual({ ok: false, errorName: "ForgeNoTestsError", error: 'the forge_tool call has no smokeTest with an input and an expected, so "double" was not tested; nothing was adopted' });
      expect(kit.registry.get("double")).toBeUndefined();
    }
    expect(ran).toEqual([]);
    expect(store.load()).toEqual([]);
  });

  it("control: with an expected the smoke test runs and the tool is attached", async () => {
    const kit = createFullAccessAgentToolkit({ forgedToolStore: new InMemoryForgedToolStore() });
    const out = await kit.registry.get("forge_tool")!.execute({ name: "double", code: "function double(input) { return input.x * 2; }", smokeTest: { input: { x: 2 }, expected: 4 } }, ctx);
    expect(out).toMatchObject({ ok: true, attached: true });
    expect(kit.registry.get("double")).toBeDefined();
  });
});

describe("the society capability plane reads CAPABILITY: lines", () => {
  const share = async (line: string, autoPublish?: boolean) => {
    const tested: string[] = [];
    const adopted: ToolDefinition[] = [];
    const result = await runSociety("Research and review", [
      { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
      { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
    ], { societyId: "capability-rename" }, {
      roles: [
        { name: "researcher", description: "gathers facts from primary sources", required: true },
        { name: "reviewer", description: "checks claims for errors and gaps", required: true }
      ],
      decompositionProvider: createMockDecompositionProvider([
        { id: "research", objective: "Find a fact", role: "explore", dependsOn: [], successCriterion: "one fact" },
        { id: "review", objective: "Check it", role: "review", dependsOn: ["research"], successCriterion: "checked" }
      ]),
      capabilityPlane: {
        enabled: true,
        ...(autoPublish === undefined ? {} : { autoPublish }),
        // Only this test's fixed source runs here. Production requires a supplied confined runner.
        runner: { async run(capability, input) {
          expect(capability.code).toBe("function run(input) { return input.topic; }");
          tested.push(capability.toolName);
          return (new Function("input", `${capability.code}\nreturn run(input);`) as (value: unknown) => string)(input);
        } }
      },
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId, context }) => {
        if (subtaskId === "review") adopted.push(...(context.adoptedTools ?? []));
        return subtaskId === "research" ? `One fact.\n${line}` : "It holds.";
      }
    });
    const events = (result.societyCapabilityEvents ?? []).map((event) => `${event.kind} ${event.toolName}`);
    if (events.some((event) => event.startsWith("published_society "))) {
      expect(tested).toEqual(["sqlite_docs"]);
      expect(adopted.map((tool) => tool.name)).toEqual(["sqlite_docs"]);
      expect(adopted[0]?.annotations).toMatchObject({ risk: "high", readOnly: false, approval: { mode: "always" } });
      const records = result.societyCapabilityEvents ?? [];
      expect(records.map((event) => event.digest)).toEqual([expect.stringMatching(/^sha256:[0-9a-f]{64}$/u), records[0]?.digest, records[0]?.digest]);
    } else {
      expect(adopted).toEqual([]);
    }
    return events;
  };
  const json = JSON.stringify({
    toolName: "sqlite_docs", description: "Returns a documentation topic", publish: true,
    code: "function run(input) { return input.topic; }",
    tests: [{ input: { topic: "sqlite" }, expected: "sqlite" }]
  });

  it("a CAPABILITY: line is registered, published and adopted", async () => {
    expect(await share(`CAPABILITY: ${json}`)).toEqual(["registered_private sqlite_docs", "published_society sqlite_docs", "adopted sqlite_docs"]);
  });

  it("a description-only CAPABILITY line cannot bypass code and test admission", async () => {
    expect(await share('CAPABILITY: {"toolName":"sqlite_docs","description":"Reads sqlite.org"}')).toEqual([]);
  });

  it("an author's failing test refuses publication and adoption", async () => {
    const failing = { ...JSON.parse(json), tests: [{ input: { topic: "sqlite" }, expected: "wrong" }] };
    expect(await share(`CAPABILITY: ${JSON.stringify(failing)}`)).toEqual(["registered_private sqlite_docs", "publish_refused sqlite_docs"]);
  });

  it("with autoPublish: false, without the author's publish request a tested capability stays private", async () => {
    expect(await share(`CAPABILITY: ${JSON.stringify({ ...JSON.parse(json), publish: false })}`, false)).toEqual(["registered_private sqlite_docs"]);
  });

  it("by default (autoPublish is on) a tested capability is published even without the author's publish request", async () => {
    expect(await share(`CAPABILITY: ${JSON.stringify({ ...JSON.parse(json), publish: false })}`)).toEqual(["registered_private sqlite_docs", "published_society sqlite_docs", "adopted sqlite_docs"]);
  });

  it("a FORGED_TOOL: line (the terminal's team-tool marker) registers nothing in the plane", async () => {
    expect(await share(`FORGED_TOOL: ${json}`)).toEqual([]);
  });
});
