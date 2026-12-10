import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  StructuredResponsesProvider,
  runAgent,
  type AnthropicMessagesOptions,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelToolSchema,
  type StructuredResponsesOptions
} from "./index.js";
import { functionModel } from "./testing/scripted-model.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";

// A provider tool-search turn that ends in text (no client tool call) must go back on the next request as the
// provider returned it, so the tools the search loaded stay loaded. The kept content rides on the assistant message's
// `metadata.omegaProviderTurn` (copied from the response's `metadata`), keyed by the provider that made it.

type Tool = ModelToolSchema & { readonly deferLoading?: boolean };
const schema = { type: "object", properties: { id: { type: "string" } } };
const tool = (name: string, deferLoading?: boolean): Tool => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: schema,
  ...(deferLoading !== undefined ? { deferLoading } : {})
});
const searchTools = [tool("records.lookup"), tool("records.search", true), tool("records.archive", true)];

function request(tools: readonly Tool[], messages?: Message[]): ModelRequest {
  return {
    agent: { id: "tool-search", name: "Tool search", instructions: "Find and use a records tool.", model: "test" },
    messages: messages ?? [{ role: "user", content: "Is there an archive tool?" }],
    modalities: ["text"],
    tools: [...tools] as ModelToolSchema[]
  };
}

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input) as AsyncIterable<ModelStreamEvent>) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response!;
}

const wireTools = (body: Record<string, unknown> | undefined) => body?.tools as Record<string, unknown>[];

// ---------------------------------------------------------------- Anthropic

const A_TEXT_TURN: Record<string, unknown>[] = [
  { type: "server_tool_use", id: "srvtoolu_01", name: "tool_search_tool_regex", input: { pattern: "archive" } },
  {
    type: "tool_search_tool_result",
    tool_use_id: "srvtoolu_01",
    content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "records_archive" }] }
  },
  { type: "text", text: "Yes: records.archive archives one record." }
];
const A_PLAIN_TEXT: Record<string, unknown>[] = [{ type: "text", text: "Yes: records.archive archives one record." }];
const A_CALL_TURN: Record<string, unknown>[] = [
  ...A_TEXT_TURN.slice(0, 2),
  { type: "text", text: "Found it." },
  { type: "tool_use", id: "toolu_01", name: "records_archive", input: { id: "7" } }
];

function anthropicEvents(blocks: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } }
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else if (block.type === "server_tool_use" || block.type === "tool_use") {
      events.push({ type: "content_block_start", index, content_block: { type: block.type, id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  const stop = blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
  events.push({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 9 } });
  events.push({ type: "message_stop" });
  return events;
}

function anthropic(options: Partial<AnthropicMessagesOptions>, content: Record<string, unknown>[] = A_PLAIN_TEXT) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(anthropicEvents(content));
    return Response.json({
      id: "msg_1", model: "test", role: "assistant", content,
      stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 }
    });
  });
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options });
  return { provider, bodies };
}

