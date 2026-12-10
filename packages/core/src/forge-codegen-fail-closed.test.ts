/**
 * A forge with nothing to test FAILS, with a named error, and adopts, saves and attaches nothing.
 *
 * Before: `createIterativeCodegenFromProvider` turned a reply it could not parse (or an empty one) into an identity
 * stub with no tests, and the forge adopted any code with no tests: the test gate ran zero tests and the probe was
 * skipped for an empty schema, so round 1 "passed". `forge_tool` then said "Forged + adopted ... (test-gated, passed
 * in 1 round)", the tool was saved and restored on later runs, a repair replaced a working tool with the stub, and the
 * full-access toolkit attached a `forge_tool` call that had no smoke test.
 *
 * Every code writer here is a scripted provider (no model call): an unparseable reply, an empty reply, a reply with
 * code and no tests, and a well-formed reply with a passing test (the control).
 */
import { describe, expect, it } from "vitest";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { createForgeTool, createImproveTool } from "./forge-tool.js";
import { ForgeCodegenUnparseableError, ForgeNoTestsError, forgeNotAdoptedReason } from "./forge-failure.js";
import {
  InMemoryForgedToolStore,
  ToolHealthLedger,
  UNTESTED_FORGE_STUB_CODE,
  isUntestedForgeStub,
  makeForgedToolRecord
} from "./forged-tool-persistence.js";
import { createIterativeCodegenFromProvider } from "./iterative-codegen-from-provider.js";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry } from "./index.js";
import { RuntimeToolForge, createForgeEmbedder } from "./runtime-tool-forge.js";
import { runForgeLoop, type ForgeLoopOptions, type IterativeCodegenPort } from "./tool-forge-loop.js";
import { createReversibleToolRegistry } from "./tool-self-extension.js";
import { createSkillLibrary } from "./skill-library.js";
import { defineSkillArtifact } from "./skill-artifact.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, Sandbox, ToolExecutionContext } from "./types.js";

