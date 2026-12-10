import { describe, expect, it } from "vitest";
import {
  agent,
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  createOmega,
  createProviderFromModel,
  jsonObjectOutput,
  StructuredResponsesProvider,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelResponseFormat
} from "./index.js";

const SCHEMA: JsonObject = {
  type: "object",
  properties: {
    category: { type: "string", enum: ["billing", "bug", "other"] },
    summary: { type: "string", maxLength: 80 }
  },
  required: ["category", "summary"],
  additionalProperties: false
};
const WIRE_SCHEMA: JsonObject = {
  type: "object",
  properties: { category: { type: "string", enum: ["billing", "bug", "other"] }, summary: { type: "string" } },
  required: ["category", "summary"],
  additionalProperties: false
};
const FORMAT: ModelResponseFormat = { type: "json_schema", name: "triage", schema: SCHEMA, description: "One ticket." };
const AGENT = { id: "triage", name: "Triage", instructions: "Classify.", model: "m" } as ModelRequest["agent"];

function request(responseFormat?: ModelResponseFormat): ModelRequest {
  return {
    agent: AGENT,
    messages: [{ role: "system", content: "Classify." }, { role: "user", content: "Export is broken." }],
    tools: [],
    modalities: ["text"],
    ...(responseFormat !== undefined ? { responseFormat } : {})
  };
}

/** A fetch that records each JSON body and answers with `reply` (or 500 for a streaming request). */
function recordingFetch(reply: unknown): { readonly fetch: typeof fetch; readonly bodies: JsonObject[] } {
  const bodies: JsonObject[] = [];
  const fake = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as JsonObject;
    bodies.push(body);
    if (body.stream === true) return new Response("recorded", { status: 500 });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: fake, bodies };
}

async function drain(provider: ModelProvider, req: ModelRequest): Promise<void> {
  await expect((async () => {
    for await (const _event of provider.stream!(req)) { /* the recorded 500 ends the stream */ }
  })()).rejects.toThrow("failed: 500");
}

