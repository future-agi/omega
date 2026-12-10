/**
 * The runtime's offer of forged tools after a repair, in a governed registry, in a registry that refuses a tool, and on
 * a resumed turn (SOC-F1 verify items 1, 4 and 6).
 *
 * Before (86f6f44406):
 * - The runtime registered the forge's tool object itself, and a registry keeps the object it registered first. A repair
 *   (`improve_tool`, `selfHeal`) or a failed repair's restore gives the forge a new object, so from the next run of that
 *   runtime the name counted as "another tool's": the tool was not offered (`tool_forge.name_conflict`) and `forge_tool`
 *   answered `name taken by another tool` for the forge's own tool. Runtimes that share one forge did the same.
 * - With a governed registry (a toolkit's with `fullAccess: false`), a forge holding a tool with no annotations threw
 *   `UnannotatedToolRefusedError` before the first request, so every run failed, even one that called no tool.
 * - A run resumed from a suspended tool-call turn (`pendingToolTurn`) reset the per-run forge budget mid-run.
 *
 * Scripted models only (`functionModel`, a plain provider), through the public SDK.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryForgedToolStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeToolForge,
  ToolHealthLedger,
  ToolRegistry,
  agent,
  createFullAccessAgentToolkit,
  createOmega,
  makeForgedToolRecord,
  type IterativeCodegenPort,
  type JsonObject,
  type ModelRequest,
  type ModelResponse,
  type RuntimePendingToolTurn,
  type ToolApprovalRequest,
  type ToolDefinition
} from "./index.js";
import { functionModel } from "./testing.js";

const THROWS = "function parse_duration(input) { throw new Error('unsupported unit: ' + input.text); }";
const WORKS =
  "function parse_duration(input) { const m = /^(\\d+)h$/.exec(input.text); if (!m) throw new Error('bad: ' + input.text); return { seconds: Number(m[1]) * 3600 }; }";
const REPAIR_TESTS = [
  { name: "2h", input: { text: "2h" }, assertion: "equals" as const, expected: { seconds: 7200 } },
  { name: "3h", input: { text: "3h" }, assertion: "equals" as const, expected: { seconds: 10800 } }
];
const offered = (request: ModelRequest | undefined): string[] => (request?.tools ?? []).map((tool) => tool.name);
const callsOf = (request: ModelRequest) => request.messages.filter((m) => m.role === "assistant").flatMap((m) => m.toolCalls ?? []);

/** A forge holding the saved, always-throwing parse_duration, with a health ledger and selfHeal; its writer repairs it. */
function sickForge(repairCode: string | null = WORKS): { forge: RuntimeToolForge; writerCalls: () => number } {
  let writer = 0;
  const codegen: IterativeCodegenPort = {
    generate: () => {
      writer += 1;
      return repairCode === null ? (null as never) : { code: repairCode, description: "Parse '2h' into seconds.", tests: REPAIR_TESTS, inputSchema: { text: { type: "string" } } };
    }
  };
  const store = new InMemoryForgedToolStore([
    makeForgedToolRecord({ name: "parse_duration", description: "Parse '2h' into seconds.", inputSchemaProperties: { text: { type: "string" } }, code: THROWS, capability: "parse_duration" })
  ]);
  const forge = new RuntimeToolForge({ codegen, store, health: new ToolHealthLedger(), selfHeal: true, unhealthyMinCalls: 3, maxIterations: 1 });
  return { forge, writerCalls: () => writer };
}

/**
 * The agent: in phase "fail" it calls parse_duration three times (each fails) and then improve_tool; in phase "use" it
 * calls parse_duration once when offered, and otherwise forge_tool once.
 */
function timerModel() {
  const state = { phase: "fail" as "fail" | "use" };
  const model = functionModel({
    id: "scripted-agent",
    respond: (request) => {
      const calls = callsOf(request);
      if (state.phase === "fail") {
        const failed = calls.filter((c) => c.name === "parse_duration").length;
        if (failed < 3) return { toolCalls: [{ id: `p${failed}`, name: "parse_duration", arguments: { text: "2h" } }] };
        if (!calls.some((c) => c.name === "improve_tool")) return { toolCalls: [{ id: "imp", name: "improve_tool", arguments: {} }] };
        return "done";
      }
      if (offered(request).includes("parse_duration") && !calls.some((c) => c.name === "parse_duration")) {
        return { toolCalls: [{ id: "q", name: "parse_duration", arguments: { text: "2h" } }] };
      }
      if (!calls.some((c) => c.name === "forge_tool") && !calls.some((c) => c.name === "parse_duration")) {
        return { toolCalls: [{ id: "f", name: "forge_tool", arguments: { capability: "parse_duration", reason: "need it" } }] };
      }
      return "done";
    }
  });
  return { model, state };
}