const P95 = "function p95(input) { const s = [...input.samples].sort((a, b) => a - b); return s[Math.ceil(0.95 * s.length) - 1]; }";
const REPLIES = {
  unparseable: "Sorry, I can't write that tool.",
  empty: "",
  noTests: JSON.stringify({ code: P95, description: "p95", tests: [], inputSchema: { samples: { type: "array" } } }),
  malformedTestsOnly: JSON.stringify({ code: P95, description: "p95", tests: [{ name: "no input or assertion" }], inputSchema: { samples: { type: "array" } } }),
  wellFormed: JSON.stringify({
    code: P95,
    description: "p95 by nearest rank",
    tests: [{ name: "ten", input: { samples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, assertion: "equals", expected: 10 }],
    inputSchema: { samples: { type: "array", items: { type: "number" } } }
  })
};
const ctx = {} as ToolExecutionContext;
const writerSpec: AgentSpec = { id: "tool-writer", name: "Tool writer", instructions: "Write tools.", model: "scripted" };

/** The code writer's provider: every request gets `reply` (or throws), and is counted. */
function scriptedWriter(reply: string | Error): ModelProvider & { requests: number } {
  const provider = {
    id: "scripted",
    requests: 0,
    async generate(): Promise<ModelResponse> {
      provider.requests += 1;
      if (reply instanceof Error) throw reply;
      return { content: reply, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    }
  };
  return provider as unknown as ModelProvider & { requests: number };
}

function forgeWith(reply: string | Error, extra: Partial<ConstructorParameters<typeof RuntimeToolForge>[0]> = {}) {
  const store = new InMemoryForgedToolStore();
  const forge = new RuntimeToolForge({ codegen: createIterativeCodegenFromProvider(scriptedWriter(reply), writerSpec), store, maxIterations: 2, ...extra });
  return { forge, store };
}

const NOTHING_TO_TEST: [string, string, typeof ForgeCodegenUnparseableError | typeof ForgeNoTestsError, string, string][] = [
  ["an unparseable reply", REPLIES.unparseable, ForgeCodegenUnparseableError, "codegen-unparseable", "the code writer's reply was not a JSON object"],
  ["an empty reply", REPLIES.empty, ForgeCodegenUnparseableError, "codegen-unparseable", "the code writer's reply was empty"],
  ["a reply with code and no tests", REPLIES.noTests, ForgeNoTestsError, "no-tests", "carried no test the forge could run"],
  ["a reply whose only tests are malformed", REPLIES.malformedTestsOnly, ForgeNoTestsError, "no-tests", "carried no test the forge could run"]
];

describe("RuntimeToolForge.forge: a reply with nothing to test fails the forge with a named error", () => {
  it.each(NOTHING_TO_TEST)("%s: adopts, saves and attaches nothing; result and reason name the error", async (_label, reply, ErrorClass, abandoned, words) => {
    const { forge, store } = forgeWith(reply);
    const outcome = await forge.forge({ capability: "p95_latency", reason: "No percentile tool.", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(outcome.error).toBeInstanceOf(ErrorClass);
    expect(outcome.error!.name).toBe(ErrorClass.name);
    expect(outcome.reason).toBe(outcome.error!.message);
    expect(outcome.reason).toContain(words);
    expect(outcome.reason).toMatch(/nothing was adopted$/);
    expect((outcome.result as { abandonedReason?: string }).abandonedReason).toBe(abandoned);
    expect(outcome.hint).toBeUndefined();
    expect(JSON.stringify({ ...outcome, error: outcome.error?.message })).not.toMatch(/test-gated|passed in|Forged \+ adopted/);
    expect(forge.registeredTools()).toEqual([]);
    expect(store.load()).toEqual([]);
  });

  it("a provider that throws: ForgeCodegenUnparseableError (no-reply) carrying the provider's error", async () => {
    const { forge } = forgeWith(new Error("HTTP 503"));
    const outcome = await forge.forge({ capability: "p95_latency", reason: "r", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(outcome.error).toBeInstanceOf(ForgeCodegenUnparseableError);
    expect((outcome.error as ForgeCodegenUnparseableError).detail).toBe("no-reply");
    expect(outcome.reason).toContain("HTTP 503");
    expect(forge.registeredTools()).toEqual([]);
  });

  it("control: a well-formed reply whose test passes is adopted, saved and callable, as before", async () => {
    const { forge, store } = forgeWith(REPLIES.wellFormed);
    const outcome = await forge.forge({ capability: "p95_latency", reason: "r", turn: 1 });
    expect(outcome.adopted).toBe(true);
    expect(outcome.error).toBeUndefined();
    expect(outcome.reason).toBeUndefined();
    expect(outcome.hint).toContain("(test-gated, passed in 1 round)");
    expect(await forge.getRegisteredTool("p95_latency")!.execute({ samples: [3, 1, 2] } as never, ctx)).toBe(3);
    expect(store.load().map((r) => r.name)).toEqual(["p95_latency"]);
  });
});

describe("forge_tool reports what ran", () => {
  it.each(NOTHING_TO_TEST)("%s: ok false, the error's name, and the forge's reason; never test-gated or passed", async (_label, reply, ErrorClass, _abandoned, words) => {
    const { forge } = forgeWith(reply);
    const out = (await createForgeTool({ forge }).execute({ capability: "p95_latency", reason: "r" }, ctx)) as Record<string, JsonValue>;
    expect(out).toMatchObject({ ok: false, adopted: false, forgesUsed: 1, error: ErrorClass.name });
    expect(out["message"]).toMatch(/^forge_tool failed: /);
    expect(out["message"]).toContain(words);
    expect(out["hint"]).toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/test-gated|passed in|adopted a tool/);
  });

  it("a forge that ran and was refused gives its own reason, not 'its self-tests did not pass'", async () => {
    const { forge } = forgeWith(REPLIES.wellFormed, { maxForgesPerRun: 1 });
    const tool = createForgeTool({ forge });
    expect(await tool.execute({ capability: "p95_latency", reason: "r" }, ctx)).toMatchObject({ ok: true, adopted: true });
    const second = (await tool.execute({ capability: "p99_latency", reason: "r" }, ctx)) as Record<string, JsonValue>;
    expect(second).toMatchObject({ ok: true, adopted: false });
    expect(second["message"]).toBe(`forge_tool: ran for "p99_latency" but did not adopt a tool: this run's forge budget is spent, so the code writer was not asked (1).`);
  });

  it("control: a well-formed reply is adopted with the test-gated hint", async () => {
    const { forge } = forgeWith(REPLIES.wellFormed);
    const out = (await createForgeTool({ forge }).execute({ capability: "p95_latency", reason: "r" }, ctx)) as Record<string, JsonValue>;
    expect(out).toMatchObject({ ok: true, adopted: true, message: `forge_tool: forged + adopted a tool for "p95_latency" (now callable this turn).` });
    expect(out["hint"]).toContain("test-gated, passed in 1 round");
    expect(out["error"]).toBeUndefined();
  });
});

/** The agent calls forge_tool on turn 1 and records what it is offered on turn 2. */
class ForgeOnceProvider implements ModelProvider {
  readonly id = "agent-model";
  readonly supports = ["text"] as const;
  readonly offered: string[][] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.offered.push((request.tools ?? []).map((t) => t.name));
    if (this.offered.length === 1) return { content: "", toolCalls: [{ id: "f1", name: "forge_tool", arguments: { capability: "p95_latency", reason: "r" } }] };
    return { content: "done" };
  }
}

describe("OmegaRuntime with a toolForgeEngine: a failed forge attaches nothing to the run", () => {
  it.each([["unparseable", REPLIES.unparseable], ["no tests", REPLIES.noTests]])("%s: no tool_forge.adopted, no new tool offered, the tool result says failed", async (_label, reply) => {
    const provider = new ForgeOnceProvider();
    const trace = new InMemoryTraceSink();
    const { forge } = forgeWith(reply);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace, maxTurns: 3, toolForgeEngine: forge });
    const agent: AgentSpec = { id: "forger", name: "Forger", instructions: "Forge.", model: "agent-model", tools: [], sandbox: { mode: "none" } };
    const output = await runtime.run(agent, { input: "p95 of my samples", sessionId: "forge-fails" });
    expect(trace.events.some((e) => e.kind === "tool_forge.adopted")).toBe(false);
    expect(provider.offered[1]).not.toContain("p95_latency");
    const forged = output.toolResults.find((r) => r.name === "forge_tool");
    expect(forged?.content).toMatchObject({ ok: false, adopted: false });
    expect(JSON.stringify(forged?.content)).not.toMatch(/test-gated|passed in/);
  });
});

function sickToolSetup(repairReply: string) {
  const original = makeForgedToolRecord({ name: "ratio", description: "a / b", inputSchemaProperties: { a: { type: "number" }, b: { type: "number" } }, code: "function ratio(input) { return input.a / input.b; }" });
  const store = new InMemoryForgedToolStore([original]);
  const health = new ToolHealthLedger();
  for (let i = 0; i < 6; i += 1) health.recordCall("ratio", "empty");
  const forge = new RuntimeToolForge({ codegen: createIterativeCodegenFromProvider(scriptedWriter(repairReply), writerSpec), store, health, selfHeal: true, maxIterations: 1 });
  return { original, store, forge };
}

describe("a repair after a failed run (runHealthPass, improve_tool) with nothing to test", () => {
  it.each([["unparseable", REPLIES.unparseable, "not a JSON object"], ["no tests", REPLIES.noTests, "carried no test"]])("%s: the tool keeps its saved code, and the report says the repair failed and why", async (_label, reply, words) => {
    const { original, store, forge } = sickToolSetup(reply);
    const pass = await forge.runHealthPass();
    expect(pass.repaired).toEqual([]);
    expect(pass.skipped).toEqual(["ratio"]);
    expect(pass.failed).toHaveLength(1);
    expect(pass.failed[0]!.reason).toContain(words);
    expect(store.load()[0]!.code).toBe(original.code);
    expect(store.load()[0]!.version).toBe(original.version);
    expect(await forge.getRegisteredTool("ratio")!.execute({ a: 6, b: 3 } as never, ctx)).toBe(2);
  });

  it("improve_tool names the failed repair and its reason, never 'repaired'", async () => {
    const { forge } = sickToolSetup(REPLIES.unparseable);
    const out = (await createImproveTool({ forge }).execute({}, ctx)) as Record<string, JsonValue>;
    expect(out).toMatchObject({ ok: true, repaired: [], skipped: ["ratio"] });
    expect(out["message"]).toContain("repair of ratio failed: the code writer's reply was not a JSON object");
    expect(out["message"]).toContain("keeps its previous version");
  });
});

describe("restore: a stub an earlier forge saved untested is never attached again", () => {
  const stub = makeForgedToolRecord({ name: "p95_latency", description: "Synthesized tool for capability: p95_latency. Reason: r", inputSchemaProperties: {}, code: UNTESTED_FORGE_STUB_CODE });
  const good = makeForgedToolRecord({ name: "ratio", description: "a / b", inputSchemaProperties: { a: { type: "number" } }, code: "function ratio(input) { return input.a / 2; }" });

  it("RuntimeToolForge at construction registers the good record only; the stub stays in the store", () => {
    const store = new InMemoryForgedToolStore([stub, good]);
    const forge = new RuntimeToolForge({ codegen: { generate: () => { throw new Error("no codegen in restore"); } }, store });
    expect(forge.registeredTools().map((t) => t.name)).toEqual(["ratio"]);
    expect(store.load().map((r) => r.name)).toEqual(["p95_latency", "ratio"]);
  });

  it("the toolkit's build-time sync and sync_tools skip it", async () => {
    const store = new InMemoryForgedToolStore([stub, good]);
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store });
    expect(kit.registry.get("ratio")).toBeDefined();
    expect(kit.registry.get("p95_latency")).toBeUndefined();
    expect(await kit.registry.get("sync_tools")!.execute({}, ctx)).toMatchObject({ added: [], skipped: ["p95_latency"] });
  });

  it("isUntestedForgeStub matches the stub alone or sandbox-wrapped, with no schema, and nothing else", () => {
    expect(isUntestedForgeStub(stub)).toBe(true);
    expect(isUntestedForgeStub({ ...stub, code: `${UNTESTED_FORGE_STUB_CODE}\nconst tool = (input) => forgedTool(input);` })).toBe(true);
    expect(isUntestedForgeStub({ ...stub, inputSchemaProperties: { x: { type: "string" } } })).toBe(false);
    expect(isUntestedForgeStub(good)).toBe(false);
  });
});

