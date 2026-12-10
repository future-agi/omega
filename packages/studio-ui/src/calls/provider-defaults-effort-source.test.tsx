// The Provider defaults row names where a call's reasoning effort came from (run, agent, provider or a run deadline's
// step-down) and each lower setting it replaced, in the summary line and in the row.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioAppliedDefaults } from "@omega/studio-protocol/client";
import { ProviderDefaults, providerDefaultsWords } from "./ProviderDefaults.js";

const OPENAI = { provider: "openai", betas: [], contextManagement: [], serverTools: [], reasoningSummary: "auto", serviceTier: "priority", optedOut: [] };
const applied = (extra: object) => ({ ...OPENAI, ...extra }) as StudioAppliedDefaults;

describe("Provider defaults row: where the effort came from", () => {
  it("names the run and the agent setting it replaced, in the summary line and in the row", () => {
    const run = applied({ effort: "high", effortSource: "run", effortOverrides: [{ source: "agent", effort: "medium" }] });
    expect(providerDefaultsWords(run)).toBe("Reasoning summary auto · effort high (run; overrides agent medium) · priority tier");
    expect(renderToStaticMarkup(<ProviderDefaults applied={run} />)).toContain("<li>Reasoning effort high (run; overrides agent medium).</li>");
  });

  it("lists several replaced settings in order", () => {
    const run = applied({ effort: "high", effortSource: "run", effortOverrides: [{ source: "agent", effort: "medium" }, { source: "provider", effort: "low" }] });
    expect(providerDefaultsWords(run)).toContain("effort high (run; overrides agent medium, provider low)");
  });

  it("names an agent effort and a provider effort without overrides", () => {
    expect(providerDefaultsWords(applied({ effort: "medium", effortSource: "agent" }))).toContain("effort medium (agent)");
    expect(providerDefaultsWords(applied({ effort: "low", effortSource: "provider" }))).toContain("effort low (provider)");
    expect(renderToStaticMarkup(<ProviderDefaults applied={applied({ effort: "low", effortSource: "provider" })} />)).toContain("<li>Reasoning effort low (provider).</li>");
  });

  it("names the three places to set an effort when an OpenAI call carried none", () => {
    const html = renderToStaticMarkup(<ProviderDefaults applied={applied({ reasoningSummary: undefined })} />);
    expect(html).toContain("Set a reasoning effort on the run, the agent or the provider to get a summary.");
  });
});
