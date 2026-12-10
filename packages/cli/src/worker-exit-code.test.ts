import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WORKER_EXIT_IDLE,
  WORKER_EXIT_OK,
  WORKER_EXIT_RUN_FAILED,
  workerExitCodeHelp,
  workerExitVerdict
} from "./worker-exit-code.js";

describe("omega worker exit-code contract (OMEGA-QA-013)", () => {
  it("a drained run that FAILED makes the process exit non-zero and names the run", () => {
    const verdict = workerExitVerdict({
      runs: [{ id: "durable_run_1", status: "failed", error: "Agent contract blocked" }],
      dispatched: 1,
      failOnIdle: false
    });
    expect(verdict.code).toBe(WORKER_EXIT_RUN_FAILED);
    expect(verdict.code).not.toBe(0);
    expect(verdict.failedRunIds).toEqual(["durable_run_1"]);
    expect(verdict.reason).toContain("durable_run_1");
  });

  it("a drained run that succeeded exits 0", () => {
    const verdict = workerExitVerdict({
      runs: [{ id: "durable_run_1", status: "succeeded" }],
      dispatched: 1,
      failOnIdle: false
    });
    expect(verdict.code).toBe(WORKER_EXIT_OK);
    expect(verdict.failedRunIds).toEqual([]);
  });

  it("idle stays 0 by default and becomes 1 only under --fail-on-idle", () => {
    expect(workerExitVerdict({ runs: [], dispatched: 0, failOnIdle: false }).code).toBe(WORKER_EXIT_OK);
    expect(workerExitVerdict({ runs: [], dispatched: 0, failOnIdle: true }).code).toBe(WORKER_EXIT_IDLE);
  });

  it("a failure outranks idleness — the more specific truth wins", () => {
    const verdict = workerExitVerdict({
      runs: [{ id: "r1", status: "failed" }],
      dispatched: 1,
      failOnIdle: true
    });
    expect(verdict.code).toBe(WORKER_EXIT_RUN_FAILED);
  });

  it("counts every failed run, and mixed outcomes still fail", () => {
    const verdict = workerExitVerdict({
      runs: [{ id: "a", status: "succeeded" }, { id: "b", status: "failed" }, { id: "c", status: "failed" }],
      dispatched: 3,
      failOnIdle: false
    });
    expect(verdict.code).toBe(WORKER_EXIT_RUN_FAILED);
    expect(verdict.failedRunIds).toEqual(["b", "c"]);
  });

  it("a run without an id is still reported by position, never dropped", () => {
    const verdict = workerExitVerdict({ runs: [{ status: "failed" }], dispatched: 1, failOnIdle: false });
    expect(verdict.failedRunIds).toEqual(["run[0]"]);
  });

  it("the documented help table lists every code the verdict can return", () => {
    const help = workerExitCodeHelp().join("\n");
    for (const code of [WORKER_EXIT_OK, WORKER_EXIT_IDLE, WORKER_EXIT_RUN_FAILED]) {
      expect(help).toContain(`  ${code}  `);
    }
  });
});

/**
 * `omega worker` STOPS WHEN IT SHOULD (F-005 / MZ-01, WD-17).
 *
 * A one-shot worker (no --watch) used to set --max-runs 1 and no idle timeout, and the durable
 * worker loop only breaks on an empty poll when BOTH are unset — so a worker with fewer queued runs
 * than --max-runs (including the bare `omega worker` on an empty store) polled forever and never
 * printed a receipt, which made --fail-on-idle unreachable. --watch had the inverse defect: with
 * neither limit set it exited on the first empty poll. These drive the real command in-process, with
 * a deadline, so a hang is a red test rather than a stuck run.
 */
