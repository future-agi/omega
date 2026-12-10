import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  ToolFormatUnsupportedError,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelToolSchema,
  type StructuredResponsesOptions
} from "./index.js";

// Custom (free-form) tools on the OpenAI Responses API. Wire shapes follow the OpenAI guide "Function calling",
// section "Custom tools" (https://developers.openai.com/api/docs/guides/function-calling): a tool is
// `{ type: "custom", name, description, format? }` with `format` either `{ type: "text" }` or
// `{ type: "grammar", syntax: "lark" | "regex", definition }`; the model answers with a `custom_tool_call` output item
// whose `input` is a raw string, and the result goes back as a `custom_tool_call_output` item with the same `call_id`.
// Chat Completions `web_search_options` follow the guide "Web search"
// (https://developers.openai.com/api/docs/guides/tools-web-search): `search_context_size` and
// `user_location: { type: "approximate", approximate: { country, city, region, timezone } }`.

const GRAMMAR = { type: "grammar", syntax: "lark", definition: "start: INT\nINT: /[0-9]+/" } as const;
const calc = (format: ModelToolSchema["format"] = GRAMMAR): ModelToolSchema => ({
  name: "math.exp",
  description: "Creates a valid mathematical expression.",
  inputSchema: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
  format
});
const plain: ModelToolSchema = { name: "lookup", description: "Looks a record up.", inputSchema: { type: "object", properties: { id: { type: "string" } } } };

function request(tools: readonly ModelToolSchema[], messages?: Message[]): ModelRequest {
  return {
    agent: { id: "custom", name: "Custom", instructions: "Use the tool.", model: "test" },
    messages: messages ?? [{ role: "user", content: "Evaluate 1 plus 1." }],
    modalities: ["text"],
    tools: [...tools]
  };
}

const CUSTOM_CALL = { type: "custom_tool_call", id: "ctc_1", call_id: "call_c1", name: "math_exp", input: "1 + 1", status: "completed" };
const MESSAGE = {
  type: "message", id: "msg_1", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "Done.", annotations: [] }]
};

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function turnEvents(output: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "response.created", response: { id: "resp_1", model: "test", status: "in_progress", output: [] } }
  ];
  output.forEach((item, index) => {
    if (item.type === "custom_tool_call") {
      events.push({ type: "response.output_item.added", output_index: index, item: { ...item, input: "", status: "in_progress" } });
      events.push({ type: "response.custom_tool_call_input.delta", output_index: index, item_id: item.id, delta: item.input });
      events.push({ type: "response.custom_tool_call_input.done", output_index: index, item_id: item.id, input: item.input });
    } else {
      events.push({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress" } });
    }
    events.push({ type: "response.output_item.done", output_index: index, item });
  });
  events.push({
    type: "response.completed",
    response: { id: "resp_1", model: "test", status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
  });
  return events;
}

function responses(output: Record<string, unknown>[] = [MESSAGE], options: Partial<StructuredResponsesOptions> = {}) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(turnEvents(output));
    return Response.json({
      id: "resp_1", object: "response", model: "test", status: "completed", output,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    });
  });
  const provider = new StructuredResponsesProvider({ id: "test", model: "test", baseUrl: "https://fixture.invalid/v1", fetch, ...options });
  return { provider, fetch, bodies };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.stream!(input)) {
    events.push(event);
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response!;
}

