import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, createRetryingModelProvider, withModelFallbacks, createSpendBudgetedModelProvider, createSpendBudgetLedger, type AgentSpec, type ModelRequest } from "./index.js";
import { isRefusedModelRequest } from "./model-provider-http-error.js";

// OpenAI's service tiers: `service_tier` on the request picks auto, default, flex, priority or scale, and the response
// names the tier that served it. Flex answers 429 "Resource Unavailable" when it lacks capacity, and the docs say to
// retry with backoff, or with `auto`.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const priceTable = { "openai-responses:m": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };
const request = (): ModelRequest => ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never);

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

function build(extra: Record<string, unknown> = {}, tier: string | undefined = "default") {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m", model: "m", baseUrl: "https://example.test/v1", apiKey: "k",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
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

describe("OpenAI Responses serviceTier", () => {
  for (const tier of ["auto", "default", "flex", "priority", "scale", "fast"]) {
    it(`sends service_tier ${tier} and echoes the served tier in generate and stream`, async () => {
      const { provider, bodies } = build({ serviceTier: tier }, tier === "priority" ? "priority" : "default");
      const generated = await provider.generate(request());
      const stream = await streamed(provider);
      expect(bodies.map((body) => body.service_tier)).toEqual([tier, tier]);
      const served = tier === "priority" ? "priority" : "default";
      expect(generated.metadata?.serviceTier).toBe(served);
      expect(stream.metadata?.serviceTier).toBe(served);
    });
  }

  it("rejects a tier outside the six known ones", () => {
    for (const bad of ["", "Flex", "turbo", 1, null]) {
      expect(() => build({ serviceTier: bad }), String(bad)).toThrow(/serviceTier/);
    }
  });

  it("a hard spend budget refuses every explicit tier but default at reserve time", () => {
    for (const tier of ["flex", "priority", "scale", "fast", "auto"]) {
      const { provider } = build({ serviceTier: tier });
      expect(() => provider.hardBudget.estimateInputTokens(request())).toThrow(/Hard budgets cannot price .*serviceTier/);
    }
    for (const tier of ["default"]) {
      const { provider } = build({ serviceTier: tier });
      expect(provider.hardBudget.estimateInputTokens(request())).toBeGreaterThan(0);
    }
  });

  it("refuses an explicit auto and fast through the spend-budgeted provider and withModelFallbacks, with no fetch", async () => {
    for (const tier of ["auto", "fast", "priority"]) {
      const { provider, bodies } = build({ serviceTier: tier });
      const budgeted = createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable } }));
      await expect(budgeted.generate(request())).rejects.toThrow(/Hard budgets cannot price/);
      const other = build({});
      const fallback = withModelFallbacks(createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable } })), [other.provider]);
      await fallback.generate(request()).catch(() => undefined);
      expect(bodies).toHaveLength(0);
    }
  });

  it("(control) an unset tier and an explicit default run under a hard budget", async () => {
    for (const extra of [{}, { serviceTier: "default" }]) {
      const { provider, bodies } = build(extra);
      const budgeted = createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable } }));
      await expect(budgeted.generate(request())).resolves.toMatchObject({ content: "hello" });
      expect(bodies).toHaveLength(1);
    }
  });

  it("a flex 429 resource_unavailable is retried by the retry wrapper", async () => {
    let calls = 0;
    const provider = new StructuredResponsesProvider({
      id: "openai-responses:m", model: "m", baseUrl: "https://example.test/v1", apiKey: "k", serviceTier: "flex",
      fetch: async () => {
        calls += 1;
        return calls === 1
          ? Response.json({ error: { message: "Resource Unavailable", type: "resource_unavailable" } }, { status: 429 })
          : Response.json(completed("flex"));
      }
    } as never);
    const retrying = createRetryingModelProvider(provider, { maxRetries: 2, baseDelayMs: 0, isAdditionalReplaySafe: isRefusedModelRequest });
    const response = await retrying.generate(request());
    expect(calls).toBe(2);
    expect(response.metadata?.serviceTier).toBe("flex");
  });

  it("(control) with no option nothing is sent and no metadata is added", async () => {
    const { provider, bodies } = build({}, "default");
    const generated = await provider.generate(request());
    const stream = await streamed(provider);
    expect(bodies.every((body) => !("service_tier" in body))).toBe(true);
    expect(generated.metadata?.serviceTier).toBeUndefined();
    expect(stream.metadata?.serviceTier).toBeUndefined();
    expect(() => provider.hardBudget.estimateInputTokens(request())).not.toThrow();
  });
});
