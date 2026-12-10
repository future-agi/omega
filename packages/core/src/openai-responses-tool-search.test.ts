import { describe, expect, it, vi } from "vitest";
import {
  StructuredResponsesProvider,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelToolSchema,
  type StructuredResponsesOptions
} from "./index.js";

// Hosted tool search on the OpenAI Responses API. Wire shapes follow the OpenAI guide "Tool search"
// (https://developers.openai.com/api/docs/guides/tools-tool-search): add `{"type": "tool_search"}` to `tools`, mark
// the deferred functions with `defer_loading: true`; in hosted mode the output holds a `tool_search_call` and a
// `tool_search_output` (`execution: "server"`, `call_id: null`) whose `tools` lists what was loaded, then the
// `function_call`. A stateless client sends the first response's output items back as input, in order.

type Tool = ModelToolSchema & { readonly deferLoading?: boolean };
const schema = { type: "object", properties: { id: { type: "string" } } };
const tool = (name: string, deferLoading?: boolean): Tool => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: schema,
  ...(deferLoading !== undefined ? { deferLoading } : {})
});

function request(tools: readonly Tool[], messages?: Message[]): ModelRequest {
  return {
    agent: { id: "tool-search", name: "Tool search", instructions: "Find and use a records tool.", model: "test" },
    messages: messages ?? [{ role: "user", content: "Archive record 7." }],
    modalities: ["text"],
    tools: [...tools] as ModelToolSchema[]
  };
}

const wireFunction = (name: string, extra: Record<string, unknown> = {}) => ({
  type: "function", name, description: `The ${name.replace("_", ".")} tool.`, parameters: schema, strict: false, ...extra
});

const SEARCH_CALL = { type: "tool_search_call", execution: "server", call_id: null, status: "completed", arguments: { paths: ["records_archive"] } };
const SEARCH_OUTPUT = {
  type: "tool_search_output", execution: "server", call_id: null, status: "completed",
  tools: [wireFunction("records_archive", { defer_loading: true })]
};
const MESSAGE = {
  type: "message", id: "msg_1", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "Found it.", annotations: [] }]
};
const CALL = {
  type: "function_call", id: "fc_1", call_id: "call_1", name: "records_archive", namespace: "records_archive",
  arguments: "{\"id\":\"7\"}", status: "completed"
};
const SEARCH_TURN: Record<string, unknown>[] = [SEARCH_CALL, SEARCH_OUTPUT, MESSAGE, CALL];

const REASONING = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc-1" };

/** One search loading two tools, inside a namespace entry, then a call to each. */
const TWO_CALL_TURN: Record<string, unknown>[] = [
  { ...SEARCH_CALL, arguments: { paths: ["records"] } },
  {
    ...SEARCH_OUTPUT,
    tools: [{
      type: "namespace", name: "records", description: "Records.",
      tools: [wireFunction("records_archive", { defer_loading: true }), wireFunction("records_search", { defer_loading: true })]
    }]
  },
  CALL,
  { type: "function_call", id: "fc_2", call_id: "call_2", name: "records_search", arguments: "{\"id\":\"8\"}", status: "completed" }
];

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

