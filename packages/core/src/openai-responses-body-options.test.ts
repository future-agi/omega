import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, type AgentSpec, type ModelRequest } from "./index.js";

// Responses body passthroughs: include[], max_tool_calls, safety_identifier and allowed_tools. Deterministic wire fixtures.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const tools = [
  { name: "fs.read", description: "read", inputSchema: { type: "object" } },
  { name: "fs.write", description: "write", inputSchema: { type: "object" } }
];
const request = (extra: Record<string, unknown> = {}): ModelRequest =>
  ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"], ...extra } as never);
const completed = { id: "resp_1", object: "response", status: "completed", model: "m", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] };

function build(extra: Record<string, unknown> = {}) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "p", model: "gpt-5-mini", baseUrl: "https://gateway.example.test/v1", apiKey: "k", ...extra,
    fetch: async (_url: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return Response.json(completed); }
  } as never);
  return { provider, bodies };
}

describe("OpenAI Responses body options", () => {
  it("sends include exactly as given", async () => {
    const { provider, bodies } = build({ include: ["file_search_call.results"] });
    await provider.generate(request());
    expect(bodies[0]?.include).toEqual(["file_search_call.results"]);
  });

  it("merges include with the reasoning entry once when store is false", async () => {
    const { provider, bodies } = build({ store: false, reasoningEffort: "low", include: ["reasoning.encrypted_content", "web_search_call.action.sources"] });
    await provider.generate(request());
    expect(bodies[0]?.include).toEqual(["reasoning.encrypted_content", "web_search_call.action.sources"]);
    const second = build({ store: false, reasoningEffort: "low", include: ["code_interpreter_call.outputs"] });
    await second.provider.generate(request());
    expect(second.bodies[0]?.include).toEqual(["reasoning.encrypted_content", "code_interpreter_call.outputs"]);
  });

  it("throws a TypeError naming the provider for an unknown include value", () => {
    expect(() => build({ include: ["nope"] })).toThrow(TypeError);
    expect(() => build({ include: ["nope"] })).toThrow(/Model provider p/);
  });

  it("validates maxToolCalls and sends max_tool_calls", async () => {
    expect(() => build({ maxToolCalls: 0 })).toThrow(TypeError);
    expect(() => build({ maxToolCalls: 1.5 })).toThrow(TypeError);
    const { provider, bodies } = build({ maxToolCalls: 3 });
    await provider.generate(request());
    expect(bodies[0]?.max_tool_calls).toBe(3);
  });

  it("validates safetyIdentifier and sends safety_identifier", async () => {
    expect(() => build({ safetyIdentifier: "x".repeat(65) })).toThrow(TypeError);
    const { provider, bodies } = build({ safetyIdentifier: "user-1" });
    await provider.generate(request());
    expect(bodies[0]?.safety_identifier).toBe("user-1");
  });

  it("sends allowed_tools with wire names and rejects an undeclared tool", async () => {
    const { provider, bodies } = build({ allowedTools: { mode: "required", tools: ["fs.read"] } });
    await provider.generate(request({ tools }));
    expect(bodies[0]?.tool_choice).toEqual({ type: "allowed_tools", mode: "required", tools: [{ type: "function", name: "fs_read" }] });
    await expect(provider.generate(request({ tools: [tools[1]] }))).rejects.toThrow(/fs\.read/);
    expect(() => build({ allowedTools: { mode: "maybe", tools: ["fs.read"] } })).toThrow(TypeError);
  });

  it("leaves the body unchanged when none of the options is set", async () => {
    const { provider, bodies } = build();
    await provider.generate(request({ tools }));
    for (const key of ["include", "max_tool_calls", "safety_identifier", "tool_choice"]) expect(key in bodies[0]!, key).toBe(false);
  });
});
