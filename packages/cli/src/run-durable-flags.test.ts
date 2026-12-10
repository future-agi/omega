import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableRunClaimError, DurableRunController, OmegaRuntime, Retryable } from "@omega/core";
import type { DurableRunDispatchOptions, DurableRunRecord } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { readStoreFile } from "../../../scripts/lib/store-text.mjs";

/**
 * `omega run --durable` flag limits and exits: `--retries` and `--retry-backoff-ms` take bounded values, a run
 * another worker takes while this process waits to retry it is not a successful `omega run`, and `--mcp` with
 * `--no-mcp` is a flag refusal (exit 2) like the other flag errors. Every case goes through `main`.
 */
installNetworkGuard();

type StoredRun = { id: string; status: string; metadata?: Record<string, unknown> };

describe("omega run --durable flag limits and exits", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;
  let prevExit: typeof process.exitCode;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-run-durable-flags-"));
    prevCwd = process.cwd();
    process.chdir(tmp);
    prevExit = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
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
    const out = vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => ((stdout += c.toString()), true));
    const err = vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => ((stderr += c.toString()), true));
    const { main } = await import("./index.js");
    try {
      await main(args);
    } catch (error) {
      // The binary's entry point prints a thrown error and exits 1; in-process that is the throw.
      stderr += String(error);
      process.exitCode = 1;
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    const code = process.exitCode === undefined ? 0 : Number(process.exitCode);
    process.exitCode = undefined;
    return { code, stdout, stderr };
  }

  async function onlyRun(): Promise<StoredRun> {
    const runs = JSON.parse(await readStoreFile("runs.json")) as StoredRun[];
    expect(runs).toHaveLength(1);
    return runs[0]!;
  }

  /** A refusal: exit 2, exactly `line` among the `omega run:` lines, nothing run, no run store file. */
  async function expectRefused(flags: readonly string[], line: string): Promise<void> {
    const runtimeRun = vi.spyOn(OmegaRuntime.prototype, "run");
    const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", ...flags, "--run-store", "runs.json"]);
    expect(run.code).toBe(2);
    expect(run.stderr.split("\n").filter((text) => text.startsWith("omega run:"))).toEqual([line]);
    expect(run.stdout).not.toContain("Durable run:");
    expect(run.stdout).not.toContain("Echo: hi");
    expect(runtimeRun).not.toHaveBeenCalled();
    expect(existsSync("runs.json")).toBe(false);
    expect(existsSync(path.join(".omega", "runs.json"))).toBe(false);
  }

  it("--retries above the cap is refused with one omega run: line", async () => {
    await expectRefused(["--durable", "--queued", "--retries", "11"], "omega run: --retries takes at most 10 further attempts (got 11).");
    await expectRefused(["--durable", "--queued", "--retries", "99999999999"], "omega run: --retries takes at most 10 further attempts (got 99999999999).");
  });

  it("--retry-backoff-ms above the cap is refused", async () => {
    await expectRefused(
      ["--durable", "--queued", "--retries", "1", "--retry-backoff-ms", "600001"],
      "omega run: --retry-backoff-ms takes at most 600000 milliseconds (got 600001)."
    );
  });

  it("guard: --retries 10 --retry-backoff-ms 600000 (each cap itself) is stored as given", async () => {
    const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable", "--queued", "--retries", "10", "--retry-backoff-ms", "600000", "--run-store", "runs.json"]);
    expect(run.code).toBe(0);
    const record = await onlyRun();
    expect(record.status).toBe("queued");
    expect(record.metadata?.durableRunRetry).toMatchObject({ maxAttempts: 11, backoffMs: 600000, maxBackoffMs: 600000, attempt: 1 });
  });

  it("guard: no --retries flag stores no retry policy", async () => {
    const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable", "--queued", "--run-store", "runs.json"]);
    expect(run.code).toBe(0);
    const record = await onlyRun();
    expect(record.metadata !== undefined && Object.hasOwn(record.metadata, "durableRunRetry")).toBe(false);
  });

  /** The retry dispatch finds the run already claimed: another worker ran it to the end in the meantime. */
  function anotherWorkerTakesTheRetry(): { readonly calls: () => number } {
    vi.spyOn(OmegaRuntime.prototype, "run").mockRejectedValueOnce(new Retryable("transient"));
    const dispatch = DurableRunController.prototype.dispatch;
    let calls = 0;
    vi.spyOn(DurableRunController.prototype, "dispatch").mockImplementation(async function (
      this: DurableRunController,
      id: string,
      options?: DurableRunDispatchOptions
    ): Promise<DurableRunRecord> {
      calls += 1;
      if (calls === 1) return dispatch.call(this, id, options);
      const other = await dispatch.call(this, id, { workerId: "another-worker" });
      throw new DurableRunClaimError(id, other.status);
    });
    return { calls: () => calls };
  }

  it("a run taken by another worker during the wait exits non-zero", async () => {
    const taken = anotherWorkerTakesTheRetry();
    const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable", "--retries", "1", "--retry-backoff-ms", "0", "--run-store", "runs.json"]);
    expect(taken.calls()).toBe(2);
    expect(run.stderr).toMatch(/^omega run: another worker took durable run durable_run_\S+ while this process waited to retry it \(status succeeded\)\.$/m);
    expect(run.stdout).toMatch(/Durable run: durable_run_/);
    expect((await onlyRun()).status).toBe("succeeded");
    expect(run.code).toBe(1);
  });

  it("with --json, a run taken by another worker during the wait exits 1 and prints the stored run", async () => {
    const taken = anotherWorkerTakesTheRetry();
    const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable", "--retries", "1", "--retry-backoff-ms", "0", "--run-store", "runs.json", "--json"]);
    expect(taken.calls()).toBe(2);
    expect(JSON.parse(run.stdout)).toMatchObject({ store: "runs.json", run: { status: "succeeded" } });
    expect(run.code).toBe(1);
  });

  it("--mcp config with --no-mcp exits 2 with one omega run: line", async () => {
    await expectRefused(["--mcp", "config", "--no-mcp"], "omega run: --mcp and --no-mcp cannot be used together.");
  });
});
