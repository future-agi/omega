import { describe, expect, it } from "vitest";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import type { JsonObject, ModelRequest, ModelResponseFormat } from "./types.js";

const SCHEMA: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["name", "responsibilities"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 200 },
    responsibilities: { type: "array", minItems: 1, maxItems: 12, items: { type: "string" } }
  }
};
const FORMAT: ModelResponseFormat = { type: "json_schema", name: "agent_draft", schema: SCHEMA };

function request(format?: ModelResponseFormat): ModelRequest {
  return { agent: { id: "writer", name: "Writer", model: "vertex:gemini-3.5-flash", instructions: "Return JSON." },
    messages: [{ role: "user", content: "Draft an agent. Return JSON." }],
    tools: [], toolChoice: "none", modalities: ["text"], reasoningEffort: "", maxOutputTokens: 2048,
    ...(format !== undefined ? { responseFormat: format } : {}) };
}

function fixture() {
  const bodies: JsonObject[] = [];
  const urls: string[] = [];
  const reply = { candidates: [{ content: { role: "model", parts: [{ text: '{"name":"Maya","responsibilities":["Research"]}' }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 } };
  const provider = createVertexGeminiStreamingProvider({ project: "fixture-project", location: "global", model: "gemini-3.5-flash",
    tokenSource: async () => "synthetic-token",
    fetch: (async (url, init) => {
      urls.push(String(url)); bodies.push(JSON.parse(String(init?.body)) as JsonObject);
      return String(url).includes(":streamGenerateContent")
        ? new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json(reply);
    }) as typeof fetch });
  return { provider, bodies, urls };
}

describe("Vertex native structured output", () => {
  it.each(["generate", "stream"] as const)("sends the full JSON schema through %s without using the function-schema sanitizer", async (mode) => {
    const { provider, bodies, urls } = fixture();
    if (mode === "generate") expect((await provider.generate(request(FORMAT))).content).toContain("Maya");
    else {
      const events = [];
      for await (const event of provider.stream!(request(FORMAT))) events.push(event);
      expect(events.at(-1)?.response?.content).toContain("Maya");
    }
    expect(urls[0]).toContain(mode === "generate" ? ":generateContent" : ":streamGenerateContent");
    expect(bodies[0]!.generationConfig).toEqual({ maxOutputTokens: 2048, responseMimeType: "application/json",
      responseJsonSchema: SCHEMA, thinkingConfig: { thinkingBudget: 0 } });
    expect(bodies[0]!.generationConfig).not.toHaveProperty("responseSchema");
    expect(bodies[0]).not.toHaveProperty("tools");
  });

  it("supports array schemas and preserves nested definitions and property names", async () => {
    const schema: JsonObject = { type: "array", minItems: 1, items: { type: "object", additionalProperties: false,
      required: ["additionalProperties"], properties: { additionalProperties: { type: "string", enum: ["yes", "no"] } } } };
    const { provider, bodies } = fixture();
    await provider.generate(request({ ...FORMAT, schema }));
    expect((bodies[0]!.generationConfig as JsonObject).responseJsonSchema).toEqual(schema);
  });

  it("leaves requests without an output format unchanged on both paths", async () => {
    const { provider, bodies } = fixture();
    await provider.generate(request());
    for await (const _event of provider.stream!(request())) { /* drain fixture */ }
    for (const body of bodies) {
      expect(body.generationConfig).toEqual({ maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } });
      expect(body.generationConfig).not.toHaveProperty("responseMimeType");
      expect(body.generationConfig).not.toHaveProperty("responseJsonSchema");
    }
  });

  it("does not mutate a shared frozen schema during estimation, generate or stream", async () => {
    const schema = Object.freeze({ type: "object", additionalProperties: false,
      required: Object.freeze(["label"]) as unknown as string[],
      properties: Object.freeze({ label: Object.freeze({ type: "string", maxLength: 80 }) }) });
    const formatted = request({ ...FORMAT, schema });
    const before = JSON.stringify(formatted);
    const { provider } = fixture();
    provider.hardBudget!.estimateInputTokens(formatted);
    await provider.generate(formatted);
    for await (const _event of provider.stream!(formatted)) { /* drain fixture */ }
    expect(JSON.stringify(formatted)).toBe(before);
  });

  it("includes the exact wire schema bytes in the hard input-token estimate", () => {
    const { provider } = fixture();
    const plain = request();
    const withSchema = request({ ...FORMAT, schema: { ...SCHEMA, description: "bounded context ".repeat(1000) } });
    const base = provider.hardBudget!.estimateInputTokens(plain);
    expect(provider.hardBudget!.estimateInputTokens(withSchema)).toBeGreaterThan(base + 1000);
  });
});
