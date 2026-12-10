import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponseFormat } from "./index.js";

// A plain copy of the package root, read once; a cold import of the root can take longer than vitest's default timeout.
const { CohereChatProvider, OllamaChatProvider, createAzureOpenAIProvider, createProviderFromModel } = { ...(await import("./index.js")) };
const TIMEOUT_MS = 60_000;

// With `nativeStructuredOutput: true`, the Azure OpenAI, Ollama and Cohere providers send the agent's
// output schema (`request.responseFormat`) in the vendor's own field: `response_format` on Azure,
// `format` on Ollama, `response_format` with `json_schema` on Cohere. A static provider option wins.

const SCHEMA: JsonObject = {
  type: "object",
  properties: { category: { type: "string", enum: ["billing", "bug", "other"] } },
  required: ["category"],
  additionalProperties: false
};
const FORMAT: ModelResponseFormat = { type: "json_schema", name: "triage", schema: SCHEMA };
const ARRAY_FORMAT: ModelResponseFormat = { type: "json_schema", name: "list", schema: { type: "array", items: { type: "string" } } };

const WEATHER_TOOL = {
  name: "weather.get",
  description: "Today's forecast for a city.",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }
};

function request(responseFormat: ModelResponseFormat | undefined = FORMAT, tools: ModelRequest["tools"] = []): ModelRequest {
  return {
    agent: { id: "triage", name: "Triage", instructions: "Classify.", model: "m" } as ModelRequest["agent"],
    messages: [{ role: "user", content: "Export is broken." }],
    tools,
    modalities: ["text"],
    ...(responseFormat !== undefined ? { responseFormat } : {})
  };
}

