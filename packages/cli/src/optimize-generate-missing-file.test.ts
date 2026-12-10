import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

describe("omega optimize --generate missing held-out eval suite", { timeout: 60_000 }, () => {
  let tmp = "";
  let savedCwd = "";

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    savedCwd = process.cwd();
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-optimize-generate-missing-"));
    process.chdir(tmp);
    await writeFile("omega.agent.json", JSON.stringify({
      id: "order-desk",
      name: "Order desk",
      instructions: "Answer.",
      model: "echo",
      sandbox: { mode: "none" }
    }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "order-fit",
      cases: [
        { id: "names-order", input: "Where is order A-100?", judges: [{ kind: "output.contains", params: { text: "A-100" } }] }
      ]
    }));
  });

  afterEach(async () => {
    if (savedCwd) {
      process.chdir(savedCwd);
    }
    if (tmp) {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("names the missing held-out suite as written in the plan without ENOENT or an absolute path", async () => {
    await writeFile("omega.optimize.json", JSON.stringify({
      candidates: [{ id: "baseline", spec: "omega.agent.json" }],
      evalSuites: ["omega.eval.json"],
      heldOutEvalSuites: ["evals/missing.json"]
    }));

    const run = await runCli(["optimize", "--plan", "omega.optimize.json", "--generate", "--rounds", "1", "--candidates-per-round", "1"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("evals/missing.json");
    expect(run.stderr).toContain("not found");
    expect(run.stderr).not.toContain("ENOENT");
    expect(run.stderr).not.toContain(tmp);
    expect(run.stderr).not.toContain(process.cwd());
    expect(run.stderr).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("reports a held-out suite directory without EISDIR or an absolute path", async () => {
    await mkdir("evals/dir-suite", { recursive: true });
    await writeFile("omega.optimize.json", JSON.stringify({
      candidates: [{ id: "baseline", spec: "omega.agent.json" }],
      evalSuites: ["omega.eval.json"],
      heldOutEvalSuites: ["evals/dir-suite"]
    }));

    const run = await runCli(["optimize", "--plan", "omega.optimize.json", "--generate", "--rounds", "1", "--candidates-per-round", "1"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("evals/dir-suite");
    expect(run.stderr).toContain("it is a directory");
    expect(run.stderr).not.toContain("EISDIR");
    expect(run.stderr).not.toContain(tmp);
    expect(run.stderr).not.toContain(process.cwd());
    expect(run.stderr).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("reports invalid JSON in a held-out suite without quoting its body", async () => {
    await mkdir("evals", { recursive: true });
    await writeFile("evals/bad.json", "not-json-body-marker");
    await writeFile("omega.optimize.json", JSON.stringify({
      candidates: [{ id: "baseline", spec: "omega.agent.json" }],
      evalSuites: ["omega.eval.json"],
      heldOutEvalSuites: ["evals/bad.json"]
    }));

    const run = await runCli(["optimize", "--plan", "omega.optimize.json", "--generate", "--rounds", "1", "--candidates-per-round", "1"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("Held-out eval suite evals/bad.json is not valid JSON.");
    expect(run.stderr).not.toContain("not-json-body-marker");
    expect(run.stderr).not.toContain(tmp);
    expect(run.stderr).not.toContain(process.cwd());
    expect(run.stderr).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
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
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
