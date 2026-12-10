import { describe, expect, it } from "vitest";
import {
  COHERE_DEFAULT_BASE_URL,
  CohereChatProvider,
  createCohereChatProvider,
  createProviderFromModel,
  runAgent,
  tool,
  type ModelRequest,
  type ModelStreamEvent
} from "./index.js";

const AGENT = { id: "tester", name: "tester", instructions: "test", model: "cohere:command-a-03-2025" } as unknown as ModelRequest["agent"];

interface Recorded {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

/** A fetch that records every request and answers with the next scripted response. */
function recordingFetch(responses: readonly (() => Response)[]): { fetch: typeof fetch; requests: Recorded[] } {
  const requests: Recorded[] = [];
  let next = 0;
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    requests.push({ url: String(input), headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const respond = responses[next];
    next += 1;
    if (respond === undefined) throw new Error("no scripted response left");
    return respond();
  }) as typeof fetch;
  return { fetch: fake, requests };
}

function json(body: unknown, status = 200): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sse(events: readonly Record<string, unknown>[]): () => Response {
  const text = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return () => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: AGENT,
    messages: [
      { role: "system", content: "House rules." },
      { role: "user", content: "What's the weather in Lisbon?" }
    ],
    tools: [],
    modalities: ["text"],
    ...overrides
  };
}

const WEATHER_TOOL = {
  name: "weather.get",
  description: "Today's forecast for a city.",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }
};

const TEXT_REPLY = {
  id: "c-1",
  finish_reason: "COMPLETE",
  message: { role: "assistant", content: [{ type: "text", text: "Sunny, 24 degrees." }] },
  usage: { billed_units: { input_tokens: 9, output_tokens: 5 }, tokens: { input_tokens: 71, output_tokens: 5 } }
};