describe("the full-access toolkit's forge_tool: a call with no smoke test fails with ForgeNoTestsError", () => {
  it.each([["no smokeTest", {}], ["a smokeTest with no input", { smokeTest: { expected: 4 } }]])("%s: nothing runs, nothing is attached or saved", async (_label, extra) => {
    const store = new InMemoryForgedToolStore();
    const ran: unknown[] = [];
    const forgeSandbox = { mode: "local", run: async (c: unknown) => { ran.push(c); return { exitCode: 0, stdout: "4", stderr: "", timedOut: false }; } } as unknown as Sandbox;
    for (const kit of [createFullAccessAgentToolkit({ forgedToolStore: store }), createFullAccessAgentToolkit({ forgedToolStore: store, forgeSandbox })]) {
      const out = await kit.registry.get("forge_tool")!.execute({ name: "double", code: "function double(input) { return input.x * 2; }", ...extra }, ctx);
      expect(out).toMatchObject({ ok: false, errorName: "ForgeNoTestsError" });
      expect((out as { error: string }).error).toContain("has no smokeTest with an input");
      expect(kit.registry.get("double")).toBeUndefined();
    }
    expect(ran).toEqual([]);
    expect(store.load()).toEqual([]);
  });

  it("control: a passing smoke test attaches and saves the tool, as before", async () => {
    const store = new InMemoryForgedToolStore();
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store });
    const out = await kit.registry.get("forge_tool")!.execute({ name: "double", code: "function double(input) { return input.x * 2; }", smokeTest: { input: { x: 2 }, expected: 4 } }, ctx);
    expect(out).toMatchObject({ ok: true, attached: true, persisted: true });
    expect(await kit.registry.get("double")!.execute({ x: 5 } as never, ctx)).toBe(10);
    expect(store.load().map((r) => r.name)).toEqual(["double"]);
  });
});