describe("OpenAI custom tools on Responses: wire shape", () => {
  it("sends a tool with a grammar format as a custom tool", async () => {
    const { provider, bodies } = responses();
    await provider.generate(request([calc(), plain]));
    expect(bodies[0]!.tools).toEqual([
      { type: "custom", name: "math_exp", description: "Creates a valid mathematical expression.", format: GRAMMAR },
      { type: "function", name: "lookup", description: "Looks a record up.", parameters: plain.inputSchema, strict: false }
    ]);
  });

  it("sends a text format as { type: \"text\" } and a regex grammar as given", async () => {
    const regex = { type: "grammar", syntax: "regex", definition: "[a-z]+" } as const;
    const { provider, bodies } = responses();
    await provider.generate(request([calc({ type: "text" }), { ...calc(regex), name: "re.only" }]));
    const tools = bodies[0]!.tools as Record<string, unknown>[];
    expect(tools[0]).toMatchObject({ type: "custom", name: "math_exp", format: { type: "text" } });
    expect(tools[1]).toMatchObject({ type: "custom", name: "re_only", format: regex });
    expect(tools[0]).not.toHaveProperty("parameters");
    expect(tools[0]).not.toHaveProperty("strict");
  });

  it("throws a TypeError for a format the API does not take", async () => {
    const { provider, fetch } = responses();
    for (const format of [
      { type: "json" },
      { type: "grammar", syntax: "ebnf", definition: "x" },
      { type: "grammar", syntax: "lark", definition: "" },
      { type: "grammar", syntax: "lark" }
    ]) {
      await expect(provider.generate(request([calc(format as never)]))).rejects.toBeInstanceOf(TypeError);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("OpenAI custom tools on Responses: round trip", () => {
  for (const stream of [false, true]) {
    it(`maps a custom_tool_call to a tool call with the raw input (${stream ? "stream" : "generate"})`, async () => {
      const { provider } = responses([CUSTOM_CALL]);
      const response = await invoke(provider, request([calc()]), stream);
      expect(response.toolCalls).toEqual([{ id: "call_c1", name: "math.exp", arguments: { input: "1 + 1" } }]);
    });
  }

  it("replays the call as custom_tool_call and its result as custom_tool_call_output", async () => {
    const { provider, bodies } = responses();
    const messages: Message[] = [
      { role: "user", content: "Evaluate 1 plus 1." },
      { role: "assistant", content: "", toolCalls: [{ id: "call_c1", name: "math.exp", arguments: { input: "1 + 1" } }] },
      { role: "tool", name: "math.exp", toolCallId: "call_c1", content: "2" }
    ];
    await provider.generate(request([calc()], messages));
    const input = bodies[0]!.input as Record<string, unknown>[];
    expect(input.slice(1)).toEqual([
      { type: "custom_tool_call", call_id: "call_c1", name: "math_exp", input: "1 + 1" },
      { type: "custom_tool_call_output", call_id: "call_c1", output: "2" }
    ]);
  });

  it("keeps function calls as function_call and function_call_output beside a custom call", async () => {
    const { provider, bodies } = responses();
    const messages: Message[] = [
      { role: "user", content: "Go." },
      { role: "assistant", content: "", toolCalls: [
        { id: "call_c1", name: "math.exp", arguments: { input: "2 * 3" } },
        { id: "call_f1", name: "lookup", arguments: { id: "7" } }
      ] },
      { role: "tool", name: "math.exp", toolCallId: "call_c1", content: "6" },
      { role: "tool", name: "lookup", toolCallId: "call_f1", content: "found" }
    ];
    await provider.generate(request([calc(), plain], messages));
    const types = (bodies[0]!.input as Record<string, unknown>[]).map((item) => item.type);
    expect(types).toEqual([undefined, "custom_tool_call", "function_call", "custom_tool_call_output", "function_call_output"]);
  });
});

describe("OpenAI custom tools: other providers refuse", () => {
  it("Chat Completions throws ToolFormatUnsupportedError before it sends", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const provider = new ChatCompletionsCompatibleProvider({ id: "cc", model: "test", baseUrl: "https://fixture.invalid/v1", fetch });
    const error = await provider.generate(request([calc()])).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolFormatUnsupportedError);
    expect(error).toMatchObject({ code: "TOOL_FORMAT_UNSUPPORTED", toolName: "math.exp", providerId: "cc" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("Anthropic Messages throws ToolFormatUnsupportedError before it sends", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const provider = new AnthropicMessagesProvider({ id: "an", model: "claude-test", authMode: "apiKey", token: () => "k", fetch } as never);
    await expect(provider.generate(request([calc()]))).rejects.toBeInstanceOf(ToolFormatUnsupportedError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Chat Completions web_search_options", () => {
  const chat = (options: Record<string, unknown> = {}) => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: "c1", model: "gpt-test-search", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    });
    const provider = new ChatCompletionsCompatibleProvider({ id: "cc", model: "gpt-test-search", baseUrl: "https://fixture.invalid/v1", fetch, ...options } as never);
    return { provider, bodies };
  };

  it("sends the configured search context size and user location", async () => {
    const { provider, bodies } = chat({
      webSearchOptions: { searchContextSize: "high", userLocation: { country: "GB", city: "London", region: "London", timezone: "Europe/London" } }
    });
    await provider.generate(request([]));
    expect(bodies[0]!.web_search_options).toEqual({
      search_context_size: "high",
      user_location: { type: "approximate", approximate: { country: "GB", city: "London", region: "London", timezone: "Europe/London" } }
    });
  });

  it("sends an empty object for `true` and nothing when absent", async () => {
    const on = chat({ webSearchOptions: true });
    await on.provider.generate(request([]));
    expect(on.bodies[0]!.web_search_options).toEqual({});
    const off = chat();
    await off.provider.generate(request([]));
    expect(off.bodies[0]).not.toHaveProperty("web_search_options");
  });

  it("throws a TypeError for a value it cannot send", async () => {
    for (const bad of [{ searchContextSize: "huge" }, { userLocation: { country: 5 } }, { other: 1 }, "yes"]) {
      const { provider, bodies } = chat({ webSearchOptions: bad });
      await expect(provider.generate(request([]))).rejects.toBeInstanceOf(TypeError);
      expect(bodies).toHaveLength(0);
    }
  });
});
