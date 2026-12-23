import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { installNetworkGuard } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initCommand } from "./init-command.js";

// Walk 2 grade, S4 (run 3.75): `omega run` answered ("Echo: hello from the walk") and printed no next step. It now
// adds one stderr line after the answer: what ran, from which spec, on which model, and where to run it with each step
// shown (Studio). A plain run is held in memory and saves no run id, so the line names Studio, not an id. stdout is the
// answer alone, as before; under --json nothing is added; a --durable run already prints its id on stdout.

describe("omega run says what ran and where to go next (walk 2 S4)", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;

  beforeAll(async () => {
    installNetworkGuard();
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), "omega-run-hint-")));
    prevCwd = process.cwd();
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OMEGA_MODEL_API_KEY", "OMEGA_MODEL_BASE_URL"]) vi.stubEnv(key, "");
  });
  afterEach(async () => {
    process.chdir(prevCwd);
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  /** `omega init demo --model echo`, then the shell in the project, as the walk did. */
  async function demoProject(): Promise<void> {
    const project = path.join(tmp, "demo");
    expect(await initCommand([project, "--model", "echo"], { stdout: { write: () => undefined }, pnpmVersion: () => "10.12.1" })).toBe(0);
    process.chdir(project);
  }

  it("stdout is the answer alone; stderr ends with one line naming the agent, spec, model and Studio", async () => {
    await demoProject();
    const r = await runCli(["run", "--spec", "omega.agent.json", "--input", "hello from the walk"]);
    expect(r.code ?? 0).toBe(0);
    expect(r.stdout).toBe("Echo: hello from the walk\n");
    expect(r.stderr).toBe("ran demo (omega.agent.json, model echo) · to run it in Studio and see each step: omega dev\n");
  });

  it("with no --input: the default-input line first, then the same one line", async () => {
    await demoProject();
    const r = await runCli(["run", "--spec", "omega.agent.json"]);
    expect(r.code ?? 0).toBe(0);
    expect(r.stdout).toBe("Echo: hello\n");
    expect(r.stderr.split("\n")).toEqual([
      "omega run: no --input given; using the default input \"hello\"",
      "ran demo (omega.agent.json, model echo) · to run it in Studio and see each step: omega dev",
      ""
    ]);
  });

  // RC walk 3 grade, R4: a --spec that names a missing file, in a folder that has omega.agent.json, ends its error with
  // the command that works here.
  it("a missing --spec in a folder with omega.agent.json: the error ends with the omega run command for that file", async () => {
    await demoProject();
    const r = await runCli(["run", "--spec", "agent.json", "--input", "hi"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("omega run: cannot read the agent spec agent.json: no such file.");
    expect(r.stderr.trimEnd().endsWith("This folder has omega.agent.json: omega run --spec omega.agent.json --input \"...\"")).toBe(true);
  });

  it("control: a missing --spec in a folder without omega.agent.json has no such hint", async () => {
    process.chdir(tmp);
    const r = await runCli(["run", "--spec", "agent.json", "--input", "hi"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("omega run: cannot read the agent spec agent.json: no such file.");
    expect(r.stderr).not.toContain("This folder has");
  });

  it("omega run in a folder that is no agent project: the error ends with how to create one, and with chat", async () => {
    process.chdir(tmp);
    const r = await runCli(["run"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(
      "omega run: cannot read the agent spec omega.agent.json: no such file. Pass --spec <file> (default omega.agent.json). " +
        "This folder has no agent project. To create one, type: omega init my-agent. To chat without one, type: omega chat\n"
    );
  });

  it("--durable: stdout names the run id as before, and the Studio line is not added", async () => {
    await demoProject();
    const r = await runCli(["run", "--spec", "omega.agent.json", "--input", "hi", "--durable"]);
    expect(r.code ?? 0).toBe(0);
    expect(r.stdout).toMatch(/^Echo: hi\nDurable run: \S+\nRun store: \.omega\/runs\.json\n$/u);
    expect(r.stderr).not.toContain("ran demo");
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
  const exitBefore = process.exitCode;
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
    process.exitCode = exitBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