const timerApp = (forge: RuntimeToolForge, model: ReturnType<typeof timerModel>["model"], trace: InMemoryTraceSink) =>
  createOmega({ agents: [agent({ name: "Timer", instructions: "Use tools.", model: "scripted-agent", tools: [] })], providers: [model], toolForgeEngine: forge, trace, maxTurns: 8 });

describe("a tool repaired in one run is offered, and runs its repaired body, from the next run's first request", () => {
  it("improve_tool repairs parse_duration in run 1; run 2 of the same runtime calls it on request 1 and gets the repaired answer", async () => {
    const { forge, writerCalls } = sickForge();
    const { model, state } = timerModel();
    const trace = new InMemoryTraceSink();
    const app = timerApp(forge, model, trace);
    const run1 = await app.run("How many seconds is 2h?");
    expect(run1.toolResults.map((r) => [r.name, r.ok])).toEqual([["parse_duration", false], ["parse_duration", false], ["parse_duration", false], ["improve_tool", true]]);
    expect(run1.toolResults[3]!.content).toMatchObject({ repaired: ["parse_duration"] });
    expect(writerCalls()).toBe(1);

    state.phase = "use";
    const before = model.requests.length;
    const run2 = await app.run("How many seconds is 2h now?");
    expect(offered(model.requests[before])).toContain("parse_duration");
    expect(run2.toolResults.map((r) => [r.name, r.ok, r.content])).toEqual([["parse_duration", true, { seconds: 7200 }]]);
    expect(trace.events.filter((e) => e.kind === "tool_forge.name_conflict")).toEqual([]);
    expect(writerCalls()).toBe(1);
  });

  it("forge_tool for the repaired tool's name answers 'already available', never 'name taken by another tool'", async () => {
    const { forge } = sickForge();
    const { model, state } = timerModel();
    const app = createOmega({
      agents: [agent({ name: "Timer", instructions: "Use tools.", model: "scripted-agent", tools: [] })],
      providers: [model],
      toolForgeEngine: forge,
      maxTurns: 8
    });
    await app.run("How many seconds is 2h?");
    state.phase = "use";
    const forgeTool = app.runtime.tools.get("forge_tool")!;
    const answer = (await forgeTool.execute({ capability: "parse_duration", reason: "again" }, {} as never)) as JsonObject;
    expect(answer).toMatchObject({ ok: true, adopted: false });
    expect(String(answer["message"])).toContain("already available: parse_duration; call it");
    expect(String(answer["message"])).not.toContain("name taken");
  });

  it("two runtimes sharing one forge both run the repaired body after a repair", async () => {
    const { forge } = sickForge();
    const answers: unknown[] = [];
    const callOnce = functionModel({
      id: "scripted-agent",
      respond: (request) => (callsOf(request).length === 0 && offered(request).includes("parse_duration")
        ? { toolCalls: [{ id: "q", name: "parse_duration", arguments: { text: "2h" } }] }
        : "done")
    });
    const member = (name: string) =>
      createOmega({ agents: [agent({ name, instructions: "Use tools.", model: "scripted-agent", tools: [] })], providers: [callOnce], toolForgeEngine: forge });
    const a = member("A");
    const b = member("B");
    for (const app of [a, b]) answers.push((await app.run("2h?")).toolResults.map((r) => r.ok));
    expect(answers).toEqual([[false], [false]]);
    await a.run("2h?"); // the third failed call makes the tool unhealthy
    expect((await forge.runHealthPass()).repaired).toEqual(["parse_duration"]);
    for (const app of [a, b]) answers.push((await app.run("2h?")).toolResults.map((r) => [r.ok, r.content]));
    expect(answers.slice(2)).toEqual([[[true, { seconds: 7200 }]], [[true, { seconds: 7200 }]]]);
  });

  it("a failed repair puts the old version back, and the next run still offers it as the forge's own tool", async () => {
    const { forge } = sickForge(null);
    const { model, state } = timerModel();
    const trace = new InMemoryTraceSink();
    const app = timerApp(forge, model, trace);
    const run1 = await app.run("How many seconds is 2h?");
    expect(run1.toolResults[3]!.content).toMatchObject({ repaired: [], skipped: ["parse_duration"] });
    state.phase = "use";
    const before = model.requests.length;
    const run2 = await app.run("How many seconds is 2h now?");
    expect(offered(model.requests[before])).toContain("parse_duration");
    expect(run2.toolResults.map((r) => [r.name, r.ok])).toEqual([["parse_duration", false]]);
    expect(trace.events.filter((e) => e.kind === "tool_forge.name_conflict")).toEqual([]);
  });
});

