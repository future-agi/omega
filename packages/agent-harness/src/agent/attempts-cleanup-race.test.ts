import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { runAttempts, type AttemptFactory } from "./run-attempts.js";

it("does not issue cleanup chmod for an unsafe pristine directory", async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "attempts-cleanup-")));
  const workdir = join(fixture, "work");
  const tempRoot = join(fixture, "scratch");
  const outside = join(fixture, "outside");
  const reportedLink = join(fixture, "reported-link");
  fs.mkdirSync(join(workdir, "nested"), { recursive: true });
  fs.mkdirSync(tempRoot);
  fs.mkdirSync(outside, { mode: 0o700 });
  fs.writeFileSync(join(workdir, "nested", "file"), "pristine");
  fs.writeFileSync(join(outside, "sentinel"), "outside sentinel");
  fs.symlinkSync(outside, reportedLink, "dir");
  const outsideMode = fs.statSync(outside).mode;
  // Load the recursive remover before replacing builtins it can capture.
  fs.rmSync(fs.mkdtempSync(join(fixture, "cleanup-")), { recursive: true });
  const real = { lstatSync: fs.lstatSync, readlinkSync: fs.readlinkSync, chmodSync: fs.chmodSync };
  const unsafeRequests: string[] = [];
  let directory: string | undefined;
  // Report symlink metadata without replacing the actual directory or directing a mutation outside scratch.
  fs.lstatSync = ((path: fs.PathLike, options?: Parameters<typeof fs.lstatSync>[1]) =>
    real.lstatSync(String(path) === directory ? reportedLink : path, options)) as typeof fs.lstatSync;
  fs.readlinkSync = ((path: fs.PathLike, options?: Parameters<typeof fs.readlinkSync>[1]) =>
    real.readlinkSync(String(path) === directory ? reportedLink : path, options)) as typeof fs.readlinkSync;
  fs.chmodSync = (path, mode) => {
    if (String(path) === directory) unsafeRequests.push(String(path));
    else real.chmodSync(path, mode);
  };
  syncBuiltinESMExports();
  try {
    const fakeAgent: AttemptFactory = () => ({ async runTask(input) {
      directory = join(dirname(input.workdir!), "pristine", "nested");
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: at, endedAtMs: at };
    } });
    const run = await runAttempts(fakeAgent, { taskId: "cleanup", goal: "Finish", workdir }, {
      attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [], tempRoot
    });
    expect(directory).toBeDefined();
    expect(run.attempts).toMatchObject({ selectedIndex: -1, pristineChanged: true });
    expect(fs.readdirSync(outside)).toEqual(["sentinel"]);
    expect(fs.readFileSync(join(outside, "sentinel"), "utf8")).toBe("outside sentinel");
    expect(fs.statSync(outside).mode).toBe(outsideMode);
    expect(unsafeRequests).toEqual([]);
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
    if (directory !== undefined && fs.existsSync(directory)) {
      fs.chmodSync(dirname(directory), 0o700);
      fs.chmodSync(directory, 0o700);
    }
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("uses at most a constant number of cleanup opens per pristine directory", async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "attempts-cleanup-opens-")));
  const workdir = join(fixture, "work");
  const tempRoot = join(fixture, "scratch");
  const depth = 32;
  const leaves = 80;
  const branch = join(workdir, ...Array<string>(depth).fill("nested"));
  fs.mkdirSync(branch, { recursive: true });
  fs.mkdirSync(tempRoot);
  for (let i = 0; i < leaves; i += 1) fs.mkdirSync(join(branch, `leaf-${i}`));
  const open = vi.spyOn(fs, "openSync");
  syncBuiltinESMExports();
  try {
    const fakeAgent: AttemptFactory = () => ({ async runTask(input) {
      // A plain directory tree and isolated workers leave only cleanup using directory opens after this point.
      open.mockClear();
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: at, endedAtMs: at };
    } });
    const run = await runAttempts(fakeAgent, { taskId: "cleanup-opens", goal: "Finish", workdir }, {
      attempts: 2, swarm: false, budgetUsd: 1, budgetMs: 4000, graderPaths: [], tempRoot
    });
    expect(run.attempts.attemptsRun).toBe(2);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
    const directoryOpens = open.mock.calls.filter(([, flags]) =>
      typeof flags === "number" && (flags & fs.constants.O_DIRECTORY) !== 0).length;
    expect(directoryOpens).toBeGreaterThan(0);
    expect(directoryOpens).toBeLessThanOrEqual(2 * (1 + depth + leaves));
  } finally {
    open.mockRestore();
    syncBuiltinESMExports();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
