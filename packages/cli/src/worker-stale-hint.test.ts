import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DurableRunController, OmegaRuntime, ProviderRegistry } from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { durableRunStoreFromPath } from "./run-stores.js";

/**
 * A worker killed with `kill -9` leaves its run `running`, and a plain `omega worker` finds nothing to
 * claim. The receipt names that run, how long ago its last heartbeat was, and the command that takes
 * it over with `--recover-stale-after-ms`. These drive the real command in-process.
 */
describe("omega worker points to --recover-stale-after-ms for a run left running", { timeout: 30_000 }, () => {
  let tmp: string;
  let store: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-stale-hint-"));
    store = path.join(tmp, "runs.json");
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("a run whose heartbeat is 2 min old: the receipt names it, its age and the command, and that command drains it", async () => {
    const id = await leftRunning(store, { ageMs: 120_500, workerId: "worker-a" });

    const plain = await runCli(["worker", "--run-store", store]);
    expect(plain.code ?? 0).toBe(0);
    expect(plain.stdout).toContain("Dispatched: 0");
    const hint = hintLine(plain.stdout);
    expect(hint).toBe(
      `Run ${id} is still running (worker worker-a); its last heartbeat was 2 min ago, so its worker looks dead. ` +
        `To take it over, run: omega worker --run-store ${shellWord(store)} --recover-stale-after-ms 15000`
    );

    process.exitCode = undefined;
    const takeover = await runCli(["worker", "--run-store", store, "--recover-stale-after-ms", "15000", "--json"]);
    expect(takeover.code ?? 0).toBe(0);
    expect(takeover.json.worker).toMatchObject({ dispatched: 1 });
    expect(takeover.json.worker.runs).toEqual([expect.objectContaining({ id, status: "succeeded" })]);
  });

  it("a run whose heartbeat is fresh: the receipt says how long to wait before the command takes it over", async () => {
    const id = await leftRunning(store, { ageMs: 2_000, workerId: "worker-a" });

    const plain = await runCli(["worker", "--run-store", store, "--provider", "echo"]);
    const hint = hintLine(plain.stdout);
    const match = new RegExp(
      `^Run ${id} is still running \\(worker worker-a\\); its last heartbeat was (\\d+) s ago\\. ` +
        `If that worker is dead, run this in (\\d+) s to take it over: ` +
        `omega worker --run-store ${escape(shellWord(store))} --provider echo --recover-stale-after-ms 15000$`
    ).exec(hint ?? "");
    expect(match, hint).not.toBeNull();
    // The age is at least the 2 s the claim was backdated by; age and wait add up to the 15 s threshold.
    const [age, wait] = [Number(match![1]), Number(match![2])];
    expect(age).toBeGreaterThanOrEqual(2);
    expect(age + wait).toBe(15);
  });

  it("a run with no recorded worker says so", async () => {
    const id = await leftRunning(store, { ageMs: 120_500 });

    const plain = await runCli(["worker", "--run-store", store]);
    expect(hintLine(plain.stdout)).toMatch(new RegExp(`^Run ${id} is still running \\(no worker recorded\\); its last heartbeat was 2 min ago`));
  });

  it("a threshold the run has not reached: the command keeps that threshold and says when it applies", async () => {
    const id = await leftRunning(store, { ageMs: 120_500, workerId: "worker-a" });

    const plain = await runCli(["worker", "--run-store", store, "--recover-stale-after-ms", "600000"]);
    expect(plain.stdout).toContain("Dispatched: 0");
    expect(hintLine(plain.stdout)).toMatch(new RegExp(
      `^Run ${id} is still running \\(worker worker-a\\); its last heartbeat was 2 min ago\\. ` +
        `If that worker is dead, run this in 8 min to take it over: ` +
        `omega worker --run-store ${escape(shellWord(store))} --recover-stale-after-ms 600000$`
    ));
  });

  it("two stale runs: the receipt names the one its command takes over, and counts the other", async () => {
    const first = await leftRunning(store, { ageMs: 60_500, workerId: "worker-b" });
    await leftRunning(store, { ageMs: 180_500, workerId: "worker-a" });

    const plain = await runCli(["worker", "--run-store", store]);
    expect(hintLine(plain.stdout)).toMatch(new RegExp(`^Run ${first} is still running \\(worker worker-b\\); its last heartbeat was 1 min ago, so its worker looks dead\\. \\(1 other run is running\\.\\) To take it over`));

    process.exitCode = undefined;
    const takeover = await runCli(["worker", "--run-store", store, "--recover-stale-after-ms", "15000", "--json"]);
    expect(takeover.json.worker.runs).toEqual([expect.objectContaining({ id: first, status: "succeeded" })]);
  });

  it("one stale run and one fresh: the receipt names the stale one", async () => {
    await leftRunning(store, { ageMs: 1_000, workerId: "worker-b" });
    const stale = await leftRunning(store, { ageMs: 120_500, workerId: "worker-a" });

    const plain = await runCli(["worker", "--run-store", store]);
    expect(hintLine(plain.stdout)).toMatch(new RegExp(`^Run ${stale} is still running \\(worker worker-a\\); its last heartbeat was 2 min ago, so its worker looks dead\\.`));
  });

  it("an empty store and a --json receipt carry no such line", async () => {
    const empty = await runCli(["worker", "--run-store", store]);
    expect(hintLine(empty.stdout)).toBeUndefined();

    process.exitCode = undefined;
    await leftRunning(store, { ageMs: 120_500, workerId: "worker-a" });
    const json = await runCli(["worker", "--run-store", store, "--json"]);
    expect(json.json.worker).toMatchObject({ dispatched: 0 });
    expect(hintLine(json.stdout)).toBeUndefined();
    expect(json.json.exit.stale.command).toContain("--recover-stale-after-ms 15000");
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

function hintLine(stdout: string): string | undefined {
  return stdout.split("\n").find((line) => line.startsWith("Run ") && line.includes("is still running"));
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
