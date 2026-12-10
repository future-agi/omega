import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installNetworkGuard } from "@omega/core/testing";

/**
 * `omega run --durable` reports the outcome of the run it made: a run that failed exits 1 and says why
 * on standard error, as the same run without `--durable` does. A queued run has not run, so it exits 0.
 */
installNetworkGuard();

describe("omega run --durable on a run that cannot start", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;
  let prevExit: typeof process.exitCode;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-run-durable-"));
    prevCwd = process.cwd();
    process.chdir(tmp);
    prevExit = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    await writeFile("blocked.json", JSON.stringify({ id: "a", name: "A", instructions: "x", model: "no-such-model" }));
    await writeFile("ok.json", JSON.stringify({ id: "b", name: "B", instructions: "x", model: "echo" }));
  });
  afterEach(async () => {
    process.chdir(prevCwd);
    process.exitCode = prevExit;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => ((stdout += c.toString()), true));
    vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => ((stderr += c.toString()), true));
    const { main } = await import("./index.js");
    try {
      await main(args);
    } catch (error) {
      // The binary's entry point prints a thrown error and exits 1; in-process that is the throw.
      stderr += String(error);
      process.exitCode = 1;
    }
    const code = process.exitCode === undefined ? 0 : Number(process.exitCode);
    process.exitCode = undefined;
    vi.restoreAllMocks();
    return { code, stdout, stderr };
  }

  it("exits 1 and names the reason, as the run without --durable does, and still records the failed run", async () => {
    const plain = await runCli(["run", "--spec", "blocked.json", "--input", "hi"]);
    expect(plain.code).toBe(1);
    const durable = await runCli(["run", "--spec", "blocked.json", "--input", "hi", "--durable"]);
    expect(durable.code).toBe(1);
    expect(durable.stderr).toMatch(/No provider is registered for model 'no-such-model'/);
    expect(durable.stdout).toMatch(/Durable run: durable_run_/);
    const listed = await runCli(["runs", "list"]);
    expect(listed.stdout).toMatch(/failed/);
  });

  it("--json reports the failure in the record and exits 1", async () => {
    const run = await runCli(["run", "--spec", "blocked.json", "--input", "hi", "--durable", "--json"]);
    expect(run.code).toBe(1);
    expect((JSON.parse(run.stdout) as { run: { status: string } }).run.status).toBe("failed");
  });

  it("a run that succeeds, and a run that is only queued, exit 0", async () => {
    const ok = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable"]);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("Echo: hi");
    const queued = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable", "--queued"]);
    expect(queued.code).toBe(0);
    expect(queued.stdout).toMatch(/Durable run: durable_run_/);
  });
});
