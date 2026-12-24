import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, createSpendBudgetedModelProvider, createSpendBudgetLedger, type AgentSpec, type ModelRequest } from "./index.js";

// No `service_tier` is sent unless the caller asked for one, on OpenAI's own API as on every other route. A tier the caller
// asked for is sent as it is: a refusal is reported, never answered by dropping the tier.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const priceTable = { "openai-responses:m": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };
const request = (): ModelRequest => ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never);
const OPENAI = "https://api.openai.com/v1";

const completed = (tier?: string) => ({
  id: "resp_1", object: "response", status: "completed", model: "m",
  ...(tier === undefined ? {} : { service_tier: tier }),
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
});

function sse(response: object): string {
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_text.delta", delta: "hello" },
    { type: "response.completed", response }
  ];
  return `${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

function build(extra: Record<string, unknown> = {}, refuse = false) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m", model: "m", baseUrl: OPENAI, apiKey: "k",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (refuse && "service_tier" in body) {
        return Response.json({ error: { message: "Unknown parameter: 'service_tier'.", param: "service_tier" } }, { status: 400 });
      }
      const tier = typeof body.service_tier === "string" ? body.service_tier : undefined;
      return body.stream === true
        ? new Response(sse(completed(tier)), { status: 200, headers: { "content-type": "text/event-stream" } })
        : Response.json(completed(tier));
    },
    ...extra
  } as never);
  return { provider, bodies };
}

async function streamed(provider: StructuredResponsesProvider) {
  for await (const event of provider.stream(request())) {
    if (event.kind === "model.stream.completed") return event.response;
  }
  throw new Error("no completion");
}

describe("OpenAI Responses default serviceTier", () => {
  it("sends no service_tier to api.openai.com and reports none, in generate and stream", async () => {
    const { provider, bodies } = build();
    const generated = await provider.generate(request());
    const stream = await streamed(provider);
    expect(bodies.map((body) => "service_tier" in body)).toEqual([false, false]);
    expect(generated.metadata?.serviceTier).toBeUndefined();
    expect(stream.metadata?.serviceTier).toBeUndefined();
  });

  it("serviceTier \"priority\" is sent, and the answer reports the tier that served it", async () => {
    const asked = build({ serviceTier: "priority" });
    expect((await asked.provider.generate(request())).metadata?.serviceTier).toBe("priority");
    expect((await streamed(asked.provider)).metadata?.serviceTier).toBe("priority");
    expect(asked.bodies.map((body) => body.service_tier)).toEqual(["priority", "priority"]);
    const provider = new StructuredResponsesProvider({
      id: "openai-responses:m", model: "m", baseUrl: OPENAI, apiKey: "k", serviceTier: "priority",
      fetch: async () => Response.json(completed("default"))
    } as never);
    expect((await provider.generate(request())).metadata?.serviceTier).toBe("default");
  });

  it("sends no tier to Azure, a compatible server or an unparseable base URL", async () => {
    for (const baseUrl of ["https://example.openai.azure.com/openai/v1", "https://api.openai.com.evil.test/v1", "http://api.openai.com/v1", "not a url", "https://api.example.test/v1"]) {
      const { provider, bodies } = build({ baseUrl });
      const generated = await provider.generate(request());
      expect(bodies[0], baseUrl).not.toHaveProperty("service_tier");
      expect(generated.metadata?.serviceTier).toBeUndefined();
    }
  });

  it("serviceTier: false sends the request a provider without the option sends, byte for byte", async () => {
    const off = build({ serviceTier: false });
    const base = build();
    await off.provider.generate(request());
    await base.provider.generate(request());
    expect(JSON.stringify(off.bodies[0])).toBe(JSON.stringify(base.bodies[0]));
    expect((await off.provider.generate(request())).metadata?.serviceTier).toBeUndefined();
  });

  it("an explicit tier is sent, \"default\" included", async () => {
    for (const tier of ["flex", "default", "auto"]) {
      const { provider, bodies } = build({ serviceTier: tier });
      await provider.generate(request());
      expect(bodies[0]!.service_tier).toBe(tier);
    }
  });

  it("still rejects a tier outside the known ones", () => {
    expect(() => build({ serviceTier: true })).toThrow(/serviceTier/);
    expect(() => build({ serviceTier: "turbo" })).toThrow(/serviceTier/);
  });

  it("a hard spend budget runs a provider with no tier, and its requests carry none", async () => {
    const { provider, bodies } = build();
    const budgeted = createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable } }));
    await expect(budgeted.generate(request())).resolves.toMatchObject({ content: "hello" });
    expect(bodies.map((body) => "service_tier" in body)).toEqual([false]);
  });

  it("a hard budget still refuses an explicit priority tier", () => {
    const { provider } = build({ serviceTier: "priority" });
    expect(() => provider.hardBudget.estimateInputTokens(request())).toThrow(/Hard budgets cannot price .*serviceTier/);
  });

  it("a 400 naming service_tier on an explicit tier is not retried: the caller's tier is never dropped", async () => {
    for (const serviceTier of ["flex", "priority"]) {
      const { provider, bodies } = build({ serviceTier }, true);
      await expect(provider.generate(request())).rejects.toThrow(/400/);
      expect(bodies).toHaveLength(1);
    }
  });
});
