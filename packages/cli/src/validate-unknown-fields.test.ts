import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `omega validate` reports a top-level field the AgentSpec does not have (a misspelt `handofs`) as a
 * warning: printed in the text output, listed under `warnings` in `--json`, and the spec stays valid.
 */
describe("omega validate warns about unknown spec fields", { timeout: 20_000 }, () => {
  let tmp: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-validate-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    await writeFile(
      path.join(tmp, "omega.agent.json"),
      JSON.stringify({ id: "support", name: "Support", instructions: "Help.", model: "echo", tools: [], handofs: ["billing"], toolConcurrency: 2 })
    );
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("prints the warning and still passes", async () => {
    const result = await runCli(["validate", "omega.agent.json"]);
    expect(result.code ?? 0).toBe(0);
    expect(result.stdout).toContain("AgentSpec valid: omega.agent.json");
    expect(result.stdout).toContain("Warning: $.handofs is not an AgentSpec field and is ignored at run time.");
    expect(result.stdout).not.toContain("toolConcurrency");
  });

  it("lists the warning in --json", async () => {
    const result = await runCli(["validate", "omega.agent.json", "--json"]);
    const parsed = JSON.parse(result.stdout) as { ok: boolean; warnings?: Array<{ path: string }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.warnings?.map((warning) => warning.path)).toEqual(["$.handofs"]);
  });

  it.each([
    {
      label: "uses the default spec with leading --json",
      args: ["--json"],
      warnings: ["$.handofs"],
      capabilities: false
    },
    {
      label: "uses a positional spec after leading --json",
      args: ["--json", "custom.agent.json"],
      warnings: [],
      capabilities: false
    },
    {
      label: "skips a leading capabilities option and its value for the default spec",
      args: ["--capabilities", "capabilities.json", "--json"],
      warnings: ["$.handofs"],
      capabilities: true
    },
    {
      label: "skips a leading capabilities option and its value for a positional spec",
      args: ["--capabilities", "capabilities.json", "--json", "custom.agent.json"],
      warnings: [],
      capabilities: true
    }
  ])("$label", async ({ args, warnings, capabilities }) => {
    await writeFile(
      path.join(tmp, "custom.agent.json"),
      JSON.stringify({ id: "custom", name: "Custom", instructions: "Help.", model: "echo", tools: [] })
    );
    await writeFile(path.join(tmp, "capabilities.json"), JSON.stringify({ tools: [], skills: [] }));
    const result = await runCli(["validate", ...args]);
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      warnings?: Array<{ path: string }>;
      capabilities: { projectCapabilities: string | null };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.warnings?.map((warning) => warning.path) ?? []).toEqual(warnings);
    expect(parsed.capabilities.projectCapabilities).toBe(capabilities ? path.join(tmp, "capabilities.json") : null);
  });

  it("keeps explicit --spec ahead of a positional filename and leading --json", async () => {
    await writeFile(
      path.join(tmp, "custom.agent.json"),
      JSON.stringify({ id: "custom", name: "Custom", instructions: "Help.", model: "echo", tools: [] })
    );
    const result = await runCli(["validate", "--json", "missing.agent.json", "--spec", "custom.agent.json"]);
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout) as { ok: boolean; warnings?: Array<{ path: string }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.warnings ?? []).toEqual([]);
  });

  // F-L07-04: an app or workflow run with more than one agent offers an agent without a
  // `tools` key no tools, so `omega validate` says so for a spec file that has no `tools` key.
  it("warns about a spec with no tools key, and not about \"tools\": \"all\"", async () => {
    await writeFile(path.join(tmp, "toolless.agent.json"), JSON.stringify({ id: "faq", name: "FAQ", instructions: "Answer.", model: "echo" }));
    await writeFile(path.join(tmp, "all.agent.json"), JSON.stringify({ id: "faq", name: "FAQ", instructions: "Answer.", model: "echo", tools: "all" }));
    const text = await runCli(["validate", "toolless.agent.json"]);
    expect(text.code ?? 0).toBe(0);
    expect(text.stdout).toContain("Warning: $.tools is absent: a run of this agent alone offers it every registered tool, but an app or workflow run with more than one agent offers it none.");
    const json = JSON.parse((await runCli(["validate", "toolless.agent.json", "--json"])).stdout) as { ok: boolean; warnings?: Array<{ path: string }> };
    expect(json.ok).toBe(true);
    expect(json.warnings?.map((warning) => warning.path)).toEqual(["$.tools"]);
    const all = JSON.parse((await runCli(["validate", "all.agent.json", "--json"])).stdout) as { ok: boolean; warnings?: unknown[] };
    expect(all.ok).toBe(true);
    expect(all.warnings ?? []).toEqual([]);
  });
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  try {
    const { main } = await import("./index.js");
    await main(argv);
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
