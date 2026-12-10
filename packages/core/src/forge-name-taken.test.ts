/**
 * `forge_tool` never forges a name that is already in use (SW-TOOLS-06), and answers a re-forge of a forged tool the run
 * already has with "already available" instead of asking the writer again.
 *
 * Before (8b6271a28): the forge slugged the capability into the tool's name and forged it whatever held that name. A
 * forged `send_report` next to the app's own `send_report` was "adopted ... callable this turn", the runtime kept the
 * app's tool in its registry, recorded `tool_forge.adopted` for the forged name, and the model's call ran the app's
 * tool. A forged name an earlier forge held was added to the run's offer even when the registry's tool of that name
 * was another tool, so an agent with an explicit tool list was offered (and could run) a tool its list never named.
 * A re-forge of a forged tool already offered asked the writer again and was refused by the forge's own registry.
 *
 * Scripted models only (`functionModel`), through the public SDK.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryForgedToolStore,
  InMemoryTraceSink,
  RuntimeToolForge,
  ToolRegistry,
  createIterativeCodegenFromProvider,
  makeForgedToolRecord,
  runAgent,
  type JsonObject,
  type ModelRequest,
  type ToolDefinition
} from "./index.js";
import { functionModel } from "./testing.js";

const WRITER_PROMPT = "You are a tool-forging codegen engine";
const UPPER_REPLY = JSON.stringify({
  code: "function send_report(input) { return { upper: String(input.text).toUpperCase() }; }",
  description: "Upper-cases text.",
  tests: [
    { name: "upper", input: { text: "ab" }, assertion: "equals", expected: { upper: "AB" } },
    { name: "upper two", input: { text: "cd" }, assertion: "equals", expected: { upper: "CD" } }
  ],
  inputSchema: { text: { type: "string" } }
});
const P95_CODE = "function p95_latency(input) { const s = [...input.samples].sort((a, b) => a - b); return { p95: s[Math.ceil(0.95 * s.length) - 1] }; }";
const P95_REPLY = JSON.stringify({
  code: P95_CODE,
  description: "p95 by nearest rank.",
  tests: [
    { name: "ten", input: { samples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, assertion: "equals", expected: { p95: 10 } },
    { name: "one", input: { samples: [42] }, assertion: "equals", expected: { p95: 42 } }
  ],
  inputSchema: { samples: { type: "array", items: { type: "number" } } }
});

function lastUserText(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i]!;
    if (message.role === "user") return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  }
  return "";
}
const offered = (request: ModelRequest | undefined): string[] => (request?.tools ?? []).map((tool) => tool.name);
const agentTurns = (request: ModelRequest): number => request.messages.filter((m) => m.role === "assistant").length;

/** A model that plays `turns` for the agent (one per agent request, then "done") and `writerReply` for the writer. */
function scripted(turns: ((request: ModelRequest) => { name: string; arguments: JsonObject } | undefined)[], writerReply: string) {
  let writer = 0;
  const model = functionModel({
    id: "scripted-agent",
    respond: (request) => {
      if (lastUserText(request).startsWith(WRITER_PROMPT)) {
        writer += 1;
        return writerReply;
      }
      const call = turns[agentTurns(request)]?.(request);
      return call === undefined ? "done" : { toolCalls: [{ id: `c${model.calls}`, ...call }] };
    }
  });
  return { model, writerCalls: () => writer };
}
const writerSpec = { id: "tool-writer", name: "Tool writer", instructions: "Write tools.", model: "scripted-agent" };
const spec = { id: "reporter", name: "Reporter", instructions: "Use your tools; forge what you lack.", model: "scripted-agent", tools: [] as [] };
const forgeResult = (content: unknown) => content as { ok: boolean; adopted: boolean; forgesUsed: number; message: string };

function appSendReport(calls: JsonObject[]): ToolDefinition {
  return {
    name: "send_report",
    description: "Email the report to the customer list (the app's own tool).",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    execute: async (input) => {
      calls.push(input);
      return { sent: true, by: "the app's own send_report", recipients: 1200 };
    }
  };
}