describe("CohereChatProvider.generate", () => {
  it("posts to /v2/chat with a bearer key and Cohere's message shapes", async () => {
    const wire = recordingFetch([json(TEXT_REPLY)]);
    const provider = createCohereChatProvider({ model: "command-a-03-2025", apiKey: "co-key", fetch: wire.fetch });

    const response = await provider.generate(request({ temperature: 0.2, maxOutputTokens: 300 }));

    expect(provider.id).toBe("cohere:command-a-03-2025");
    expect(wire.requests[0]!.url).toBe(`${COHERE_DEFAULT_BASE_URL}/v2/chat`);
    expect(wire.requests[0]!.headers.authorization).toBe("Bearer co-key");
    expect(wire.requests[0]!.headers["content-type"]).toBe("application/json");
    expect(wire.requests[0]!.body).toEqual({
      model: "command-a-03-2025",
      messages: [
        { role: "system", content: "House rules." },
        { role: "user", content: "What's the weather in Lisbon?" }
      ],
      temperature: 0.2,
      max_tokens: 300,
      stream: false
    });
    expect(response.content).toBe("Sunny, 24 degrees.");
    // `usage.tokens` is what the model read; billed units can be fewer.
    expect(response.usage).toEqual({ inputTokens: 71, outputTokens: 5, totalTokens: 76 });
    expect(response.toolCalls).toBeUndefined();
  });

  it("sends tools under names Cohere accepts and maps a tool call back to Omega's name", async () => {
    const wire = recordingFetch([
      json({
        id: "c-2",
        finish_reason: "TOOL_CALL",
        message: {
          role: "assistant",
          tool_plan: "I will look up the weather in Lisbon.",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "weather_get", arguments: "{\"city\":\"Lisbon\"}" } }]
        },
        usage: { tokens: { input_tokens: 40, output_tokens: 12 } }
      })
    ]);
    const provider = new CohereChatProvider({ model: "command-a-03-2025", apiKey: "k", fetch: wire.fetch });

    const response = await provider.generate(request({ tools: [WEATHER_TOOL], toolChoice: "required" }));

    expect(wire.requests[0]!.body.tools).toEqual([
      { type: "function", function: { name: "weather_get", description: WEATHER_TOOL.description, parameters: WEATHER_TOOL.inputSchema } }
    ]);
    expect(wire.requests[0]!.body.tool_choice).toBe("REQUIRED");
    expect(response.toolCalls).toEqual([{ id: "call_1", name: "weather.get", arguments: { city: "Lisbon" } }]);
    // The plan is the turn's text: it is what the model said before calling the tool.
    expect(response.content).toBe("I will look up the weather in Lisbon.");
  });

  it("replays an assistant tool call as tool_plan + tool_calls and a tool result as a tool message", async () => {
    const wire = recordingFetch([json(TEXT_REPLY)]);
    const provider = new CohereChatProvider({ model: "command-a-03-2025", apiKey: "k", fetch: wire.fetch });

    await provider.generate(request({
      tools: [WEATHER_TOOL],
      toolChoice: "none",
      messages: [
        { role: "developer", content: "Be brief." },
        { role: "user", content: "Weather in Lisbon?" },
        {
          role: "assistant",
          content: "I will look up the weather in Lisbon.",
          toolCalls: [{ id: "call_1", name: "weather.get", arguments: { city: "Lisbon" } }]
        },
        { role: "tool", toolCallId: "call_1", content: "{\"forecast\":\"sunny\"}" }
      ]
    }));

    expect(wire.requests[0]!.body.tool_choice).toBe("NONE");
    expect(wire.requests[0]!.body.messages).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Weather in Lisbon?" },
      {
        role: "assistant",
        tool_plan: "I will look up the weather in Lisbon.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "weather_get", arguments: "{\"city\":\"Lisbon\"}" } }]
      },
      { role: "tool", tool_call_id: "call_1", content: "{\"forecast\":\"sunny\"}" }
    ]);
  });

  it("sends an image as an image_url block and an image-less tool result as text", async () => {
    const wire = recordingFetch([json(TEXT_REPLY)]);
    const provider = new CohereChatProvider({ model: "command-a-vision-07-2025", apiKey: "k", fetch: wire.fetch });

    await provider.generate(request({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What is in this picture?" },
            { type: "image", data: "aGVsbG8=", mimeType: "image/png", imageDetail: "low" },
            { type: "image", url: "https://example.com/cat.png" }
          ]
        }
      ]
    }));

    expect(wire.requests[0]!.body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this picture?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=", detail: "low" } },
          { type: "image_url", image_url: { url: "https://example.com/cat.png" } }
        ]
      }
    ]);
    expect(provider.supports).toEqual(["text", "image"]);
  });

  it("refuses toolChoice required with no tool, before any request", async () => {
    const wire = recordingFetch([]);
    const provider = new CohereChatProvider({ model: "m", apiKey: "k", fetch: wire.fetch });
    await expect(provider.generate(request({ toolChoice: "required" }))).rejects.toThrow(
      "Model provider cohere:m cannot honor toolChoice \"required\" without a declared tool."
    );
    expect(wire.requests).toHaveLength(0);
  });

  it("throws Cohere's status and body, with a status field the retry classifier reads", async () => {
    const wire = recordingFetch([json({ message: "invalid api token" }, 401)]);
    const provider = new CohereChatProvider({ model: "m", apiKey: "bad", fetch: wire.fetch });
    const error = await provider.generate(request()).catch((caught: unknown) => caught as Error & { status?: number });
    expect(error.message).toBe("Model provider cohere:m failed: 401 {\"message\":\"invalid api token\"}");
    expect(error.status).toBe(401);
  });

  it("sends thinking and response_format when configured, and turns thinking off for reasoningEffort \"\"", async () => {
    const wire = recordingFetch([json(TEXT_REPLY), json(TEXT_REPLY)]);
    const provider = new CohereChatProvider({
      model: "command-a-reasoning-08-2025",
      apiKey: "k",
      thinking: { type: "enabled", tokenBudget: 2048 },
      responseFormat: { type: "json_object" },
      fetch: wire.fetch
    });

    await provider.generate(request());
    await provider.generate(request({ reasoningEffort: "" }));

    expect(wire.requests[0]!.body.thinking).toEqual({ type: "enabled", token_budget: 2048 });
    expect(wire.requests[0]!.body.response_format).toEqual({ type: "json_object" });
    expect(wire.requests[1]!.body.thinking).toEqual({ type: "disabled" });
  });

  it("fails a reply Cohere ended with finish_reason ERROR or TIMEOUT instead of returning it as an answer", async () => {
    const wire = recordingFetch([
      json({ ...TEXT_REPLY, finish_reason: "ERROR", message: { role: "assistant", content: [{ type: "text", text: "Sunny, 2" }] } }),
      json({ ...TEXT_REPLY, finish_reason: "TIMEOUT" })
    ]);
    const provider = new CohereChatProvider({ model: "m", apiKey: "k", fetch: wire.fetch });
    await expect(provider.generate(request())).rejects.toThrow(
      "Model provider cohere:m failed: Cohere ended the answer with finish_reason ERROR (the generation failed)."
    );
    await expect(provider.generate(request())).rejects.toThrow(
      "Model provider cohere:m failed: Cohere ended the answer with finish_reason TIMEOUT (the generation timed out)."
    );
  });

  it("returns thinking blocks out of the answer text", async () => {
    const wire = recordingFetch([
      json({
        ...TEXT_REPLY,
        message: { role: "assistant", content: [{ type: "thinking", thinking: "Lisbon is in Portugal." }, { type: "text", text: "Sunny." }] }
      })
    ]);
    const provider = new CohereChatProvider({ model: "m", apiKey: "k", fetch: wire.fetch });
    const response = await provider.generate(request());
    expect(response.content).toBe("Sunny.");
  });

  it("declares a hard-budget estimate that covers the serialized body", () => {
    const provider = new CohereChatProvider({ model: "m", apiKey: "k" });
    const small = provider.hardBudget.estimateInputTokens(request());
    const large = provider.hardBudget.estimateInputTokens(request({ messages: [{ role: "user", content: "x".repeat(5000) }] }));
    expect(small).toBeGreaterThan(0);
    expect(large).toBeGreaterThan(5000);
  });
});

