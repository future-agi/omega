import { isRefusedModelRequest } from "./model-provider-http-error.js";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { createBedrockConverseFake, type FakeEvent } from "../test/bedrock-converse-fake.js";
import { BEDROCK_THINKING_ONLY_NUDGE } from "./bedrock-converse-answer.js";
import { createBedrockProvider, type BedrockProviderOptions } from "./bedrock-provider.js";
import { runAgent, tool } from "./framework.js";
import * as core from "./index.js";
import { createRetryingModelProvider, isTransientModelError } from "./model-retry.js";
import { DEFAULT_MODEL_REQUEST_TIMEOUT_MS, createProviderFromModel } from "./models.js";
import { mediaPart } from "./realtime.js";
import type { ModelRequest, ModelStreamEvent } from "./types.js";

const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const CLAUDE = "anthropic.claude-sonnet-4-5-20250929-v1:0";
const ENV = { AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId, AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey, AWS_REGION: "us-east-1" };
const noFiles = async () => undefined;

const textReply = (text: string) => ({
  json: {
    output: { message: { role: "assistant", content: [{ text }] } },
    stopReason: "end_turn",
    usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 }
  }
});

function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "", model: "bedrock:x" } as ModelRequest["agent"],
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
    ...extra
  };
}

function provider(fake: { fetch: typeof fetch }, options: Partial<BedrockProviderOptions> = {}) {
  return createBedrockProvider({ model: CLAUDE, env: ENV, readFile: noFiles, fetch: fake.fetch, ...options });
}