/** The SSE events for one response, item by item. */
function turnEvents(output: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "response.created", response: { id: "resp_1", model: "test", status: "in_progress", output: [] } }
  ];
  output.forEach((item, index) => {
    if (item.type === "function_call") {
      events.push({ type: "response.output_item.added", output_index: index, item: { ...item, arguments: "", status: "in_progress" } });
      events.push({ type: "response.function_call_arguments.delta", output_index: index, item_id: item.id, delta: item.arguments });
      events.push({ type: "response.function_call_arguments.done", output_index: index, item_id: item.id, arguments: item.arguments });
    } else if (item.type === "message") {
      events.push({ type: "response.output_item.added", output_index: index, item: { ...item, content: [], status: "in_progress" } });
      const text = String((item.content as Record<string, unknown>[])[0]!.text);
      events.push({ type: "response.output_text.delta", output_index: index, item_id: item.id, content_index: 0, delta: text });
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

function responses(options: Partial<StructuredResponsesOptions> = {}, output: Record<string, unknown>[] = [MESSAGE]) {
  const bodies: Record<string, unknown>[] = [];
  const bytes: string[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const serialized = String(init?.body);
    bytes.push(serialized);
    const body = JSON.parse(serialized) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(turnEvents(output));
    return Response.json({
      id: "resp_1", object: "response", model: "test", status: "completed", output,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    });
  });
  const provider = new StructuredResponsesProvider({ id: "test", model: "test", baseUrl: "https://fixture.invalid/v1", fetch, ...options });
  return { provider, fetch, bodies, bytes };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<{ response: ModelResponse; events: ModelStreamEvent[] }> {
  if (!stream) return { response: await provider.generate(input), events: [] };
  const events: ModelStreamEvent[] = [];
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input)) {
    events.push(event);
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return { response: response!, events };
}

const hosted = { toolSearch: "hosted" } as Partial<StructuredResponsesOptions>;
const searchTools = [tool("records.lookup"), tool("records.search", true), tool("records.archive", true)];
const wireTools = (body: Record<string, unknown> | undefined) => body?.tools as Record<string, unknown>[];
const SEARCH_TOOL = { type: "tool_search" };
const keptOutput = (response: ModelResponse) => {
  const metadata = response.toolCalls?.[0]?.providerMetadata as Record<string, Record<string, unknown>> | undefined;
  return metadata?.openaiResponses?.output;
};

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`OpenAI Responses ${mode} tool search request`, () => {
    it("marks each deferred tool with defer_loading and adds exactly one tool_search tool", async () => {
      const { provider, bodies } = responses(hosted);
      await invoke(provider, request(searchTools), stream);
      expect(wireTools(bodies[0])).toEqual([
        wireFunction("records_lookup"),
        wireFunction("records_search", { defer_loading: true }),
        wireFunction("records_archive", { defer_loading: true }),
        SEARCH_TOOL
      ]);
    });

    it("sends every tool deferred, with the search tool, when no tool loads up front", async () => {
      const { provider, bodies } = responses(hosted);
      await invoke(provider, request([tool("records.search", true)]), stream);
      expect(wireTools(bodies[0])).toEqual([wireFunction("records_search", { defer_loading: true }), SEARCH_TOOL]);
    });

    it("sends the tool a named toolChoice forces without defer_loading", async () => {
      const { provider, bodies } = responses(hosted);
      const forced = { type: "tool", name: "records.archive" } as unknown as NonNullable<ModelRequest["toolChoice"]>;
      await invoke(provider, { ...request(searchTools), toolChoice: forced }, stream);
      expect(wireTools(bodies[0])).toEqual([
        wireFunction("records_lookup"),
        wireFunction("records_search", { defer_loading: true }),
        wireFunction("records_archive"),
        SEARCH_TOOL
      ]);
      expect(bodies[0]?.tool_choice).toEqual({ type: "function", name: "records_archive" });
    });

    it("adds no search tool when the only deferred tool is forced (control)", async () => {
      const { provider, bodies } = responses(hosted);
      const forced = { type: "tool", name: "records.archive" } as unknown as NonNullable<ModelRequest["toolChoice"]>;
      await invoke(provider, { ...request([tool("records.lookup"), tool("records.archive", true)]), toolChoice: forced }, stream);
      expect(wireTools(bodies[0])).toEqual([wireFunction("records_lookup"), wireFunction("records_archive")]);
    });

    it("sends deferred tools as plain tools when toolSearch is unset (control)", async () => {
      const plainOf = (tools: readonly Tool[]) => tools.map((entry) => tool(entry.name));
      for (const tools of [searchTools, [tool("records.search", true), tool("records.archive", true)]]) {
        const deferredRun = responses();
        const plainRun = responses();
        await invoke(deferredRun.provider, request(tools), stream);
        await invoke(plainRun.provider, request(plainOf(tools)), stream);
        expect(deferredRun.bytes[0]).toBe(plainRun.bytes[0]);
        expect(deferredRun.bytes[0]).not.toContain("defer_loading");
        expect(deferredRun.bytes[0]).not.toContain("tool_search");
      }
    });

    it("sends the same body as today when no tool is deferred (control)", async () => {
      const plain = responses();
      const configured = responses(hosted);
      const tools = [tool("records.lookup"), tool("records.archive", false)];
      await invoke(plain.provider, request(tools), stream);
      await invoke(configured.provider, request(tools), stream);
      expect(configured.bytes[0]).toBe(plain.bytes[0]);
      expect(configured.bytes[0]).not.toContain("defer_loading");
      expect(configured.bytes[0]).not.toContain("tool_search");
    });
  });
}

describe("OpenAI Responses toolSearch option", () => {
  it("refuses a toolSearch value other than \"hosted\" with a TypeError when the provider is built", () => {
    for (const value of ["client", "regex", true, 1]) {
      expect(() => responses({ toolSearch: value } as unknown as Partial<StructuredResponsesOptions>)).toThrow(TypeError);
    }
  });

  it("accepts \"hosted\" and an absent toolSearch (control)", () => {
    expect(() => responses(hosted)).not.toThrow();
    expect(() => responses()).not.toThrow();
  });
});