const RESPONSES_REPLY = { output: [{ type: "message", content: [{ type: "output_text", text: "{}" }] }] };
const CHAT_REPLY = { choices: [{ message: { content: "{}" }, finish_reason: "stop" }] };
const ANTHROPIC_REPLY = { id: "msg_1", content: [{ type: "text", text: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } };

describe("native structured output on the request body", () => {
  it("Responses: text.format with the strict wire schema, merged with verbosity, on generate and stream", async () => {
    const wire = recordingFetch(RESPONSES_REPLY);
    const provider = new StructuredResponsesProvider({
      id: "openai", model: "gpt-test", baseUrl: "https://api.example.test/v1", verbosity: "low", nativeStructuredOutput: true, fetch: wire.fetch
    });
    await provider.generate(request(FORMAT));
    await drain(provider, request(FORMAT));
    const expected = { verbosity: "low", format: { type: "json_schema", name: "triage", description: "One ticket.", schema: WIRE_SCHEMA, strict: true } };
    expect(wire.bodies[0]!.text).toEqual(expected);
    expect(wire.bodies[1]!.text).toEqual(expected);
  });

  it("Chat Completions: response_format json_schema on generate and stream", async () => {
    const wire = recordingFetch(CHAT_REPLY);
    const provider = new ChatCompletionsCompatibleProvider({
      id: "compat", model: "m", baseUrl: "https://api.example.test/v1", nativeStructuredOutput: true, fetch: wire.fetch
    });
    await provider.generate(request(FORMAT));
    await drain(provider, request(FORMAT));
    const expected = { type: "json_schema", json_schema: { name: "triage", description: "One ticket.", schema: WIRE_SCHEMA, strict: true } };
    expect(wire.bodies[0]!.response_format).toEqual(expected);
    expect(wire.bodies[1]!.response_format).toEqual(expected);
  });

  it("Anthropic: output_config.format, merged with the adaptive-thinking effort, on generate and stream", async () => {
    const wire = recordingFetch(ANTHROPIC_REPLY);
    const provider = new AnthropicMessagesProvider({
      id: "anthropic", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", thinkingEffort: "low",
      nativeStructuredOutput: true, fetch: wire.fetch
    });
    await provider.generate(request(FORMAT));
    await drain(provider, request(FORMAT));
    const format = { type: "json_schema", schema: WIRE_SCHEMA };
    expect(wire.bodies[0]!.output_config).toEqual({ effort: "low", format });
    expect(wire.bodies[1]!.output_config).toEqual({ effort: "low", format });

    const plain = recordingFetch(ANTHROPIC_REPLY);
    await new AnthropicMessagesProvider({
      id: "anthropic", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", nativeStructuredOutput: true, fetch: plain.fetch
    }).generate(request(FORMAT));
    expect(plain.bodies[0]!.output_config).toEqual({ format });
  });

  it("sends nothing without the option, without a responseFormat, or for a schema the vendor cannot express", async () => {
    const responses = recordingFetch(RESPONSES_REPLY);
    await new StructuredResponsesProvider({ id: "r", model: "m", baseUrl: "https://api.example.test/v1", fetch: responses.fetch }).generate(request(FORMAT));
    expect(responses.bodies[0]!.text).toBeUndefined();

    const chat = recordingFetch(CHAT_REPLY);
    const compat = new ChatCompletionsCompatibleProvider({ id: "c", model: "m", baseUrl: "https://api.example.test/v1", nativeStructuredOutput: true, fetch: chat.fetch });
    await compat.generate(request());
    await compat.generate(request({ ...FORMAT, schema: { type: "array", items: { type: "string" } } }));
    expect(chat.bodies.map((body) => body.response_format)).toEqual([undefined, undefined]);

    const anthropic = recordingFetch(ANTHROPIC_REPLY);
    const claude = new AnthropicMessagesProvider({ id: "a", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", nativeStructuredOutput: true, fetch: anthropic.fetch });
    await claude.generate(request({ ...FORMAT, schema: { ...SCHEMA, additionalProperties: true } }));
    expect(anthropic.bodies[0]!.output_config).toBeUndefined();
  });
});

describe("createProviderFromModel turns native structured output on where the vendor takes it", () => {
  async function bodyFor(model: string, reply: unknown): Promise<JsonObject> {
    const wire = recordingFetch(reply);
    await createProviderFromModel(model, { apiKey: "k", fetch: wire.fetch }).generate(request(FORMAT));
    return wire.bodies[0]!;
  }

  it("openai: and anthropic:claude-* and the Chat Completions prefixes send it; Claude 3 does not", async () => {
    expect((await bodyFor("openai:gpt-4o-mini", RESPONSES_REPLY)).text).toMatchObject({ format: { type: "json_schema", strict: true } });
    expect((await bodyFor("anthropic:claude-sonnet-4-6", ANTHROPIC_REPLY)).output_config).toEqual({ format: { type: "json_schema", schema: WIRE_SCHEMA } });
    expect((await bodyFor("anthropic:claude-3-5-haiku-latest", ANTHROPIC_REPLY)).output_config).toBeUndefined();
    for (const model of ["groq:openai/gpt-oss-20b", "google:gemini-2.5-flash", "deepseek:deepseek-chat"]) {
      expect((await bodyFor(model, CHAT_REPLY)).response_format, model).toMatchObject({ type: "json_schema" });
    }
  });
});

describe("when nativeStructuredOutput is absent, it follows the vendor's own endpoint", () => {
  it("is on for OpenAI's and Anthropic's APIs, off for any other base URL, and false always wins", async () => {
    const responses = recordingFetch(RESPONSES_REPLY);
    const openAi = (extra: Record<string, unknown>) => new StructuredResponsesProvider({ id: "r", model: "m", fetch: responses.fetch, baseUrl: "https://api.openai.com/v1", ...extra });
    await openAi({}).generate(request(FORMAT));
    await openAi({ baseUrl: "https://api.openai.com/v1/" }).generate(request(FORMAT));
    await openAi({ baseUrl: "https://gateway.example.test/v1" }).generate(request(FORMAT));
    await openAi({ nativeStructuredOutput: false }).generate(request(FORMAT));
    expect(responses.bodies.map((body) => (body.text as { format?: unknown } | undefined)?.format !== undefined)).toEqual([true, true, false, false]);

    const anthropic = recordingFetch(ANTHROPIC_REPLY);
    const claude = (extra: Record<string, unknown>) => new AnthropicMessagesProvider({ id: "a", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", fetch: anthropic.fetch, ...extra });
    await claude({}).generate(request(FORMAT));
    await claude({ model: "claude-3-5-haiku-latest" }).generate(request(FORMAT));
    await claude({ baseUrl: "https://api.minimax.example.test/anthropic" }).generate(request(FORMAT));
    await claude({ nativeStructuredOutput: false }).generate(request(FORMAT));
    await claude({ model: "claude-3-5-haiku-latest", nativeStructuredOutput: true }).generate(request(FORMAT));
    expect(anthropic.bodies.map((body) => body.output_config !== undefined)).toEqual([true, false, false, false, true]);
  });
});

class RecordingModel implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly id: string, private readonly content: string) {}
  async generate(req: ModelRequest): Promise<ModelResponse> {
    this.requests.push(req);
    return { content: this.content };
  }
}

describe("the runtime sets responseFormat from the agent's output schema", () => {
  it("on runJson and app.run of an agent with output, with the call-level output winning, and never without one", async () => {
    const model = new RecordingModel("recording", '{"category":"bug","summary":"Export is broken."}');
    const output = jsonObjectOutput({ category: { type: "string", enum: ["billing", "bug", "other"] }, summary: "string" });
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ id: "triage", name: "Triage", instructions: "Classify.", model: model.id, tools: [], output }),
        agent({ id: "chat", name: "Chat", instructions: "Talk.", model: model.id, tools: [] })
      ]
    });

    await app.runJson("triage", "Export is broken.");
    await app.run("triage", "Export is broken.");
    await app.run("chat", "Hello.");
    const callOutput = jsonObjectOutput({ category: "string", summary: "string" });
    await app.runJson("chat", "Export is broken.", { output: callOutput });

    expect(model.requests[0]!.responseFormat).toEqual({ type: "json_schema", name: "triage", schema: output.schema });
    expect(model.requests[1]!.responseFormat).toEqual({ type: "json_schema", name: "triage", schema: output.schema });
    expect(model.requests[2]!.responseFormat).toBeUndefined();
    expect(model.requests[3]!.responseFormat).toEqual({ type: "json_schema", name: "chat", schema: callOutput.schema });
  });
});
