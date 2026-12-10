import { describe, expect, it } from "vitest";
import { agent, createProviderFromModel, InMemoryTraceSink, runAgent } from "./index.js";

// The model.requested event names where the effort came from: the run, the agent or the provider,
// and each lower setting the winner replaced. Names and effort values only.

const FAKE_KEY = "test-fake-key-not-real";
const PROMPT = "PROMPT-FIXTURE what is two plus two";
const completed = {
  id: "r", object: "response", status: "completed", model: "o4-mini",
  output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "4", annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};

function sse(): Response {
  const events = [
    { type: "response.created", response: { ...completed, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "4" },
    { type: "response.output_text.done", item_id: "msg", output_index: 0, content_index: 0, text: "4" },
    { type: "response.output_item.done", output_index: 0, item: completed.output[0] },
    { type: "response.completed", response: completed }
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

const unverified = () => new Response(JSON.stringify({ error: {
  message: "Your organization must be verified to generate reasoning summaries. Param: reasoning.summary",
  type: "invalid_request_error", param: "reasoning.summary", code: "unsupported_value" } }), { status: 400, headers: { "content-type": "application/json" } });

/** A fake OpenAI endpoint: records each request body and answers from `script`, then with a plain answer. */
function fakeOpenAI(script: Array<() => Response> = []) {
  const bodies: Record<string, any>[] = [];
  const fetch = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const next = script.shift();
    if (next !== undefined) return next();
    return body.stream === true ? sse() : new Response(JSON.stringify(completed), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { bodies, fetch };
}

async function run(options: {
  readonly provider?: Record<string, unknown>;
  readonly agentEffort?: string;
  readonly runEffort?: string;
}): Promise<Record<string, any> | undefined> {
  const { fetch } = fakeOpenAI();
  const provider = createProviderFromModel("openai:o4-mini", { apiKey: FAKE_KEY, fetch, retry: false, env: {}, ...(options.provider ?? {}) } as never);
  const trace = new InMemoryTraceSink();
  const walker = agent({ name: "Walker", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [], ...(options.agentEffort !== undefined ? { reasoningEffort: options.agentEffort } : {}) } as never);
  await runAgent(walker, PROMPT, {
    providers: [provider], trace, autoTracing: false,
    ...(options.runEffort !== undefined ? { run: { modelSettings: { reasoningEffort: options.runEffort } } } : {})
  } as never);
  const requested = trace.events.find((event) => event.kind === "model.requested");
  return (requested?.data as { appliedDefaults?: Record<string, any> } | undefined)?.appliedDefaults;
}

describe("OpenAI model.requested names where the reasoning effort came from", () => {
  it("run effort over agent and provider: source run, both replaced settings listed in order", async () => {
    const applied = await run({ runEffort: "high", agentEffort: "medium", provider: { reasoningEffort: "low" } });
    expect(applied?.effort).toBe("high");
    expect(applied?.effortSource).toBe("run");
    expect(applied?.effortOverrides).toEqual([{ source: "agent", effort: "medium" }, { source: "provider", effort: "low" }]);
  });

  it("run effort alone: source run and no overrides", async () => {
    const applied = await run({ runEffort: "high" });
    expect(applied?.effortSource).toBe("run");
    expect(applied?.effortOverrides).toBeUndefined();
  });

  it("agent effort over the provider's: source agent, provider listed as replaced", async () => {
    const applied = await run({ agentEffort: "medium", provider: { reasoningEffort: "low" } });
    expect(applied?.effort).toBe("medium");
    expect(applied?.effortSource).toBe("agent");
    expect(applied?.effortOverrides).toEqual([{ source: "provider", effort: "low" }]);
  });

  it("provider effort alone: source provider and no overrides", async () => {
    const applied = await run({ provider: { reasoningEffort: "low" } });
    expect(applied?.effort).toBe("low");
    expect(applied?.effortSource).toBe("provider");
    expect(applied?.effortOverrides).toBeUndefined();
  });

  it("no effort anywhere: no effort fields", async () => {
    const applied = await run({ provider: { reasoningModel: true } });
    expect(applied?.effort).toBeUndefined();
    expect(applied?.effortSource).toBeUndefined();
    expect(applied?.effortOverrides).toBeUndefined();
  });

  it("a replaced setting with the same value is not listed", async () => {
    const applied = await run({ runEffort: "low", agentEffort: "low" });
    expect(applied?.effortSource).toBe("run");
    expect(applied?.effortOverrides).toBeUndefined();
  });
});