describe("OpenAI Responses tool search response and replay", () => {
  /** One search turn, then the next request with its tool results, sent with `nextTools` by a provider built with `nextOptions`. */
  async function replay(
    stream: boolean,
    turn: Record<string, unknown>[] = SEARCH_TURN,
    { firstOptions = hosted, nextTools = searchTools, nextOptions = hosted, edit }: {
      firstOptions?: Partial<StructuredResponsesOptions>;
      nextTools?: readonly Tool[];
      nextOptions?: Partial<StructuredResponsesOptions>;
      edit?: (message: Message) => Message;
    } = {}
  ) {
    const first = responses(firstOptions, turn);
    const { response, events } = await invoke(first.provider, request(searchTools), stream);
    const kept: Message = { role: "assistant", content: response.content, toolCalls: response.toolCalls ?? [] };
    const assistant = edit !== undefined ? edit(kept) : kept;
    const results: Message[] = (assistant.toolCalls ?? []).map((call) => ({ role: "tool", toolCallId: call.id, name: call.name, content: "done" }));
    const messages: Message[] = [{ role: "user", content: "Archive record 7." }, assistant, ...results];
    const second = responses(nextOptions);
    await second.provider.generate(request(nextTools, messages));
    // The same conversation with no kept items: what the provider sends for a turn it rebuilds.
    const bare: Message = { ...assistant, toolCalls: (assistant.toolCalls ?? []).map(({ providerMetadata: _metadata, ...call }) => call) };
    const plain = responses(nextOptions);
    await plain.provider.generate(request(nextTools, [messages[0]!, bare, ...results]));
    return {
      response, events, second,
      sent: second.bodies[0]?.input as Record<string, unknown>[],
      rebuilt: plain.bodies[0]?.input as Record<string, unknown>[]
    };
  }

  const outputs = (ids: readonly string[]) => ids.map((id) => ({ type: "function_call_output", call_id: id, output: "done" }));

  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";

    it(`${mode}: parses tool_search_call and tool_search_output beside a function call and keeps the turn's output on the first tool call`, async () => {
      const { response } = await replay(stream);
      expect(response.content).toBe("Found it.");
      expect(response.toolCalls?.map((call) => [call.id, call.name, call.arguments])).toEqual([["call_1", "records.archive", { id: "7" }]]);
      expect(keptOutput(response)).toEqual(SEARCH_TURN);
    });

    it(`${mode}: sends the search turn's output items back in order, unchanged, before the function_call_output`, async () => {
      const { sent } = await replay(stream);
      expect(sent).toEqual([{ role: "user", content: "Archive record 7." }, ...SEARCH_TURN, ...outputs(["call_1"])]);
      expect(JSON.stringify(sent.slice(1, 5))).toBe(JSON.stringify(SEARCH_TURN));
    });

    it(`${mode}: keeps a reasoning item in its place in a replayed search turn with store: false`, async () => {
      const unstored = { ...hosted, store: false, reasoningModel: true } as Partial<StructuredResponsesOptions>;
      const turn = [REASONING, ...SEARCH_TURN];
      const { sent, second } = await replay(stream, turn, { firstOptions: unstored, nextOptions: unstored });
      expect(sent).toEqual([{ role: "user", content: "Archive record 7." }, ...turn, ...outputs(["call_1"])]);
      expect(second.bodies[0]?.include).toEqual(["reasoning.encrypted_content"]);
    });

    it(`${mode}: replays a search that loaded a namespace with two tools, each call answered once`, async () => {
      const { response, sent } = await replay(stream, TWO_CALL_TURN);
      expect(response.toolCalls?.map((call) => [call.id, call.name])).toEqual([["call_1", "records.archive"], ["call_2", "records.search"]]);
      expect(sent).toEqual([{ role: "user", content: "Archive record 7." }, ...TWO_CALL_TURN, ...outputs(["call_1", "call_2"])]);
    });
  }

  it("stream: emits no tool call for the search items (control)", async () => {
    const { events } = await replay(true);
    const calls = events.flatMap((event) => event.kind === "model.stream.tool_call" ? [event.toolCall.name] : []);
    expect(calls).toEqual(["records.archive"]);
  });

  it("keeps the search items but rebuilds the turn when the next request sends no search tool", async () => {
    const plainTools = [tool("records.lookup"), tool("records.search"), tool("records.archive")];
    const { response, sent, rebuilt } = await replay(false, SEARCH_TURN, { nextTools: plainTools, nextOptions: {} });
    expect(keptOutput(response)).toEqual(SEARCH_TURN);
    expect(sent).toEqual(rebuilt);
    expect(JSON.stringify(sent)).not.toContain("tool_search");
  });

  it("rebuilds the turn when the next request no longer sends a tool its search found", async () => {
    const { response, sent, rebuilt } = await replay(false, SEARCH_TURN, { nextTools: [tool("records.lookup"), tool("records.search", true)] });
    expect(keptOutput(response)).toEqual(SEARCH_TURN);
    expect(sent).toEqual(rebuilt);
    expect(JSON.stringify(sent)).not.toContain("tool_search");
  });

  it("falls back to the rebuilt turn when the replayed tool call no longer matches the kept items (control)", async () => {
    const edit = (message: Message): Message => ({ ...message, toolCalls: message.toolCalls!.map((call) => ({ ...call, arguments: { id: "8" } })) });
    const { sent, rebuilt } = await replay(false, SEARCH_TURN, { edit });
    expect(sent).toEqual(rebuilt);
    expect(sent.find((item) => item.type === "function_call")).toEqual(expect.objectContaining({ arguments: "{\"id\":\"8\"}" }));
  });

  it("falls back to the rebuilt turn when the turn's text no longer matches the kept items (control)", async () => {
    const { sent, rebuilt } = await replay(false, SEARCH_TURN, { edit: (message) => ({ ...message, content: "Edited." }) });
    expect(sent).toEqual(rebuilt);
    expect(JSON.stringify(sent)).not.toContain("tool_search");
  });

  it("sends a tool the dropped search had loaded without defer_loading, so the rebuilt call still has its tool", async () => {
    const edit = (message: Message): Message => ({ ...message, toolCalls: message.toolCalls!.map((call) => ({ ...call, arguments: { id: "8" } })) });
    const { second } = await replay(false, SEARCH_TURN, { edit });
    expect(wireTools(second.bodies[0])).toEqual([
      wireFunction("records_lookup"),
      wireFunction("records_search", { defer_loading: true }),
      wireFunction("records_archive"),
      SEARCH_TOOL
    ]);
  });

  it("keeps defer_loading on a found tool while its search turn is replayed", async () => {
    const { second } = await replay(false);
    expect(wireTools(second.bodies[0])).toEqual([
      wireFunction("records_lookup"),
      wireFunction("records_search", { defer_loading: true }),
      wireFunction("records_archive", { defer_loading: true }),
      SEARCH_TOOL
    ]);
  });

  it("keeps the search tool and the turn when the only tool still deferred is the one its search found", async () => {
    const { second, sent } = await replay(false, SEARCH_TURN, { nextTools: [tool("records.lookup"), tool("records.archive", true)] });
    expect(sent.slice(1, 5)).toEqual(SEARCH_TURN);
    expect(wireTools(second.bodies[0])).toEqual([wireFunction("records_lookup"), wireFunction("records_archive", { defer_loading: true }), SEARCH_TOOL]);
  });

  it("rebuilds a store: false search turn whose reasoning item has no encrypted_content, so no fc_ id goes back", async () => {
    // No reasoningEffort and no reasoningModel: the request asks for no encrypted reasoning, so the API returns none.
    const unstored = { ...hosted, store: false } as Partial<StructuredResponsesOptions>;
    const bare = { type: "reasoning", id: "rs_1", summary: [] };
    const { response, sent, rebuilt, second } = await replay(false, [bare, ...SEARCH_TURN], { firstOptions: unstored, nextOptions: unstored });
    expect(keptOutput(response)).toEqual([bare, ...SEARCH_TURN]);
    expect(second.bodies[0]?.include).toBeUndefined();
    expect(sent).toEqual(rebuilt);
    expect(JSON.stringify(sent)).not.toContain("fc_");
    expect(JSON.stringify(sent)).not.toContain("rs_1");
    expect(JSON.stringify(sent)).not.toContain("tool_search");
  });

  it("replays the same store: false search turn when the request asks for encrypted reasoning (control)", async () => {
    const unstored = { ...hosted, store: false, reasoningEffort: "low" } as Partial<StructuredResponsesOptions>;
    const turn = [REASONING, ...SEARCH_TURN];
    const { sent, second } = await replay(false, turn, { firstOptions: unstored, nextOptions: unstored });
    expect(second.bodies[0]?.include).toEqual(["reasoning.encrypted_content"]);
    expect(sent).toEqual([{ role: "user", content: "Archive record 7." }, ...turn, ...outputs(["call_1"])]);
  });

  it("replays a search turn with no reasoning item under store: false (control)", async () => {
    const unstored = { ...hosted, store: false } as Partial<StructuredResponsesOptions>;
    const { sent } = await replay(false, SEARCH_TURN, { firstOptions: unstored, nextOptions: unstored });
    expect(sent).toEqual([{ role: "user", content: "Archive record 7." }, ...SEARCH_TURN, ...outputs(["call_1"])]);
  });

  it("rebuilds the turn when a tool its search loaded now has a different inputSchema", async () => {
    const changed = { ...tool("records.archive", true), inputSchema: { type: "object", properties: { id: { type: "number" } } } };
    const { sent, rebuilt, second } = await replay(false, SEARCH_TURN, { nextTools: [tool("records.lookup"), tool("records.search", true), changed] });
    expect(sent).toEqual(rebuilt);
    expect(JSON.stringify(sent)).not.toContain("tool_search");
    expect(JSON.stringify(sent)).not.toContain("fc_");
    // The rebuilt call still has its tool: the found tool goes without defer_loading, and the request keeps searching.
    expect(wireTools(second.bodies[0])).toEqual([
      wireFunction("records_lookup"),
      wireFunction("records_search", { defer_loading: true }),
      { ...wireFunction("records_archive"), parameters: changed.inputSchema },
      SEARCH_TOOL
    ]);
  });

  it("rebuilds the turn when a tool its search loaded now has a different description", async () => {
    const changed = { ...tool("records.archive", true), description: "Archives a record for good." };
    const { sent, rebuilt, second } = await replay(false, SEARCH_TURN, { nextTools: [tool("records.lookup"), tool("records.search", true), changed] });
    expect(sent).toEqual(rebuilt);
    expect(JSON.stringify(sent)).not.toContain("tool_search");
    expect(wireTools(second.bodies[0])).toEqual([
      wireFunction("records_lookup"),
      wireFunction("records_search", { defer_loading: true }),
      { ...wireFunction("records_archive"), description: changed.description },
      SEARCH_TOOL
    ]);
  });

  it("rebuilds the turn when a tool loaded inside a namespace now has a different inputSchema", async () => {
    const changed = { ...tool("records.search", true), inputSchema: { type: "object", properties: { query: { type: "string" } } } };
    const nextTools = [tool("records.lookup"), changed, tool("records.archive", true), tool("records.purge", true)];
    const { sent, rebuilt, second } = await replay(false, TWO_CALL_TURN, { nextTools });
    expect(sent).toEqual(rebuilt);
    expect(JSON.stringify(sent)).not.toContain("tool_search");
    expect(wireTools(second.bodies[0])).toEqual([
      wireFunction("records_lookup"),
      { ...wireFunction("records_search"), parameters: changed.inputSchema },
      wireFunction("records_archive"),
      wireFunction("records_purge", { defer_loading: true }),
      SEARCH_TOOL
    ]);
  });

  it("replays the turn when a loaded tool's schema is the same with its keys in another order (control)", async () => {
    const reordered = { ...tool("records.archive", true), inputSchema: { properties: { id: { type: "string" } }, type: "object" } };
    const { sent } = await replay(false, SEARCH_TURN, { nextTools: [tool("records.lookup"), tool("records.search", true), reordered] });
    expect(sent).toEqual([{ role: "user", content: "Archive record 7." }, ...SEARCH_TURN, ...outputs(["call_1"])]);
  });

  it("sends a kept function_call under the name the model used, when another tool's name takes that wire name next", async () => {
    // `records.archive` is sent as `records_archive`; a tool literally named `records_archive` then goes as `records_archive_2`.
    const tools = [tool("records.archive", true), tool("records_archive")];
    const first = responses(hosted, SEARCH_TURN);
    const response = await first.provider.generate(request(tools));
    expect(response.toolCalls?.map((call) => call.name)).toEqual(["records.archive"]);
    const second = responses(hosted);
    await second.provider.generate(request(tools, [
      { role: "user", content: "Archive record 7." },
      { role: "assistant", content: response.content, toolCalls: response.toolCalls! },
      { role: "tool", toolCallId: "call_1", name: "records.archive", content: "done" }
    ]));
    const sent = second.bodies[0]?.input as Record<string, unknown>[];
    expect(sent.slice(1, 5)).toEqual(SEARCH_TURN);
  });
});