describe("a tool its forge retired is no longer offered", () => {
  it("with no tool list (every registered tool), the run after a retirement neither offers nor runs it", async () => {
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "parse_duration", description: "Parse '2h' into seconds.", inputSchemaProperties: { text: { type: "string" } }, code: THROWS, capability: "parse_duration" })
    ]);
    const forge = new RuntimeToolForge({ codegen: { generate: () => null as never }, store, health: new ToolHealthLedger(), selfHeal: true, unhealthyMinCalls: 3, maxRepairAttempts: 1, maxIterations: 1 });
    const model = functionModel({
      id: "scripted-agent",
      respond: (request) => {
        const n = callsOf(request).length;
        return n < 3 && offered(request).includes("parse_duration") ? { toolCalls: [{ id: `p${n}`, name: "parse_duration", arguments: { text: "2h" } }] } : "done";
      }
    });
    const app = createOmega({ agents: [agent({ name: "Timer", instructions: "Use tools.", model: "scripted-agent" })], providers: [model], toolForgeEngine: forge });
    expect((await app.run("2h?")).toolResults.map((r) => r.ok)).toEqual([false, false, false]);
    expect((await forge.runHealthPass()).skipped).toEqual(["parse_duration"]); // the one repair attempt adopts nothing
    expect((await forge.runHealthPass()).retired).toEqual(["parse_duration"]);
    const before = model.requests.length;
    const run2 = await app.run("2h again?");
    expect(offered(model.requests[before])).not.toContain("parse_duration");
    expect(run2.toolResults).toEqual([]);
  });
});

describe("a registry that refuses a forged tool never stops a run", () => {
  const savedDouble = () =>
    new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "double_n", description: "x2", inputSchemaProperties: { n: { type: "number" } }, code: "function double_n(input) { return { v: input.n * 2 }; }" })
    ]);

  it("a governed toolkit registry (fullAccess: false) beside a forge holding an unannotated tool: every run starts, and the tool asks under the registry's policy", async () => {
    const forge = new RuntimeToolForge({ codegen: { generate: () => null as never }, store: savedDouble() });
    const toolkit = createFullAccessAgentToolkit({ fullAccess: false });
    const asked: ToolApprovalRequest[] = [];
    let answer = true;
    const model = functionModel({
      id: "scripted-agent",
      respond: (request) => (answer && offered(request).includes("double_n") && callsOf(request).length === 0
        ? { toolCalls: [{ id: "d", name: "double_n", arguments: { n: 21 } }] }
        : "done")
    });
    const app = createOmega({
      agents: [agent({ name: "A", instructions: "Answer.", model: "scripted-agent", tools: [] })],
      providers: [model],
      tools: toolkit.registry,
      toolForgeEngine: forge,
      approveTool: async (request) => {
        asked.push(request);
        return { approved: true };
      }
    });
    answer = false;
    expect((await app.run("hi")).content).toBe("done");
    expect((await app.run("hi again")).content).toBe("done");
    expect(offered(model.requests.at(-1))).toContain("double_n");
    expect(toolkit.registry.get("double_n")?.annotations?.approval).toBeDefined();
    answer = true;
    const out = await app.run("double 21");
    expect(out.toolResults.map((r) => [r.name, r.ok, r.content])).toEqual([["double_n", true, { v: 42 }]]);
    expect(asked.map((r) => r.toolName)).toEqual(["double_n"]);
  });

  it("a registry whose register throws: the run goes on without the tool and records tool_forge.offer_refused once", async () => {
    class RefusingRegistry extends ToolRegistry {
      override register(tool: ToolDefinition): this {
        if (tool.name === "double_n") throw new Error("this registry takes no forged tools");
        return super.register(tool);
      }
    }
    const forge = new RuntimeToolForge({ codegen: { generate: () => null as never }, store: savedDouble() });
    const trace = new InMemoryTraceSink();
    const model = functionModel({ id: "scripted-agent", respond: (request) => (callsOf(request).length < 1 ? { toolCalls: [{ id: "f", name: "forge_tool", arguments: { capability: "", reason: "x" } }] } : "done") });
    const app = createOmega({
      agents: [agent({ name: "A", instructions: "Answer.", model: "scripted-agent", tools: [] })],
      providers: [model],
      tools: new RefusingRegistry({ validateInput: true }),
      toolForgeEngine: forge,
      trace
    });
    expect((await app.run("hi")).content).toBe("done");
    expect(model.requests.every((request) => !offered(request).includes("double_n"))).toBe(true);
    const refused = trace.events.filter((e) => e.kind === "tool_forge.offer_refused");
    expect(refused.map((e) => e.data["tool"])).toEqual(["double_n"]);
    expect(String(refused[0]!.data["reason"])).toContain("this registry takes no forged tools");
    expect(trace.events.filter((e) => e.kind === "tool_forge.adopted")).toEqual([]);
  });
});

