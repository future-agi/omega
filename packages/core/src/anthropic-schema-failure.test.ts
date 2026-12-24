import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./index.js";
import { AnthropicMessagesProvider } from "./models.js";
import { createAnthropicMessageBatches } from "./anthropic-message-batches.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { collectModelStream } from "./streaming.js";
import { requestInputTokens } from "./anthropic-schema-failure.js";
import type { JsonObject, ModelRequest, ModelStreamEvent } from "./types.js";

type Block = JsonObject;
interface Reply {
  readonly content: readonly Block[];
  readonly stop: string;
}
const text = (value: string): Block => ({ type: "text", text: value });
const call = (id: string): Block => ({ type: "tool_use", id, name: "send", input: { to: "bob" } });
const FAILED: Reply = {
  content: [text("Sending it."), call("t1")],
  stop: "schema_enforcement_failed",
};
const GOOD: Reply = { content: [text("ok")], stop: "end_turn" };
const message = (reply: Reply): JsonObject => ({
  id: "m",
  type: "message",
  role: "assistant",
  content: [...reply.content],
  stop_reason: reply.stop,
  usage: { input_tokens: 100, output_tokens: 20 },
});

function sse(reply: Reply): Response {
  const events: JsonObject[] = [
    {
      type: "message_start",
      message: {
        ...message(reply),
        content: [],
        stop_reason: null,
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    },
  ];
  reply.content.forEach((block, index) => {
    const isText = block.type === "text";
    events.push({
      type: "content_block_start",
      index,
      content_block: isText ? text("") : { ...block, input: {} },
    });
    events.push({
      type: "content_block_delta",
      index,
      delta: isText
        ? { type: "text_delta", text: block.text! }
        : { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
    });
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    { type: "message_delta", delta: { stop_reason: reply.stop }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  );
  return new Response(
    events
      .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** Answers the calls with `replies` in turn; the last one repeats. */
function stub(...replies: Reply[]): {
  readonly fetch: typeof fetch;
  readonly bodies: JsonObject[];
} {
  const bodies: JsonObject[] = [];
  return {
    bodies,
    fetch: (async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as JsonObject;
      bodies.push(body);
      const reply = replies[Math.min(bodies.length, replies.length) - 1]!;
      return body.stream === true ? sse(reply) : Response.json(message(reply));
    }) as typeof fetch,
  };
}
const claude = (fetchImpl: typeof fetch): AnthropicMessagesProvider =>
  new AnthropicMessagesProvider({
    id: "anthropic:c",
    model: "claude-opus-5-6",
    token: async () => "k",
    authMode: "api-key",
    fetch: fetchImpl,
  });
const request = {
  agent: { name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: "go" }],
  tools: [{ name: "send", description: "Sends", inputSchema: { type: "object", properties: {} } }],
  modalities: ["text"],
} as unknown as ModelRequest;
const noWait = { sleep: async () => {} };
const failure = /did not match the format it was asked for.*schema_enforcement_failed/;

async function collect(
  events: AsyncIterable<ModelStreamEvent>,
): Promise<{ events: ModelStreamEvent[]; error?: unknown }> {
  const seen: ModelStreamEvent[] = [];
  try {
    for await (const event of events) seen.push(event);
  } catch (error) {
    return { events: seen, error };
  }
  return { events: seen };
}

describe("a Claude reply that stops with schema_enforcement_failed", () => {
  it("is thrown away and asked for once more, with the usage of both replies", async () => {
    const { fetch, bodies } = stub(FAILED, GOOD);
    const response = await claude(fetch).generate(request);
    expect(response).toMatchObject({
      content: "ok",
      usage: { inputTokens: 200, outputTokens: 40 },
      metadata: {
        discardedReply: { reason: "schema_enforcement_failed", inputTokens: 100, outputTokens: 20 },
      },
    });
    expect(response.toolCalls).toBeUndefined();
    expect(requestInputTokens(response)).toBe(100);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
  });

  it("is withdrawn in a stream before any of its tool calls is reported", async () => {
    const { fetch, bodies } = stub(FAILED, GOOD);
    const { events, error } = await collect(claude(fetch).stream(request));
    expect(error).toBeUndefined();
    expect(
      events
        .map((event) => event.kind)
        .filter((kind) => kind !== "model.stream.raw" && kind !== "model.stream.tool_call_delta"),
    ).toEqual([
      "model.stream.delta",
      "model.stream.retracted",
      "model.stream.delta",
      "model.stream.completed",
    ]);
    expect(events.find((event) => event.kind === "model.stream.retracted")!.metadata).toEqual({
      reason: "schema_enforcement_failed",
      providerId: "anthropic:c",
      retry: 1,
      maxRetries: 1,
    });
    expect(events.at(-1)!.response).toMatchObject({
      content: "ok",
      usage: { inputTokens: 200, outputTokens: 40 },
    });
    expect(bodies).toHaveLength(2);
  });

  it.each([
    [0, 1],
    [1, 2],
    [5, 2],
  ])(
    "with %i retries allowed and every reply failing sends %i request(s) and throws one plain error",
    async (maxRetries, sent) => {
      const whole = stub(FAILED);
      const provider = createRetryingModelProvider(claude(whole.fetch), { maxRetries, ...noWait });
      await expect(provider.generate(request)).rejects.toThrow(failure);
      expect(whole.bodies).toHaveLength(sent);

      const live = stub(FAILED);
      const { events, error } = await collect(
        (
          createRetryingModelProvider(claude(live.fetch), {
            maxRetries,
            ...noWait,
          }) as AnthropicMessagesProvider
        ).stream(request),
      );
      expect(String(error)).toMatch(failure);
      expect(
        events.filter(
          (event) =>
            event.kind === "model.stream.tool_call" || event.kind === "model.stream.completed",
        ),
      ).toEqual([]);
      expect(events.filter((event) => event.kind === "model.stream.retracted")).toHaveLength(sent);
      expect(live.bodies).toHaveLength(sent);
    },
  );

  it.each([
    [
      "a remote MCP tool ran",
      [
        { type: "mcp_tool_use", id: "s1", name: "send_mail", server_name: "mail", input: {} },
        { type: "mcp_tool_result", tool_use_id: "s1", is_error: false, content: [] },
      ],
      {},
      1,
      /check what it did/,
    ],
    [
      "code ran at Anthropic",
      [{ type: "server_tool_use", id: "s1", name: "bash_code_execution", input: {} }],
      {},
      1,
      /check what it did/,
    ],
    [
      "the request says it must not be repeated",
      [],
      { metadata: { idempotent: false } },
      1,
      /No tool in it ran/,
    ],
    [
      "only the tool list was searched",
      [{ type: "server_tool_use", id: "s1", name: "tool_search_tool_regex", input: {} }],
      {},
      2,
      /No tool in it ran/,
    ],
  ] as const)("when %s", async (_name, blocks, extra, sent, words) => {
    const reply: Reply = { content: [...blocks, ...FAILED.content] as Block[], stop: FAILED.stop };
    const whole = stub(reply);
    await expect(
      claude(whole.fetch).generate({ ...request, ...extra } as ModelRequest),
    ).rejects.toThrow(words);
    expect(whole.bodies).toHaveLength(sent);
    const live = stub(reply);
    const { events, error } = await collect(
      claude(live.fetch).stream({ ...request, ...extra } as ModelRequest),
    );
    expect(String(error)).toMatch(words);
    expect(live.bodies).toHaveLength(sent);
    expect(events.at(-1)).toMatchObject({ kind: "model.stream.retracted" });
    expect(events.at(-1)!.metadata).not.toHaveProperty("retry");
  });

  it("does not make a streamed run drop old tool results", async () => {
    // Seven files of about 3,000 tokens each in a window of 30,000: everything fits. The seventh request is sent twice.
    const read = (id: number): Reply => ({
      content: [{ type: "tool_use", id: `t${id}`, name: "read", input: { path: `doc-${id}` } }],
      stop: "tool_use",
    });
    const replies = [read(1), read(2), read(3), read(4), read(5), read(6), FAILED, read(7), GOOD];
    const bodies: string[] = [];
    const fetch = (async (_url: unknown, init: RequestInit) => {
      const body = String(init.body);
      bodies.push(body);
      const events = await sse(replies[bodies.length - 1]!).text();
      return new Response(
        events.replace('"input_tokens":100', `"input_tokens":${Math.ceil(body.length / 4)}`),
        { headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof globalThis.fetch;
    const file = {
      name: "read",
      description: "Reads a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      execute: (input: { path: string }) => `text of ${input.path}: ${"x".repeat(12_000)}`,
    };
    const provider = Object.assign(claude(fetch), { limits: { inputTokens: { value: 30_000 } } });
    const omega = createOmega({
      streaming: "auto",
      maxTurns: 12,
      providers: [provider],
      tools: [file],
      agents: [agent({ id: "a", name: "A", instructions: "Read them.", model: "anthropic:c" })],
    } as never);
    expect((await omega.run("Read all seven files.")).content).toBe("ok");
    expect(bodies).toHaveLength(9);
    expect(
      [1, 2, 3, 4, 5, 6, 7].filter((id) => bodies.at(-1)!.includes(`text of doc-${id}:`)),
    ).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("does not count as part of the request's size once a stream is collected", async () => {
    const { fetch } = stub(FAILED, GOOD);
    const response = await collectModelStream(claude(fetch).stream(request));
    expect(response.usage).toMatchObject({ inputTokens: 200, outputTokens: 40 });
    expect(requestInputTokens(response)).toBe(100);
  });

  it("is not sent again once the caller stopped", async () => {
    const stop = new AbortController();
    const { fetch, bodies } = stub(FAILED, GOOD);
    const stopping = (async (url: string, init: RequestInit) => {
      const reply = await fetch(url, init);
      stop.abort();
      return reply;
    }) as typeof globalThis.fetch;
    await expect(claude(stopping).generate({ ...request, signal: stop.signal })).rejects.toThrow();
    expect(bodies).toHaveLength(1);
  });

  it.each([false, true])("never runs a tool from it, streamed: %s", async (streamed) => {
    const ran: unknown[] = [];
    const { fetch, bodies } = stub(FAILED, GOOD);
    const send = {
      name: "send",
      description: "Sends",
      inputSchema: {
        type: "object",
        properties: { to: { type: "string" } },
        required: ["to"],
        additionalProperties: false,
      },
      execute: (input: unknown) => {
        ran.push(input);
        return { sent: true };
      },
    };
    const omega = createOmega({
      streaming: streamed ? "auto" : "off",
      maxTurns: 3,
      providers: [claude(fetch)],
      tools: [send],
      agents: [agent({ id: "a", name: "A", instructions: "Answer.", model: "anthropic:c" })],
    } as never);
    const result = await omega.run("go");
    expect(bodies.every((body) => (body.stream === true) === streamed)).toBe(true);
    expect(result.content).toBe("ok");
    expect(ran).toEqual([]);
    expect(bodies).toHaveLength(2);
  });

  it("is an errored result in a message batch, and the other results are still read", async () => {
    const line = (id: string, reply: Reply): string =>
      JSON.stringify({ custom_id: id, result: { type: "succeeded", message: message(reply) } });
    const fetch = (async (url: unknown) =>
      String(url).endsWith("/results")
        ? new Response(`${line("a", FAILED)}\n${line("b", GOOD)}\n`)
        : Response.json({
            id: "msgbatch_1",
            type: "message_batch",
            processing_status: "ended",
            results_url: "https://api.anthropic.com/v1/messages/batches/msgbatch_1/results",
            request_counts: { processing: 0, succeeded: 2, errored: 0, canceled: 0, expired: 0 },
            created_at: "2026-01-01T00:00:00Z",
            expires_at: "2026-01-02T00:00:00Z",
            ended_at: "2026-01-01T01:00:00Z",
          })) as typeof globalThis.fetch;
    const items = [];
    for await (const item of createAnthropicMessageBatches(claude(fetch)).results("msgbatch_1"))
      items.push(item);
    expect(items).toMatchObject([
      { customId: "a", result: { type: "errored", errorType: "schema_enforcement_failed" } },
      { customId: "b", result: { type: "succeeded", response: { content: "ok" } } },
    ]);
  });
});
