import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, StructuredResponsesProvider, secretsCheck,
  type AgentSpec, type ModelStreamEvent
} from "./index.js";

// A reasoning summary is model output. Wherever the answer's text is held back, dropped or redacted, the summary
// is too: a run with an output check never publishes it, the run's trace and result never carry its text, and a
// seeded secret in it, split across two deltas, reaches no exported surface.

const KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
const SUMMARY = `Use ${KEY} now.`;
const item = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: SUMMARY }] };
const done = {
  id: "r", object: "response", status: "completed", model: "m",
  output: [item, { type: "message", role: "assistant", content: [{ type: "output_text", text: "the answer" }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};
const sse = (): string => [
  { type: "response.created", response: { ...done, status: "in_progress", output: [] } },
  { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Use sk-proj-abcdefghijklmnop" },
  { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "qrstuvwxyz0123456789ABCDEF now." },
  { type: "response.output_item.done", output_index: 0, item },
  { type: "response.output_text.delta", delta: "the answer" },
  { type: "response.completed", response: done }
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "openai-responses:m", sandbox: { mode: "none" } } as never;

function runtimeFor(streaming: "off" | "required", extra: Record<string, unknown> = {}) {
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m", model: "m", baseUrl: "https://api.openai.com/v1", apiKey: "k", reasoningEffort: "low",
    fetch: async (_url: unknown, init: RequestInit) => JSON.parse(String(init.body)).stream === true
      ? new Response(sse(), { status: 200, headers: { "content-type": "text/event-stream" } })
      : Response.json(done)
  } as never);
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), streaming, trace, ...extra } as never);
  return { runtime, trace };
}

const hasSummary = (value: unknown): boolean => {
  const text = JSON.stringify(value);
  return text.includes(KEY) || text.includes("Use sk-") || text.includes("qrstuvwxyz0123456789ABCDEF");
};

describe.each(["off", "required"] as const)("a reasoning summary is output, streaming %s", (streaming) => {
  it("never reaches the run's trace or result text", async () => {
    const { runtime, trace } = runtimeFor(streaming);
    const out = await runtime.run(agent, { input: "hi", sessionId: `trace-${streaming}` });
    expect(out.content).toBe("the answer");
    expect(hasSummary(await trace.list())).toBe(false);
    expect(hasSummary(out)).toBe(false);
  });

  it("is held back with the answer by an output check: no reasoning event, no summary metadata, redacted answer", async () => {
    const { runtime, trace } = runtimeFor(streaming, {
      guardrailChecks: [{ id: "no-secrets", description: "No credentials.", severity: "block", check: secretsCheck({ action: "redact" }), stages: ["output"] }]
    });
    const events: ModelStreamEvent[] = [];
    const guarded = { ...agent, guardrails: [{ id: "no-secrets", description: "No credentials.", severity: "block", stages: ["output"] }] } as AgentSpec;
    const out = await runtime.run(guarded, { input: "hi", sessionId: `guard-${streaming}` }, {
      onModelStreamEvent: async (event) => { events.push(event); }
    } as never);
    expect(out.content).toBe("the answer");
    expect(events.some((event) => event.kind === "model.stream.reasoning")).toBe(false);
    if (streaming === "required") expect(events.map((event) => event.kind)).toContain("model.stream.delta");
    expect(hasSummary(events)).toBe(false);
    expect(hasSummary(await trace.list())).toBe(false);
    expect(hasSummary(out)).toBe(false);
  });
});
