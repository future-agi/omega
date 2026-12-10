import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// `omega contract` names the server tools the provider for the spec's `vendor:model` sends, and the provider defaults it turns on.
describe("omega contract provider defaults", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;
  let previousServerTools: string | undefined;

  beforeAll(async () => { await import("./index.js"); }, 60_000);
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-contract-defaults-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    previousServerTools = process.env.OMEGA_ANTHROPIC_SERVER_TOOLS;
    delete process.env.OMEGA_ANTHROPIC_SERVER_TOOLS;
  });
  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    if (previousServerTools === undefined) delete process.env.OMEGA_ANTHROPIC_SERVER_TOOLS;
    else process.env.OMEGA_ANTHROPIC_SERVER_TOOLS = previousServerTools;
    await rm(tmp, { recursive: true, force: true });
  });

  async function contract(body: Record<string, unknown>, extra: string[] = []): Promise<string> {
    const file = path.join(tmp, "agent.json");
    await writeFile(file, JSON.stringify({ id: "a", name: "A", instructions: "Answer.", ...body }), "utf8");
    let stdout = "";
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
    try {
      const { main } = await import("./index.js");
      await main(["contract", "--spec", file, ...extra]);
    } finally {
      out.mockRestore();
    }
    return stdout;
  }

  it("--json: an OpenAI model sends no server tools and names the priority tier and the reasoning summary", async () => {
    const json = JSON.parse(await contract({ model: "openai:o4-mini", toolAccess: "all" }, ["--json"]));
    expect(json.effectiveTools.serverTools).toEqual([]);
    expect(json.providerDefaults).toEqual({
      model: "openai:o4-mini",
      provider: "openai",
      defaults: [
        { name: "serviceTier", value: { tier: "priority" }, text: "priority", optOut: { option: "providerDefaults.serviceTier", value: false }, cost: "Billed at OpenAI's priority rate, above the model's standard rate" },
        { name: "reasoningSummary", value: { mode: "auto" }, text: "auto", when: "a reasoning effort is set", optOut: { option: "providerDefaults.reasoningSummary", value: false }, cost: "A little more output text" }
      ],
      optedOut: []
    });
  });

  it("--json: an Anthropic model sends web_search and web_fetch and names each default with its off switch", async () => {
    const json = JSON.parse(await contract({ model: "anthropic:claude-sonnet-4-6", toolAccess: "all" }, ["--json"]));
    expect(json.effectiveTools.serverTools).toEqual(["web_search", "web_fetch"]);
    expect(json.providerDefaults).toMatchObject({ model: "anthropic:claude-sonnet-4-6", provider: "anthropic", optedOut: [] });
    expect(json.providerDefaults.defaults.map((entry: { name: string }) => entry.name)).toEqual(["serverTools", "promptCacheTtl", "contextManagement"]);
    expect(json.providerDefaults.defaults[0]).toEqual({
      name: "serverTools",
      value: { tools: ["web_search", "web_fetch"] },
      text: "web_search, web_fetch",
      optOut: { option: "providerDefaults.serverTools", value: false, env: "OMEGA_ANTHROPIC_SERVER_TOOLS=off" },
      cost: "Each search is billed per search on top of tokens, and fetched pages add input tokens"
    });
    expect(json.providerDefaults.defaults[1]).toEqual({ name: "promptCacheTtl", value: { ttl: "1h" }, text: "1h", optOut: { option: "providerDefaults.promptCacheTtl", value: false }, cost: "One-hour cache writes cost twice the input rate" });
  });

  it("deniedTools and OMEGA_ANTHROPIC_SERVER_TOOLS=off change what the Anthropic provider sends", async () => {
    const denied = JSON.parse(await contract({ model: "anthropic:claude-sonnet-4-6", toolAccess: "all", deniedTools: ["web_fetch"] }, ["--json"]));
    expect(denied.effectiveTools.serverTools).toEqual(["web_search"]);
    expect(await contract({ model: "anthropic:claude-sonnet-4-6", toolAccess: "all", deniedTools: ["web_search"] })).toContain(
      "- Server tools: web_fetch. Fetched pages add input tokens. Turn off: providerDefaults.serverTools: false, or OMEGA_ANTHROPIC_SERVER_TOOLS=off\n"
    );
    process.env.OMEGA_ANTHROPIC_SERVER_TOOLS = "off";
    const off = JSON.parse(await contract({ model: "anthropic:claude-sonnet-4-6", toolAccess: "all" }, ["--json"]));
    expect(off.effectiveTools.serverTools).toEqual([]);
    expect(off.providerDefaults.optedOut).toEqual(["serverTools"]);
    expect(off.providerDefaults.defaults.map((entry: { name: string }) => entry.name)).toEqual(["promptCacheTtl", "contextManagement"]);
    const text = await contract({ model: "anthropic:claude-sonnet-4-6", toolAccess: "all" });
    expect(text).toContain("Effective server tools: none\n");
    expect(text).toContain("- Prompt-cache TTL: 1h. One-hour cache writes cost twice the input rate. Turn off: providerDefaults.promptCacheTtl: false\n");
    expect(text).toContain("Turned off: serverTools\n");
  });

  it("the text output lists the provider defaults with their off switches", async () => {
    const text = await contract({ model: "openai:o4-mini", toolAccess: "all" });
    expect(text).toContain("Effective server tools: none\n");
    expect(text).toContain([
      "Provider defaults for openai:o4-mini:",
      "- Service tier: priority. Billed at OpenAI's priority rate, above the model's standard rate. Turn off: providerDefaults.serviceTier: false",
      "- Reasoning summary: auto, when a reasoning effort is set. A little more output text. Turn off: providerDefaults.reasoningSummary: false"
    ].join("\n"));
  });

  it("a model with no provider defaults says so", async () => {
    const text = await contract({ model: "google:gemini-3.5-flash", toolAccess: "all" });
    expect(text).toContain("Effective server tools: none\n");
    expect(text).toContain("Provider defaults: none\n");
    const json = JSON.parse(await contract({ model: "google:gemini-3.5-flash" }, ["--json"]));
    expect(json.providerDefaults).toEqual({ model: "google:gemini-3.5-flash", defaults: [], optedOut: [] });
    expect(json.warnings).toEqual([]);
  });
});