const regex = { toolSearch: "regex" } as Partial<AnthropicMessagesOptions>;

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic ${mode} tool-search turn that ends in text`, () => {
    /** One turn from the provider, then the next request carrying that turn as the runtime stores it. */
    async function replay(
      turn: Record<string, unknown>[],
      { nextTools = searchTools, nextOptions = regex, edit }: { nextTools?: readonly Tool[]; nextOptions?: Partial<AnthropicMessagesOptions>; edit?: (m: Message) => Message } = {}
    ) {
      const first = anthropic(regex, turn);
      const response = await invoke(first.provider, request(searchTools), stream);
      const assistant: Message = {
        role: "assistant", content: response.content,
        ...(response.toolCalls?.length ? { toolCalls: response.toolCalls } : {}),
        ...(response.metadata !== undefined ? { metadata: response.metadata } : {})
      };
      const results: Message[] = (response.toolCalls ?? []).map((call) => ({ role: "tool", toolCallId: call.id, name: call.name, content: "done" }));
      const second = anthropic(nextOptions);
      await second.provider.generate(request(nextTools, [
        { role: "user", content: "Is there an archive tool?" }, edit ? edit(assistant) : assistant, ...results,
        { role: "user", content: "Archive record 7." }
      ]));
      return { response, body: second.bodies[0]!, sent: second.bodies[0]!.messages as Record<string, unknown>[] };
    }

    it("replays the search blocks and the text byte-equal, with the search tool and the found tool still sent", async () => {
      const { sent, body } = await replay(A_TEXT_TURN);
      expect(sent[1]).toEqual({ role: "assistant", content: A_TEXT_TURN });
      expect(wireTools(body).map((entry) => entry.name)).toEqual(["records_lookup", "records_search", "records_archive", "tool_search_tool_regex"]);
      expect(wireTools(body)[2]).toMatchObject({ name: "records_archive", defer_loading: true });
    });

    it("rebuilds the turn when the next request sends no search tool (control)", async () => {
      const { sent, body } = await replay(A_TEXT_TURN, { nextTools: [tool("records.lookup"), tool("records.archive")], nextOptions: {} });
      // While caching, a plain-text message goes as one text block, so its shape never changes across turns.
      expect(sent[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "Yes: records.archive archives one record." }] });
      expect(JSON.stringify(body)).not.toContain("tool_reference");
    });

    it("rebuilds the turn and sends the found tool without defer_loading when the text was edited", async () => {
      const { sent, body } = await replay(A_TEXT_TURN, { edit: (m) => ({ ...m, content: "Edited." }) });
      expect(sent[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "Edited." }] });
      expect(JSON.stringify(body)).not.toContain("tool_reference");
      expect(wireTools(body).find((entry) => entry.name === "records_archive")).not.toHaveProperty("defer_loading");
    });

    it("sends a text turn without search blocks as before, and keeps no turn metadata (control)", async () => {
      const { response, sent } = await replay(A_PLAIN_TEXT);
      // Every Anthropic reply carries its typed stop reason (91b57d0499cba); no search turn is kept.
      expect(response.metadata).toEqual({ stopReason: "end_turn" });
      expect(sent[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "Yes: records.archive archives one record." }] });
    });

    it("keeps the search turn on the first tool call, with no turn metadata, when a tool is called (control)", async () => {
      const { response, sent } = await replay(A_CALL_TURN);
      expect(response.metadata).toEqual({ stopReason: "tool_use" });
      expect(sent[1]).toEqual({ role: "assistant", content: A_CALL_TURN });
    });
  });
}

// ---------------------------------------------------------------- OpenAI Responses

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
  content: [{ type: "output_text", text: "Yes: records.archive archives one record.", annotations: [] }]
};
const CALL = {
  type: "function_call", id: "fc_1", call_id: "call_1", name: "records_archive", namespace: "records_archive",
  arguments: "{\"id\":\"7\"}", status: "completed"
};
const R_TEXT_TURN: Record<string, unknown>[] = [SEARCH_CALL, SEARCH_OUTPUT, MESSAGE];
const R_PLAIN_TEXT: Record<string, unknown>[] = [MESSAGE];
const R_CALL_TURN: Record<string, unknown>[] = [SEARCH_CALL, SEARCH_OUTPUT, MESSAGE, CALL];

function responsesEvents(output: readonly Record<string, unknown>[]): Record<string, unknown>[] {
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

function responses(options: Partial<StructuredResponsesOptions>, output: Record<string, unknown>[] = R_PLAIN_TEXT) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(responsesEvents(output));
    return Response.json({
      id: "resp_1", object: "response", model: "test", status: "completed", output,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    });
  });
  const provider = new StructuredResponsesProvider({ id: "test", model: "test", baseUrl: "https://fixture.invalid/v1", fetch, ...options });
  return { provider, bodies };
}

const hosted = { toolSearch: "hosted" } as Partial<StructuredResponsesOptions>;
const replayedMessage = { role: "assistant", content: "Yes: records.archive archives one record." };

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`OpenAI Responses ${mode} tool-search turn that ends in text`, () => {
    async function replay(
      turn: Record<string, unknown>[],
      { nextTools = searchTools, nextOptions = hosted, edit }: { nextTools?: readonly Tool[]; nextOptions?: Partial<StructuredResponsesOptions>; edit?: (m: Message) => Message } = {}
    ) {
      const first = responses(hosted, turn);
      const response = await invoke(first.provider, request(searchTools), stream);
      const assistant: Message = {
        role: "assistant", content: response.content,
        ...(response.toolCalls?.length ? { toolCalls: response.toolCalls } : {}),
        ...(response.metadata !== undefined ? { metadata: response.metadata } : {})
      };
      const results: Message[] = (response.toolCalls ?? []).map((call) => ({ role: "tool", toolCallId: call.id, name: call.name, content: "done" }));
      const second = responses(nextOptions);
      await second.provider.generate(request(nextTools, [
        { role: "user", content: "Is there an archive tool?" }, edit ? edit(assistant) : assistant, ...results,
        { role: "user", content: "Archive record 7." }
      ]));
      return { response, body: second.bodies[0]!, input: second.bodies[0]!.input as Record<string, unknown>[] };
    }

    it("replays the search items and the text byte-equal, with the search tool and the found tool still sent", async () => {
      const { input, body } = await replay(R_TEXT_TURN);
      expect(input.slice(0, 4)).toEqual([
        { role: "user", content: expect.anything() }, ...R_TEXT_TURN
      ]);
      expect(wireTools(body)).toEqual([
        wireFunction("records_lookup"),
        wireFunction("records_search", { defer_loading: true }),
        wireFunction("records_archive", { defer_loading: true }),
        { type: "tool_search" }
      ]);
    });

    it("rebuilds the turn when the next request sends no search tool (control)", async () => {
      const { input, body } = await replay(R_TEXT_TURN, { nextTools: [tool("records.lookup"), tool("records.archive")], nextOptions: {} });
      expect(JSON.stringify(input)).not.toContain("tool_search");
      expect(input[1]).toMatchObject(replayedMessage);
      expect(JSON.stringify(body)).not.toContain("tool_search");
    });

    it("rebuilds the turn and sends the found tool without defer_loading when the text was edited", async () => {
      const { input, body } = await replay(R_TEXT_TURN, { edit: (m) => ({ ...m, content: "Edited." }) });
      expect(JSON.stringify(input)).not.toContain("tool_search");
      expect(input[1]).toMatchObject({ role: "assistant", content: "Edited." });
      expect(wireTools(body).find((entry) => entry.name === "records_archive")).not.toHaveProperty("defer_loading");
    });

    it("sends a text turn without search items as before, and keeps no turn metadata (control)", async () => {
      const { response, input } = await replay(R_PLAIN_TEXT);
      expect(response.metadata).toBeUndefined();
      expect(input[1]).toMatchObject(replayedMessage);
      expect(JSON.stringify(input)).not.toContain("tool_search");
    });

    it("keeps the search turn on the first tool call, with no turn metadata, when a tool is called (control)", async () => {
      const { response, input } = await replay(R_CALL_TURN);
      expect(response.metadata).toBeUndefined();
      expect(input.slice(1, 5)).toEqual(R_CALL_TURN);
    });
  });
}

describe("a kept text turn reaches only the provider that made it", () => {
  it("is not sent by the Responses provider when it came from Anthropic, nor the reverse (control)", async () => {
    const a = await anthropic(regex, A_TEXT_TURN).provider.generate(request(searchTools));
    const r = await responses(hosted, R_TEXT_TURN).provider.generate(request(searchTools));
    const history = (turn: ModelResponse): Message[] => [
      { role: "user", content: "hi" }, { role: "assistant", content: turn.content, metadata: turn.metadata! }, { role: "user", content: "again" }
    ];
    const toResponses = responses(hosted);
    await toResponses.provider.generate(request(searchTools, history(a)));
    expect(JSON.stringify(toResponses.bodies[0])).not.toContain("tool_reference");
    expect(JSON.stringify(toResponses.bodies[0])).not.toContain("server_tool_use");
    const toAnthropic = anthropic(regex);
    await toAnthropic.provider.generate(request(searchTools, history(r)));
    expect(JSON.stringify(toAnthropic.bodies[0])).not.toContain("tool_search_call");
    expect(JSON.stringify(toAnthropic.bodies[0])).not.toContain("tool_search_output");
  });
});

describe("the runtime keeps a text-only search turn on the assistant message", () => {
  const turnMetadata = { omegaProviderTurn: { anthropic: { content: A_TEXT_TURN } } };
  const agentSpec = { id: "records", name: "Records", instructions: "Use the records tools.", model: "fake-search" };
  const options = (model: ModelProvider) => ({ providers: [model], maxTurns: 2, autoTracing: false });

  it("copies the response's kept turn to the assistant message, so the next request carries it", async () => {
    const model = functionModel({ id: "fake-search", respond: () => ({ content: "Yes: records.archive archives one record.", metadata: turnMetadata as never }) });
    const first = await runAgent(agentSpec, "Is there an archive tool?", options(model));
    const assistant = first.messages.find((message) => message.role === "assistant")!;
    expect(assistant.metadata).toEqual(turnMetadata);
    await runAgent(agentSpec, { input: "Archive record 7.", history: first.messages.filter((message) => message.role !== "system") }, options(model));
    const replayed = model.requests[1]!.messages.find((message) => message.role === "assistant")!;
    expect(replayed.metadata).toEqual(turnMetadata);
  });

  it("adds no metadata when the response keeps no turn (control)", async () => {
    const model = functionModel({ id: "fake-search", respond: () => "ok" });
    const result = await runAgent(agentSpec, "hi", options(model));
    expect(result.messages.find((message) => message.role === "assistant")?.metadata).toBeUndefined();
  });
});

describe("the runtime keeps a text-only search turn when output is cut off", () => {
  const turn = { omegaProviderTurn: { anthropic: { content: A_TEXT_TURN } } } as never;
  const capped = (content: string): ModelResponse => ({ content, metadata: turn, raw: { stopReason: "max_tokens" } });
  const agentSpec = { id: "records", name: "Records", instructions: "Use the records tools.", model: "cut-search" };
  const providerTurnOf = (message: Message | undefined) => (message?.metadata as Record<string, unknown> | undefined)?.omegaProviderTurn;

  function scripted(script: (call: number) => ModelResponse) {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "cut-search", supports: ["text"],
      async generate(input) {
        requests.push({ ...input, messages: [...input.messages] });
        if (requests.length > 6) throw new Error("Unexpected dispatch");
        return script(requests.length - 1);
      }
    };
    return { provider, requests };
  }

  const cutRun = (provider: ModelProvider, maxTurns: number) =>
    new OmegaRuntime({ providers: new ProviderRegistry().register(provider), maxTurns }).run(agentSpec, { input: "Is there an archive tool?" }, { continueOnOutputTruncation: true });

  it("keeps the turn on the partial answer a truncation continuation stores, and the next request carries it", async () => {
    const { provider, requests } = scripted((call) => (call === 0 ? capped("Part") : { content: "Done", raw: { stopReason: "end_turn" } }));
    const result = await cutRun(provider, 3);
    const partial = result.messages.find((message) => message.role === "assistant" && message.content === "Part");
    expect(providerTurnOf(partial)).toEqual((turn as Record<string, unknown>).omegaProviderTurn);
    expect(partial?.metadata).toMatchObject({ outputTruncated: true });
    const replayed = requests[1]!.messages.find((message) => message.role === "assistant");
    expect(providerTurnOf(replayed)).toEqual((turn as Record<string, unknown>).omegaProviderTurn);
    const note = requests[1]!.messages.find((message) => message.role === "user" && (message.metadata as Record<string, unknown> | undefined)?.runtimeContinuation !== undefined);
    expect(providerTurnOf(note)).toBeUndefined();
  });

  it("keeps the turn on a partial answer cut off during finalization, and the next request carries it", async () => {
    const script = [{ content: "" } as ModelResponse, capped("Part"), capped("Part again"), { content: "Done", raw: { stopReason: "end_turn" } } as ModelResponse];
    const { provider, requests } = scripted((call) => script[call]!);
    await cutRun(provider, 4);
    const replayed = requests[3]!.messages.filter((message) => message.role === "assistant" && message.content === "Part again");
    expect(replayed).toHaveLength(1);
    expect(providerTurnOf(replayed[0])).toEqual((turn as Record<string, unknown>).omegaProviderTurn);
  });

  it("keeps the turn on the terminal partial answer when the run reaches maxModelCalls", async () => {
    const { provider } = scripted(() => capped("Cut answer"));
    const result = await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), maxTurns: 3, maxModelCalls: 1, onModelCallLimit: "finish" } as never).run(agentSpec, { input: "Is there an archive tool?" });
    const terminal = result.messages.find((message) => message.role === "assistant");
    expect(providerTurnOf(terminal)).toEqual((turn as Record<string, unknown>).omegaProviderTurn);
    expect(terminal?.metadata).toMatchObject({ outputTruncated: true });
  });

  it("adds no turn metadata when the response keeps none (control)", async () => {
    const { provider } = scripted((call) => (call === 0 ? { content: "Part", raw: { stopReason: "max_tokens" } } : { content: "Done" }));
    const result = await cutRun(provider, 3);
    expect(providerTurnOf(result.messages.find((message) => message.content === "Part"))).toBeUndefined();
  });
});
