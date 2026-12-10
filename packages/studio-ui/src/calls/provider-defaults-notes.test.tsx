// The Provider defaults row says why a default is not on the request (the agent lists no tools, so the provider's own
// server tools are left out), says when the agent's own providerDefaults does not reach a provider the app registered,
// and opens by itself when a default bills.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioAppliedDefaults } from "@omega/studio-protocol/client";
import { ProviderDefaults, providerDefaultsWords } from "./ProviderDefaults.js";

const STEP = { provider: "anthropic", betas: ["context-management-2025-06-27"], contextManagement: ["clear_tool_uses_20250919"], serverTools: [], optedOut: [],
  serverToolsLeftOut: "the agent lists no tools",
  costs: { contextManagement: "Old thinking and tool results are cleared" } } as unknown as StudioAppliedDefaults;

describe("Provider defaults row: what is not on the request, and why", () => {
  it("names the server tools left out because the agent lists no tools", () => {
    const html = renderToStaticMarkup(<ProviderDefaults applied={STEP} />);
    expect(html).toContain("Server tools: none on this request: the agent lists no tools, so the provider leaves out its web search and web fetch.");
    expect(providerDefaultsWords(STEP)).toBe("Context management on · server tools left out");
  });

  it("opens by itself when a default bills, and stays closed when none does", () => {
    expect(renderToStaticMarkup(<ProviderDefaults applied={STEP} />)).toMatch(/<details[^>]* open=""/);
    const { costs: _costs, ...free } = STEP as unknown as Record<string, unknown>;
    expect(renderToStaticMarkup(<ProviderDefaults applied={free as unknown as StudioAppliedDefaults} />)).not.toMatch(/<details[^>]* open=""/);
  });

  it("says when the agent's providerDefaults does not apply to a provider the app registered", () => {
    const html = renderToStaticMarkup(<ProviderDefaults applied={{ ...STEP, agentOptOutIgnored: "providerDefaults: false" } as unknown as StudioAppliedDefaults} />);
    expect(html).toContain("The agent&#x27;s providerDefaults: false does not apply to a provider the app registered; turn each default off on the provider, as its line says.");
  });
});