function loopOptions(codegenPort: IterativeCodegenPort, validated: unknown[], extra: Partial<ForgeLoopOptions> = {}): ForgeLoopOptions {
  return {
    registry: createReversibleToolRegistry(),
    sandbox: { mode: "none" } as unknown as Sandbox,
    sandboxValidator: (proposal) => { validated.push(proposal); return { ok: true }; },
    toolFactory: (proposal) => ({ name: proposal.proposedName, description: "t", inputSchema: { type: "object", properties: {} }, execute: async () => "ok" }),
    artifact: defineSkillArtifact({ name: "s", version: "1.0.0", description: "s", tools: [] }, { allowedTools: ["parse_csv"] }),
    skillLibrary: createSkillLibrary(createForgeEmbedder()),
    codegenPort,
    diagnosePort: (attempt) => ({ kind: "fix-call", explanation: "drop the tests", patchedCode: attempt.code, patchedTests: [] }),
    config: { maxRounds: 3, requireSignedArtifact: false, injectedClock: () => 0, injectedId: () => "x" },
    ...extra
  };
}
const GAP = { capability: "parse_csv", reason: "no csv tool" };
const CODE = "function parse_csv(input) { return input.csv.split(','); }";

describe("runForgeLoop: any code writer, and a diagnosis, with nothing to test", () => {
  it("a port that returns no tests: no-tests (reply, round 1), the validator never runs", async () => {
    const validated: unknown[] = [];
    const result = await runForgeLoop(GAP, loopOptions({ generate: () => ({ code: CODE, description: "d", tests: [], inputSchema: {} }) }, validated));
    expect(result).toMatchObject({ applied: false, abandonedReason: "no-tests", rounds: [] });
    expect(result.error).toBeInstanceOf(ForgeNoTestsError);
    expect(result.error).toMatchObject({ source: "reply", round: 1 });
    expect(validated).toEqual([]);
  });

  it("a diagnosis that patches the tests to none: no-tests (diagnosis, round 2) after round 1 failed", async () => {
    const validated: unknown[] = [];
    const tests = [{ name: "t", input: { csv: "a,b" } as JsonObject, assertion: "equals" as const, expected: ["a", "b"] }];
    const result = await runForgeLoop(GAP, loopOptions({ generate: () => ({ code: CODE, description: "d", tests, inputSchema: {} }) }, validated, {
      sandboxValidator: (proposal) => { validated.push(proposal); return { ok: false, reason: "1/1 failed", detail: { failedTests: ["t"] } }; }
    }));
    expect(result).toMatchObject({ applied: false, abandonedReason: "no-tests" });
    expect(result.error).toMatchObject({ source: "diagnosis", round: 2 });
    expect(validated).toHaveLength(1);
  });

  it("a port that throws ForgeCodegenUnparseableError: codegen-unparseable; any other throw propagates", async () => {
    const unusable = await runForgeLoop(GAP, loopOptions({ generate: () => { throw new ForgeCodegenUnparseableError("parse_csv", "not-json"); } }, []));
    expect(unusable).toMatchObject({ applied: false, abandonedReason: "codegen-unparseable" });
    await expect(runForgeLoop(GAP, loopOptions({ generate: () => { throw new Error("port bug"); } }, []))).rejects.toThrow("port bug");
  });
});

