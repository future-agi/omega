import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, createSpendBudgetLedger, createSpendBudgetedModelProvider, type AgentSpec, type ModelRequest } from "./index.js";

// Reasoning summaries: `reasoning: { summary }` is on ("auto") by default on OpenAI's own API for a model that reasons,
// `reasoningSummary: false` sends the request as before, and an organization that is not verified for summaries gets one
// retry without the field.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const request = (): ModelRequest => ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never);
const OPENAI = "https://api.openai.com/v1";

const reasoningItem = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Weighed two options." }] };
const completed = {
  id: "resp_1", object: "response", status: "completed", model: "m",
  output: [reasoningItem, { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};

function sse(): string {
  const events = [
    { type: "response.created", response: { ...completed, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Weighed " },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "two options." },
    { type: "response.output_item.done", output_index: 0, item: reasoningItem },
    { type: "response.output_text.delta", delta: "hello" },
    { type: "response.completed", response: completed }
  ];
  return `${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

const unverified = () => new Response(JSON.stringify({ error: {
  message: "Your organization must be verified to generate reasoning summaries. Please go to: https://platform.openai.com/settings/organization/general and click on Verify Organization. Param: reasoning.summary",
  type: "invalid_request_error", param: "reasoning.summary", code: "unsupported_value" } }), { status: 400, headers: { "content-type": "application/json" } });

function build(extra: Record<string, unknown> = {}, script: Array<() => Response> = []) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m", model: "m", baseUrl: OPENAI, apiKey: "k", reasoningEffort: "low",
    fetch: async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const next = script.shift();
      if (next !== undefined) return next();
      return body.stream === true
        ? new Response(sse(), { status: 200, headers: { "content-type": "text/event-stream" } })
        : Response.json(completed);
    },
    ...extra
  } as never);
  return { provider, bodies };
}

async function streamed(provider: StructuredResponsesProvider) {
  const events = [];
  for await (const event of provider.stream(request())) events.push(event);
  const done = events.find((event) => event.kind === "model.stream.completed");
  if (done === undefined || done.kind !== "model.stream.completed") throw new Error("no completion");
  return { events, response: done.response };
}

describe("OpenAI Responses reasoningSummary", () => {
  it("sends summary auto by default on OpenAI's API, next to the effort", async () => {
    const { provider, bodies } = build();
    await provider.generate(request());
    await streamed(provider);
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "low", summary: "auto" }, { effort: "low", summary: "auto" }]);
  });

  it("sends a summary for a reasoning model without an effort, and none for a model that does not reason", async () => {
    const reasoning = build({ reasoningEffort: undefined, reasoningModel: true });
    await reasoning.provider.generate(request());
    expect(reasoning.bodies[0]?.reasoning).toEqual({ summary: "auto" });
    const plain = build({ reasoningEffort: undefined });
    await plain.provider.generate(request());
    expect("reasoning" in (plain.bodies[0] ?? {})).toBe(false);
  });

  it("false sends the request that has no summary field", async () => {
    const { provider, bodies } = build({ reasoningSummary: false });
    await provider.generate(request());
    await streamed(provider);
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "low" }, { effort: "low" }]);
    expect(JSON.stringify(bodies[0])).not.toContain("summary");
  });

  it("is off by default on other hosts, and an explicit value is sent as given", async () => {
    const azure = build({ baseUrl: "https://example.openai.azure.com/openai/v1" });
    await azure.provider.generate(request());
    expect(azure.bodies[0]?.reasoning).toEqual({ effort: "low" });
    const explicit = build({ baseUrl: "https://example.test/v1", reasoningSummary: "detailed" });
    await explicit.provider.generate(request());
    expect(explicit.bodies[0]?.reasoning).toEqual({ effort: "low", summary: "detailed" });
  });

  it("rejects a value that is not auto, concise, detailed or false", () => {
    for (const bad of ["", "full", true, null, 1]) expect(() => build({ reasoningSummary: bad }), String(bad)).toThrow(/reasoningSummary/);
  });

  it("reports the summary as reasoning events and metadata, never in the answer", async () => {
    const { provider } = build();
    const generated = await provider.generate(request());
    expect(generated.content).toBe("hello");
    expect(generated.metadata?.reasoningSummary).toBe("Weighed two options.");
    const { events, response } = await streamed(provider);
    expect(events.filter((event) => event.kind === "model.stream.reasoning").map((event) => (event as { content: string }).content)).toEqual(["Weighed ", "two options."]);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => (event as { content: string }).content).join("")).toBe("hello");
    expect(response.content).toBe("hello");
    expect(response.metadata?.reasoningSummary).toBe("Weighed two options.");
  });

  it("retries an unverified-organization 400 once without summary, then skips it on later requests", async () => {
    const { provider, bodies } = build({}, [unverified]);
    const first = await provider.generate(request());
    expect(first.content).toBe("hello");
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "low", summary: "auto" }, { effort: "low" }]);
    await provider.generate(request());
    await streamed(provider);
    expect(bodies.slice(2).map((body) => body.reasoning)).toEqual([{ effort: "low" }, { effort: "low" }]);
  });

  it("retries the same way on a stream", async () => {
    const { provider, bodies } = build({}, [unverified]);
    const { response } = await streamed(provider);
    expect(response.content).toBe("hello");
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "low", summary: "auto" }, { effort: "low" }]);
    expect(bodies.map((body) => body.stream)).toEqual([true, true]);
  });

  it("raises the second refusal, so the retry happens once", async () => {
    const { provider, bodies } = build({}, [unverified, unverified]);
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(bodies).toHaveLength(2);
  });

  it("does not retry a different 400", async () => {
    const other = () => new Response(JSON.stringify({ error: { message: "Unsupported parameter: temperature", param: "temperature" } }), { status: 400 });
    const { provider, bodies } = build({}, [other]);
    await expect(provider.generate(request())).rejects.toThrow(/temperature/);
    expect(bodies).toHaveLength(1);
    const { provider: again, bodies: againBodies } = build({}, [other]);
    await expect(streamed(again)).rejects.toThrow(/temperature/);
    expect(againBodies).toHaveLength(1);
  });

  it("does not retry when the request sent no summary", async () => {
    const { provider, bodies } = build({ reasoningSummary: false }, [unverified]);
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(bodies).toHaveLength(1);
  });

  it("charges a hard budget for one call when the retry succeeds", async () => {
    const { provider, bodies } = build({}, [unverified]);
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, reserveOutputTokens: 100, priceTable: { "openai-responses:m": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } } } });
    const budgeted = createSpendBudgetedModelProvider(provider, ledger);
    await budgeted.generate(request());
    expect(bodies).toHaveLength(2);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    expect(ledger.snapshot().totalTokens).toBe(2);
  });
});
