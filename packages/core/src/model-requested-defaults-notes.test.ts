// The model.requested event says why a provider's default server tools are not on a request whose agent lists no tools
// (`appliedDefaults.serverToolsLeftOut`), and when an agent's own `providerDefaults` does not reach a provider the app
// registered (`appliedDefaults.agentOptOutIgnored`). Reporting only: the request is the same. Fake endpoints answer; no
// key or network is used.
import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import { agent, createOmega, runAgent } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec } from "./types.js";

const OPENAI_DONE = {
  id: "r", object: "response", status: "completed", model: "o4-mini",
  output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "4", annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};
const ANTHROPIC_DONE = {
  id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "4" }],
  stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }
};
const anthropic = () => createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "test-fake-key", retry: false, env: {}, fetch: (async () => Response.json(ANTHROPIC_DONE)) as unknown as typeof fetch });
const openai = (extra: Record<string, unknown> = {}) => createProviderFromModel("openai:o4-mini", { apiKey: "test-fake-key", retry: false, env: {}, ...extra, fetch: (async () => Response.json(OPENAI_DONE)) as unknown as typeof fetch });

async function requested(trace: InMemoryTraceSink): Promise<Record<string, unknown>> {
  const event = (await trace.list()).find((item) => item.kind === "model.requested");
  return (event?.data as { appliedDefaults?: Record<string, unknown> } | undefined)?.appliedDefaults ?? {};
}

describe("model.requested appliedDefaults: why a default is not on the request", () => {
  it("an agent that lists no tools: the default server tools are left out, and the event says why", async () => {
    const trace = new InMemoryTraceSink();
    const spec: AgentSpec = { id: "solver", name: "Solver", instructions: "Answer briefly.", model: "anthropic:claude-sonnet-4-6", tools: [] };
    await runAgent(spec, "What is two plus two?", { providers: [anthropic()], trace, autoTracing: false, streaming: "off" });
    const applied = await requested(trace);
    expect(applied.serverTools).toEqual([]);
    expect(applied.serverToolsLeftOut).toBe("the agent lists no tools (next to other agents, an agent with no tools list gets none)");
  });

  it("an agent with no tool list: the server tools are sent and nothing is left out", async () => {
    const trace = new InMemoryTraceSink();
    const spec: AgentSpec = { id: "solver", name: "Solver", instructions: "Answer briefly.", model: "anthropic:claude-sonnet-4-6" };
    await runAgent(spec, "What is two plus two?", { providers: [anthropic()], trace, autoTracing: false, streaming: "off" });
    const applied = await requested(trace);
    expect(applied.serverTools).toEqual(["web_search", "web_fetch"]);
    expect(applied).not.toHaveProperty("serverToolsLeftOut");
  });

  it("an agent's providerDefaults: false with a provider the app registered: the event says it does not apply", async () => {
    const trace = new InMemoryTraceSink();
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [], providerDefaults: false });
    const app = createOmega({ providers: [openai()], agents: [solver], trace, autoTracing: false, streaming: "off" });
    await app.run("What is two plus two?", { modelSettings: { reasoningEffort: "low" } });
    const applied = await requested(trace);
    expect(applied.reasoningSummary).toBe("auto");
    expect(applied.agentOptOutIgnored).toBe("providerDefaults: false");
  });

  it("an agent's providerDefaults on a provider runAgent builds from the model string applies, and nothing is noted", async () => {
    const trace = new InMemoryTraceSink();
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [], providerDefaults: { reasoningSummary: false } });
    await runAgent(solver, "What is two plus two?", { providerFromModel: () => openai({ providerDefaults: { reasoningSummary: false } }), trace, autoTracing: false, streaming: "off" });
    expect(await requested(trace)).not.toHaveProperty("agentOptOutIgnored");
  });

  it("a providerFromModel that does not take the agent's setting: the event notes the setting, naming the defaults still on", async () => {
    const trace = new InMemoryTraceSink();
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [], providerDefaults: { reasoningSummary: false, contextManagement: false } });
    await runAgent(solver, "What is two plus two?", { providerFromModel: () => openai(), trace, autoTracing: false, streaming: "off", run: { modelSettings: { reasoningEffort: "low" } } });
    expect((await requested(trace)).agentOptOutIgnored).toBe("providerDefaults: { reasoningSummary: false }");
  });

  it("runAgent building the provider from the model string with the agent's setting: nothing is noted", async () => {
    const trace = new InMemoryTraceSink();
    const solver = agent({ name: "Solver", instructions: "Answer briefly.", model: "anthropic:claude-sonnet-4-6", providerDefaults: { serverTools: false } });
    const before = globalThis.fetch;
    globalThis.fetch = (async () => Response.json(ANTHROPIC_DONE)) as unknown as typeof fetch;
    const key = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "test-fake-key";
    try {
      await runAgent(solver, "What is two plus two?", { trace, autoTracing: false, streaming: "off" });
    } finally {
      globalThis.fetch = before;
      if (key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = key;
    }
    const applied = await requested(trace);
    expect(applied.serverTools).toEqual([]);
    expect(applied).not.toHaveProperty("agentOptOutIgnored");
  });
});