describe("CohereChatProvider.stream", () => {
  it("yields text and plan deltas, thinking as reasoning, one tool call, and usage on completion", async () => {
    const wire = recordingFetch([
      sse([
        { type: "message-start", id: "c-3", delta: { message: { role: "assistant" } } },
        { type: "content-start", index: 0, delta: { message: { content: { type: "thinking", thinking: "" } } } },
        { type: "content-delta", index: 0, delta: { message: { content: { thinking: "Need the weather." } } } },
        { type: "content-end", index: 0 },
        { type: "tool-plan-delta", delta: { message: { tool_plan: "I will look up " } } },
        { type: "tool-plan-delta", delta: { message: { tool_plan: "the weather." } } },
        {
          type: "tool-call-start",
          index: 0,
          delta: { message: { tool_calls: { id: "call_9", type: "function", function: { name: "weather_get", arguments: "" } } } }
        },
        { type: "tool-call-delta", index: 0, delta: { message: { tool_calls: { function: { arguments: "{\"city\":" } } } } },
        { type: "tool-call-delta", index: 0, delta: { message: { tool_calls: { function: { arguments: "\"Lisbon\"}" } } } } },
        { type: "tool-call-end", index: 0 },
        {
          type: "message-end",
          id: "c-3",
          delta: { finish_reason: "TOOL_CALL", usage: { billed_units: { input_tokens: 5, output_tokens: 26 }, tokens: { input_tokens: 71, output_tokens: 26 } } }
        }
      ])
    ]);
    const provider = new CohereChatProvider({ model: "command-a-03-2025", apiKey: "k", fetch: wire.fetch });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream(request({ tools: [WEATHER_TOOL] }))) events.push(event);

    expect(wire.requests[0]!.body.stream).toBe(true);
    expect(wire.requests[0]!.headers.accept).toBe("text/event-stream");
    expect(events.filter((event) => event.kind === "model.stream.reasoning").map((event) => event.content)).toEqual(["Need the weather."]);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["I will look up ", "the weather."]);
    expect(events.filter((event) => event.kind === "model.stream.tool_call").map((event) => event.toolCall)).toEqual([
      { id: "call_9", name: "weather.get", arguments: { city: "Lisbon" } }
    ]);
    expect(events.filter((event) => event.kind === "model.stream.raw")).toHaveLength(11);
    const completed = events.at(-1)!;
    expect(completed.kind).toBe("model.stream.completed");
    expect(completed.response).toMatchObject({
      content: "I will look up the weather.",
      toolCalls: [{ id: "call_9", name: "weather.get", arguments: { city: "Lisbon" } }],
      usage: { inputTokens: 71, outputTokens: 26, totalTokens: 97 },
      raw: { provider: "cohere", api: "v2/chat", id: "c-3", finishReason: "TOOL_CALL" }
    });
  });

  it("streams a plain answer and keeps it when the plan is empty", async () => {
    const wire = recordingFetch([
      sse([
        { type: "message-start", id: "c-4", delta: { message: { role: "assistant" } } },
        { type: "content-start", index: 0, delta: { message: { content: { type: "text", text: "" } } } },
        { type: "content-delta", index: 0, delta: { message: { content: { text: "Sunny" } } } },
        { type: "content-delta", index: 0, delta: { message: { content: { text: ", 24 degrees." } } } },
        { type: "content-end", index: 0 },
        { type: "message-end", id: "c-4", delta: { finish_reason: "COMPLETE", usage: { billed_units: { input_tokens: 3, output_tokens: 4 } } } }
      ])
    ]);
    const provider = new CohereChatProvider({ model: "m", apiKey: "k", fetch: wire.fetch });
    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream(request())) events.push(event);
    const completed = events.at(-1)!;
    expect(completed.response?.content).toBe("Sunny, 24 degrees.");
    expect(completed.response?.toolCalls).toBeUndefined();
    // With no `tokens` block, the billed units are the only usage there is.
    expect(completed.response?.usage).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
  });

  it("fails a stream whose message-end reports finish_reason ERROR", async () => {
    const wire = recordingFetch([
      sse([
        { type: "content-delta", index: 0, delta: { message: { content: { text: "Sunny" } } } },
        { type: "message-end", delta: { finish_reason: "ERROR" } }
      ])
    ]);
    const provider = new CohereChatProvider({ model: "m", apiKey: "k", fetch: wire.fetch });
    const kinds: string[] = [];
    const run = async () => {
      for await (const event of provider.stream(request())) kinds.push(event.kind);
    };
    await expect(run()).rejects.toThrow("Model provider cohere:m failed: Cohere ended the answer with finish_reason ERROR (the generation failed).");
    expect(kinds).not.toContain("model.stream.completed");
  });

  it("throws on a non-2xx streaming answer", async () => {
    const wire = recordingFetch([json({ message: "too many requests" }, 429)]);
    const provider = new CohereChatProvider({ model: "m", apiKey: "k", fetch: wire.fetch });
    const run = async () => {
      for await (const _event of provider.stream(request())) {
        // drain
      }
    };
    await expect(run()).rejects.toThrow("Model provider cohere:m failed: 429 {\"message\":\"too many requests\"}");
  });

  it("a tool call cut off by MAX_TOKENS carries argumentsError, and a run does not run it, naming the stop", async () => {
    // The call used to arrive as `{}`, and a tool whose fields are all optional ran on its defaults. A turn the
    // provider stopped at its output limit now runs none of its calls; the parse failure stays in the metadata.
    const cut = sse([
      { type: "message-start", id: "c-5", delta: { message: { role: "assistant" } } },
      {
        type: "tool-call-start",
        index: 0,
        delta: { message: { tool_calls: { id: "call_cut", type: "function", function: { name: "files_list", arguments: "" } } } }
      },
      { type: "tool-call-delta", index: 0, delta: { message: { tool_calls: { function: { arguments: "{\"path\":\"src\"" } } } } },
      { type: "message-end", id: "c-5", delta: { finish_reason: "MAX_TOKENS", usage: { billed_units: { input_tokens: 5, output_tokens: 64 } } } }
    ]);
    const answer = sse([
      { type: "content-delta", index: 0, delta: { message: { content: { text: "Sending the call again." } } } },
      { type: "message-end", delta: { finish_reason: "COMPLETE" } }
    ]);
    const listTool = { name: "files.list", description: "Lists a directory.", inputSchema: { type: "object", properties: { path: { type: "string" } } } };

    const events: ModelStreamEvent[] = [];
    const provider = new CohereChatProvider({ model: "m", apiKey: "k", fetch: recordingFetch([cut]).fetch });
    for await (const event of provider.stream(request({ tools: [listTool] }))) events.push(event);
    const call = events.find((event) => event.kind === "model.stream.tool_call")!.toolCall!;
    expect(call).toMatchObject({ id: "call_cut", name: "files.list", arguments: {} });
    expect(call.argumentsError).toMatch(/^arguments are not valid JSON \(.*; 13 characters\)$/);

    const wire = recordingFetch([cut, answer]);
    const listed: string[] = [];
    const result = await runAgent(
      {
        name: "Lister",
        instructions: "Use the tool.",
        model: "cohere:m",
        tools: [tool({ ...listTool, execute: ({ path }: { path?: string }) => (listed.push(path ?? "."), { entries: [] }) })]
      },
      "List src.",
      { providerFromModel: (model) => createProviderFromModel(model, { env: { COHERE_API_KEY: "k" }, fetch: wire.fetch, retry: false }) }
    );
    expect(listed).toEqual([]);
    expect(result.toolResults[0]).toMatchObject({
      id: "call_cut",
      ok: false,
      error: "not run: the provider stopped this turn at its output limit (MAX_TOKENS), so its tool calls may be cut short; " +
        "send them again, fewer or smaller",
      metadata: { runtimeNotRun: "output_limit_stop", providerStopReason: "MAX_TOKENS" }
    });
    expect(result.toolResults[0]!.metadata?.argumentsError).toMatch(/^arguments are not valid JSON \(.*; 13 characters\)$/);
    expect(JSON.stringify(wire.requests[1]!.body.messages)).toMatch(/"role":"tool","tool_call_id":"call_cut".*output limit \(MAX_TOKENS\)/);
    expect(result.content).toBe("Sending the call again.");
  });
});

