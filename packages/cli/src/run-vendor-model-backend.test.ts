import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A spec whose model is `vendor:model` needs a provider. `omega run` says which flag supplies one, `omega run --help`
// lists the flags, and `omega contract` resolves its provider from `--backend` the way `omega run` does.
describe("omega run and omega contract with a vendor:model spec", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => { await import("./index.js"); }, 60_000);
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-vendor-model-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    await writeFile("agent.json", JSON.stringify({ id: "a", name: "A", instructions: "Answer.", model: "anthropic:claude-sonnet-4-6", tools: [] }), "utf8");
  });
  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  async function omega(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: typeof process.exitCode; thrown: string }> {
    let stdout = "";
    let stderr = "";
    let thrown = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; });
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    return { stdout, stderr, exitCode: process.exitCode, thrown };
  }

  it("run without --backend names the flags that supply a provider, and exits 1", async () => {
    const result = await omega(["run", "--spec", "agent.json", "--input", "hi"]);
    expect(result.stderr).toContain("omega run: no provider for model anthropic:claude-sonnet-4-6; pass --backend anthropic --model claude-sonnet-4-6, or set the spec's model to echo for a local check.");
    expect(result.thrown).toBe("");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
  });

  it("run help lists --backend and --model", async () => {
    const result = await omega(["run", "--help"]);
    expect(result.stdout).toContain("--backend <vendor>");
    expect(result.stdout).toContain("--model <id>");
  });

  it("run of a spec the echo provider serves is unchanged", async () => {
    await writeFile("echo.json", JSON.stringify({ id: "e", name: "E", instructions: "Answer.", model: "echo", tools: [] }), "utf8");
    const result = await omega(["run", "--spec", "echo.json", "--input", "hi"]);
    expect(result.stdout).toContain("Echo: hi");
    // RC walk 3 R4: the one stderr line after a run says what ran and where to watch it step by step.
    expect(result.stderr).toBe("ran e (echo.json, model echo) · to run it in Studio and see each step: omega dev\n");
    expect(result.exitCode).toBeUndefined();
  });

  it("contract uses the provider --backend resolves", async () => {
    const result = await omega(["contract", "--spec", "agent.json", "--backend", "echo", "--json"]);
    const json = JSON.parse(result.stdout) as { provider: string; readiness: { runnable: boolean } };
    expect(json.provider).toBe("echo");
    expect(json.readiness.runnable).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it("contract refuses an unknown --backend name with exit code 2", async () => {
    const result = await omega(["contract", "--spec", "agent.json", "--backend", "opneai", "--json"]);
    expect(result.stderr).toContain("Provider unavailable");
    expect(result.exitCode).toBe(2);
  });

  it("contract without --backend reports the unresolved provider as before", async () => {
    const result = await omega(["contract", "--spec", "agent.json", "--json"]);
    const json = JSON.parse(result.stdout) as { provider: string; readiness: { runnable: boolean } };
    expect(json.provider).toBe("echo");
    expect(json.readiness.runnable).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it("contract without --backend names --backend first in the missing-provider hint (text and JSON)", async () => {
    for (const argv of [["contract", "--spec", "agent.json"], ["contract", "--spec", "agent.json", "--json"]]) {
      const result = await omega(argv);
      expect(result.exitCode).toBe(1);
      const hint = "pass --backend anthropic --model claude-sonnet-4-6";
      expect(result.stdout).toContain(hint);
      const lines = result.stdout.split("\n").filter((line) => line.includes("model.missing_provider") || line.includes("model.unresolved") || line.includes("No provider"));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        if (line.includes("createOmega") || line.includes("ProviderRegistry")) expect(line.indexOf("--backend")).toBeLessThan(Math.min(...["createOmega", "ProviderRegistry"].map((word) => line.includes(word) ? line.indexOf(word) : Infinity)));
      }
    }
  });
});
