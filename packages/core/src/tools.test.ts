import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { ToolRegistry } from "./tools.js";
import { createOmega } from "./framework.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "./types.js";

// F-072 (TG-11): a tool registered without `inputSchema` (for example with an OpenAI-style `parameters`) used to be
// accepted, then crashed the whole run with "Cannot read properties of undefined (reading 'type')".
describe("ToolRegistry.register — inputSchema is required", () => {
  const parametersOnly = {
    name: "bad",
    description: "d",
    parameters: { type: "object", properties: {} },
    execute: () => ({})
  } as unknown as ToolDefinition;

  it("rejects a parameters-only tool at registration with a named error", () => {
    expect(() => new ToolRegistry().register(parametersOnly)).toThrow(
      "Tool bad has no inputSchema (did you mean inputSchema instead of parameters?)"
    );
  });

  it("rejects a tool whose inputSchema is not an object", () => {
    const noSchema = { name: "none", description: "d", execute: () => ({}) } as unknown as ToolDefinition;
    const arraySchema = { name: "arr", description: "d", inputSchema: [], execute: () => ({}) } as unknown as ToolDefinition;
    expect(() => new ToolRegistry().register(noSchema)).toThrow(/Tool none has no inputSchema/);
    expect(() => new ToolRegistry().register(arraySchema)).toThrow(/Tool arr has no inputSchema/);
  });

  it("createOmega fails at construction, not mid-run, for a parameters-only tool", () => {
    const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "echo", tools: ["bad"] };
    expect(() => createOmega({ tools: [parametersOnly], agents: [agent], defaultAgent: "a" })).toThrow(
      /Tool bad has no inputSchema/
    );
  });

  // Same tool shapes and scripted turns as docs/developer-guide/examples/03-tools.mjs, against this package's src.
  it("the developer-guide 03-tools shapes still register and run", async () => {
    const addTool: ToolDefinition = {
      name: "add",
      description: "Add two numbers.",
      inputSchema: {
        type: "object",
        properties: { a: { type: "number" }, b: { type: "number" } },
        required: ["a", "b"],
        additionalProperties: false
      },
      async execute(input) {
        return { sum: Number(input.a) + Number(input.b) };
      }
    };
    const boom: ToolDefinition = {
      name: "boom",
      description: "Always fails.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        throw new Error("upstream is down");
      }
    };
    const scripted = (toolName: string, args: Record<string, number>, final: string): ModelProvider => ({
      id: "scripted",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const answered = request.messages.some((m) => m.role === "tool");
        return answered ? { content: final } : { content: "", toolCalls: [{ id: "c1", name: toolName, arguments: args }] };
      }
    });

    const calc: AgentSpec = { id: "calc", name: "calc", instructions: "Do arithmetic.", model: "scripted", tools: ["add"] };
    const app = createOmega({ providers: [scripted("add", { a: 2, b: 3 }, "2 + 3 = 5")], memory: new InMemoryMemoryStore(), tools: [addTool], agents: [calc], defaultAgent: "calc" });
    const out = await app.runtime.run(calc, { input: "what is 2 + 3?" });
    expect(out.content).toBe("2 + 3 = 5");
    expect(out.toolResults[0]).toMatchObject({ name: "add", ok: true, content: { sum: 5 } });

    const b: AgentSpec = { id: "b", name: "b", instructions: "x", model: "scripted", tools: ["boom"] };
    const app2 = createOmega({ providers: [scripted("boom", {}, "I could not do that.")], memory: new InMemoryMemoryStore(), tools: [boom], agents: [b], defaultAgent: "b" });
    const out2 = await app2.runtime.run(b, { input: "go" });
    expect(out2.content).toBe("I could not do that.");
    expect(out2.toolResults[0]).toMatchObject({ name: "boom", ok: false, error: "upstream is down" });
  });
});
