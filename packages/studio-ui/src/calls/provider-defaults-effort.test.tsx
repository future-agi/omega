// The Provider defaults row (ProviderDefaults.tsx): the reasoning effort a call's request carried, the way to turn each
// default off as Core recorded it for how the provider was built (`optOut`, falling back to the option names), and, for an
// OpenAI call that carried no effort, where to set one so the provider asks for a reasoning summary.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioAppliedDefaults } from "@omega/studio-protocol/client";
import { ProviderDefaults, providerDefaultsWords } from "./ProviderDefaults.js";

const OPENAI = { provider: "openai", betas: [], contextManagement: [], serverTools: [], reasoningSummary: "auto", serviceTier: "priority", optedOut: [] };
const ANTHROPIC = { provider: "anthropic", betas: ["context-management-2025-06-27"], contextManagement: ["clear_tool_uses_20250919"], cacheTtl: "1h",
  serverTools: ["web_search", "web_fetch"], optedOut: [] };
const EFFORT_DOCS = "https://github.com/future-agi/omega/blob/main/docs/public-docs/integrations/models/openai.md#reasoning-summaries";

describe("Provider defaults row: effort and how to turn each default off", () => {
  it("shows the reasoning effort in the summary line and in the row", () => {
    const applied = { ...OPENAI, effort: "low" } as StudioAppliedDefaults;
    expect(providerDefaultsWords(applied)).toBe("Reasoning summary auto · effort low · priority tier");
    expect(renderToStaticMarkup(<ProviderDefaults applied={applied} />)).toContain("<li>Reasoning effort low.</li>");
  });

  it("turns each default off with the text Core recorded for the provider, and with today's text when it recorded none", () => {
    const optOut = { serverTools: "serverTools: false, or OMEGA_ANTHROPIC_SERVER_TOOLS=off", promptCacheTtl: "promptCacheTtl: false",
      contextManagement: "contextManagement: false" };
    const recorded = renderToStaticMarkup(<ProviderDefaults applied={{ ...ANTHROPIC, optOut } as StudioAppliedDefaults} />);
    expect(recorded).toContain("Turn off with <code>serverTools: false, or OMEGA_ANTHROPIC_SERVER_TOOLS=off</code>");
    expect(recorded).toContain("Turn off with <code>promptCacheTtl: false</code>");
    expect(recorded).toContain("Turn off with <code>contextManagement: false</code>");
    expect(recorded).not.toContain("providerDefaults:");
    const fallback = renderToStaticMarkup(<ProviderDefaults applied={ANTHROPIC as StudioAppliedDefaults} />);
    expect(fallback).toContain("Turn off with <code>providerDefaults: { promptCacheTtl: false }</code>");
  });

  it("says where to set a reasoning effort on an OpenAI call that carried none, linking the docs", () => {
    const { reasoningSummary: _summary, ...noEffort } = OPENAI;
    const html = renderToStaticMarkup(<ProviderDefaults applied={noEffort as StudioAppliedDefaults} />);
    expect(html).toContain("Set a reasoning effort on the run, the agent or the provider to get a summary");
    expect(html).toContain(`href="${EFFORT_DOCS}"`);
    expect(renderToStaticMarkup(<ProviderDefaults applied={{ ...OPENAI, effort: "low" } as StudioAppliedDefaults} />)).not.toContain("Set a reasoning effort");
    expect(renderToStaticMarkup(<ProviderDefaults applied={ANTHROPIC as StudioAppliedDefaults} />)).not.toContain("Set a reasoning effort");
  });
});