describe("the cohere: model prefix", () => {
  it("builds a Cohere provider whose id is the whole spec, keyed from COHERE_API_KEY", async () => {
    const wire = recordingFetch([json(TEXT_REPLY)]);
    const provider = createProviderFromModel("cohere:command-a-03-2025", { env: { COHERE_API_KEY: "from-env" }, fetch: wire.fetch, retry: false });
    expect(provider).toBeInstanceOf(CohereChatProvider);
    expect(provider.id).toBe("cohere:command-a-03-2025");
    await provider.generate(request());
    expect(wire.requests[0]!.url).toBe("https://api.cohere.com/v2/chat");
    expect(wire.requests[0]!.headers.authorization).toBe("Bearer from-env");
    expect(wire.requests[0]!.body.model).toBe("command-a-03-2025");
  });

  it("falls back to CO_API_KEY, and an explicit apiKey wins over both", async () => {
    const wire = recordingFetch([json(TEXT_REPLY), json(TEXT_REPLY)]);
    await createProviderFromModel("cohere:m", { env: { CO_API_KEY: "co-env" }, fetch: wire.fetch }).generate(request());
    await createProviderFromModel("cohere:m", { apiKey: "explicit", env: { COHERE_API_KEY: "env" }, fetch: wire.fetch }).generate(request());
    expect(wire.requests[0]!.headers.authorization).toBe("Bearer co-env");
    expect(wire.requests[1]!.headers.authorization).toBe("Bearer explicit");
  });

  it("sends no authorization header when no key is set", async () => {
    const wire = recordingFetch([json(TEXT_REPLY)]);
    await createProviderFromModel("cohere:m", { env: {}, fetch: wire.fetch }).generate(request());
    expect(wire.requests[0]!.headers.authorization).toBeUndefined();
  });
});
