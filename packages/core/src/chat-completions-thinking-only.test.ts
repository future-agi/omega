// A Chat Completions reply that holds only the model's thinking (empty content, no tool call, non-empty
// reasoning) is asked again, as Bedrock does: a short nudge, up to three calls in all. Each re-ask is a
// model call of the run, so `maxModelCalls` and the spend budget count it.
import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject } from "./index.js";

const NUDGE = "Reply now: give your answer or call a tool.";

type Reply = { readonly content?: string; readonly reasoning?: JsonObject; readonly toolCalls?: JsonObject[] };
const thinking: Reply = { content: "", reasoning: { reasoning_content: "hmm, let me think about it" } };
const answer = (content: string): Reply => ({ content });

function endpoint(replies: readonly Reply[]) {
  const bodies: JsonObject[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    bodies.push(body);
    const stream = body.stream === true;
    const reply = replies[Math.min(bodies.length - 1, replies.length - 1)]!;
    const message = { role: "assistant", content: reply.content ?? "", ...(reply.reasoning ?? {}), ...(reply.toolCalls ? { tool_calls: reply.toolCalls } : {}) };
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    if (!stream) {
      return new Response(JSON.stringify({ id: "c", choices: [{ index: 0, message, finish_reason: "stop" }], usage }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const chunk = (delta: JsonObject, finish: string | null) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const { role: _role, ...delta } = message;
    const text = chunk({ role: "assistant", ...delta }, null) + chunk({}, "stop") + `data: ${JSON.stringify({ id: "c", choices: [], usage })}\n\ndata: [DONE]\n\n`;
    return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { bodies, fetchImpl };
}

const spec: AgentSpec = { id: "a", name: "A", instructions: "Answer.", model: "cc-model", tools: [], sandbox: { mode: "none" } };

function runtimeFor(replies: readonly Reply[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}, openRouter = false) {
  const { bodies, fetchImpl } = endpoint(replies);
  const provider = new ChatCompletionsCompatibleProvider({
    id: "cc-model", model: "cc-model", baseUrl: openRouter ? "https://openrouter.ai/api/v1" : "https://proxy.invalid/v1", apiKey: "k", fetch: fetchImpl
  });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace: new InMemoryTraceSink(), ...extra });
  return { runtime, bodies };
}

const lastUser = (body: JsonObject) => (body.messages as { role: string; content: unknown }[]).at(-1)!;

describe("Chat Completions thinking-only completions", () => {
  it("re-asks a reasoning-only reply with a nudge and ends with the answer", async () => {
    const { runtime, bodies } = runtimeFor([thinking, answer("Paris.")]);
    await expect(runtime.run(spec, { input: "Capital of France?" })).resolves.toMatchObject({ content: "Paris." });
    expect(bodies).toHaveLength(2);
    expect(lastUser(bodies[0]!).content).toBe("Capital of France?");
    expect(lastUser(bodies[1]!)).toEqual({ role: "user", content: NUDGE });
  });

  it("re-asks reasoning_details-only and `reasoning`-only replies too (OpenRouter)", async () => {
    for (const reasoning of [{ reasoning_details: [{ type: "reasoning.text", text: "hm" }] }, { reasoning: "hm" }]) {
      const { runtime, bodies } = runtimeFor([{ content: "", reasoning }, answer("ok")], {}, true);
      await expect(runtime.run(spec, { input: "q" })).resolves.toMatchObject({ content: "ok" });
      expect(bodies).toHaveLength(2);
      expect(lastUser(bodies[1]!).content).toBe(NUDGE);
    }
  });

  it("three reasoning-only replies end as today (a final-response error): the first call and two nudged re-asks", async () => {
    const { runtime, bodies } = runtimeFor([thinking]);
    await expect(runtime.run(spec, { input: "q" })).rejects.toMatchObject({ name: "OmegaFinalResponseRequiredError" });
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    expect(bodies.filter((body) => lastUser(body).content === NUDGE).length).toBe(2);
  });

  it("every re-ask counts against maxModelCalls, and none is sent when the run's finalization call would not fit after it", async () => {
    // At 2 calls the run ends as it did before the re-ask existed: the finalization call, then the same error.
    const { runtime, bodies } = runtimeFor([thinking, thinking, answer("late")], { maxModelCalls: 2 });
    await expect(runtime.run(spec, { input: "q" })).rejects.toMatchObject({ code: "OMEGA_FINAL_RESPONSE_REQUIRED" });
    expect(bodies).toHaveLength(2);
  });

  it("(control) a normal answer is not re-asked", async () => {
    const { runtime, bodies } = runtimeFor([answer("Paris.")]);
    await expect(runtime.run(spec, { input: "q" })).resolves.toMatchObject({ content: "Paris." });
    expect(bodies).toHaveLength(1);
  });

  it("(control) a reply with an answer AND reasoning is not re-asked", async () => {
    const { runtime, bodies } = runtimeFor([{ content: "Paris.", reasoning: { reasoning_content: "thought" } }]);
    await expect(runtime.run(spec, { input: "q" })).resolves.toMatchObject({ content: "Paris." });
    expect(bodies).toHaveLength(1);
  });

  it("(control) an empty reply with no reasoning keeps the existing finalization retry, not the nudge", async () => {
    const { runtime, bodies } = runtimeFor([answer(""), answer("done")]);
    await runtime.run(spec, { input: "q" });
    expect(bodies.some((body) => lastUser(body).content === NUDGE)).toBe(false);
  });

  it("the provider's own generate() marks a reasoning-only reply, and only that", async () => {
    const request = { agent: spec, messages: [{ role: "user" as const, content: "q" }] };
    for (const [reply, marked] of [[thinking, true], [answer("x"), false], [{ content: "x", reasoning: { reasoning_content: "t" } }, false], [answer(""), false]] as const) {
      const { fetchImpl } = endpoint([reply]);
      const provider = new ChatCompletionsCompatibleProvider({ id: "cc-model", model: "cc-model", baseUrl: "https://proxy.invalid/v1", apiKey: "k", fetch: fetchImpl });
      const response = await provider.generate(request);
      expect(response.metadata?.thinkingOnly === true).toBe(marked);
    }
  });
});

describe("Chat Completions thinking-only re-asks and the spend budget", () => {
  it("each re-ask is charged: the run's cost is three calls' worth, and a budget of two calls refuses the third", async () => {
    const { runAgent } = await import("./framework.js");
    const { createProviderFromModel } = await import("./models.js");
    const MODEL = "groq:openai/gpt-oss-120b";
    const PRICE = { [MODEL]: { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };
    const run = async (replies: readonly Reply[], maxRunUsd: number) => {
      const { fetchImpl } = endpoint(replies);
      const provider = createProviderFromModel(MODEL, { apiKey: "k", fetch: fetchImpl });
      return runAgent({ name: "a", instructions: "Say hello.", model: MODEL }, "hi", { providers: [provider], spendBudget: { maxRunUsd, priceTable: PRICE } });
    };
    const one = await run([answer("x")], 1);
    const three = await run([thinking, thinking, answer("x")], 1);
    expect(three.content).toBe("x");
    expect(three.usage?.costUsd).toBeCloseTo((one.usage?.costUsd ?? Number.NaN) * 3, 12);
    await expect(run([thinking, thinking, answer("x")], (one.usage?.costUsd ?? 0) * 2.5)).rejects.toThrow(/budget/i);
  });
});
