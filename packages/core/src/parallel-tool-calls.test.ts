import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  OmegaRuntime,
  ProviderRegistry,
  SapAiCoreChatProvider,
  StructuredResponsesProvider,
  ToolRegistry,
  agent,
  defineTool,
  runAgent,
  type ModelProvider,
  type ModelRequest,
  type OmegaAppRunOptions,
  type OmegaRuntimeRunOptions
} from "./index.js";
import { bedrockConverseBody, bedrockModelTraits } from "./bedrock-converse.js";

// Anthropic Messages coverage lives in anthropic-tool-choice.test.ts.
// Intersections let BASE collect the tests before the optional public fields exist.
type Parallel = { readonly parallelToolCalls?: boolean };
const schema = { name: "lookup", description: "Look up a record.", inputSchema: { type: "object" } };
function request(value?: boolean, tools = [schema]): ModelRequest & Parallel {
  return {
    agent: { id: "parallel", name: "Parallel", instructions: "Look up a record.", model: "test" },
    messages: [{ role: "user", content: "Look up a record." }],
    modalities: ["text"], tools,
    ...(value !== undefined ? { parallelToolCalls: value } : {})
  };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<void> {
  if (stream) {
    if (provider.stream === undefined) throw new Error("Expected streaming support");
    for await (const _event of provider.stream(input)) { /* drain */ }
  } else {
    await provider.generate(input);
  }
}

type Wire = "chat" | "responses";
function fixture(wire: Wire, providerDefault?: boolean, asText = false) {
  const bodies: Record<string, unknown>[] = [];
  const bytes: string[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const serialized = String(init?.body);
    const body = JSON.parse(serialized) as Record<string, unknown>;
    bytes.push(serialized);
    bodies.push(body);
    if (body.stream) {
      const text = wire === "chat"
        ? 'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        : 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n';
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json(wire === "chat" ? { choices: [{ message: { content: "done" } }] } : { output: [] });
  });
  const options = { id: "test", model: "test", baseUrl: "https://model.invalid", fetch };
  const provider = wire === "chat"
    ? new ChatCompletionsCompatibleProvider({ ...options, toolChoiceNoneAsText: asText })
    : new StructuredResponsesProvider({ ...options, ...(providerDefault !== undefined ? { parallelToolCalls: providerDefault } : {}) });
  return { provider, fetch, bodies, bytes };
}

for (const wire of ["chat", "responses"] as const) {
  for (const stream of [false, true]) {
    describe(`${wire} ${stream ? "stream" : "generate"} parallel tool calls`, () => {
      for (const value of [false, true]) {
        it(`serializes request ${value}`, async () => {
          const { provider, bodies } = fixture(wire);
          await invoke(provider, request(value), stream);
          expect(bodies[0]?.parallel_tool_calls).toBe(value);
          expect(bodies[0]?.tools).toHaveLength(1);
        });

        it(`omits request ${value} without tools`, async () => {
          const { provider, bodies } = fixture(wire, !value);
          await invoke(provider, request(value, []), stream);
          expect(bodies[0]).not.toHaveProperty("parallel_tool_calls");
          expect(bodies[0]).not.toHaveProperty("tools");
        });
      }

      it("preserves the exact baseline bytes when omitted", async () => {
        const { provider, bytes } = fixture(wire);
        await invoke(provider, request(), stream);
        const body = wire === "chat"
          ? {
              model: "test", messages: [{ role: "user", content: "Look up a record." }],
              tools: [{ type: "function", function: { name: "lookup", description: schema.description, parameters: { ...schema.inputSchema, properties: {} } } }],
              ...(stream ? { stream: true, stream_options: { include_usage: true } } : {})
            }
          : {
              model: "test", input: [{ role: "user", content: "Look up a record." }],
              tools: [{ type: "function", name: "lookup", description: schema.description, parameters: schema.inputSchema, strict: false }],
              ...(stream ? { stream: true } : {})
            };
        expect(bytes).toEqual([JSON.stringify(body)]);
      });

      it("omits the flag when a JavaScript caller omits tools", async () => {
        const { provider, bodies } = fixture(wire, true);
        const { tools: _tools, ...input } = request(false);
        await invoke(provider, input as ModelRequest, stream);
        expect(bodies[0]).not.toHaveProperty("parallel_tool_calls");
      });
    });
  }
}

for (const stream of [false, true]) {
  for (const value of [false, true]) {
    it(`Responses ${stream ? "stream" : "generate"} request ${value} overrides the opposite provider default`, async () => {
      const { provider, bodies } = fixture("responses", !value);
      await invoke(provider, request(value), stream);
      expect(bodies[0]?.parallel_tool_calls).toBe(value);
    });

    it(`Responses ${stream ? "stream" : "generate"} omitted request retains provider default ${value}`, async () => {
      const { provider, bodies } = fixture("responses", value);
      await invoke(provider, request(), stream);
      expect(bodies[0]?.parallel_tool_calls).toBe(value);
    });
  }

  it(`Chat ${stream ? "stream" : "generate"} text-only tool-choice recovery omits parallel calls`, async () => {
    const { provider, bodies } = fixture("chat", undefined, true);
    await invoke(provider, { ...request(false), toolChoice: "none" }, stream);
    expect(bodies[0]).not.toHaveProperty("tools");
    expect(bodies[0]).not.toHaveProperty("parallel_tool_calls");
  });
}

for (const value of [false, true]) {
  it(`Bedrock refuses unsupported parallel policy ${value} with tools`, () => {
    expect(() => bedrockConverseBody(request(value), {
      providerId: "test", traits: bedrockModelTraits("anthropic.claude-sonnet-4-20250514-v1:0")
    })).toThrow(/does not support.*parallelToolCalls/);
  });

  it(`Bedrock ignores parallel policy ${value} without tools`, () => {
    const options = { providerId: "test", traits: bedrockModelTraits("amazon.nova-pro-v1:0") };
    expect(bedrockConverseBody(request(value, []), options)).toEqual(bedrockConverseBody(request(undefined, []), options));
  });

  it(`SAP forwards parallel policy ${value} into model params`, async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = new SapAiCoreChatProvider({
      id: "test", model: "test", apiUrl: "https://model.invalid", deploymentId: "test", token: () => "unused",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ final_result: { choices: [{ message: { content: "done" } }] } });
      }
    });
    await provider.generate(request(value));
    expect(bodies[0]).toMatchObject({ config: { modules: { prompt_templating: { model: { params: { parallel_tool_calls: value } } } } } });
  });
}