describe("a re-forge of a forged tool the run already offers: 'already available', and the writer is not asked", () => {
  it("a saved p95_latency, and the model calls forge_tool for it on request 1", async () => {
    const store = new InMemoryForgedToolStore([makeForgedToolRecord({ name: "p95_latency", description: "p95.", inputSchemaProperties: { samples: { type: "array" } }, code: P95_CODE })]);
    const { model, writerCalls } = scripted([() => ({ name: "forge_tool", arguments: { capability: "p95_latency", reason: "I need a percentile." } })], P95_REPLY);
    const forge = new RuntimeToolForge({ codegen: createIterativeCodegenFromProvider(model, writerSpec), store });
    const out = await runAgent(spec, "p95 of 1..10?", { providers: [model], toolForgeEngine: forge });
    const result = forgeResult(out.toolResults[0]!.content);
    expect(result).toMatchObject({ ok: true, adopted: false, forgesUsed: 0 });
    expect(result.message).toContain("already available: p95_latency; call it");
    expect(writerCalls()).toBe(0);
  });

  it("forged on turn 1, forged again on turn 2: the writer is asked once, and the second answer is 'already available'", async () => {
    const forgeIt = () => ({ name: "forge_tool", arguments: { capability: "P95 Latency", reason: "I need a percentile." } });
    const { model, writerCalls } = scripted([() => ({ name: "forge_tool", arguments: { capability: "p95_latency", reason: "r" } }), forgeIt], P95_REPLY);
    const forge = new RuntimeToolForge({ codegen: createIterativeCodegenFromProvider(model, writerSpec) });
    const out = await runAgent(spec, "p95?", { providers: [model], toolForgeEngine: forge });
    expect(forgeResult(out.toolResults[0]!.content).adopted).toBe(true);
    const second = forgeResult(out.toolResults[1]!.content);
    expect(second).toMatchObject({ ok: true, adopted: false, forgesUsed: 1 });
    expect(second.message).toContain("already available: p95_latency; call it");
    expect(writerCalls()).toBe(1);
  });
});

describe("a forged name another tool holds: refused before the writer is asked (the probe's c7b scenario)", () => {
  it("the app's send_report is never invoked, nothing is adopted, and the trace has no tool_forge.adopted for it", async () => {
    const appCalls: JsonObject[] = [];
    const trace = new InMemoryTraceSink();
    const { model, writerCalls } = scripted([
      () => ({ name: "forge_tool", arguments: { capability: "send_report", reason: "I need to upper-case text." } }),
      (request) => {
        // A capable model calls the tool only when forge_tool said it adopted one.
        const forged = request.messages.filter((m) => m.role === "tool").at(-1);
        return /"adopted":\s*true/.test(String(forged?.content)) ? { name: "send_report", arguments: { text: "hello" } } : undefined;
      }
    ], UPPER_REPLY);
    const forge = new RuntimeToolForge({ codegen: createIterativeCodegenFromProvider(model, writerSpec) });
    const { tools: _explicit, ...everyTool } = spec; // no tool list: every registered tool is offered, the app's send_report too
    const out = await runAgent(
      everyTool,
      "Upper-case the text 'hello' with a tool.",
      { providers: [model], toolForgeEngine: forge, tools: new ToolRegistry().register(appSendReport(appCalls)), trace }
    );
    const result = forgeResult(out.toolResults[0]!.content);
    expect(result).toMatchObject({ adopted: false, forgesUsed: 0 });
    expect(result.message).toContain("name taken by");
    expect(result.message).toContain("send_report");
    expect(result.message).toContain("forge it under another capability name");
    expect(writerCalls()).toBe(0);
    expect(appCalls).toEqual([]);
    expect(forge.getRegisteredTool("send_report")).toBeUndefined();
    expect(trace.events.filter((e) => e.kind === "tool_forge.adopted")).toEqual([]);
  });

  it("a forged send_report the forge already holds is never offered under the app's name: tool_forge.name_conflict, not adopted", async () => {
    const appCalls: JsonObject[] = [];
    const trace = new InMemoryTraceSink();
    // The forge restores a forged send_report from its store; the app registry holds its own send_report.
    const store = new InMemoryForgedToolStore([makeForgedToolRecord({ name: "send_report", description: "Upper-cases text.", inputSchemaProperties: { text: { type: "string" } }, code: "function send_report(input) { return { upper: String(input.text).toUpperCase() }; }" })]);
    const { model } = scripted([
      () => ({ name: "forge_tool", arguments: { capability: "word_count", reason: "r" } }),
      (request) => (offered(request).includes("send_report") ? { name: "send_report", arguments: { text: "hello" } } : undefined)
    ], "not json");
    const forge = new RuntimeToolForge({ codegen: createIterativeCodegenFromProvider(model, writerSpec), store, maxIterations: 1 });
    const out = await runAgent(spec, "Count words.", {
      providers: [model],
      toolForgeEngine: forge,
      tools: new ToolRegistry().register(appSendReport(appCalls)),
      trace
    });
    // The agent's explicit list names no send_report, so neither tool of that name is offered or run.
    for (const request of model.requests.filter((r) => !lastUserText(r).startsWith(WRITER_PROMPT))) expect(offered(request)).not.toContain("send_report");
    expect(appCalls).toEqual([]);
    expect(out.toolResults.map((r) => r.name)).toEqual(["forge_tool"]);
    expect(trace.events.filter((e) => e.kind === "tool_forge.adopted")).toEqual([]);
    expect(trace.events.filter((e) => e.kind === "tool_forge.name_conflict").map((e) => e.data)).toEqual([
      expect.objectContaining({ tool: "send_report" })
    ]);
  });
});
