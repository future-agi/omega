import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// `omega contract` shows the tools a run offers the agent: function tools and provider server tools, without `deniedTools`.
describe("omega contract effective tools", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => { await import("./index.js"); }, 60_000);
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-contract-effective-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });
  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  async function contract(body: Record<string, unknown>, extra: string[] = []): Promise<string> {
    const file = path.join(tmp, "agent.json");
    await writeFile(file, JSON.stringify({ id: "a", name: "A", instructions: "Answer.", model: "echo", ...body }), "utf8");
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

  it("--json lists the server tools minus the denied ones", async () => {
    const json = JSON.parse(await contract({ tools: [], deniedTools: ["web_fetch"] }, ["--json"]));
    expect(json.effectiveTools).toEqual({ tools: [], serverTools: [], deniedTools: ["web_fetch"] });
    const open = JSON.parse(await contract({ toolAccess: "all", deniedTools: ["web_fetch"] }, ["--json"]));
    expect(open.effectiveTools.serverTools).toEqual(["web_search"]);
    expect(open.effectiveTools.deniedTools).toEqual(["web_fetch"]);
  });

  it("the text output has the effective and denied lines", async () => {
    const text = await contract({ toolAccess: "all", deniedTools: ["web_search"] });
    expect(text).toContain("Effective server tools: web_fetch");
    expect(text).toContain("Denied tools: web_search");
    expect(text).toContain("Effective tools: ");
  });
});
