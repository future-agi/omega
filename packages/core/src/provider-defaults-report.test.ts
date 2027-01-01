import { describe, expect, it } from "vitest";
import * as core from "./index.js";

const fetchUnused = (() => { throw new Error("no request is sent"); }) as unknown as typeof fetch;
const agent = { id: "a", name: "A", instructions: "Answer.", model: "p" };

// `modelProviderDefaults` reads the defaults from the request the provider builds, the same reader `model.requested` uses.
describe("modelProviderDefaults", () => {
  it("names a hand-built Anthropic provider's defaults with the provider option that turns each off", () => {
    expect(typeof (core as Record<string, unknown>).modelProviderDefaults).toBe("function");
    const provider = new core.AnthropicMessagesProvider({ id: "p", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", fetch: fetchUnused, serverTools: false } as unknown as ConstructorParameters<typeof core.AnthropicMessagesProvider>[0]);
    const report = (core as unknown as { modelProviderDefaults: (provider: unknown, agent: unknown) => unknown }).modelProviderDefaults(provider, agent);
    expect(report).toEqual({
      provider: "anthropic",
      serverTools: [],
      defaults: [
        { name: "promptCacheTtl", value: "5m", optOut: "promptCacheTtl: false", cost: expect.any(String) },
        { name: "contextManagement", value: "clear_thinking_20251015, clear_tool_uses_20250919, compact_20260112", optOut: "contextManagement: false", cost: expect.any(String) }
      ],
      optedOut: ["serverTools"]
    });
  });

  it("is undefined for a provider with no defaults reader", () => {
    expect(typeof (core as Record<string, unknown>).modelProviderDefaults).toBe("function");
    const report = (core as unknown as { modelProviderDefaults: (provider: unknown, agent: unknown) => unknown }).modelProviderDefaults(new core.EchoModelProvider(), agent);
    expect(report).toBeUndefined();
  });
});

const reportOf = (provider: unknown): { defaults: { name: string; cost?: string; when?: string }[] } | undefined =>
  (core as unknown as { modelProviderDefaults: (provider: unknown, agent: unknown) => never }).modelProviderDefaults(provider, agent);

// The Cost column of the billed-defaults table in get-started/first-real-model.md, by the row's first cell.
async function billedDefaultsCosts(): Promise<Map<string, string>> {
  const { readFile } = await import("node:fs/promises");
  const page = await readFile(new URL("../../../docs/public-docs/get-started/first-real-model.md", import.meta.url), "utf8");
  const table = page.split("### Billed defaults")[1]?.split("\n## ")[0] ?? "";
  const rows = table.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| Default") && !line.startsWith("| ---"));
  return new Map(rows.map((line) => { const cells = line.split(" | "); return [cells[0]!.slice(2), cells[2]!]; }));
}

describe("modelProviderDefaults cost and reasoning summary", () => {
  it("gives each default the cost the billed-defaults table states", async () => {
    const costs = await billedDefaultsCosts();
    const anthropic = reportOf(new core.AnthropicMessagesProvider({ id: "p", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", fetch: fetchUnused } as unknown as ConstructorParameters<typeof core.AnthropicMessagesProvider>[0]));
    const openai = reportOf(core.createProviderFromModel("openai:o4-mini", { apiKey: "k", fetch: fetchUnused }));
    const cost = (report: typeof anthropic, name: string) => report?.defaults.find((entry) => entry.name === name)?.cost;
    expect(cost(anthropic, "serverTools")).toBe(costs.get("`web_search` and `web_fetch` server tools"));
    expect(cost(anthropic, "promptCacheTtl")).toBe(costs.get("Five-minute prompt-cache TTL"));
    expect(cost(anthropic, "contextManagement")).toBe(costs.get("Context management"));
    expect([...costs.keys()].some((row) => row.includes("service_tier"))).toBe(false);
    expect(cost(openai, "reasoningSummary")).toBe(costs.get("Reasoning summary"));
    for (const report of [anthropic, openai]) for (const entry of report?.defaults ?? []) expect(entry.cost).toMatch(/^[A-Z]/);
  });

  it("names the reasoning summary only for a model that reasons", () => {
    const names = (model: string) => reportOf(core.createProviderFromModel(`openai:${model}`, { apiKey: "k", fetch: fetchUnused }))?.defaults.map((entry) => entry.name);
    expect(names("o4-mini")).toEqual(["reasoningSummary"]);
    expect(names("gpt-5-mini")).toEqual(["reasoningSummary"]);
    expect(names("gpt-4o-mini")).toEqual([]);
  });

  it("a tier that was asked for is not a default", () => {
    const report = reportOf(core.createProviderFromModel("openai:o4-mini", { apiKey: "k", fetch: fetchUnused, providerDefaults: { serviceTier: "priority" } }));
    expect(report?.defaults.map((entry) => entry.name)).toEqual(["reasoningSummary"]);
  });

  it("carryModelProviderDefaults gives a wrapper the defaults of the provider it wraps", () => {
    const carry = (core as Record<string, unknown>).carryModelProviderDefaults as ((from: unknown, to: unknown) => void) | undefined;
    expect(typeof carry).toBe("function");
    const inner = new core.AnthropicMessagesProvider({ id: "p", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", fetch: fetchUnused } as unknown as ConstructorParameters<typeof core.AnthropicMessagesProvider>[0]);
    const wrapper = { id: inner.id, supports: inner.supports, generate: (request: never) => inner.generate(request) };
    expect(reportOf(wrapper)).toBeUndefined();
    carry!(inner, wrapper);
    expect(reportOf(wrapper)).toEqual(reportOf(inner));
  });
});