describe("forgeNotAdoptedReason builds the sentence from what ran", () => {
  it("names the last round's failed tests and reason, the budget, a governed refusal and a thrown error", () => {
    expect(forgeNotAdoptedReason({ abandonedReason: "max-rounds", rounds: [{ failedTests: ["a"], sandboxResult: { reason: "1/1 forged test(s) failed" } }] }))
      .toBe("its tests did not pass in 1 round; failed: a; 1/1 forged test(s) failed");
    expect(forgeNotAdoptedReason({ abandonedReason: "forge-budget-exhausted", budget: 3 })).toBe("this run's forge budget is spent, so the code writer was not asked (3)");
    expect(forgeNotAdoptedReason({}, "no empowerment probe plan")).toBe("governed admission refused it: no empowerment probe plan");
    expect(forgeNotAdoptedReason({ abandonedReason: "forge-error", error: "boom" })).toBe("the forge failed: boom");
  });
});

// Verify polish (FORGE-STUB-verify MEDIUM-1, MEDIUM-2, LOW-2): each message below is pinned word for word.
const SAMPLES = { samples: { type: "array", items: { type: "number" } } } as JsonObject;
const TEN_TEST = [{ name: "p95 of 1..10", input: { samples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] } as JsonObject, assertion: "equals" as const, expected: 10 }];
const writes = (code: string, tests: typeof TEN_TEST = TEN_TEST): IterativeCodegenPort => ({ generate: () => ({ code, description: "d", tests, inputSchema: SAMPLES }) });
const EMPTY_PROBE = "admission probe: the tool returned an empty or undefined result, or failed, on every probe input that counts (an input its tests do not cover, built from its input schema): a tool that returns nothing for real inputs is the generic-eval failure class";
const EVAL_SHIM = "admission: forged body is a passthrough/eval-shim (essentially `eval(input)` / `new Function(...)` with no domain logic) — rejected to prevent generic JS-eval tools";
const NO_COMPILE = "forged code did not compile into a callable function";

