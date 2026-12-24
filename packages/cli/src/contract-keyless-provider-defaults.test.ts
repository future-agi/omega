import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// `omega contract --backend <vendor>` reads out the provider defaults before a key is set. The readout carries one warning
// line and keeps the exit code of the verdict: 0 for a spec that can run, 1 for a spec blocked for another reason.
describe("omega contract --backend without an API key", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => { await import("./index.js"); }, 180_000);
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-contract-keyless-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OMEGA_OPENAI_MODEL", "");
    vi.stubEnv("OMEGA_ANTHROPIC_MODEL", "");
    vi.stubEnv("COHERE_API_KEY", "");
    vi.stubEnv("CO_API_KEY", "");
    vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "");
    const base = { id: "a", name: "A", instructions: "Answer.", toolAccess: "all" };
    await writeFile("anthropic.json", JSON.stringify({ ...base, model: "anthropic:claude-sonnet-4-6" }), "utf8");
    await writeFile("openai.json", JSON.stringify({ ...base, model: "openai:o4-mini" }), "utf8");
    await writeFile("blocked.json", JSON.stringify({ id: "a", name: "A", instructions: "Answer.", model: "anthropic:claude-sonnet-4-6", tools: ["no_such_tool"] }), "utf8");
  });
  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  async function contract(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | string | null | undefined }> {
    let stdout = "";
    let stderr = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; });
    try {
      const { main } = await import("./index.js");
      await main(["contract", "--spec", ...argv]);
    } finally {
      vi.restoreAllMocks();
    }
    return { stdout, stderr, exitCode: process.exitCode };
  }

  const WARNING = "No API key for anthropic: a run would stop here. Set ANTHROPIC_API_KEY to run.";

  it("prints the Anthropic defaults with one warning line and exits 0", async () => {
    const { stdout, stderr, exitCode } = await contract(["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6"]);
    expect(exitCode ?? 0).toBe(0);
    expect(stderr).not.toContain("Provider unavailable");
    expect(stdout).toContain("Effective server tools: web_search, web_fetch\n");
    expect(stdout).toContain("Provider defaults for claude-sonnet-4-6:\n");
    expect(stdout).toContain("- Prompt-cache TTL: 1h. One-hour cache writes cost twice the input rate. Turn off: providerDefaults.promptCacheTtl: false\n");
    expect(stdout.split(WARNING)).toHaveLength(2);
    expect(stdout.trimEnd().endsWith(WARNING)).toBe(true);
  });

  it("names OpenAI's key variable for an OpenAI backend", async () => {
    const { stdout, exitCode } = await contract(["openai.json", "--backend", "openai", "--model", "o4-mini"]);
    expect(exitCode ?? 0).toBe(0);
    expect(stdout).toContain("- Reasoning summary: auto, when a reasoning effort is set.");
    expect(stdout).not.toContain("Service tier");
    expect(stdout.trimEnd().endsWith("No API key for openai: a run would stop here. Set OPENAI_API_KEY to run.")).toBe(true);
  });

  it("reads out the defaults of the vendor's default model when --model is left out", async () => {
    const { stdout, exitCode } = await contract(["anthropic.json", "--backend", "anthropic"]);
    expect(exitCode ?? 0).toBe(0);
    expect(stdout).toContain("Provider defaults for claude-opus-5-6:\n");
    expect(stdout).toContain(WARNING);
  });

  it("reads the model from OMEGA_<VENDOR>_MODEL when --model is left out, as a keyed run does", async () => {
    vi.stubEnv("OMEGA_OPENAI_MODEL", "o4-mini");
    const { stdout, exitCode } = await contract(["openai.json", "--backend", "openai"]);
    expect(exitCode ?? 0).toBe(0);
    expect(stdout).toContain("Provider defaults for o4-mini:\n");
    expect(stdout).toContain("- Reasoning summary: auto, when a reasoning effort is set.");
    // --model wins over the variable.
    const explicit = await contract(["openai.json", "--backend", "openai", "--model", "gpt-4o", "--json"]);
    expect(JSON.parse(explicit.stdout).providerDefaults.model).toBe("gpt-4o");
  });

  it("resolves a model alias as a keyed run does, from --model or OMEGA_<VENDOR>_MODEL", async () => {
    const flag = JSON.parse((await contract(["anthropic.json", "--backend", "anthropic", "--model", "opus", "--json"])).stdout);
    expect(flag.providerDefaults.model).toBe("claude-opus-5-6");
    vi.stubEnv("OMEGA_ANTHROPIC_MODEL", "opus");
    const variable = JSON.parse((await contract(["anthropic.json", "--backend", "anthropic", "--json"])).stdout);
    expect(variable.providerDefaults.model).toBe("claude-opus-5-6");
  });

  it("a native vendor name typed in another case reads out the same way", async () => {
    const { stdout, stderr, exitCode } = await contract(["anthropic.json", "--backend", "Cohere", "--model", "command-r-plus"]);
    expect(stderr).not.toContain("Provider unavailable");
    expect(exitCode ?? 0).toBe(0);
    expect(stdout).toContain("No API key for cohere: a run would stop here.");
  });

  it("a native vendor such as cohere with no key reads out with the same warning line and the verdict's exit code", async () => {
    const { stdout, stderr, exitCode } = await contract(["anthropic.json", "--backend", "cohere", "--model", "command-r-plus"]);
    expect(stderr).not.toContain("Provider unavailable");
    expect(exitCode ?? 0).toBe(0);
    expect(stdout.trimEnd().endsWith("No API key for cohere: a run would stop here. Set COHERE_API_KEY or CO_API_KEY to run.")).toBe(true);
    const json = JSON.parse((await contract(["anthropic.json", "--backend", "cohere", "--model", "command-r-plus", "--json"])).stdout);
    expect(json.warnings).toEqual([{ code: "missing_api_key", vendor: "cohere", env: "COHERE_API_KEY", message: "No API key for cohere: a run would stop here. Set COHERE_API_KEY or CO_API_KEY to run." }]);
    const blocked = await contract(["blocked.json", "--backend", "cohere", "--model", "command-r-plus"]);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout).toContain("No API key for cohere");
  });

  it("--json carries the readout and a structured warning, and stays one JSON document", async () => {
    const { stdout, exitCode } = await contract(["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6", "--json"]);
    expect(exitCode ?? 0).toBe(0);
    const json = JSON.parse(stdout);
    expect(json.providerDefaults.provider).toBe("anthropic");
    expect(json.effectiveTools.serverTools).toEqual(["web_search", "web_fetch"]);
    expect(json.warnings).toEqual([{ code: "missing_api_key", vendor: "anthropic", env: "ANTHROPIC_API_KEY", message: WARNING }]);
  });

  it("keeps exit 1 when the spec is blocked for another reason, and still prints the readout and the warning", async () => {
    const { stdout, exitCode } = await contract(["blocked.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6"]);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("Provider defaults for claude-sonnet-4-6:\n");
    expect(stdout).toContain("Runnable: no");
    expect(stdout).toContain(WARNING);
  });

  it("with a key set there is no warning", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-synthetic-0000");
    const { stdout, exitCode } = await contract(["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6"]);
    expect(exitCode ?? 0).toBe(0);
    expect(stdout).not.toContain("No API key");
    expect(JSON.parse((await contract(["anthropic.json", "--backend", "anthropic", "--model", "claude-sonnet-4-6", "--json"])).stdout).warnings).toEqual([]);
  });

  it("an unknown backend name still exits 2 with no readout, and a bad option still exits 1", async () => {
    const unknown = await contract(["anthropic.json", "--backend", "nope"]);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stdout).not.toContain("Provider defaults");
    const bad = await contract(["anthropic.json", "--backend", "anthropic", "--max-output-tokens", "abc"]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout).not.toContain("No API key");
  });
});
