import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  createProviderFromModel,
  StructuredResponsesProvider,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponseFormat
} from "./index.js";

// When `nativeStructuredOutput` is absent the provider decides: the model gate, the subscription
// login, and one retry without the format when the vendor refuses it by name.

const SCHEMA: JsonObject = {
  type: "object",
  properties: { category: { type: "string", enum: ["billing", "bug", "other"] } },
  required: ["category"],
  additionalProperties: false
};
const FORMAT: ModelResponseFormat = { type: "json_schema", name: "triage", schema: SCHEMA };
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

const RESPONSES_REPLY = { output: [{ type: "message", content: [{ type: "output_text", text: '{"category":"bug"}' }] }] };
const ANTHROPIC_REPLY = { id: "msg_1", content: [{ type: "text", text: '{"category":"bug"}' }], usage: { input_tokens: 1, output_tokens: 1 } };
const REFUSAL = '{"error":{"type":"invalid_request_error","message":"Invalid schema for response_format"}}';

/** A 400 that names no structured-output field: the format is not what the vendor refused. */
const OTHER_400 = '{"error":{"type":"invalid_request_error","message":"max_tokens: 999999 > 64000, which is the maximum allowed"}}';

/**
 * A fetch that answers request N with `statuses[N]` (200 after the list runs out) and records each JSON
 * body. A 400 answers with `REFUSAL`, or with the given body. A 200 to a streaming request is a 500, so
 * a stream ends right after the request is recorded.
 */
function scriptedFetch(
  statuses: readonly (number | { readonly status: 400; readonly body: string })[],
  reply: unknown
): { readonly fetch: typeof fetch; readonly bodies: JsonObject[] } {
  const bodies: JsonObject[] = [];
  const fake = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as JsonObject;
    bodies.push(body);
    const scripted = statuses[bodies.length - 1] ?? 200;
    if (typeof scripted === "object") return new Response(scripted.body, { status: scripted.status });
    const status = scripted;
    if (status !== 200) return new Response(status === 400 ? REFUSAL : "unavailable", { status });
    if (body.stream === true) return new Response("recorded", { status: 500 });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: fake, bodies };
}

function textFormat(body: JsonObject | undefined): unknown {
  return (body?.text as JsonObject | undefined)?.format;
}

function outputFormat(body: JsonObject | undefined): unknown {
  return (body?.output_config as JsonObject | undefined)?.format;
}

async function drain(provider: ModelProvider, req: ModelRequest): Promise<void> {
  for await (const _event of provider.stream!(req)) { /* the scripted 500 ends the stream */ }
}

describe("the default follows the model", () => {
  async function bodyFor(model: string, reply: unknown): Promise<JsonObject> {
    const wire = scriptedFetch([], reply);
    await createProviderFromModel(model, { apiKey: "k", fetch: wire.fetch }).generate(request(FORMAT));
    return wire.bodies[0]!;
  }

  it("openai: sends no text.format for a model OpenAI serves JSON mode only, and true still turns it on", async () => {
    for (const model of ["openai:gpt-3.5-turbo", "openai:gpt-4", "openai:gpt-4-turbo", "openai:gpt-4o-2024-05-13", "openai:o1-mini"]) {
      expect(textFormat(await bodyFor(model, RESPONSES_REPLY)), model).toBeUndefined();
    }
    expect(textFormat(await bodyFor("openai:gpt-4.1-mini", RESPONSES_REPLY))).toMatchObject({ type: "json_schema", strict: true });

    const wire = scriptedFetch([], RESPONSES_REPLY);
    await new StructuredResponsesProvider({
      id: "openai", model: "gpt-4-turbo", baseUrl: "https://api.openai.com/v1", nativeStructuredOutput: true, fetch: wire.fetch
    }).generate(request(FORMAT));
    expect(textFormat(wire.bodies[0])).toMatchObject({ type: "json_schema" });
  });

  it("anthropic: sends no output_config.format for Claude Opus 4.1; bearer-token (oauth) mode sends none unless nativeStructuredOutput is true", async () => {
    expect(outputFormat(await bodyFor("anthropic:claude-opus-4-1", ANTHROPIC_REPLY))).toBeUndefined();

    const wire = scriptedFetch([], ANTHROPIC_REPLY);
    const oauth = (extra: Record<string, unknown>) => new AnthropicMessagesProvider({
      id: "claude", model: "claude-sonnet-4-6", authMode: "oauth", token: () => "t", fetch: wire.fetch, ...extra
    });
    await oauth({}).generate(request(FORMAT));
    await oauth({ nativeStructuredOutput: true }).generate(request(FORMAT));
    await oauth({ nativeStructuredOutputDefault: true }).generate(request(FORMAT));
    expect(wire.bodies.map((body) => outputFormat(body) !== undefined)).toEqual([false, true, true]);
  });
});

