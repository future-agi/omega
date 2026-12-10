import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  CohereChatProvider,
  OllamaChatProvider,
  OmegaRuntime,
  ProviderRegistry,
  StructuredResponsesProvider,
  ToolRegistry,
  defineTool,
  type ModelProvider,
  type ModelRequest,
  type ModelToolChoice
} from "./index.js";

// The cast lets BASE collect these behavioral regressions before its public union is extended.
const named = (name: string): ModelToolChoice => ({ type: "tool", name }) as unknown as ModelToolChoice;
const tool = (name: string) => ({ name, description: "Look up a record.", inputSchema: { type: "object" } });
const request = (toolChoice: ModelToolChoice, tools = [tool("records.lookup")]): ModelRequest => ({
  agent: { id: "named-choice", name: "Named choice", instructions: "Look up a record.", model: "test" },
  messages: [{ role: "user", content: "Look up a record." }],
  modalities: ["text"],
  tools,
  toolChoice
});

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<void> {
  if (stream) {
    if (provider.stream === undefined) throw new Error("Expected a streaming provider");
    for await (const _event of provider.stream(input)) { /* drain */ }
  } else {
    await provider.generate(input);
  }
}

type Wire = "chat" | "responses";
function fixture(wire: Wire) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) {
      const text = wire === "chat"
        ? 'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        : 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n';
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json(wire === "chat" ? { choices: [{ message: { content: "done" } }] } : { output: [] });
  });
  const token = vi.fn(() => "unused");
  const options = { id: "test", model: "test", baseUrl: "https://model.invalid", fetch, token };
  const provider = wire === "chat"
    ? new ChatCompletionsCompatibleProvider(options)
    : new StructuredResponsesProvider(options);
  return { provider, fetch, bodies, token };
}

for (const wire of ["chat", "responses"] as const) {
  describe(`${wire} named tool choice`, () => {
    for (const stream of [false, true]) {
      const mode = stream ? "stream" : "generate";
      it(`${mode} serializes the selected tool using its sanitized wire name`, async () => {
        const { provider, bodies } = fixture(wire);
        const input = request(named("records.lookup"));
        await invoke(provider, input, stream);
        expect(bodies[0]?.tool_choice).toEqual(wire === "chat"
          ? { type: "function", function: { name: "records_lookup" } }
          : { type: "function", name: "records_lookup" });
        expect(input.toolChoice).toEqual({ type: "tool", name: "records.lookup" });
      });

      it(`${mode} rejects an undeclared tool before fetch`, async () => {
        const { provider, fetch, token } = fixture(wire);
        await expect(invoke(provider, request(named("missing")), stream)).rejects.toThrow(/toolChoice.*missing.*not declared/);
        expect(fetch).not.toHaveBeenCalled();
        expect(token).not.toHaveBeenCalled();
      });

      it(`${mode} rejects a named choice when no tools are declared`, async () => {
        const { provider, fetch } = fixture(wire);
        await expect(invoke(provider, request(named("records.lookup"), []), stream)).rejects.toThrow(/toolChoice.*not declared/);
        expect(fetch).not.toHaveBeenCalled();
      });
    }

    it("rejects a sanitized alias that was not declared by its original name", async () => {
      const { provider, fetch } = fixture(wire);
      await expect(provider.generate(request(named("records_lookup")))).rejects.toThrow(/toolChoice.*not declared/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("rejects a named choice when tools is omitted by a JavaScript caller", async () => {
      const { provider, fetch } = fixture(wire);
      const { tools: _tools, ...input } = request(named("records.lookup"));
      await expect(provider.generate(input as ModelRequest)).rejects.toThrow(/toolChoice.*not declared/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("uses the collision-safe declaration name for the selected tool", async () => {
      const { provider, bodies } = fixture(wire);
      await provider.generate(request(named("records.lookup"), [tool("records_lookup"), tool("records.lookup")]));
      expect(bodies[0]?.tool_choice).toEqual(wire === "chat"
        ? { type: "function", function: { name: "records_lookup_2" } }
        : { type: "function", name: "records_lookup_2" });
      expect(bodies[0]?.tools).toEqual(wire === "chat"
        ? [expect.objectContaining({ function: expect.objectContaining({ name: "records_lookup" }) }), expect.objectContaining({ function: expect.objectContaining({ name: "records_lookup_2" }) })]
        : [expect.objectContaining({ name: "records_lookup" }), expect.objectContaining({ name: "records_lookup_2" })]);
    });

    for (const choice of ["auto", "none", "required"] as const) {
      it(`keeps ${choice} unchanged`, async () => {
        const { provider, bodies } = fixture(wire);
        await provider.generate(request(choice));
        expect(bodies[0]?.tool_choice).toBe(choice);
      });
    }
  });
}

it("Responses collision names are restored in replies and reused in replayed calls", async () => {
  const bodies: Record<string, unknown>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://model.invalid",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ output: [{ type: "function_call", call_id: "lookup-1", name: "records_lookup_2", arguments: "{}" }] });
    }
  });
  const input = request(named("records.lookup"), [tool("records_lookup"), tool("records.lookup")]);
  const reply = await provider.generate(input);
  expect(reply.toolCalls?.[0]?.name).toBe("records.lookup");
  await provider.generate({ ...input, messages: [
    ...input.messages,
    { role: "assistant", content: "", toolCalls: reply.toolCalls ?? [] },
    { role: "tool", name: "records.lookup", toolCallId: "lookup-1", content: "found" }
  ] });
  expect(bodies[1]?.input).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "function_call", name: "records_lookup_2" })
  ]));
});

const unsupported: ReadonlyArray<readonly [string, (fetch: typeof globalThis.fetch) => ModelProvider]> = [
  ["Ollama", (fetch) => new OllamaChatProvider({ model: "test", fetch, toolResultImages: "auto" })],
  ["Cohere", (fetch) => new CohereChatProvider({ model: "test", fetch })]
];
for (const [name, create] of unsupported) {
  for (const stream of [false, true]) {
    it(`${name} ${stream ? "stream" : "generate"} rejects named choice before any fetch`, async () => {
      const fetch = vi.fn(async () => Response.json({}));
      await expect(invoke(create(fetch), request(named("records.lookup")), stream)).rejects.toThrow(/does not support.*toolChoice/);
      expect(fetch).not.toHaveBeenCalled();
    });
  }
}

it("a named initialToolChoice reaches the wire only on the first runtime request", async () => {
  const bodies: Record<string, unknown>[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "test", model: "test", baseUrl: "https://model.invalid",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ choices: [{ message: bodies.length === 1
        ? { content: "Looking up.", tool_calls: [{ id: "lookup-1", type: "function", function: { name: "records_lookup", arguments: "{}" } }] }
        : { content: "Found the record." } }] });
    }
  });
  const runtime = new OmegaRuntime({
    streaming: "off",
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({ ...tool("records.lookup"), execute: () => ({ found: true }) }))
  });
  const output = await runtime.run({
    id: "named-runtime", name: "Named runtime", instructions: "Look up, then answer.",
    model: provider.id, tools: ["records.lookup"], sandbox: { mode: "none" }
  }, { input: "Find the record.", sessionId: "named-runtime-session" }, {
    initialToolChoice: named("records.lookup")
  });
  expect(output.content).toBe("Found the record.");
  expect(bodies).toHaveLength(2);
  expect(bodies.map((body) => body.tool_choice)).toEqual([
    { type: "function", function: { name: "records_lookup" } }, undefined
  ]);
});
