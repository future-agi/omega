// The Provider defaults row names what each billed default costs, with the text Core recorded (`appliedDefaults.costs`,
// from the docs' billed-defaults table), next to its off switch. A default with no cost entry shows no cost.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioAppliedDefaults } from "@omega/studio-protocol/client";
import { ProviderDefaults } from "./ProviderDefaults.js";

const ANTHROPIC = { provider: "anthropic", betas: ["context-management-2025-06-27"], contextManagement: ["clear_tool_uses_20250919"], cacheTtl: "1h",
  serverTools: ["web_search"], optedOut: [], costs: { promptCacheTtl: "One-hour cache writes cost twice the input rate",
    serverTools: "Each search is billed per search on top of tokens, and fetched pages add input tokens" } };

describe("Provider defaults row: the cost of each billed default", () => {
  it("names the cost after each default that has one, and keeps its off switch", () => {
    const html = renderToStaticMarkup(<ProviderDefaults applied={ANTHROPIC as unknown as StudioAppliedDefaults} />);
    expect(html).toContain("Cache lifetime 1 h. Costs: One-hour cache writes cost twice the input rate. Turn off with <code>providerDefaults: { promptCacheTtl: false }</code>.");
    expect(html).toContain("Costs: Each search is billed per search on top of tokens, and fetched pages add input tokens.");
    expect(html).not.toMatch(/Context management: clear_tool_uses_20250919\. Costs:/);
  });

  it("shows no cost when Core recorded none", () => {
    const { costs: _costs, ...none } = ANTHROPIC;
    expect(renderToStaticMarkup(<ProviderDefaults applied={none as unknown as StudioAppliedDefaults} />)).not.toContain("Costs:");
  });
});