describe("Chat Completions: a 400 that names response_format on a default route is sent once more without it", () => {
  const hasFormat = (body: JsonObject): boolean => body.response_format !== undefined;
  const CHAT_REPLY = { choices: [{ message: { role: "assistant", content: '{"category":"bug"}' }, finish_reason: "stop" }] };
  const REFUSE = JSON.stringify({ error: { message: "response_format json_schema is not supported for this model" } });
  /** Refuses (with `status` and `message`) any body that carries response_format; streams end at a scripted 500. */
  function refusing(status: number, message = REFUSE): { readonly fetch: typeof fetch; readonly bodies: JsonObject[] } {
    const bodies: JsonObject[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as JsonObject;
      bodies.push(body);
      if (hasFormat(body)) return new Response(message, { status });
      if (body.stream === true) return new Response("recorded", { status: 500 });
      return new Response(JSON.stringify(CHAT_REPLY), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { fetch: fake, bodies };
  }

  it("generate: the first call costs one resend, later calls send no format", async () => {
    const wire = refusing(400);
    const provider = createProviderFromModel("groq:llama-3.3-70b-versatile", { apiKey: "k", fetch: wire.fetch });
    const first = await provider.generate(request(FORMAT));
    await provider.generate(request(FORMAT));
    expect(first.content).toBe('{"category":"bug"}');
    expect(wire.bodies.map(hasFormat)).toEqual([true, false, false]);
  });

  it("stream: the first chunk arrives after the resend", async () => {
    const wire = refusing(400);
    const provider = createProviderFromModel("groq:llama-3.3-70b-versatile", { apiKey: "k", fetch: wire.fetch });
    await drain(provider, request(FORMAT)).catch(() => undefined); // the scripted 500 ends the resent stream
    expect(wire.bodies.map(hasFormat)).toEqual([true, false]);
  });

  it("a 422 naming the format retries once too", async () => {
    const wire = refusing(422);
    await createProviderFromModel("mistral:mistral-large-latest", { apiKey: "k", fetch: wire.fetch }).generate(request(FORMAT));
    expect(wire.bodies.map(hasFormat)).toEqual([true, false]);
  });

  it("an explicit true is not resent without the format", async () => {
    const wire = refusing(400);
    await expect(createProviderFromModel("groq:llama-3.3-70b-versatile", { apiKey: "k", fetch: wire.fetch, nativeStructuredOutput: true }).generate(request(FORMAT)))
      .rejects.toThrow(/400/);
    expect(wire.bodies).toHaveLength(1);
  });

  it("a 400 that does not name the format is returned as it came, after one request", async () => {
    const wire = refusing(400, '{"error":{"message":"invalid model"}}');
    await expect(createProviderFromModel("groq:llama-3.3-70b-versatile", { apiKey: "k", fetch: wire.fetch }).generate(request(FORMAT)))
      .rejects.toThrow(/invalid model/);
    expect(wire.bodies).toHaveLength(1);
  });

  it("a direct ChatCompletionsCompatibleProvider on an arbitrary server sends no response_format", async () => {
    const wire = refusing(400);
    await new ChatCompletionsCompatibleProvider({ id: "m", baseUrl: "https://example.invalid/v1", model: "m", fetch: wire.fetch }).generate(request(FORMAT));
    expect(wire.bodies.map(hasFormat)).toEqual([false]);
  });
});

describe("a 400 that names a format the provider turned on by default is sent once more without it", () => {
  const openAi = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) => new StructuredResponsesProvider({
    id: "openai", model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", verbosity: "low", fetch: fetchImpl, ...extra
  });
  const claude = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) => new AnthropicMessagesProvider({
    id: "anthropic", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", thinkingEffort: "low", fetch: fetchImpl, ...extra
  });

  it("Responses: the retry keeps every other field, on generate and stream", async () => {
    const wire = scriptedFetch([400], RESPONSES_REPLY);
    const response = await openAi(wire.fetch).generate(request(FORMAT));
    expect(response.content).toBe('{"category":"bug"}');
    expect(wire.bodies).toHaveLength(2);
    expect(textFormat(wire.bodies[0])).toMatchObject({ type: "json_schema" });
    expect(wire.bodies[1]!.text).toEqual({ verbosity: "low" });
    const { text: _first, ...firstRest } = wire.bodies[0]!;
    const { text: _second, ...secondRest } = wire.bodies[1]!;
    expect(secondRest).toEqual(firstRest);

    const streamed = scriptedFetch([400], RESPONSES_REPLY);
    await expect(drain(openAi(streamed.fetch), request(FORMAT))).rejects.toThrow("failed: 500");
    expect(streamed.bodies.map((body) => textFormat(body) !== undefined)).toEqual([true, false]);
  });

  it("Anthropic: the retry keeps the thinking effort in output_config", async () => {
    const wire = scriptedFetch([400], ANTHROPIC_REPLY);
    const response = await claude(wire.fetch).generate(request(FORMAT));
    expect(response.content).toBe('{"category":"bug"}');
    expect(wire.bodies.map((body) => body.output_config)).toEqual([
      { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      { effort: "low" }
    ]);

    const plain = scriptedFetch([400], ANTHROPIC_REPLY);
    await claude(plain.fetch, { thinkingEffort: undefined }).generate(request(FORMAT));
    expect(plain.bodies[1]).not.toHaveProperty("output_config");
  });

  it("does not retry when the format was asked for, the status is not 400, or the body carried no format", async () => {
    const explicit = scriptedFetch([400], RESPONSES_REPLY);
    await expect(openAi(explicit.fetch, { nativeStructuredOutput: true }).generate(request(FORMAT))).rejects.toThrow("failed: 400");
    expect(explicit.bodies).toHaveLength(1);

    const unavailable = scriptedFetch([503], ANTHROPIC_REPLY);
    await expect(claude(unavailable.fetch).generate(request(FORMAT))).rejects.toThrow("failed: 503");
    expect(unavailable.bodies).toHaveLength(1);

    const noFormat = scriptedFetch([400], RESPONSES_REPLY);
    await expect(openAi(noFormat.fetch).generate(request())).rejects.toThrow("failed: 400");
    expect(noFormat.bodies).toHaveLength(1);
  });

  it("surfaces the retry's own error when the vendor refuses that too", async () => {
    const wire = scriptedFetch([400, 400], RESPONSES_REPLY);
    await expect(openAi(wire.fetch).generate(request(FORMAT))).rejects.toThrow(`failed: 400 ${REFUSAL}`);
    expect(wire.bodies).toHaveLength(2);
    expect(textFormat(wire.bodies[1])).toBeUndefined();
  });

  it("does not retry a 400 whose body does not name the format, and keeps that body in the error", async () => {
    const openAiWire = scriptedFetch([{ status: 400, body: OTHER_400 }], RESPONSES_REPLY);
    await expect(openAi(openAiWire.fetch).generate(request(FORMAT))).rejects.toThrow(`failed: 400 ${OTHER_400}`);
    expect(openAiWire.bodies).toHaveLength(1);

    const claudeWire = scriptedFetch([{ status: 400, body: OTHER_400 }], ANTHROPIC_REPLY);
    await expect(claude(claudeWire.fetch).generate(request(FORMAT))).rejects.toThrow(`failed: 400 ${OTHER_400}`);
    expect(claudeWire.bodies).toHaveLength(1);
  });

  it("retries on the wordings each vendor uses for a refused format", async () => {
    for (const body of [
      '{"error":{"message":"Invalid schema for response_format \'triage\'","param":"text.format.schema","code":"invalid_json_schema"}}',
      '{"type":"error","error":{"type":"invalid_request_error","message":"output_config.format: Extra inputs are not permitted"}}',
      '{"type":"error","error":{"type":"invalid_request_error","message":"This model does not support structured outputs."}}'
    ]) {
      const wire = scriptedFetch([{ status: 400, body }], ANTHROPIC_REPLY);
      await claude(wire.fetch).generate(request(FORMAT));
      expect(wire.bodies.map((sent) => outputFormat(sent) !== undefined), body).toEqual([true, false]);
    }
  });

  it("remembers a refused format: later calls with that schema skip it, another schema is tried", async () => {
    const wire = scriptedFetch([400], RESPONSES_REPLY);
    const provider = openAi(wire.fetch);
    await provider.generate(request(FORMAT));
    await provider.generate(request(FORMAT));
    await drain(provider, request(FORMAT)).catch(() => undefined);
    // Three model calls, four requests: only the first call paid for the refusal.
    expect(wire.bodies.map((body) => textFormat(body) !== undefined)).toEqual([true, false, false, false]);
    expect(wire.bodies[2]!.text).toEqual({ verbosity: "low" });

    const other: ModelResponseFormat = { ...FORMAT, name: "other", schema: { ...SCHEMA, properties: { label: { type: "string" } }, required: ["label"] } };
    await provider.generate(request(other));
    expect(textFormat(wire.bodies[4])).toMatchObject({ name: "other" });

    // Another provider instance has not seen the refusal.
    const fresh = scriptedFetch([], RESPONSES_REPLY);
    await openAi(fresh.fetch).generate(request(FORMAT));
    expect(textFormat(fresh.bodies[0])).toMatchObject({ type: "json_schema" });
  });

  it("does not remember a format when the request without it is refused too", async () => {
    const wire = scriptedFetch([400, 400], ANTHROPIC_REPLY);
    const provider = claude(wire.fetch);
    await expect(provider.generate(request(FORMAT))).rejects.toThrow("failed: 400");
    await provider.generate(request(FORMAT));
    expect(wire.bodies.map((body) => outputFormat(body) !== undefined)).toEqual([true, false, true]);
  });
});
