import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// `omega contract --backend` names the provider defaults of the provider `--backend` resolves, the same block the
// spec-model path prints, and the server tools that provider sends. Synthetic keys only; no request is sent.
describe("omega contract provider defaults on the --backend route", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => { await import("./index.js"); }, 180_000);
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-contract-backend-defaults-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-synthetic-0000");
    vi.stubEnv("OPENAI_API_KEY", "sk-synthetic-0000");
    vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "");
    await writeFile("anthropic.json", JSON.stringify({ id: "a", name: "A", instructions: "Answer.", model: "anthropic:claude-sonnet-4-6", toolAccess: "all" }), "utf8");
    await writeFile("openai.json", JSON.stringify({ id: "o", name: "O", instructions: "Answer.", model: "openai:o4-mini", toolAccess: "all" }), "utf8");
    await writeFile("openai-mini.json", JSON.stringify({ id: "m", name: "M", instructions: "Answer.", model: "openai:gpt-4o-mini", toolAccess: "all" }), "utf8");
  });
  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  async function contract(argv: string[]): Promise<string> {
    let stdout = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { main } = await import("./index.js");
      await main(["contract", "--spec", ...argv]);
    } finally {
      vi.restoreAllMocks();
    }
    return stdout;
  }

  const names = (json: { providerDefaults: { defaults: { name: string }[] } | null }) => json.providerDefaults?.defaults.map((entry) => entry.name);

  it("--backend anthropic prints the provider defaults block the spec-model path prints", async () => {
    const text = await contract(["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6"]);
    expect(text).toContain("Effective server tools: web_search, web_fetch\n");
    expect(text).toContain("Provider defaults for claude-sonnet-4-6:\n");
    const spec = await contract(["anthropic.json"]);
    // The same defaults, values and costs; the switch names the option of the provider each route builds.
    const block = (output: string) => output.split("Provider defaults for ")[1]!.split("\n\n")[0]!.split("\n")
      .filter((line) => line.startsWith("- ")).map((line) => line.split(" Turn off: ")[0]);
    expect(block(text)).toEqual(block(spec));
    expect(block(text)).toHaveLength(3);
    expect(text).toContain("- Prompt-cache TTL: 1h. One-hour cache writes cost twice the input rate. Turn off: providerDefaults.promptCacheTtl: false\n");
    expect(text).toContain("The providerDefaults.* switches are options of createProviderFromModel in code; from the command line, OMEGA_ANTHROPIC_SERVER_TOOLS=off turns off the server tools, and the other defaults have no switch.\n");
  });

  it("--backend anthropic --json has providerDefaults with a cost per default", async () => {
    const json = JSON.parse(await contract(["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6", "--json"]));
    expect(json.providerDefaults).not.toBeNull();
    expect(json.providerDefaults.provider).toBe("anthropic");
    expect(names(json)).toEqual(["serverTools", "promptCacheTtl", "contextManagement"]);
    for (const entry of json.providerDefaults.defaults) expect(entry.cost).toMatch(/^[A-Z].+/);
    expect(json.effectiveTools.serverTools).toEqual(["web_search", "web_fetch"]);
  });

  it("--backend --json gives each default a structured value and off switch, and the human text beside them", async () => {
    const json = JSON.parse(await contract(["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6", "--json"]));
    const [serverTools, cacheTtl] = json.providerDefaults.defaults;
    expect(serverTools).toMatchObject({
      name: "serverTools",
      value: { tools: ["web_search", "web_fetch"] },
      text: "web_search, web_fetch",
      optOut: { option: "providerDefaults.serverTools", value: false, env: "OMEGA_ANTHROPIC_SERVER_TOOLS=off" }
    });
    expect(cacheTtl).toMatchObject({ name: "promptCacheTtl", value: { ttl: "1h" }, text: "1h", optOut: { option: "providerDefaults.promptCacheTtl", value: false } });
    expect(cacheTtl.optOut).not.toHaveProperty("env");
    expect(json.providerDefaults.defaults[2]).toMatchObject({ name: "contextManagement", value: { edits: ["clear_thinking_20251015", "clear_tool_uses_20250919", "compact_20260112"] } });
    const openai = JSON.parse(await contract(["openai.json", "--backend", "openai", "--model", "o4-mini", "--json"]));
    expect(openai.providerDefaults.defaults[1]).toMatchObject({ name: "reasoningSummary", value: { mode: "auto" }, when: "a reasoning effort is set" });
  });

  it("names every off switch as providerDefaults.<name> on both routes, with one spelling", async () => {
    for (const argv of [["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6"], ["anthropic.json"], ["openai.json", "--backend", "openai", "--model", "o4-mini"], ["openai.json"]]) {
      const text = await contract(argv);
      const names: string[] = JSON.parse(await contract([...argv, "--json"])).providerDefaults.defaults.map((entry: { name: string }) => entry.name);
      const lines = text.split("\n").filter((line) => line.startsWith("- ") && line.includes(" Turn off: "));
      // One default line per default, each naming its own switch, in the order --json lists them.
      expect(lines).toHaveLength(names.length);
      lines.forEach((line, index) => expect(line).toMatch(new RegExp(`Turn off: providerDefaults\\.${names[index]}: false(, or OMEGA_ANTHROPIC_SERVER_TOOLS=off)?$`)));
      expect(text).not.toContain("providerDefaults: {");
    }
  });

  it("--backend anthropic with --max-output-tokens keeps the provider defaults", async () => {
    const json = JSON.parse(await contract(["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6", "--max-output-tokens", "256", "--json"]));
    expect(names(json)).toEqual(["serverTools", "promptCacheTtl", "contextManagement"]);
  });

  it("--backend openai sends none of Anthropic's server tools and names OpenAI's defaults", async () => {
    const text = await contract(["openai.json", "--backend", "openai", "--model", "o4-mini"]);
    expect(text).toContain("Effective server tools: none\n");
    expect(text).toContain("Provider defaults for o4-mini:\n");
    expect(text).toContain("- Service tier: priority. Billed at OpenAI's priority rate, above the model's standard rate. Turn off: providerDefaults.serviceTier: false\n");
    expect(text).toContain("The providerDefaults.* switches are options of createProviderFromModel in code; the command line has no switch for these defaults.\n");
    const json = JSON.parse(await contract(["openai.json", "--backend", "openai", "--model", "o4-mini", "--json"]));
    expect(json.effectiveTools.serverTools).toEqual([]);
    expect(json.providerDefaults.provider).toBe("openai");
    expect(names(json)).toEqual(["serviceTier", "reasoningSummary"]);
    for (const entry of json.providerDefaults.defaults) expect(entry.cost).toMatch(/^[A-Z].+/);
  });

  it("gpt-4o-mini does not reason, so no reasoning summary is listed on either route", async () => {
    const backend = JSON.parse(await contract(["openai-mini.json", "--backend", "openai", "--model", "gpt-4o-mini", "--json"]));
    expect(backend.effectiveTools.serverTools).toEqual([]);
    expect(names(backend)).toEqual(["serviceTier"]);
    const spec = JSON.parse(await contract(["openai-mini.json", "--json"]));
    expect(names(spec)).toEqual(["serviceTier"]);
    expect(await contract(["openai-mini.json", "--backend", "openai", "--model", "gpt-4o-mini"])).not.toContain("Reasoning summary");
  });
});
