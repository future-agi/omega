import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createProviderFromModel, type JsonObject, type ModelRequest, type ModelResponseFormat } from "./index.js";

// `createProviderFromModel(spec, { nativeStructuredOutput })` reaches the provider it builds: `false`
// turns the vendor's own structured-output field off where it is on by default (`openai:`,
// `anthropic:`/`claude:`), `true` turns it on where it is off (the Chat Completions prefixes and the
// models.dev catalog and `vertex-anthropic:`), and a route that cannot send one refuses `true` instead
// of ignoring it.

const SCHEMA: JsonObject = {
  type: "object",
  properties: { category: { type: "string", enum: ["billing", "bug", "other"] } },
  required: ["category"],
  additionalProperties: false
};
const FORMAT: ModelResponseFormat = { type: "json_schema", name: "triage", schema: SCHEMA };
const REQUEST: ModelRequest = {
  agent: { id: "triage", name: "Triage", instructions: "Classify.", model: "m" } as ModelRequest["agent"],
  messages: [{ role: "system", content: "Classify." }, { role: "user", content: "Export is broken." }],
  tools: [],
  modalities: ["text"],
  responseFormat: FORMAT
};

const REPLIES = {
  responses: { output: [{ type: "message", content: [{ type: "output_text", text: '{"category":"bug"}' }] }] },
  anthropic: { id: "msg_1", content: [{ type: "text", text: '{"category":"bug"}' }], usage: { input_tokens: 1, output_tokens: 1 } },
  chat: { choices: [{ message: { role: "assistant", content: '{"category":"bug"}' }, finish_reason: "stop" }] }
} as const;

/** The JSON body of the one request `spec` sends with `nativeStructuredOutput` set to `native` (absent when undefined). */
async function bodyFor(spec: string, native: boolean | undefined, reply: unknown, env: Record<string, string> = {}): Promise<JsonObject> {
  const bodies: JsonObject[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as JsonObject);
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const provider = createProviderFromModel(spec, {
    apiKey: "k",
    env,
    fetch: fetchImpl,
    ...(native !== undefined ? { nativeStructuredOutput: native } : {})
  });
  await provider.generate(REQUEST);
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

const textFormat = (body: JsonObject): unknown => (body.text as JsonObject | undefined)?.format;
const outputFormat = (body: JsonObject): unknown => (body.output_config as JsonObject | undefined)?.format;
const responseFormat = (body: JsonObject): unknown => body.response_format;

describe("createProviderFromModel nativeStructuredOutput", () => {
  it("false turns the native format off on the prefixes where it is on by default", async () => {
    expect(textFormat(await bodyFor("openai:gpt-4.1-mini", undefined, REPLIES.responses))).toMatchObject({ type: "json_schema" });
    expect(textFormat(await bodyFor("openai:gpt-4.1-mini", false, REPLIES.responses))).toBeUndefined();
    for (const spec of ["anthropic:claude-sonnet-4-6", "claude:claude-sonnet-4-6"]) {
      expect(outputFormat(await bodyFor(spec, undefined, REPLIES.anthropic)), spec).toMatchObject({ type: "json_schema" });
      expect(outputFormat(await bodyFor(spec, false, REPLIES.anthropic)), spec).toBeUndefined();
    }
  });

  it("the Chat Completions prefixes and the models.dev catalog send it by default, and true keeps it", async () => {
    // `sambanova:` is a provider-table route, not a models.dev catalog id.
    for (const spec of ["groq:llama-3.3-70b-versatile", "google:gemini-2.5-flash", "mistral:mistral-large-latest", "302ai:some-model", "sambanova:some-model"]) {
      expect(responseFormat(await bodyFor(spec, undefined, REPLIES.chat)), spec).toMatchObject({ type: "json_schema", json_schema: { name: "triage" } });
      expect(responseFormat(await bodyFor(spec, false, REPLIES.chat)), spec).toBeUndefined();
      expect(responseFormat(await bodyFor(spec, true, REPLIES.chat)), spec).toMatchObject({ type: "json_schema", json_schema: { name: "triage" } });
    }
    // models.dev vendors that speak Anthropic Messages and the Responses API.
    expect(outputFormat(await bodyFor("minimax:some-model", undefined, REPLIES.anthropic))).toMatchObject({ type: "json_schema" });
    expect(outputFormat(await bodyFor("minimax:some-model", true, REPLIES.anthropic))).toMatchObject({ type: "json_schema" });
    expect(textFormat(await bodyFor("infer:some-model", undefined, REPLIES.responses))).toMatchObject({ type: "json_schema" });
    expect(textFormat(await bodyFor("infer:some-model", true, REPLIES.responses))).toMatchObject({ type: "json_schema" });
  });

  it("vertex-anthropic: passes it to its Anthropic Messages provider, where it is on by default", async () => {
    // `apiKey` is a ready access token on this route, so no key file is read.
    const env = { OMEGA_VERTEX_PROJECT: "p" };
    const spec = "vertex-anthropic:claude-sonnet-4-5";
    expect(outputFormat(await bodyFor(spec, undefined, REPLIES.anthropic, env))).toMatchObject({ type: "json_schema" });
    expect(outputFormat(await bodyFor(spec, true, REPLIES.anthropic, env))).toMatchObject({ type: "json_schema" });
    expect(outputFormat(await bodyFor(spec, false, REPLIES.anthropic, env))).toBeUndefined();
  });

  it("a route that cannot send a native format refuses true, and builds with false or without it", () => {
    // `vertex:` reads its service-account file when the provider is built; the key is never used here.
    const keyFile = join(mkdtempSync(join(tmpdir(), "omega-native-refusal-")), "key.json");
    writeFileSync(keyFile, JSON.stringify({ client_email: "probe@example.iam.gserviceaccount.com", private_key: "k", project_id: "p" }));
    const env = {
      AZURE_OPENAI_ENDPOINT: "https://example-resource.openai.azure.com",
      WATSONX_AI_PROJECT_ID: "p",
      WATSONX_URL: "https://us-south.ml.cloud.ibm.com",
      AWS_REGION: "us-east-1",
      GOOGLE_APPLICATION_CREDENTIALS: keyFile
    };
    for (const spec of [
      "bedrock:anthropic.claude-3-haiku-20240307-v1:0",
      "vertex:gemini-2.5-flash",
      "watsonx:ibm/granite-3-8b-instruct"
    ]) {
      const vendor = spec.slice(0, spec.indexOf(":"));
      expect(() => createProviderFromModel(spec, { apiKey: "k", env, nativeStructuredOutput: true }), spec).toThrowError(
        new TypeError(
          `createProviderFromModel: '${vendor}:' sends no native structured-output format, so nativeStructuredOutput: true cannot apply. ` +
            "Leave it out: the schema still goes to the model in its instructions."
        )
      );
      expect(() => createProviderFromModel(spec, { apiKey: "k", env, nativeStructuredOutput: false }), spec).not.toThrow();
      expect(() => createProviderFromModel(spec, { apiKey: "k", env }), spec).not.toThrow();
    }
  });
});
