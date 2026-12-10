import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, type AgentSpec, type ModelRequest } from "./index.js";

// A Responses request that carries `reasoning.summary` and `prompt_cache_retention` retries a refusal naming one of them
// once, without that field only, and keeps the other.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const request = (): ModelRequest => ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never);

const completed = {
  id: "resp_1", object: "response", status: "completed", model: "m",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};

const refusal = (param: string, message: string) => () => new Response(
  JSON.stringify({ error: { message, type: "invalid_request_error", param, code: "unsupported_value" } }),
  { status: 400, headers: { "content-type": "application/json" } }
);
const summaryRefusal = refusal("reasoning.summary", "Your organization must be verified to generate reasoning summaries. Param: reasoning.summary");
const retentionRefusal = refusal("prompt_cache_retention", "Unsupported value: prompt_cache_retention. Param: prompt_cache_retention");

function build(script: Array<() => Response>) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m", model: "m", baseUrl: "https://api.openai.com/v1", apiKey: "k", reasoningEffort: "low",
    promptCacheRetention: "24h",
    fetch: async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const next = script.shift();
      return next !== undefined ? next() : Response.json(completed);
    }
  } as never);
  return { provider, bodies };
}

describe("OpenAI Responses summary and retention retries", () => {
  it("sends both fields by default", async () => {
    const { provider, bodies } = build([]);
    await provider.generate(request());
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.reasoning).toEqual({ effort: "low", summary: "auto" });
    expect(bodies[0]?.prompt_cache_retention).toBe("24h");
  });

  it("retries a refusal naming reasoning.summary once without the summary and keeps prompt_cache_retention", async () => {
    const { provider, bodies } = build([summaryRefusal]);
    await provider.generate(request());
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.reasoning).toEqual({ effort: "low" });
    expect(bodies[1]?.prompt_cache_retention).toBe("24h");
  });

  it("retries a refusal naming prompt_cache_retention once without it and keeps the summary", async () => {
    const { provider, bodies } = build([retentionRefusal]);
    await provider.generate(request());
    expect(bodies).toHaveLength(2);
    expect("prompt_cache_retention" in (bodies[1] ?? {})).toBe(false);
    expect(bodies[1]?.reasoning).toEqual({ effort: "low", summary: "auto" });
  });

  it("composes: one retry for each refusal, each dropping only its own field", async () => {
    const { provider, bodies } = build([retentionRefusal, summaryRefusal]);
    await provider.generate(request());
    expect(bodies).toHaveLength(3);
    expect("prompt_cache_retention" in (bodies[2] ?? {})).toBe(false);
    expect(bodies[2]?.reasoning).toEqual({ effort: "low" });
  });

  it("raises a second refusal for the same field", async () => {
    const { provider, bodies } = build([summaryRefusal, summaryRefusal]);
    await expect(provider.generate(request())).rejects.toThrow();
    expect(bodies).toHaveLength(2);
  });
});