describe("forge_tool names failed tests only when the tests themselves failed", () => {
  it.each([
    ["its test passes, then it returns nothing for the inputs made from its schema", "function p95(input) { return input.samples.length === 10 ? 10 : null; }", TEN_TEST, EMPTY_PROBE],
    ["a passthrough body, refused before any test runs", "function p95(input) { return eval(input.expr); }", [{ name: "evaluates", input: { expr: "10" } as JsonObject, assertion: "equals" as const, expected: 10 }], EVAL_SHIM],
    ["code that does not compile, so no test runs", "function p95(input) { return ; ; }}}", TEN_TEST, NO_COMPILE]
  ])("%s: 'a check refused it', with that check's reason and no test named", async (_label, code, tests, reason) => {
    const forge = new RuntimeToolForge({ codegen: writes(code, tests), maxIterations: 1 });
    const out = (await createForgeTool({ forge }).execute({ capability: "p95", reason: "r" }, ctx)) as Record<string, JsonValue>;
    expect(out).toMatchObject({ ok: true, adopted: false });
    expect(out["message"]).toBe(`forge_tool: ran for "p95" but did not adopt a tool: a check refused it in round 1: ${reason}.`);
  });

  it("over several rounds it names the round the check refused", async () => {
    const forge = new RuntimeToolForge({ codegen: writes("function p95(input) { return ; ; }}}"), maxIterations: 2 });
    const out = (await createForgeTool({ forge }).execute({ capability: "p95", reason: "r" }, ctx)) as Record<string, JsonValue>;
    expect(out["message"]).toBe(`forge_tool: ran for "p95" but did not adopt a tool: a check refused it in round 2 of 2: ${NO_COMPILE}.`);
  });

  it("control: a test that ran and failed is named, as before", async () => {
    const forge = new RuntimeToolForge({ codegen: writes("function p95(input) { return input.samples[0]; }"), maxIterations: 1 });
    const out = (await createForgeTool({ forge }).execute({ capability: "p95", reason: "r" }, ctx)) as Record<string, JsonValue>;
    expect(out["message"]).toBe(`forge_tool: ran for "p95" but did not adopt a tool: its tests did not pass in 1 round; failed: p95 of 1..10; 1/1 forged test(s) failed.`);
  });

  it("forgeNotAdoptedReason: the sandbox's test failure names its tests; another sandbox refusal, no round, or no reason does not", () => {
    const round = (reason: string | undefined) => ({ failedTests: ["a", "b"], sandboxResult: reason === undefined ? {} : { reason } });
    expect(forgeNotAdoptedReason({ abandonedReason: "max-rounds", rounds: [round("forge-sandbox: 2/2 test(s) failed in the sandbox")] }))
      .toBe("its tests did not pass in 1 round; failed: a, b; forge-sandbox: 2/2 test(s) failed in the sandbox");
    expect(forgeNotAdoptedReason({ abandonedReason: "max-rounds", rounds: [round("1/2 forged test(s) failed"), round("forge-sandbox: empty code body")] }))
      .toBe("a check refused it in round 2 of 2: forge-sandbox: empty code body");
    expect(forgeNotAdoptedReason({ abandonedReason: "max-rounds", rounds: [round(undefined)] })).toBe("a check refused it in round 1, and gave no reason");
    expect(forgeNotAdoptedReason({ abandonedReason: "max-rounds", rounds: [] })).toBe("no forge round ran");
  });
});

