import { describe, expect, it } from "vitest";
import { agent, createProviderFromModel, InMemoryTraceSink, omegaAgentSpecSchema, providerDefaultCosts, runAgent, validateAgentSpec, type TraceEvent } from "./index.js";

// The reasoning effort can be set on the provider (`createProviderFromModel`), on the agent (`agent({ reasoningEffort })`)
// and on the run (`modelSettings.reasoningEffort`). On OpenAI's own API each one sends `reasoning: { effort, summary: "auto" }`,
// the run's wins over the agent's and the agent's over the provider's, and the reasoning-summary opt-out still drops the summary.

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
  readonly script?: Array<() => Response>;
}): Promise<{ bodies: Record<string, any>[]; requested: TraceEvent | undefined; error: unknown }> {
  const { bodies, fetch } = fakeOpenAI(options.script);
  const provider = createProviderFromModel("openai:o4-mini", { apiKey: FAKE_KEY, fetch, retry: false, env: {}, ...(options.provider ?? {}) } as never);
  const trace = new InMemoryTraceSink();
  const walker = agent({ name: "Walker", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [], ...(options.agentEffort !== undefined ? { reasoningEffort: options.agentEffort } : {}) } as never);
  const error = await runAgent(walker, PROMPT, {
    providers: [provider], trace, autoTracing: false,
    ...(options.runEffort !== undefined ? { run: { modelSettings: { reasoningEffort: options.runEffort } } } : {})
  }).then(() => undefined, (caught: unknown) => caught);
  const requested = trace.events.find((event) => event.kind === "model.requested");
  return { bodies, requested, error };
}

const SUMMARY_DEFAULT = {
  provider: "openai", betas: [], contextManagement: [], serverTools: [], reasoningSummary: "auto", serviceTier: "priority", optedOut: [],
  optOut: { reasoningSummary: "providerDefaults: { reasoningSummary: false }", serviceTier: "providerDefaults: { serviceTier: false }" },
  costs: providerDefaultCosts(["reasoningSummary", "serviceTier"])
};

describe("OpenAI reasoning effort on the provider, the agent and the run", () => {
  it("provider-level reasoningEffort sends the effort and the summary", async () => {
    const { bodies } = await run({ provider: { reasoningEffort: "medium" } });
    expect(bodies[0]!.reasoning).toEqual({ effort: "medium", summary: "auto" });
  });

  it("provider-level reasoningEffort reaches a direct generate call too", async () => {
    const { bodies, fetch } = fakeOpenAI();
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: FAKE_KEY, fetch, retry: false, env: {}, reasoningEffort: "high" } as never);
    const spec = agent({ name: "Direct", instructions: "Answer briefly.", model: "openai:o4-mini" }).spec;
    await provider.generate({ agent: spec, messages: [{ role: "user", content: PROMPT }], tools: [], modalities: ["text"] });
    expect(bodies[0]!.reasoning).toEqual({ effort: "high", summary: "auto" });
  });

  it("a reasoning model with no effort set sends the summary alone", async () => {
    const { bodies } = await run({ provider: { reasoningModel: true } });
    expect(bodies[0]!.reasoning).toEqual({ summary: "auto" });
  });

  it("agent-level reasoningEffort sends the effort and the summary, and is on the spec", async () => {
    const walker = agent({ name: "Walker", instructions: "Answer briefly.", model: "openai:o4-mini", reasoningEffort: "low" } as never);
    expect((walker.spec as unknown as Record<string, unknown>).reasoningEffort).toBe("low");
    const { bodies } = await run({ agentEffort: "low" });
    expect(bodies[0]!.reasoning).toEqual({ effort: "low", summary: "auto" });
  });

  it("the run's effort wins over the agent's, and the agent's over the provider's", async () => {
    expect((await run({ provider: { reasoningEffort: "high" }, agentEffort: "medium", runEffort: "low" })).bodies[0]!.reasoning).toEqual({ effort: "low", summary: "auto" });
    expect((await run({ provider: { reasoningEffort: "high" }, agentEffort: "medium" })).bodies[0]!.reasoning).toEqual({ effort: "medium", summary: "auto" });
    expect((await run({ provider: { reasoningEffort: "high" }, runEffort: "minimal" })).bodies[0]!.reasoning).toEqual({ effort: "minimal", summary: "auto" });
  });

  it("the reasoningSummary opt-out and providerDefaults: false drop the summary and keep the effort", async () => {
    expect((await run({ provider: { reasoningEffort: "medium", providerDefaults: { reasoningSummary: false } } })).bodies[0]!.reasoning).toEqual({ effort: "medium" });
    expect((await run({ provider: { reasoningEffort: "medium", providerDefaults: false } })).bodies[0]!.reasoning).toEqual({ effort: "medium" });
    expect((await run({ provider: { providerDefaults: false }, agentEffort: "low" })).bodies[0]!.reasoning).toEqual({ effort: "low" });
    expect(Object.hasOwn((await run({ provider: { reasoningModel: true, providerDefaults: { reasoningSummary: false } } })).bodies[0]!, "reasoning")).toBe(false);
  });

  it("model.requested reports the summary and the effort the same way for the provider, the agent and the run", async () => {
    const expected = { ...SUMMARY_DEFAULT, effort: "low" };
    expect((await run({ runEffort: "low" })).requested?.data.appliedDefaults).toEqual({ ...expected, effortSource: "run" });
    expect((await run({ agentEffort: "low" })).requested?.data.appliedDefaults).toEqual({ ...expected, effortSource: "agent" });
    expect((await run({ provider: { reasoningEffort: "low" } })).requested?.data.appliedDefaults).toEqual({ ...expected, effortSource: "provider" });
    expect((await run({ provider: { reasoningModel: true } })).requested?.data.appliedDefaults).toEqual(SUMMARY_DEFAULT);
  });

  it("a 400 naming the summary is retried once without it, with a provider-level effort", async () => {
    const { bodies, error } = await run({ provider: { reasoningEffort: "medium" }, script: [unverified] });
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium", summary: "auto" }, { effort: "medium" }]);
    expect(error).toBeUndefined();
  });

  it("refuses a provider reasoningEffort that is not a non-empty string, and a reasoningModel that is not a boolean", () => {
    for (const reasoningEffort of ["", 3]) {
      expect(() => createProviderFromModel("openai:o4-mini", { apiKey: FAKE_KEY, reasoningEffort } as never)).toThrow(/reasoningEffort must be a non-empty string/);
    }
    expect(() => createProviderFromModel("openai:o4-mini", { apiKey: FAKE_KEY, reasoningModel: "yes" } as never)).toThrow(/reasoningModel must be true or false/);
  });

  it("AgentSpec takes reasoningEffort: the schema lists it and validateAgentSpec checks it", () => {
    const base = { id: "a", name: "a", instructions: "x", model: "openai:o4-mini", tools: [] };
    expect((omegaAgentSpecSchema.properties as Record<string, unknown>).reasoningEffort).toEqual({ type: "string", minLength: 1, description: expect.any(String) });
    const ok = validateAgentSpec({ ...base, reasoningEffort: "low" });
    expect(ok.ok).toBe(true);
    expect(ok.warnings ?? []).toEqual([]);
    const bad = validateAgentSpec({ ...base, reasoningEffort: "" });
    expect(bad.ok).toBe(false);
    expect(bad.issues.map((issue) => issue.path)).toEqual(["$.reasoningEffort"]);
    expect(() => agent({ name: "a", instructions: "x", reasoningEffort: "" } as never)).toThrow(/reasoningEffort must be a non-empty string/);
  });
});
