import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

describe("omega optimize missing plan or eval suite", { timeout: 60_000 }, () => {
  let tmp = "";
  let savedCwd = "";

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    savedCwd = process.cwd();
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-optimize-plan-missing-"));
    process.chdir(tmp);
    await writeFile("omega.agent.json", JSON.stringify({
      id: "order-desk",
      name: "Order desk",
      instructions: "Answer.",
      model: "echo",
      sandbox: { mode: "none" }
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

  it("names a missing optimization plan as given without ENOENT or an absolute path", async () => {
    const run = await runCli(["optimize", "--plan", "plans/missing.json"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("plans/missing.json");
    expect(run.stderr).toContain("not found");
    expect(run.stderr).not.toContain("ENOENT");
    expect(run.stderr).not.toContain(tmp);
    expect(run.stderr).not.toContain(process.cwd());
    expect(run.stderr).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("names a missing plan-listed eval suite as written without ENOENT or an absolute path", async () => {
    await writeFile("omega.optimize.json", JSON.stringify({
      candidates: [{ id: "baseline", spec: "omega.agent.json" }],
      evalSuites: ["evals/fit-missing.json"]
    }));

    const run = await runCli(["optimize", "--plan", "omega.optimize.json"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("evals/fit-missing.json");
    expect(run.stderr).toContain("not found");
    expect(run.stderr).not.toContain("ENOENT");
    expect(run.stderr).not.toContain(tmp);
    expect(run.stderr).not.toContain(process.cwd());
    expect(run.stderr).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("reports invalid JSON in an optimization plan without quoting its body", async () => {
    await mkdir("plans", { recursive: true });
    await writeFile("plans/bad.json", "{\"candidates\": [bad-marker");

    const run = await runCli(["optimize", "--plan", "plans/bad.json"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("Optimization plan plans/bad.json is not valid JSON.");
    expect(run.stderr).not.toContain("bad-marker");
    expect(run.stderr).not.toContain(tmp);
    expect(run.stderr).not.toContain(process.cwd());
    expect(run.stderr).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("names a missing plan-listed workflow eval suite as written without ENOENT or an absolute path", async () => {
    const example = JSON.parse(await readFile(fileURLToPath(new URL("../../../examples/omega.workflow.optimize.json", import.meta.url)), "utf8")) as {
      readonly candidates: readonly { readonly id: string; readonly workflow: unknown }[];
    };
    await writeFile("omega.workflow.optimize.json", JSON.stringify({
      candidates: [{ id: "baseline", workflow: example.candidates[0]!.workflow }],
      workflowEvalSuites: ["evals/workflow-missing.json"]
    }));

    const run = await runCli(["workflow", "optimize", "--plan", "omega.workflow.optimize.json"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("evals/workflow-missing.json");
    expect(run.stderr).toContain("not found");
    expect(run.stderr).not.toContain("ENOENT");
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