describe("omega worker stop conditions (F-005)", { timeout: 20_000 }, () => {
  let tmp: string;
  let previousExitCode: typeof process.exitCode;

  // Loading the CLI is the slow part (seconds, cold); keep it out of every test's own budget.
  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-stop-"));
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("a bare worker on an empty store exits 0 at the first empty poll with a receipt", async () => {
    const store = path.join(tmp, "runs.json");
    const { code, json } = await runWorkerCli(["worker", "--run-store", store, "--poll-ms", "50", "--json"]);
    expect(code ?? 0).toBe(WORKER_EXIT_OK);
    expect(json.worker).toMatchObject({ dispatched: 0, stoppedReason: "idle" });
    expect(json.worker.idlePolls).toBeLessThanOrEqual(2);
    expect(json.exit).toMatchObject({ code: WORKER_EXIT_OK });
  });

  it("--fail-on-idle on an empty store exits 1", async () => {
    const store = path.join(tmp, "runs.json");
    const { code, json } = await runWorkerCli(["worker", "--run-store", store, "--poll-ms", "50", "--fail-on-idle", "--json"]);
    expect(code).toBe(WORKER_EXIT_IDLE);
    expect(json.exit).toMatchObject({ code: WORKER_EXIT_IDLE });
  });

  it("one queued run with --max-runs 2 is drained, then the worker exits 0", async () => {
    const store = path.join(tmp, "runs.json");
    const spec = path.join(tmp, "omega.agent.json");
    await writeFile(spec, `${JSON.stringify({ id: "greeter", name: "Greeter", instructions: "Echo.", model: "echo" })}\n`, "utf8");
    await runWorkerCli(["run", "--spec", spec, "--input", "x", "--durable", "--queued", "--run-store", store, "--json"]);
    process.exitCode = undefined;

    const { code, json } = await runWorkerCli(["worker", "--run-store", store, "--max-runs", "2", "--poll-ms", "50", "--json"]);
    expect(code ?? 0).toBe(WORKER_EXIT_OK);
    expect(json.worker).toMatchObject({ dispatched: 1, stoppedReason: "idle" });
    expect(json.worker.runs).toEqual([expect.objectContaining({ status: "succeeded" })]);
  });

  it("--watch keeps polling an empty store instead of exiting on the first empty poll", async () => {
    const store = path.join(tmp, "runs.json");
    await writeFile(store, "[]\n", "utf8");
    let settled = false;
    const running = runWorkerCli(["worker", "--run-store", store, "--watch", "--poll-ms", "50", "--json"], 10_000);
    running.then(() => { settled = true; }, () => { settled = true; });
    await sleep(400);
    expect(settled).toBe(false);
    // End the loop the only way a watching worker ends without a limit: its next poll fails.
    await writeFile(store, "{ not json", "utf8");
    await expect(running).rejects.toThrow();
  });

  it("--watch --idle-timeout-ms 300 stops with idle-timeout", async () => {
    const store = path.join(tmp, "runs.json");
    const { code, json } = await runWorkerCli([
      "worker", "--run-store", store, "--watch", "--idle-timeout-ms", "300", "--poll-ms", "50", "--json"
    ]);
    expect(code ?? 0).toBe(WORKER_EXIT_OK);
    expect(json.worker).toMatchObject({ dispatched: 0, stoppedReason: "idle-timeout" });
    expect(json.worker.durationMs).toBeGreaterThanOrEqual(300);
  });

  it("a bare remote worker (--server) on an empty queue exits 0 at the first empty poll", async () => {
    const server = await emptyClaimServer();
    try {
      const { code, json } = await runWorkerCli(["worker", "--server", server.url, "--poll-ms", "50", "--json"]);
      expect(code ?? 0).toBe(WORKER_EXIT_OK);
      expect(json.worker).toMatchObject({ dispatched: 0, stoppedReason: "idle" });
      expect(server.claims()).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("a remote --watch worker keeps claiming an empty queue", async () => {
    const server = await emptyClaimServer();
    let settled = false;
    const running = runWorkerCli(["worker", "--server", server.url, "--watch", "--poll-ms", "50", "--json"], 10_000);
    running.then(() => { settled = true; }, () => { settled = true; });
    try {
      await sleep(400);
      expect(settled).toBe(false);
      expect(server.claims()).toBeGreaterThan(1);
    } finally {
      // Closing the server makes the next claim fail, which is what ends a limitless watch.
      await server.close();
      await running.catch(() => undefined);
    }
  });

  it("the usage line lists every flag the worker reads (WD-17)", async () => {
    const { stdout } = await runWorkerCli(["worker", "--help"]);
    for (const flag of [
      "--recover-stale-after-ms",
      "--poll-ms",
      "--worker-id",
      "--provider",
      "--provider-id",
      "--base-url",
      "--model",
      "--api-key-env",
      "--max-turns"
    ]) {
      expect(stdout).toContain(flag);
    }
  });
});

async function runWorkerCli(argv: string[], deadlineMs = 3_000): Promise<{ code: number | undefined; stdout: string; json: any }> {
  let stdout = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const { main } = await import("./index.js");
    await Promise.race([
      main(argv),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`omega ${argv[0]} did not exit within ${deadlineMs}ms`)), deadlineMs);
      })
    ]);
    const code = process.exitCode === undefined ? undefined : Number(process.exitCode);
    let json: any;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
    return { code, stdout, json };
  } finally {
    clearTimeout(timer);
    write.mockRestore();
  }
}

async function emptyClaimServer(): Promise<{ url: string; claims: () => number; close: () => Promise<void> }> {
  let claims = 0;
  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/runs/claim-next") {
      claims += 1;
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ record: null }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    claims: () => claims,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
