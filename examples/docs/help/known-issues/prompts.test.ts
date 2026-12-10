// Known issues, "Prompts and structured output": each test asserts what the code does today. Its name
// says what a user should expect instead, then what happens today.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, AnthropicMessagesProvider, createOmega, createProviderFromModel, jsonArrayOutput, jsonObjectOutput, OmegaStructuredOutputError, type ModelProvider } from "@omega/core";

test("fixed: groq: sends the schema natively by default; bearer-token mode sends none unless asked", async () => {
  const bodies: Record<string, unknown>[] = [];
  const recording = (async (url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const reply = String(url).endsWith("/messages")
      ? { id: "msg_1", content: [{ type: "text", text: "{}" }] }
      : { choices: [{ message: { content: "{}" }, finish_reason: "stop" }] };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const objectFormat = { type: "json_schema" as const, name: "out", schema: jsonObjectOutput({ ok: "boolean" }).schema! };
  const request = {
    agent: { id: "a", name: "A", instructions: "x", model: "m" },
    messages: [{ role: "system" as const, content: "x" }, { role: "user" as const, content: "hi" }],
    tools: [],
    modalities: ["text" as const],
    responseFormat: objectFormat
  };
  await createProviderFromModel("groq:openai/gpt-oss-120b", { apiKey: "k", fetch: recording }).generate(request);
  assert.match(JSON.stringify(bodies[0]!.response_format), /json_schema/, "groq: sends response_format");
  await new AnthropicMessagesProvider({ id: "claude", model: "claude-sonnet-4-6", authMode: "oauth", token: () => "t", fetch: recording }).generate(request);
  assert.equal(bodies[1]!.output_config, undefined, "bearer-token (oauth) mode sends no output_config.format by default");
});

test("some vendor models should take the schema natively; today an array root, GPT-4 Turbo and Claude Opus 4.1 get it in the instructions only", async () => {
  const bodies: Record<string, unknown>[] = [];
  const recording = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const body = bodies.at(-1)!;
    const reply = body.input !== undefined
      ? { output: [{ type: "message", content: [{ type: "output_text", text: "[]" }] }] }
      : body.max_tokens !== undefined
        ? { id: "msg_1", content: [{ type: "text", text: "{}" }] }
        : { choices: [{ message: { content: "{}" }, finish_reason: "stop" }] };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const objectFormat = { type: "json_schema" as const, name: "out", schema: jsonObjectOutput({ ok: "boolean" }).schema! };
  const arrayFormat = { type: "json_schema" as const, name: "out", schema: jsonArrayOutput("string").schema! };
  const request = (responseFormat: typeof objectFormat) => ({
    agent: { id: "a", name: "A", instructions: "x", model: "m" },
    messages: [{ role: "user" as const, content: "hi" }],
    tools: [],
    modalities: ["text" as const],
    responseFormat
  });

  await createProviderFromModel("openai:gpt-4o-mini", { apiKey: "k", fetch: recording }).generate(request(arrayFormat));
  assert.equal(bodies[0]!.text, undefined, "an array contract is not sent natively");

  await createProviderFromModel("openai:gpt-4-turbo", { apiKey: "k", fetch: recording }).generate(request(objectFormat));
  assert.equal(bodies[1]!.text, undefined, "GPT-4 Turbo has JSON mode only, so no text.format");
  await createProviderFromModel("anthropic:claude-opus-4-1", { apiKey: "k", fetch: recording }).generate(request(objectFormat));
  assert.equal(bodies[2]!.output_config, undefined, "Claude Opus 4.1 sends no output_config.format by default");
});

test("a vendor that refuses a default format should cost nothing; today the first call with that schema costs one more request, and later calls skip the format", async () => {
  const bodies: Record<string, unknown>[] = [];
  const refusing = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const config = bodies.at(-1)!.output_config as Record<string, unknown> | undefined;
    if (config?.format !== undefined) {
      return new Response('{"type":"error","error":{"type":"invalid_request_error","message":"output_config.format: schema not supported"}}', { status: 400 });
    }
    return new Response(JSON.stringify({ id: "msg_1", content: [{ type: "text", text: '{"ok":true}' }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const request = {
    agent: { id: "a", name: "A", instructions: "x", model: "m" },
    messages: [{ role: "user" as const, content: "hi" }],
    tools: [],
    modalities: ["text" as const],
    responseFormat: { type: "json_schema" as const, name: "out", schema: jsonObjectOutput({ ok: "boolean" }).schema! }
  };

  const provider = createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "k", fetch: refusing });
  await provider.generate(request);
  await provider.generate(request);
  assert.deepEqual(bodies.map((body) => body.output_config !== undefined), [true, false, false], "two calls, three requests");

  bodies.length = 0;
  await createProviderFromModel("anthropic:claude-opus-4-1", { apiKey: "k", fetch: refusing }).generate(request);
  assert.equal(bodies[0]!.output_config, undefined, "Omega leaves Claude Opus 4.1 out by default");
});

test("fixed: maxModelCalls caps a whole runJson call; a spent budget makes no repair turn", async () => {
  const replies = ['{"category":"feature"}', '{"category":"bug"}'];
  let requests = 0;
  const model: ModelProvider = {
    id: "triage-model",
    supports: ["text"],
    async generate() {
      return { content: replies[Math.min(requests++, replies.length - 1)]! };
    }
  };
  const triage = agent({
    name: "Triage",
    instructions: "Classify the ticket.",
    model: model.id,
    tools: [],
    output: jsonObjectOutput({ category: { type: "string", enum: ["billing", "bug", "other"] } })
  });

  await assert.rejects(
    createOmega({ providers: [model], agents: [triage], maxModelCalls: 1 }).runJson("The export button does nothing."),
    (error: unknown) => error instanceof OmegaStructuredOutputError && error.kind === "validation" && error.repairs === 0
  );
  assert.equal(requests, 1, "one request under maxModelCalls: 1");
});
