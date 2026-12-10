// The model.requested event names what each billed provider default the request applied costs
// (`appliedDefaults.costs`), with the same text modelProviderDefaults reports from the one cost source, and core holds
// each cost text once. Fake endpoints answer; no key or network is used.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import { modelProviderDefaults } from "./provider-defaults-report.js";
import { runAgent } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

const OPENAI_DONE = {
  id: "r", object: "response", status: "completed", model: "o4-mini",
  output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "4", annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};
const ANTHROPIC_DONE = {
  id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "4" }],
  stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }
};

async function appliedDefaults(provider: ModelProvider, agent: AgentSpec, effort?: "low"): Promise<Record<string, unknown>> {
  const trace = new InMemoryTraceSink();
  await runAgent(agent, "What is two plus two?", {
    providers: [provider], trace, autoTracing: false, streaming: "off",
    ...(effort !== undefined ? { run: { modelSettings: { reasoningEffort: effort } } } : {})
  });
  const requested = (await trace.list()).find((event) => event.kind === "model.requested");
  return (requested?.data as { appliedDefaults?: Record<string, unknown> } | undefined)?.appliedDefaults ?? {};
}

/** The cost modelProviderDefaults reports for each default, by name. */
function reportedCosts(provider: ModelProvider, agent: AgentSpec): Record<string, string> {
  return Object.fromEntries((modelProviderDefaults(provider, agent)?.defaults ?? []).map((entry) => [entry.name, entry.cost]));
}

describe("model.requested appliedDefaults.costs", () => {
  it("OpenAI with a reasoning effort: the reasoning summary and the priority tier, in the report's words", async () => {
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: "test-fake-key", retry: false, env: {}, fetch: (async () => Response.json(OPENAI_DONE)) as unknown as typeof fetch });
    const agent: AgentSpec = { id: "solver", name: "Solver", instructions: "Answer briefly.", model: "openai:o4-mini", tools: [] };
    const applied = await appliedDefaults(provider, agent, "low");
    const reported = reportedCosts(provider, agent);
    expect(applied.costs).toEqual({ reasoningSummary: reported.reasoningSummary, serviceTier: reported.serviceTier });
    expect(reported.reasoningSummary).toBe("A little more output text");
  });

  it("Anthropic: the server tools and context management, in the report's words, and no cost for a five-minute cache", async () => {
    const provider = createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "test-fake-key", retry: false, env: {}, fetch: (async () => Response.json(ANTHROPIC_DONE)) as unknown as typeof fetch });
    const agent: AgentSpec = { id: "solver", name: "Solver", instructions: "Answer briefly.", model: "anthropic:claude-sonnet-4-6" };
    const applied = await appliedDefaults(provider, agent);
    const reported = reportedCosts(provider, agent);
    const costs = applied.costs as Record<string, string> | undefined;
    expect(reported.serverTools).toMatch(/^Each search is billed/);
    expect(costs?.serverTools).toBe(reported.serverTools);
    expect(costs?.contextManagement).toBe(reported.contextManagement);
    if (applied.cacheTtl !== "1h") expect(costs).not.toHaveProperty("promptCacheTtl");
  });

  it("a provider default with no extra charge records no costs field", async () => {
    const provider = createProviderFromModel("openai:gpt-4o-mini", { apiKey: "test-fake-key", retry: false, env: {}, providerDefaults: false, fetch: (async () => Response.json({ ...OPENAI_DONE, model: "gpt-4o-mini" })) as unknown as typeof fetch });
    const agent: AgentSpec = { id: "plain", name: "Plain", instructions: "Answer briefly.", model: "openai:gpt-4o-mini", tools: [] };
    expect(await appliedDefaults(provider, agent)).not.toHaveProperty("costs");
  });
});

describe("one cost source", () => {
  it("each cost text of the docs' billed-defaults table is written once in core's source", () => {
    const docs = readFileSync(new URL("../../../docs/public-docs/get-started/first-real-model.md", import.meta.url), "utf8").split("\n");
    const start = docs.findIndex((line) => line.startsWith("| Default | Toward | Cost | Opt out |"));
    // The server-tools row is joined from one clause per tool, so it is not written whole anywhere.
    const rows = docs.slice(start + 2).filter((line) => line.startsWith("|")).map((line) => line.split(" | "));
    const costs = rows.filter((cells) => !cells[0]!.includes("server tools")).map((cells) => cells[2]!);
    expect(costs.length).toBeGreaterThanOrEqual(4);
    const dir = new URL("./", import.meta.url);
    const sources = readdirSync(dir).filter((name) => name.endsWith(".ts") && !name.includes(".test.") && !name.includes(".fixture."))
      .map((name) => readFileSync(new URL(name, dir), "utf8"));
    for (const cost of costs) expect([cost, sources.filter((text) => text.includes(cost)).length]).toEqual([cost, 1]);
  });
});
