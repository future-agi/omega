import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, createSpendBudgetedModelProvider, createSpendBudgetLedger, type AgentSpec, type ModelRequest } from "./index.js";

// Unset, `serviceTier` is "priority" on OpenAI's own API and nothing elsewhere. A hard budget, a 400 that names
// `service_tier` and `serviceTier: false` each keep the request the one a provider without the default sends.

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
  it("sends service_tier priority to api.openai.com and reports the served tier in generate and stream", async () => {
    const { provider, bodies } = build();
    const generated = await provider.generate(request());
    const stream = await streamed(provider);
    expect(bodies.map((body) => body.service_tier)).toEqual(["priority", "priority"]);
    expect(generated.metadata?.serviceTier).toBe("priority");
    expect(stream.metadata?.serviceTier).toBe("priority");
  });

  it("reports the tier that served the answer when it differs from the one asked for", async () => {
    const provider = new StructuredResponsesProvider({
      id: "openai-responses:m", model: "m", baseUrl: OPENAI, apiKey: "k",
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
    const base = build({ baseUrl: "https://example.test/v1" });
    await off.provider.generate(request());
    await base.provider.generate(request());
    expect(JSON.stringify(off.bodies[0])).toBe(JSON.stringify(base.bodies[0]));
    expect((await off.provider.generate(request())).metadata?.serviceTier).toBeUndefined();
  });

  it("an explicit tier wins over the default, and an explicit default is sent", async () => {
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

  it("a hard spend budget keeps the default unset: the first and later requests carry no tier", async () => {
    const { provider, bodies } = build();
    expect(provider.hardBudget.estimateInputTokens(request())).toBeGreaterThan(0);
    const budgeted = createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable } }));
    await expect(budgeted.generate(request())).resolves.toMatchObject({ content: "hello" });
    await budgeted.generate(request());
    expect(bodies).toHaveLength(2);
    expect(bodies.every((body) => !("service_tier" in body))).toBe(true);
  });

  it("a hard budget still refuses an explicit priority tier", () => {
    const { provider } = build({ serviceTier: "priority" });
    expect(() => provider.hardBudget.estimateInputTokens(request())).toThrow(/Hard budgets cannot price .*serviceTier/);
  });

  it("a 400 that names service_tier is retried once without it, in generate, and the provider remembers", async () => {
    const { provider, bodies } = build({}, true);
    const first = await provider.generate(request());
    expect(first.content).toBe("hello");
    expect(first.metadata?.serviceTier).toBeUndefined();
    await provider.generate(request());
    expect(bodies.map((body) => "service_tier" in body)).toEqual([true, false, false]);
  });

  it("a 400 that names service_tier is retried once without it, in stream", async () => {
    const { provider, bodies } = build({}, true);
    const done = await streamed(provider);
    expect(done.content).toBe("hello");
    expect(bodies.map((body) => "service_tier" in body)).toEqual([true, false]);
  });

  it("a 400 that does not name service_tier is not retried and is not remembered", async () => {
    const bodies: Record<string, any>[] = [];
    const provider = new StructuredResponsesProvider({
      id: "openai-responses:m", model: "m", baseUrl: OPENAI, apiKey: "k",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ error: { message: "bad input" } }, { status: 400 });
      }
    } as never);
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(bodies).toHaveLength(2);
    expect(bodies.every((body) => body.service_tier === "priority")).toBe(true);
  });

  it("a 400 naming service_tier on an explicit tier is not retried: the caller's tier is never dropped", async () => {
    const { provider, bodies } = build({ serviceTier: "flex" }, true);
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(bodies).toHaveLength(1);
  });
});
