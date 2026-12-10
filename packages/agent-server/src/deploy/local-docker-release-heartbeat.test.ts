// A release command that prints nothing for a while shows progress: while the deploy's progress is shown, each 10 s without an output
// line adds "Still running the release command for revision N (T s so far, limit L s)". A run that keeps printing gets no such line,
// and a --json run (no progress shown) gets none. Scripted Docker and fake timers: no container runs.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { RELEASE_HEARTBEAT_S, runReleaseCommand, type ReleasePlan } from "./local-docker-release.js";

const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-release-heartbeat-"));
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

/** A Docker whose `run` finishes when `finish` is called; `print` sends an output line while it runs. */
function slowDocker() {
  let finish: (code: number) => void = () => undefined;
  let onLine: ((line: string) => void) | undefined;
  const docker: DockerRunner = async (args, options) => {
    if (args[0] !== "run") return OK;
    onLine = options?.onLine;
    const code = await new Promise<number>((resolve) => { finish = resolve; });
    return { ...OK, code };
  };
  return { docker, finish: (code = 0) => finish(code), print: (line: string) => onLine?.(line) };
}

function plan(log: (line: string) => void, stream: boolean, timeoutS = 300): ReleasePlan {
  return { command: "sleep 60", timeoutS, container: "omega-deploy-hb-r8-release", image: "omega-deploy-hb:r8", network: "omega-deploy-hb-net",
    revision: 8, live: 6, env: {}, secrets: {}, memory: undefined, cpus: undefined, log, stream, keep: { root, name: "hb" } };
}

describe("release command heartbeat", () => {
  it("a silent run says every 10 s that it is still running, with the time so far and the limit", async () => {
    const lines: string[] = [];
    const fake = slowDocker();
    const run = runReleaseCommand(fake.docker, plan((line) => lines.push(line), true));
    await vi.advanceTimersByTimeAsync(35_000);
    fake.finish(0);
    await run;
    expect(RELEASE_HEARTBEAT_S).toBe(10);
    expect(lines.filter((line) => line.startsWith("Still running"))).toEqual([
      "Still running the release command for revision 8 (10 s so far, limit 300 s)",
      "Still running the release command for revision 8 (20 s so far, limit 300 s)",
      "Still running the release command for revision 8 (30 s so far, limit 300 s)"]);
    expect(lines.at(-1)).toMatch(/^The release command finished in 35 s \(exit 0\)$/u);
  });

  it("a run that prints at least every 10 s gets no heartbeat line", async () => {
    const lines: string[] = [];
    const fake = slowDocker();
    const run = runReleaseCommand(fake.docker, plan((line) => lines.push(line), true));
    for (let second = 0; second < 30; second += 5) {
      await vi.advanceTimersByTimeAsync(5_000);
      fake.print(`step ${second}`);
    }
    fake.finish(0);
    await run;
    expect(lines.some((line) => line.startsWith("Still running"))).toBe(false);
    expect(lines.filter((line) => line.startsWith("| step"))).toHaveLength(6);
  });

  it("an output line at 9 s starts the 10 s wait again, so the next line comes at 19 s", async () => {
    const lines: string[] = [];
    const fake = slowDocker();
    const run = runReleaseCommand(fake.docker, plan((line) => lines.push(line), true));
    await vi.advanceTimersByTimeAsync(9_000);
    fake.print("migrating");
    await vi.advanceTimersByTimeAsync(11_000);
    fake.finish(0);
    await run;
    expect(lines.filter((line) => line.startsWith("Still running"))).toEqual([
      "Still running the release command for revision 8 (19 s so far, limit 300 s)"]);
  });

  it("a heartbeat-only run is still told as one that printed nothing, and its log keeps no heartbeat", async () => {
    const lines: string[] = [];
    const fake = slowDocker();
    const run = runReleaseCommand(fake.docker, plan((line) => lines.push(line), true));
    await vi.advanceTimersByTimeAsync(21_000);
    fake.finish(4);
    const failure = await run.catch((error: unknown) => error);
    expect(String(failure)).toContain("Release command failed (exit 4, it printed nothing) for revision 8");
    expect((failure as { release: { output: readonly string[] } }).release.output).toEqual([]);
  });

  it("the heartbeat stops at the timeout, before the run is killed", async () => {
    const lines: string[] = [];
    const fake = slowDocker();
    const run = runReleaseCommand(fake.docker, plan((line) => lines.push(line), true, 25));
    await vi.advanceTimersByTimeAsync(25_000);
    const count = lines.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lines).toHaveLength(count);
    fake.finish(137);
    await expect(run).rejects.toThrow("Release command timed out after 25 s (it printed nothing) for revision 8; revision 6 keeps serving.");
    expect(lines.filter((line) => line.startsWith("Still running"))).toEqual([
      "Still running the release command for revision 8 (10 s so far, limit 25 s)",
      "Still running the release command for revision 8 (20 s so far, limit 25 s)"]);
  });

  it("the heartbeat stops when Docker itself fails", async () => {
    const lines: string[] = [];
    const docker: DockerRunner = async (args) => {
      if (args[0] !== "run") return OK;
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      throw new Error("docker went away");
    };
    const run = runReleaseCommand(docker, plan((line) => lines.push(line), true));
    const settled = run.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(String(await settled)).toContain("docker went away");
    const count = lines.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lines).toHaveLength(count);
  });

  it("a run whose progress is not shown (--json) gets no heartbeat line", async () => {
    const lines: string[] = [];
    const fake = slowDocker();
    const run = runReleaseCommand(fake.docker, plan((line) => lines.push(line), false));
    await vi.advanceTimersByTimeAsync(25_000);
    fake.finish(0);
    await run;
    expect(lines.some((line) => line.startsWith("Still running"))).toBe(false);
  });

  it("the heartbeat stops when the run fails", async () => {
    const lines: string[] = [];
    const fake = slowDocker();
    const run = runReleaseCommand(fake.docker, plan((line) => lines.push(line), true));
    await vi.advanceTimersByTimeAsync(12_000);
    fake.finish(3);
    await expect(run).rejects.toThrow("Release command failed (exit 3, it printed nothing) for revision 8; revision 6 keeps serving.");
    const count = lines.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lines).toHaveLength(count);
    expect(lines.filter((line) => line.startsWith("Still running"))).toHaveLength(1);
  });
});