/** The error a promise rejects with; fails the test when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<Error & { status?: number }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { status?: number };
  }
  throw new Error("expected a rejection");
}

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const weatherEvents = (text: string): FakeEvent[] => [
  { type: "messageStart", event: { role: "assistant" } },
  { type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { text: text.slice(0, 5) } } },
  { type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { text: text.slice(5) } } },
  { type: "contentBlockStop", event: { contentBlockIndex: 0 } },
  { type: "messageStop", event: { stopReason: "end_turn" } },
  { type: "metadata", event: { usage: { inputTokens: 30, outputTokens: 9, totalTokens: 39 }, metrics: { latencyMs: 80 } } }
];

describe("BedrockConverseProvider over the wire", () => {
  it("signs each Converse call with SigV4 for bedrock in the region, the model id encoded in the path", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [textReply("Hello.")] });
    const response = await provider(fake).generate(request({ temperature: 0.3, maxOutputTokens: 256 }));
    expect(response.content).toBe("Hello.");
    expect(response.usage).toEqual({ inputTokens: 12, outputTokens: 3, totalTokens: 15 });
    const [sent] = fake.requests;
    expect(sent!.url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse");
    expect(sent!.auth).toBe("sigv4");
    expect(sent!.signedHeaders).toEqual(["accept", "content-type", "host", "x-amz-content-sha256", "x-amz-date"]);
    expect(sent!.modelId).toBe(CLAUDE);
    expect(sent!.body).toEqual({
      messages: [{ role: "user", content: [{ text: "hi" }] }],
      inferenceConfig: { maxTokens: 256, temperature: 0.3 }
    });
  });

  it("signs the session token of temporary credentials, read from the environment", async () => {
    const fake = createBedrockConverseFake({ credentials: { ...CREDENTIALS, sessionToken: "FwoGZXIvYXdzEXAMPLE" }, region: "eu-west-1", replies: [textReply("ok")] });
    await provider(fake, { env: { ...ENV, AWS_SESSION_TOKEN: "FwoGZXIvYXdzEXAMPLE", AWS_REGION: "eu-west-1" } }).generate(request());
    expect(fake.requests[0]!.url).toMatch(/^https:\/\/bedrock-runtime\.eu-west-1\.amazonaws\.com\//);
    expect(fake.requests[0]!.signedHeaders).toContain("x-amz-security-token");
  });

  it("reads credentials and region from the shared profile files when the variables are unset", async () => {
    const files: Record<string, string> = {
      "/home/me/.aws/credentials": `[work]\naws_access_key_id = ${CREDENTIALS.accessKeyId}\naws_secret_access_key = ${CREDENTIALS.secretAccessKey}\n`,
      "/home/me/.aws/config": "[profile work]\nregion = ap-southeast-2\n"
    };
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, region: "ap-southeast-2", replies: [textReply("ok")] });
    await provider(fake, { env: { HOME: "/home/me", AWS_PROFILE: "work" }, readFile: async (path) => files[path] }).generate(request());
    expect(fake.requests[0]!.url).toContain("bedrock-runtime.ap-southeast-2.amazonaws.com");
  });

  it("accepts a credential provider function, called before each request", async () => {
    let calls = 0;
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [textReply("a"), textReply("b")] });
    const bedrock = provider(fake, { env: { AWS_REGION: "us-east-1" }, credentials: async () => (calls += 1, CREDENTIALS) });
    await bedrock.generate(request());
    await bedrock.generate(request());
    expect(calls).toBe(2);
  });

  it("sends a Bedrock API key as a bearer token instead of signing", async () => {
    const fake = createBedrockConverseFake({ bearerToken: "bedrock-api-key-1", replies: [textReply("a"), textReply("b"), textReply("c")] });
    await provider(fake, { env: { AWS_REGION: "us-west-2", AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key-1" } }).generate(request());
    await provider(fake, { env: { AWS_REGION: "us-west-2" }, apiKey: "bedrock-api-key-1" }).generate(request());
    await createProviderFromModel(`bedrock:${CLAUDE}`, { apiKey: "bedrock-api-key-1", env: { AWS_REGION: "us-west-2" }, fetch: fake.fetch })
      .generate(request());
    expect(fake.requests.map((sent) => [sent.auth, sent.headers["x-amz-date"]])).toEqual([
      ["bearer", undefined], ["bearer", undefined], ["bearer", undefined]
    ]);
    expect(() => createBedrockProvider({ model: CLAUDE, apiKey: "k", credentials: CREDENTIALS })).toThrow(/not both/);
  });

  it("signs with an explicit profile even when an API key variable is set", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [textReply("ok")] });
    const files = { "/h/.aws/credentials": `[ci]\naws_access_key_id=${CREDENTIALS.accessKeyId}\naws_secret_access_key=${CREDENTIALS.secretAccessKey}\n` };
    await provider(fake, {
      profile: "ci",
      env: { HOME: "/h", AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "ignored" },
      readFile: async (path) => files[path as keyof typeof files]
    }).generate(request());
    expect(fake.requests[0]!.auth).toBe("sigv4");
  });

  it("builds without credentials or a region, and says what is missing on the first call", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    const noRegion = provider(fake, { env: { AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "s" } });
    await expect(noRegion.generate(request())).rejects.toThrow(
      `Model provider bedrock:${CLAUDE} has no AWS region: set AWS_REGION, pass region, or set region in the AWS profile.`
    );
    const noKeys = provider(fake, { env: { HOME: "/nowhere", AWS_REGION: "us-east-1" } });
    await expect(noKeys.generate(request())).rejects.toThrow(/No AWS credentials found.*AWS_BEARER_TOKEN_BEDROCK also works/);
    expect(fake.requests).toHaveLength(0);
  });

  it("streams: a JSON error answer (404, 400, 429) surfaces Bedrock's message, never an event-stream checksum error", async () => {
    for (const status of [404, 400, 429]) {
      const fake = createBedrockConverseFake({
        credentials: CREDENTIALS,
        replies: [{ json: { message: "Model use case details have not been submitted for this account." }, status, errorType: "ResourceNotFoundException" }]
      });
      const bedrock = provider(fake);
      const failure = await rejection((async () => { for await (const _event of bedrock.stream!(request())) void _event; })());
      expect(failure.message).toMatch(new RegExp(`failed: ${status} ResourceNotFoundException .*Model use case details`));
      expect(failure.message).not.toMatch(/checksum/);
      expect((failure as { status?: number }).status).toBe(status);
    }
  });

  it("reports an HTTP error with its status and AWS error type, and retries throttling", async () => {
    const fake = createBedrockConverseFake({
      credentials: CREDENTIALS,
      replies: [
        { json: { message: "Too many tokens, please wait." }, status: 429, errorType: "ThrottlingException" },
        { json: { message: "The provided model identifier is invalid." }, status: 400, errorType: "ValidationException" }
      ]
    });
    const bedrock = provider(fake);
    const throttled = await rejection(bedrock.generate(request()));
    expect(throttled.message).toBe(`Model provider bedrock:${CLAUDE} failed: 429 ThrottlingException {"message":"Too many tokens, please wait."}`);
    expect(throttled.status).toBe(429);
    expect(isTransientModelError(throttled)).toBe(true);
    const invalid = await rejection(bedrock.generate(request()));
    expect(isTransientModelError(invalid)).toBe(false);
  });

  it("is sent again by createRetryingModelProvider when the caller names a refused request safe, never after a 400", async () => {
    const throttled = { json: { message: "Too many tokens, please wait." }, status: 429, errorType: "ThrottlingException" };
    const plain = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [throttled, textReply("never")] });
    await expect(createRetryingModelProvider(provider(plain), { sleep: async () => {} }).generate(request())).rejects.toThrow(/429/);
    expect(plain.requests).toHaveLength(1);
    const named = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [throttled, textReply("Second time.")] });
    const retrying = createRetryingModelProvider(provider(named), { isAdditionalReplaySafe: isRefusedModelRequest, sleep: async () => {} });
    expect((await retrying.generate(request())).content).toBe("Second time.");
    expect(named.requests).toHaveLength(2);
    const invalid = createBedrockConverseFake({
      credentials: CREDENTIALS,
      replies: [{ json: { message: "bad input" }, status: 400, errorType: "ValidationException" }, textReply("never")]
    });
    await expect(
      createRetryingModelProvider(provider(invalid), { isAdditionalReplaySafe: isRefusedModelRequest, sleep: async () => {} }).generate(request())
    ).rejects.toThrow(/400 ValidationException/);
    expect(invalid.requests).toHaveLength(1);
  });

  it("is refused by Bedrock when signed with the wrong secret", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [textReply("never")] });
    const wrong = provider(fake, { env: { ...ENV, AWS_SECRET_ACCESS_KEY: "not-the-secret" } });
    await expect(wrong.generate(request())).rejects.toThrow(/403 AccessDeniedException .*signature we calculated does not match/);
  });
});

describe("BedrockConverseProvider streaming", () => {
  it("streams text in pieces through ConverseStream and completes with usage", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [{ events: weatherEvents("Hello there.") }] });
    const events = await collect(provider(fake).stream!(request()));
    expect(fake.requests[0]!.url).toMatch(/\/converse-stream$/);
    expect(fake.requests[0]!.headers.accept).toBe("application/vnd.amazon.eventstream");
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["Hello", " there."]);
    expect(events.find((event) => event.kind === "model.stream.raw")?.raw).toMatchObject({ messageStart: { role: "assistant" } });
    const completed = events.at(-1)!;
    expect(completed.kind).toBe("model.stream.completed");
    expect(completed.response).toMatchObject({ content: "Hello there.", usage: { inputTokens: 30, outputTokens: 9, totalTokens: 39 } });
  });

  it("turns an exception frame into an error a retry wrapper classifies", async () => {
    const fake = createBedrockConverseFake({
      credentials: CREDENTIALS,
      replies: [{ events: [{ type: "messageStart", event: { role: "assistant" } }, { exception: "throttlingException", message: "Rate exceeded" }] }]
    });
    const error = await rejection(collect(provider(fake).stream!(request())));
    expect(error.message).toBe(`Model provider bedrock:${CLAUDE} failed: 429 throttlingException Rate exceeded`);
    expect(error.status).toBe(429);
    expect(isTransientModelError(error)).toBe(true);
  });

  it("answers Llama tool turns through Converse in one piece, and streams its plain turns", async () => {
    const llama = "us.meta.llama3-3-70b-instruct-v1:0";
    const fake = createBedrockConverseFake({
      credentials: CREDENTIALS,
      replies: [
        { json: { output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "t1", name: "get_weather", input: { city: "Lisbon" } } }] } }, stopReason: "tool_use" } },
        { events: weatherEvents("Sunny today.") }
      ]
    });
    const bedrock = provider(fake, { model: llama });
    const tools = [{ name: "get_weather", description: "Forecast.", inputSchema: { type: "object" } }];
    const toolTurn = await collect(bedrock.stream!(request({ tools })));
    expect(toolTurn.map((event) => event.kind)).toEqual(["model.stream.tool_call", "model.stream.completed"]);
    expect(toolTurn[0]!.metadata).toMatchObject({ fallback: true });
    await collect(bedrock.stream!(request()));
    expect(fake.requests.map((sent) => sent.operation)).toEqual(["converse", "converse-stream"]);
  });
});

describe("BedrockConverseProvider in a run", () => {
  it("runs a streamed tool loop end to end with runAgent and bedrock:<model id>", async () => {
    const fake = createBedrockConverseFake({
      credentials: CREDENTIALS,
      replies: [
        {
          events: [
            { type: "messageStart", event: { role: "assistant" } },
            { type: "contentBlockStart", event: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "tooluse_a", name: "weather_today" } } } },
            { type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { toolUse: { input: "{\"city\":" } } } },
            { type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { toolUse: { input: "\"Lisbon\"}" } } } },
            { type: "contentBlockStop", event: { contentBlockIndex: 0 } },
            { type: "messageStop", event: { stopReason: "tool_use" } },
            { type: "metadata", event: { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } }
          ]
        },
        { events: weatherEvents("Lisbon is sunny.") }
      ]
    });
    const weather = tool({
      name: "weather.today",
      description: "Today's forecast for a city.",
      inputSchema: { city: "string" },
      execute: ({ city }: { city: string }) => ({ city, forecast: "sunny" })
    });
    const result = await runAgent(
      { name: "Weather", instructions: "Use the tool.", model: `bedrock:${CLAUDE}`, tools: [weather] },
      "Weather in Lisbon?",
      { providerFromModel: (model) => createProviderFromModel(model, { env: ENV, fetch: fake.fetch }) }
    );
    expect(result.content).toBe("Lisbon is sunny.");
    expect(result.usage).toMatchObject({ inputTokens: 130, outputTokens: 29 });
    const second = fake.requests[1]!.body as { messages: Array<{ role: string; content: unknown[] }> };
    expect(second.messages.at(-2)).toEqual({
      role: "assistant",
      content: [{ toolUse: { toolUseId: "tooluse_a", name: "weather_today", input: { city: "Lisbon" } } }]
    });
    expect(second.messages.at(-1)).toEqual({
      role: "user",
      content: [{ toolResult: { toolUseId: "tooluse_a", content: [{ text: expect.stringContaining("sunny") }] } }, { cachePoint: { type: "default" } }]
    });
    expect(fake.requests.every((sent) => sent.auth === "sigv4" && sent.operation === "converse-stream")).toBe(true);
  });

  it("refuses audio and video input before any request is sent", async () => {
    // The provider declares text, images and documents; runAgent's modality check refuses the rest.
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    for (const [kind, mimeType] of [["audio", "audio/wav"], ["video", "video/mp4"]] as const) {
      await expect(
        runAgent(
          { name: "Listener", instructions: "Describe it.", model: `bedrock:${CLAUDE}`, modalities: ["text", kind] },
          [mediaPart(kind, { data: "AAAA", mimeType })],
          { providerFromModel: (model) => createProviderFromModel(model, { env: ENV, fetch: fake.fetch }) }
        )
      ).rejects.toThrow(`does not support required modalities: ${kind}`);
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("does not run a tool call whose streamed input max_tokens cut off: the error names the stop, and nothing runs", async () => {
    // maxOutputTokens ended the stream inside the toolUse input. The call used to arrive as `{}`, and a tool
    // whose fields are all optional ran on its defaults: here, a listing of the workspace root. A turn the
    // provider stopped at its output limit now runs none of its calls; the parse failure stays in the metadata.
    const fake = createBedrockConverseFake({
      credentials: CREDENTIALS,
      replies: [
        {
          events: [
            { type: "messageStart", event: { role: "assistant" } },
            { type: "contentBlockStart", event: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "tooluse_cut", name: "files_list" } } } },
            { type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { toolUse: { input: "{\"path\":\"src\"" } } } },
            { type: "messageStop", event: { stopReason: "max_tokens" } },
            { type: "metadata", event: { usage: { inputTokens: 100, outputTokens: 64, totalTokens: 164 } } }
          ]
        },
        { events: weatherEvents("Sending the call again.") }
      ]
    });
    const listed: string[] = [];
    const list = tool({
      name: "files.list",
      description: "Lists a directory: the workspace root when no path is given.",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      execute: ({ path }: { path?: string }) => (listed.push(path ?? "."), { entries: [] })
    });
    const result = await runAgent(
      { name: "Lister", instructions: "Use the tool.", model: `bedrock:${CLAUDE}`, tools: [list] },
      "List src.",
      { providerFromModel: (model) => createProviderFromModel(model, { env: ENV, fetch: fake.fetch }) }
    );
    expect(listed).toEqual([]);
    expect(result.toolResults[0]).toMatchObject({
      id: "tooluse_cut",
      name: "files.list",
      ok: false,
      error: "not run: the provider stopped this turn at its output limit (max_tokens), so its tool calls may be cut short; " +
        "send them again, fewer or smaller",
      metadata: { runtimeNotRun: "output_limit_stop", providerStopReason: "max_tokens" }
    });
    expect(result.toolResults[0]!.metadata?.argumentsError).toMatch(/^arguments are not valid JSON \(.*; 13 characters\)$/);
    const second = fake.requests[1]!.body as { messages: Array<{ role: string; content: unknown[] }> };
    expect(JSON.stringify(second.messages.at(-1))).toMatch(/toolUseId.*tooluse_cut.*output limit \(max_tokens\)/);
    expect(result.content).toBe("Sending the call again.");
  });
});

describe("BedrockConverseProvider declarations", () => {
  it("keeps keys out of serialized output and matches the shared request deadline", () => {
    const bedrock = createBedrockProvider({ model: CLAUDE, apiKey: "SENTINEL-BEDROCK-KEY", region: "us-east-1" });
    const signed = createBedrockProvider({ model: CLAUDE, credentials: { ...CREDENTIALS, secretAccessKey: "SENTINEL-SECRET" } });
    for (const value of [bedrock, signed]) {
      expect(JSON.stringify(value)).not.toMatch(/SENTINEL/);
      expect(inspect(value, { depth: 5 })).not.toMatch(/SENTINEL/);
    }
    expect(DEFAULT_MODEL_REQUEST_TIMEOUT_MS).toBe(300_000);
    expect(bedrock.id).toBe(`bedrock:${CLAUDE}`);
    expect(bedrock.supports).toEqual(["text", "image", "file"]);
    expect(bedrock.hardBudget.estimateInputTokens(request())).toBeGreaterThan(0);
  });

  it("makes only the Bedrock API a caller needs public in @omega/core", () => {
    const publicNames = [
      "createBedrockProvider",
      "BedrockConverseProvider",
      "resolveAwsCredentials",
      "resolveAwsRegion",
      "awsSharedConfigPaths",
      "encodeAwsEventStreamMessage",
      "readAwsEventStream"
    ];
    for (const name of publicNames) expect((core as Record<string, unknown>)[name], name).toBeTypeOf("function");
    // Wire internals: the request and answer codecs, the frame decoder and the profile-file parser.
    const internalNames = [
      "BedrockConverseAnswer",
      "bedrockUsage",
      "bedrockToolNameMaps",
      "bedrockConverseBody",
      "bedrockModelTraits",
      "AwsEventStreamDecoder",
      "awsEventStreamCrc32",
      "parseAwsSharedConfig",
      "createBedrockProviderFromModel"
    ];
    for (const name of internalNames) expect(Object.hasOwn(core, name), name).toBe(false);
  });
});

describe("BedrockConverseProvider and Nova's thinking tags", () => {
  const thinkingOnly = textReply("<thinking>I will answer.</thinking>");

  it("strips a leading thinking block from the answer a caller sees", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [textReply("<thinking>France.</thinking>\n\nParis is the capital of France.")] });
    expect((await provider(fake).generate(request())).content).toBe("Paris is the capital of France.");
  });

  it("asks again after thinking-only completions, and returns the first answer", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [thinkingOnly, thinkingOnly, textReply("Paris.")] });
    expect((await provider(fake).generate(request())).content).toBe("Paris.");
    expect(fake.requests).toHaveLength(3);
  });

  it("the re-ask is not the request that just produced only thinking: it ends on one nudge to answer", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [thinkingOnly, thinkingOnly, textReply("Paris.")] });
    const asked = request({ messages: [{ role: "user", content: "What is the capital of France?" }] });
    await provider(fake).generate(asked);
    const lastUserTexts = fake.requests.map((sent) => {
      const messages = (sent.body as { messages: Array<{ role: string; content: Array<{ text?: string }> }> }).messages;
      return messages.at(-1)!.content.map((block) => block.text ?? "");
    });
    expect(lastUserTexts[0]).toEqual(["What is the capital of France?"]);
    // The nudge rides in the same user turn (Converse roles alternate), once, on every re-ask.
    for (const texts of lastUserTexts.slice(1)) {
      expect(texts[0]).toBe("What is the capital of France?");
      expect(texts.slice(1)).toEqual([BEDROCK_THINKING_ONLY_NUDGE]);
    }
    expect(asked.messages).toHaveLength(1); // the caller's transcript is not touched
  });

  it("after a tool result, the nudge rides in the user turn that carries the toolResult, and roles still alternate", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [thinkingOnly, textReply("Done.")] });
    const lookup = { name: "lookup", description: "Look up an order.", inputSchema: { type: "object", properties: {} } };
    const asked = request({
      tools: [lookup] as ModelRequest["tools"],
      messages: [
        { role: "user", content: "Look up order 7." },
        { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "lookup", arguments: {} }] },
        { role: "tool", content: "{\"status\":\"shipped\"}", toolCallId: "call_1", name: "lookup" }
      ] as ModelRequest["messages"]
    });
    expect((await provider(fake).generate(asked)).content).toBe("Done.");
    const bodies = fake.requests.map((sent) => (sent.body as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }).messages);
    expect(bodies[0]!.at(-1)!.content.map((block) => Object.keys(block)[0])).toEqual(["toolResult", "cachePoint"]);
    const last = bodies[1]!.at(-1)!;
    expect(last.role).toBe("user");
    expect(last.content.map((block) => Object.keys(block)[0])).toEqual(["toolResult", "text", "cachePoint"]);
    expect(last.content[1]).toEqual({ text: BEDROCK_THINKING_ONLY_NUDGE });
    expect(bodies[1]!.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  });

  it("fails after three thinking-only completions instead of recording the thinking as the answer", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [thinkingOnly, thinkingOnly, thinkingOnly, textReply("never reached")] });
    expect((await rejection(provider(fake).generate(request()))).message).toMatch(/only a <thinking> block/);
    expect(fake.requests).toHaveLength(3);
  });

  it("streams only the answer, and retries a stream that carried only thinking", async () => {
    const stream = (parts: string[]): FakeEvent[] => [
      { type: "messageStart", event: { role: "assistant" } },
      ...parts.map((text): FakeEvent => ({ type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { text } } })),
      { type: "messageStop", event: { stopReason: "end_turn" } },
      { type: "metadata", event: { usage: { inputTokens: 3, outputTokens: 3, totalTokens: 6 } } }
    ];
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [{ events: stream(["<thinking>hm", "m</thinking>"]) }, { events: stream(["<thinking>x</thinking>\n\nPar", "is."]) }] });
    const events = await collect(provider(fake).stream!(request()));
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content).join("")).toBe("Paris.");
    expect(events.at(-1)!.kind).toBe("model.stream.completed");
    expect(fake.requests).toHaveLength(2);
    const lastTexts = (sent: (typeof fake.requests)[number]) =>
      (sent.body as { messages: Array<{ content: Array<{ text?: string }> }> }).messages.at(-1)!.content.map((block) => block.text);
    expect(lastTexts(fake.requests[0]!)).toEqual(["hi"]);
    expect(lastTexts(fake.requests[1]!)).toEqual(["hi", BEDROCK_THINKING_ONLY_NUDGE]);
  });
});

describe("Bedrock provider prompt caching", () => {
  const cachePoints = (value: unknown): number => JSON.stringify(value).split("cachePoint").length - 1;
  const weather = { name: "weather.today", description: "Forecast.", inputSchema: { type: "object", properties: {} } };
  const loop = (): ModelRequest => request({
    messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Weather?" }],
    tools: [weather]
  });

  it("a ConverseStream body carries the same cachePoint blocks as the Converse body", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [textReply("ok"), { events: weatherEvents("Sunny day.") }] });
    const cached = provider(fake, { promptCaching: true });
    await cached.generate(loop());
    await collect(cached.stream(loop()));
    expect(fake.requests.map((sent) => sent.operation)).toEqual(["converse", "converse-stream"]);
    expect(cachePoints(fake.requests[0]!.body)).toBe(3);
    expect(fake.requests[1]!.body).toEqual(fake.requests[0]!.body);
    // The same request on the provider without the option carries none.
    const plain = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [textReply("ok")] });
    await provider(plain, { promptCaching: false }).generate(loop());
    expect(cachePoints(plain.requests[0]!.body)).toBe(0);
  });

  it("cacheWriteTtl follows promptCacheTtl so a hard spend budget reserves one-hour writes", () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    expect(provider(fake).cacheWriteTtl).toBe("5m");
    expect(provider(fake, { promptCacheTtl: "5m" }).cacheWriteTtl).toBe("5m");
    expect(provider(fake, { promptCaching: true, promptCacheTtl: "1h" }).cacheWriteTtl).toBe("1h");
    const hour = provider(fake, { promptCaching: true, promptCacheTtl: "1h" });
    const five = provider(fake, { promptCaching: true });
    expect(hour.hardBudget.estimateInputTokens(loop())).toBeGreaterThan(five.hardBudget.estimateInputTokens(loop()));
  });

  it("createBedrockProvider from the package root refuses a bad promptCaching or promptCacheTtl, and 1h on Nova, without naming the value", async () => {
    const root: Record<string, unknown> = { ...(await import("./index.js")) };
    const create = root.createBedrockProvider as (options: Record<string, unknown>) => unknown;
    const base = { model: CLAUDE, env: ENV, readFile: noFiles };
    const secret = "sentinel-value-7731";
    const refusal = (options: Record<string, unknown>): string => {
      try {
        create({ ...base, ...options });
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        return (error as Error).message;
      }
      throw new Error("expected a TypeError");
    };
    expect(refusal({ promptCaching: secret })).toContain("promptCaching");
    expect(refusal({ promptCaching: secret })).not.toContain(secret);
    expect(refusal({ promptCacheTtl: secret })).toContain("promptCacheTtl");
    expect(refusal({ promptCacheTtl: secret })).not.toContain(secret);
    expect(refusal({ promptCacheTtl: "10m" })).not.toContain("10m");
    expect(refusal({ model: "amazon.nova-pro-v1:0", promptCacheTtl: "1h" })).toContain("promptCacheTtl");
    expect(() => create({ ...base, promptCaching: true, promptCacheTtl: "1h" })).not.toThrow();
    expect(() => create({ ...base, model: "amazon.nova-pro-v1:0", promptCacheTtl: "5m" })).not.toThrow();
  }, 60_000);

  it("promptCacheTtl 1h throws on a five-minute Claude model and builds on Claude 4.5 and later", () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    for (const model of ["anthropic.claude-3-7-sonnet-20250219-v1:0", "us.anthropic.claude-sonnet-4-20250514-v1:0", "anthropic.claude-opus-4-1-20250805-v1:0", "anthropic.claude-3-5-haiku-20241022-v1:0"]) {
      expect(() => provider(fake, { model, promptCaching: true, promptCacheTtl: "1h" }), model).toThrow(TypeError);
      expect(provider(fake, { model, promptCacheTtl: "5m" }).cacheWriteTtl, model).toBe("5m");
    }
    for (const model of [CLAUDE, "anthropic.claude-opus-4-6-v1", "anthropic.claude-haiku-4-5-20251001-v1:0", "anthropic.claude-opus-5"]) {
      expect(provider(fake, { model, promptCacheTtl: "1h" }).cacheWriteTtl, model).toBe("1h");
    }
  });

  it("a non-boolean promptCaching throws the TypeError createBedrockProvider: promptCaching must be true or false.", () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    expect(() => provider(fake, { promptCaching: "yes" as never })).toThrow(new TypeError("createBedrockProvider: promptCaching must be true or false."));
  });

  it("promptCaching is checked on the copy requests are built from, so a getter that returns a boolean on a second read still throws", () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    let reads = 0;
    const shifting = { model: CLAUDE, env: ENV, readFile: noFiles, fetch: fake.fetch } as BedrockProviderOptions;
    Object.defineProperty(shifting, "promptCaching", { enumerable: true, get: () => (reads++ === 0 ? "yes" : true) });
    expect(() => createBedrockProvider(shifting)).toThrow(TypeError);
  });
});