const REPLIES = {
  azure: { id: "c1", choices: [{ index: 0, message: { role: "assistant", content: '{"category":"bug"}' }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ollama: { model: "m", message: { role: "assistant", content: '{"category":"bug"}' }, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 },
  cohere: { id: "r1", finish_reason: "COMPLETE", message: { role: "assistant", content: [{ type: "text", text: '{"category":"bug"}' }] }, usage: { tokens: { input_tokens: 1, output_tokens: 1 } } }
} as const;

function wire(reply: unknown): { fetch: typeof fetch; bodies: JsonObject[] } {
  const bodies: JsonObject[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/api/show")) return Response.json({});
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchImpl, bodies };
}

type Vendor = "azure" | "ollama" | "cohere";
interface Built { readonly provider: ModelProvider; readonly bodies: JsonObject[] }

function build(vendor: Vendor, options: { readonly native?: boolean; readonly static?: boolean } = {}): Built {
  const w = wire(REPLIES[vendor]);
  const native = options.native !== undefined ? { nativeStructuredOutput: options.native } : {};
  if (vendor === "azure") {
    return {
      bodies: w.bodies,
      provider: createAzureOpenAIProvider({
        endpoint: "https://example-resource.openai.azure.com", deployment: "d", apiKey: "k", fetch: w.fetch, ...native,
        ...(options.static === true ? { responseFormat: { type: "json_object" } } : {})
      })
    };
  }
  if (vendor === "ollama") {
    return { bodies: w.bodies, provider: new OllamaChatProvider({ model: "m", fetch: w.fetch, ...native, ...(options.static === true ? { format: "json" as const } : {}) }) };
  }
  return {
    bodies: w.bodies,
    provider: new CohereChatProvider({ model: "command-a", apiKey: "k", fetch: w.fetch, ...native, ...(options.static === true ? { responseFormat: { type: "json_object" } } : {}) })
  };
}

const FIELDS: Record<Vendor, (body: JsonObject) => unknown> = {
  azure: (body) => body.response_format,
  ollama: (body) => body.format,
  cohere: (body) => body.response_format
};

async function sent(vendor: Vendor, options: { native?: boolean; static?: boolean }, format?: ModelResponseFormat): Promise<unknown> {
  const built = build(vendor, options);
  await built.provider.generate(request(format));
  expect(built.bodies).toHaveLength(1);
  return FIELDS[vendor](built.bodies[0]!);
}

describe("native structured output on azure, ollama and cohere", () => {
  it("azure sends response_format json_schema from the agent's output schema when nativeStructuredOutput is true", async () => {
    expect(await sent("azure", { native: true })).toEqual({
      type: "json_schema",
      json_schema: { name: "triage", schema: SCHEMA, strict: true }
    });
  }, TIMEOUT_MS);

  it("ollama sends format set to the schema from request.responseFormat when nativeStructuredOutput is true", async () => {
    expect(await sent("ollama", { native: true })).toEqual(SCHEMA);
  }, TIMEOUT_MS);

  it("cohere sends the native json response format with the schema when nativeStructuredOutput is true", async () => {
    expect(await sent("cohere", { native: true })).toEqual({ type: "json_object", json_schema: SCHEMA });
  }, TIMEOUT_MS);

  it("a static provider responseFormat or format overrides the per-request schema", async () => {
    for (const vendor of ["azure", "ollama", "cohere"] as const) {
      expect(await sent(vendor, { native: true }), `${vendor} without a static option`).not.toBeUndefined();
    }
    expect(await sent("azure", { native: true, static: true })).toEqual({ type: "json_object" });
    expect(await sent("ollama", { native: true, static: true })).toBe("json");
    expect(await sent("cohere", { native: true, static: true })).toEqual({ type: "json_object" });
  }, TIMEOUT_MS);

  it("a non-object root schema is not sent natively on azure, ollama or cohere", async () => {
    for (const vendor of ["azure", "ollama", "cohere"] as const) {
      expect(await sent(vendor, { native: true }), `${vendor} object root`).not.toBeUndefined();
      expect(await sent(vendor, { native: true }, ARRAY_FORMAT), vendor).toBeUndefined();
    }
  }, TIMEOUT_MS);

  it("with nativeStructuredOutput off, none of the three sends a native format", async () => {
    for (const vendor of ["azure", "ollama", "cohere"] as const) {
      expect(await sent(vendor, { native: true }), `${vendor} on`).not.toBeUndefined();
      expect(await sent(vendor, {}), `${vendor} absent`).toBeUndefined();
      expect(await sent(vendor, { native: false }), `${vendor} false`).toBeUndefined();
    }
  }, TIMEOUT_MS);

  it("nativeStructuredOutput true on azure:, ollama: and cohere: no longer throws, and bedrock: and watsonx: still throw", async () => {
    const keyDir = mkdtempSync(join(tmpdir(), "omega-native-azure-"));
    const keyFile = join(keyDir, "key.json");
    try {
      writeFileSync(keyFile, JSON.stringify({ client_email: "probe@example.iam.gserviceaccount.com", private_key: "k", project_id: "p" }));
      const env = {
        AZURE_OPENAI_ENDPOINT: "https://example-resource.openai.azure.com",
        WATSONX_AI_PROJECT_ID: "p",
        WATSONX_URL: "https://us-south.ml.cloud.ibm.com",
        AWS_REGION: "us-east-1",
        GOOGLE_APPLICATION_CREDENTIALS: keyFile
      };
      const bodiesFor = async (spec: string, vendor: Vendor): Promise<JsonObject> => {
        const w = wire(REPLIES[vendor]);
        const provider = createProviderFromModel(spec, { apiKey: "k", env, fetch: w.fetch, nativeStructuredOutput: true });
        await provider.generate(request());
        return w.bodies[0]!;
      };
      expect(FIELDS.azure(await bodiesFor("azure:my-deployment", "azure"))).toMatchObject({ type: "json_schema" });
      expect(FIELDS.ollama(await bodiesFor("ollama:llama3.2", "ollama"))).toEqual(SCHEMA);
      expect(FIELDS.cohere(await bodiesFor("cohere:command-r", "cohere"))).toEqual({ type: "json_object", json_schema: SCHEMA });
      for (const spec of ["bedrock:anthropic.claude-3-haiku-20240307-v1:0", "watsonx:ibm/granite-3-8b-instruct"]) {
        const vendor = spec.slice(0, spec.indexOf(":"));
        expect(() => createProviderFromModel(spec, { apiKey: "k", env, nativeStructuredOutput: true }), spec).toThrowError(
          new TypeError(
            `createProviderFromModel: '${vendor}:' sends no native structured-output format, so nativeStructuredOutput: true cannot apply. ` +
              "Leave it out: the schema still goes to the model in its instructions."
          )
        );
      }
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  it("cohere sends tools and no response_format on a turn that carries tools, with nativeStructuredOutput true", async () => {
    const built = build("cohere", { native: true });
    await built.provider.generate(request(FORMAT, [WEATHER_TOOL]));
    expect(built.bodies).toHaveLength(1);
    const body = built.bodies[0]!;
    expect(body.tools).toEqual([
      { type: "function", function: { name: "weather_get", description: WEATHER_TOOL.description, parameters: WEATHER_TOOL.inputSchema } }
    ]);
    expect(Object.hasOwn(body, "response_format")).toBe(false);
    expect(await sent("cohere", { native: true }), "tool-free turn").toEqual({ type: "json_object", json_schema: SCHEMA });
  }, TIMEOUT_MS);

  it("each of the three providers rejects a nativeStructuredOutput that is not true or false", () => {
    const notBoolean = "yes" as unknown as boolean;
    const w = wire({});
    expect(() => createAzureOpenAIProvider({ endpoint: "https://example-resource.openai.azure.com", deployment: "d", apiKey: "k", fetch: w.fetch, nativeStructuredOutput: notBoolean }))
      .toThrowError(new TypeError("createAzureOpenAIProvider: nativeStructuredOutput must be true or false."));
    expect(() => new OllamaChatProvider({ model: "m", fetch: w.fetch, nativeStructuredOutput: notBoolean }))
      .toThrowError(new TypeError("OllamaChatProvider: nativeStructuredOutput must be true or false."));
    expect(() => new CohereChatProvider({ model: "command-a", apiKey: "k", fetch: w.fetch, nativeStructuredOutput: notBoolean }))
      .toThrowError(new TypeError("CohereChatProvider: nativeStructuredOutput must be true or false."));
    for (const value of [true, false, undefined]) {
      const option = value !== undefined ? { nativeStructuredOutput: value } : {};
      expect(() => new OllamaChatProvider({ model: "m", fetch: w.fetch, ...option })).not.toThrow();
      expect(() => new CohereChatProvider({ model: "command-a", apiKey: "k", fetch: w.fetch, ...option })).not.toThrow();
    }
  }, TIMEOUT_MS);
});