for (const entry of ["runtime", "runAgent"] as const) {
  for (const value of [false, true, undefined]) {
    it(`${entry} forwards ${value === undefined ? "omitted" : value} on every model turn independently of toolConcurrency`, async () => {
      const seen: (ModelRequest & Parallel)[] = [];
      const provider: ModelProvider = {
        id: "test", supports: ["text"],
        async generate(input) {
          seen.push(input);
          return seen.length === 1
            ? { content: "Looking up.", toolCalls: [{ id: "lookup-1", name: "lookup", arguments: {} }] }
            : { content: "Found the record." };
        }
      };
      const lookup = defineTool({ ...schema, execute: () => ({ found: true }) });
      const run: OmegaRuntimeRunOptions & OmegaAppRunOptions & Parallel = value === undefined ? {} : { parallelToolCalls: value };
      if (entry === "runtime") {
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(lookup),
          streaming: "off", toolConcurrency: 1
        });
        await runtime.run({ ...request().agent, tools: ["lookup"], sandbox: { mode: "none" } }, { input: "Find the record." }, run);
      } else {
        await runAgent(agent({ ...request().agent, tools: [lookup], sandbox: { mode: "none" } }), "Find the record.", {
          providers: [provider], streaming: "off", toolConcurrency: 1, run
        });
      }
      expect(seen).toHaveLength(2);
      expect(seen.map((input) => input.parallelToolCalls)).toEqual([value, value]);
      if (value === undefined) for (const input of seen) expect(input).not.toHaveProperty("parallelToolCalls");
    });
  }
}