describe("a run resumed from a suspended tool-call turn keeps its forge budget", () => {
  it("maxForgesPerRun 1: a forge before the suspension and one after the resume; the second is refused for the budget", async () => {
    let writer = 0;
    const codegen: IterativeCodegenPort = {
      generate: (gap) => {
        writer += 1;
        const k = gap.capability === "double_n" ? 2 : 3;
        return {
          code: `function times(input) { return { value: input.n * ${k} }; }`,
          description: `Multiply n by ${k}.`,
          tests: [
            { name: "one", input: { n: 1 }, assertion: "equals", expected: { value: k } },
            { name: "two", input: { n: 2 }, assertion: "equals", expected: { value: 2 * k } }
          ],
          inputSchema: { n: { type: "number" } }
        };
      }
    };
    const forge = new RuntimeToolForge({ codegen, maxForgesPerRun: 1 });
    const respond = (request: ModelRequest): ModelResponse => {
      const calls = callsOf(request);
      const forged = calls.filter((c) => c.name === "forge_tool").length;
      if (forged === 0) return { content: "", toolCalls: [{ id: "f1", name: "forge_tool", arguments: { capability: "double_n", reason: "x" } }] };
      if (!calls.some((c) => c.name === "deploy")) return { content: "", toolCalls: [{ id: "d1", name: "deploy", arguments: {} }] };
      if (forged === 1) return { content: "", toolCalls: [{ id: "f2", name: "forge_tool", arguments: { capability: "triple_n", reason: "x" } }] };
      return { content: "done" };
    };
    let waiting = true;
    let saved: RuntimePendingToolTurn | undefined;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: "scripted", supports: ["text"], generate: async (request) => respond(request) }),
      tools: new ToolRegistry({ validateInput: true }).register({
        name: "deploy",
        description: "Deploy.",
        inputSchema: { type: "object", properties: {} },
        annotations: { approval: { mode: "always" } },
        execute: () => ({ deployed: true })
      }),
      toolForgeEngine: forge,
      maxTurns: 6,
      approveTool: async () => {
        if (waiting) throw new Error("Waiting for a person.");
        return { approved: true };
      }
    });
    const spec = { id: "ops", name: "Ops", model: "scripted", instructions: "Do it.", tools: ["deploy"], sandbox: { mode: "none" as const } };
    await expect(runtime.run(spec, { input: "Forge, deploy, forge." }, { onToolApprovalPending: ({ index, messages }) => { saved = { index, messages }; } })).rejects.toThrow("Waiting for a person.");
    expect(saved).toBeDefined();
    expect(forge.forgesUsed).toBe(1);
    waiting = false;
    const resumed = await runtime.run(spec, { input: "Forge, deploy, forge." }, { pendingToolTurn: saved! });
    const second = resumed.toolResults.find((r) => r.name === "forge_tool")!.content as JsonObject;
    expect(second).toMatchObject({ adopted: false, forgesUsed: 1 });
    expect(String(second["message"])).toContain("this run's forge budget is spent");
    expect(writer).toBe(1);
  });
});