describe("improve_tool says why a tool was not repaired", () => {
  it("a retired tool stays unhealthy: the next pass says it is retired or has no saved record, not that self-heal is off", async () => {
    const { store, forge } = sickToolSetup(REPLIES.unparseable);
    const improve = createImproveTool({ forge });
    const passes: Record<string, JsonValue>[] = [];
    for (let i = 0; i < 4; i += 1) passes.push((await improve.execute({}, ctx)) as Record<string, JsonValue>);
    expect(passes.map((p) => p["retired"])).toEqual([[], [], ["ratio"], []]);
    expect(store.load()[0]).toMatchObject({ name: "ratio", retired: true });
    expect(passes[3]).toMatchObject({ ok: true, unhealthy: ["ratio"], repaired: [], retired: [], skipped: ["ratio"] });
    expect(passes[3]!["message"]).toBe("improve_tool: 1 unhealthy tool(s) [ratio] — none was repaired, because [ratio] is retired or has no saved record; nothing changed.");
  });

  it("with self-heal off, the pass does nothing and says so", async () => {
    const original = makeForgedToolRecord({ name: "ratio", description: "a / b", inputSchemaProperties: { a: { type: "number" } }, code: "function ratio(input) { return input.a / 2; }" });
    const health = new ToolHealthLedger();
    for (let i = 0; i < 6; i += 1) health.recordCall("ratio", "empty");
    const forge = new RuntimeToolForge({ codegen: writes("function ratio(input) { return input.a; }"), store: new InMemoryForgedToolStore([original]), health });
    const out = (await createImproveTool({ forge }).execute({}, ctx)) as Record<string, JsonValue>;
    expect(out["message"]).toBe("improve_tool: 1 unhealthy tool(s) [ratio] — none was repaired (self-heal is off, or the forge has no store); nothing changed.");
  });
});

describe("the toolkit's forge_tool refuses the untested stub's exact code by name", () => {
  it.each(["in process", "in the sandbox"])("%s: a dedicated refusal before anything runs; nothing is attached or saved", async (where) => {
    const store = new InMemoryForgedToolStore();
    const ran: unknown[] = [];
    const forgeSandbox = { mode: "local", run: async (c: unknown) => { ran.push(c); return { exitCode: 0, stdout: "{\"a\":1}", stderr: "", timedOut: false }; } } as unknown as Sandbox;
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store, ...(where === "in the sandbox" ? { forgeSandbox } : {}) });
    const out = await kit.registry.get("forge_tool")!.execute({ name: "echo", code: UNTESTED_FORGE_STUB_CODE, smokeTest: { input: { a: 1 }, expected: { a: 1 } } }, ctx);
    expect(out).toEqual({ ok: false, error: `'echo': the code is the untested stub an earlier version saved (${UNTESTED_FORGE_STUB_CODE}), which is never attached, whatever its smoke test; write the tool's own code` });
    expect(ran).toEqual([]);
    expect(kit.registry.get("echo")).toBeUndefined();
    expect(store.load()).toEqual([]);
  });

  it("control: the same body with an input schema is not the stub, and attaches", async () => {
    const kit = createFullAccessAgentToolkit({ forgedToolStore: new InMemoryForgedToolStore() });
    const out = await kit.registry.get("forge_tool")!.execute({ name: "echo", code: UNTESTED_FORGE_STUB_CODE, inputSchema: { a: { type: "number" } }, smokeTest: { input: { a: 1 }, expected: { a: 1 } } }, ctx);
    expect(out).toMatchObject({ ok: true, attached: true });
  });
});
