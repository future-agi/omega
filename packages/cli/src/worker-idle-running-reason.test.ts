import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DurableRunController, OmegaRuntime, ProviderRegistry } from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { durableRunStoreFromPath } from "./run-stores.js";

/**
 * A worker killed with `kill -9` leaves its run `running`. A plain `omega worker` that drains nothing
 * then says, in its exit reason line, how many runs sit `running` and how many look stale, and its
 * `--json` receipt carries the same count with the `--recover-stale-after-ms` command under
 * `exit.stale` ({ code, cause, next }). These drive the real command in-process.
 */
describe("omega worker counts runs left running in its idle exit reason", { timeout: 30_000 }, () => {
  let tmp: string;
  let store: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-idle-running-"));
    store = path.join(tmp, "runs.json");
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("one stale run: the exit line counts it and the --json receipt carries the count and the command", async () => {
    const id = await leftRunning(store, { ageMs: 120_500, workerId: "worker-a" });
    const command = `omega worker --run-store ${shellWord(store)} --recover-stale-after-ms 15000`;

    const plain = await runCli(["worker", "--run-store", store]);
    expect(plain.code ?? 0).toBe(0);
    expect(exitLine(plain.stdout)).toBe("Exit 0: No queued run to drain; 1 run is running with no heartbeat for 2 min.");
    expect(plain.stdout).not.toContain("No run was available to drain.");
    expect(plain.stdout).toContain(`To take it over, run: ${command}`);

    process.exitCode = undefined;
    const json = await runCli(["worker", "--run-store", store, "--json"]);
    expect(json.code ?? 0).toBe(0);
    expect(json.json.exit.code).toBe(0);
    expect(json.json.exit.reason).toBe("No run was available to drain.");
    expect(json.json.exit.stale).toEqual({
      code: "WORKER_STALE_RUNNING_RUNS",
      cause: "No queued run to drain; 1 run is running with no heartbeat for 2 min.",
      next: `To take it over, run: ${command}`,
      running: 1,
      stale: 1,
      runId: id,
      recoverStaleAfterMs: 15_000,
      waitMs: 0,
      command
    });
  });

  it("one run with a fresh heartbeat: the exit line counts it and the --json receipt says how long to wait", async () => {
    const id = await leftRunning(store, { ageMs: 2_000, workerId: "worker-a" });
    const command = `omega worker --run-store ${shellWord(store)} --provider echo --recover-stale-after-ms 15000`;

    const plain = await runCli(["worker", "--run-store", store, "--provider", "echo"]);
    expect(exitLine(plain.stdout)).toMatch(/^Exit 0: No queued run to drain; 1 run is running; its last heartbeat was \d+ s ago\.$/);

    process.exitCode = undefined;
    const json = await runCli(["worker", "--run-store", store, "--provider", "echo", "--json"]);
    const stale = json.json.exit.stale;
    expect(stale).toMatchObject({ code: "WORKER_RUNNING_RUNS_NOT_STALE", running: 1, stale: 0, runId: id, recoverStaleAfterMs: 15_000, command });
    expect(stale.cause).toMatch(/^No queued run to drain; 1 run is running; its last heartbeat was \d+ s ago\.$/);
    expect(stale.next).toMatch(new RegExp(`^If that worker is dead, run this in \\d+ s to take it over: ${escape(command)}$`));
    expect(stale.waitMs).toBeGreaterThan(0);
    expect(stale.waitMs).toBeLessThanOrEqual(13_000);
  });

  it("two stale runs and one fresh: the exit line and --json count all three and the two stale", async () => {
    await leftRunning(store, { ageMs: 1_000, workerId: "worker-c" });
    const first = await leftRunning(store, { ageMs: 60_500, workerId: "worker-b" });
    await leftRunning(store, { ageMs: 180_500, workerId: "worker-a" });

    const plain = await runCli(["worker", "--run-store", store]);
    expect(exitLine(plain.stdout)).toBe("Exit 0: No queued run to drain; 3 runs are running, 2 with no heartbeat for 15 s or more.");

    process.exitCode = undefined;
    const json = await runCli(["worker", "--run-store", store, "--json"]);
    expect(json.json.exit.stale).toMatchObject({ code: "WORKER_STALE_RUNNING_RUNS", running: 3, stale: 2, runId: first, recoverStaleAfterMs: 15_000 });
  });

  it("a threshold the run has not reached: the --json command keeps that threshold", async () => {
    await leftRunning(store, { ageMs: 120_500, workerId: "worker-a" });

    const plain = await runCli(["worker", "--run-store", store, "--recover-stale-after-ms", "600000"]);
    expect(exitLine(plain.stdout)).toBe("Exit 0: No queued run to drain; 1 run is running; its last heartbeat was 2 min ago.");

    process.exitCode = undefined;
    const json = await runCli(["worker", "--run-store", store, "--recover-stale-after-ms", "600000", "--json"]);
    expect(json.json.exit.stale).toMatchObject({
      code: "WORKER_RUNNING_RUNS_NOT_STALE",
      running: 1,
      stale: 0,
      recoverStaleAfterMs: 600_000,
      command: `omega worker --run-store ${shellWord(store)} --recover-stale-after-ms 600000`
    });
    expect(json.json.exit.stale.waitMs).toBeGreaterThan(470_000);
  });

  it("--fail-on-idle with a stale run: exit 1, and the exit line keeps the flag and counts the run", async () => {
    await leftRunning(store, { ageMs: 120_500, workerId: "worker-a" });

    const plain = await runCli(["worker", "--run-store", store, "--fail-on-idle"]);
    expect(plain.code).toBe(1);
    expect(exitLine(plain.stdout)).toBe("Exit 1: No queued run to drain (--fail-on-idle); 1 run is running with no heartbeat for 2 min.");

    process.exitCode = undefined;
    const json = await runCli(["worker", "--run-store", store, "--fail-on-idle", "--json"]);
    expect(json.code).toBe(1);
    expect(json.json.exit.reason).toBe("No run was available to drain (--fail-on-idle).");
    expect(json.json.exit.stale).toMatchObject({ code: "WORKER_STALE_RUNNING_RUNS", running: 1, stale: 1 });
  });

  it("an empty store keeps the plain idle reason and carries no stale block", async () => {
    const plain = await runCli(["worker", "--run-store", store]);
    expect(exitLine(plain.stdout)).toBe("Exit 0: No run was available to drain.");

    process.exitCode = undefined;
    const json = await runCli(["worker", "--run-store", store, "--json"]);
    expect(json.json.exit).toEqual({ code: 0, reason: "No run was available to drain.", failedRunIds: [] });
  });
});

/** Submit a run and claim it at a clock `ageMs` in the past: a worker that claimed it then and was killed. */
async function leftRunning(store: string, options: { readonly ageMs: number; readonly workerId?: string }): Promise<string> {
  const runs = await durableRunStoreFromPath(store);
  const controller = new DurableRunController({ runtime: new OmegaRuntime({ providers: new ProviderRegistry() }), store: runs });
  const agent = { id: "greeter", name: "Greeter", instructions: "Echo.", model: "echo" };
  const run = await controller.submit(agent, { input: "Say hello." });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() - options.ageMs);
    await controller.claim(run.id, options.workerId !== undefined ? { workerId: options.workerId } : {});
  } finally {
    vi.useRealTimers();
  }
  return run.id;
}

function exitLine(stdout: string): string | undefined {
  return stdout.split("\n").find((line) => line.startsWith("Exit "));
}

/** The quoting the printed command uses for one argument. */
function shellWord(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function runCli(argv: string[], deadlineMs = 10_000): Promise<{ code: number | undefined; stdout: string; json: any }> {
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
