import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  InMemoryWorkflowStore,
  memoryFilesTool,
  type AnthropicMessagesOptions,
  type JsonObject,
  type ModelRequest,
  type ModelToolSchema
} from "./index.js";

// Strict tool use (Claude docs "Strict tool use"): `strict: true` on a tool definition guarantees that the
// tool input matches its JSON schema. No beta header. It is ON for the Anthropic API with a model that takes
// structured outputs, and `strictTools: false` or `null` opts out.

const ok = { id: "msg_1", model: "m", role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };

function anthropic(options: Record<string, unknown> = {}, replies: Response[] = []) {
  const bodies: Record<string, unknown>[] = [];
  const headers: Record<string, string>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    headers.push(init?.headers as Record<string, string>);
    return replies.shift() ?? Response.json(ok);
  });
  const provider = new AnthropicMessagesProvider({
    id: "anthropic", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "unused", fetch, ...options
  } as AnthropicMessagesOptions);
  return { provider, bodies, headers, fetch };
}

const lookup: ModelToolSchema = {
  name: "lookup", description: "Look up.",
  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false }
};
function request(tools: readonly ModelToolSchema[]): ModelRequest {
  return { agent: { id: "a", name: "A", instructions: "Help.", model: "m" }, messages: [{ role: "user", content: "hi" }], modalities: ["text"], tools: [...tools] };
}
const wireTools = (body: Record<string, unknown> | undefined) => body?.tools as Record<string, unknown>[];

describe("Anthropic strict tool use", () => {
  it("sends strict: true on a function tool on the Anthropic API, with no beta header", async () => {
    const { provider, bodies, headers } = anthropic();
    await provider.generate(request([lookup]));
    expect(wireTools(bodies[0])[0]).toMatchObject({ name: "lookup", strict: true });
    expect(JSON.stringify(headers[0]).toLowerCase()).not.toContain("structured-outputs");
  });

  it("sends no strict on a non-Anthropic base URL or a model without support", async () => {
    for (const extra of [{ baseUrl: "https://api.minimax.io/anthropic" }, { model: "claude-3-5-haiku-latest" }, { model: "claude-opus-4-1" }]) {
      const { provider, bodies } = anthropic(extra);
      await provider.generate(request([lookup]));
      expect(wireTools(bodies[0])[0], JSON.stringify(extra)).not.toHaveProperty("strict");
    }
  });

  it("strictTools: false and null send nothing", async () => {
    for (const strictTools of [false, null]) {
      const { provider, bodies } = anthropic({ strictTools });
      await provider.generate(request([lookup]));
      expect(wireTools(bodies[0])[0]).not.toHaveProperty("strict");
    }
  });

  it("strictTools: true sends strict on a base URL that is not the Anthropic API", async () => {
    const { provider, bodies } = anthropic({ strictTools: true, baseUrl: "https://proxy.example.com" });
    await provider.generate(request([lookup]));
    expect(wireTools(bodies[0])[0]).toMatchObject({ strict: true });
  });

  it("shapes a schema with minItems 2 to the allowed subset on the wire", async () => {
    const original: JsonObject = {
      type: "object",
      properties: { pair: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 4 } },
      required: ["pair"], additionalProperties: false
    };
    const tool: ModelToolSchema = { name: "pairs", description: "Pairs.", inputSchema: original };
    const { provider, bodies } = anthropic();
    await provider.generate(request([tool]));
    const wire = wireTools(bodies[0])[0]!;
    expect(wire.strict).toBe(true);
    expect(wire.input_schema).toEqual({
      type: "object", properties: { pair: { type: "array", items: { type: "string" } } }, required: ["pair"], additionalProperties: false
    });
    // The caller's schema, which the local validator checks, is untouched.
    expect(tool.inputSchema).toBe(original);
    expect((original.properties as JsonObject).pair).toMatchObject({ minItems: 2, maxItems: 4 });
  });

  it("sends a schema it cannot shape as it is, without strict", async () => {
    const unshapable: ModelToolSchema = {
      name: "tree", description: "Tree.",
      inputSchema: { type: "object", properties: { child: { type: "string" } }, patternProperties: { "^x": { type: "string" } }, additionalProperties: false }
    };
    const { provider, bodies } = anthropic();
    await provider.generate(request([unshapable]));
    const wire = wireTools(bodies[0])[0]!;
    expect(wire).not.toHaveProperty("strict");
    expect(wire.input_schema).toEqual(unshapable.inputSchema);
  });

  it("typed client tools and server tools carry no strict", async () => {
    const memory = { name: "memory", description: memoryFilesTool({ store: new InMemoryWorkflowStore() }).description, inputSchema: memoryFilesTool({ store: new InMemoryWorkflowStore() }).inputSchema };
    const { provider, bodies } = anthropic({ serverTools: { webSearch: {} } });
    await provider.generate(request([memory]));
    const tools = wireTools(bodies[0]);
    const typed = tools.find((tool) => tool.type === "memory_20250818");
    expect(typed).toBeDefined();
    expect(typed).not.toHaveProperty("strict");
    expect(tools.find((tool) => typeof tool.type === "string" && tool.type.startsWith("web_search"))).not.toHaveProperty("strict");
  });

  it("keeps the cache breakpoint on the last tool", async () => {
    const second: ModelToolSchema = { ...lookup, name: "other" };
    const { provider, bodies } = anthropic();
    await provider.generate(request([lookup, second]));
    const tools = wireTools(bodies[0]);
    expect(tools[0]).not.toHaveProperty("cache_control");
    expect(tools[1]).toMatchObject({ name: "other", strict: true, cache_control: { type: "ephemeral" } });
  });

  it("a 400 that names strict is retried once without it, and later requests omit it", async () => {
    const refusal = () => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "tools.0.custom.strict: Extra inputs are not permitted" } }), { status: 400 });
    const { provider, bodies } = anthropic({}, [refusal()]);
    await provider.generate(request([lookup]));
    expect(bodies).toHaveLength(2);
    expect(wireTools(bodies[0])[0]).toHaveProperty("strict", true);
    expect(wireTools(bodies[1])[0]).not.toHaveProperty("strict");
    await provider.generate(request([lookup]));
    expect(bodies).toHaveLength(3);
    expect(wireTools(bodies[2])[0]).not.toHaveProperty("strict");
  });

  it("an explicit strictTools: true is never dropped on a 400", async () => {
    const refusal = new Response(JSON.stringify({ error: { message: "strict is not supported" } }), { status: 400 });
    const { provider, bodies } = anthropic({ strictTools: true }, [refusal]);
    await expect(provider.generate(request([lookup]))).rejects.toThrow();
    expect(bodies).toHaveLength(1);
  });
});
