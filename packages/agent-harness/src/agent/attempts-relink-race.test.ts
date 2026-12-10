import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { expect, it } from "vitest";
import { runAttempts, type AttemptFactory } from "./run-attempts.js";

const within = (path: string, root: string) => path === root || path.startsWith(root + sep);

it.skipIf(process.platform !== "linux")("refuses relinking a pinned parent moved out of scratch", async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "attempts-relocated-parent-")));
  const workdir = join(fixture, "work");
  const tempRoot = join(fixture, "scratch");
  const outside = join(fixture, "relocated");
  const parent = join(workdir, "nested");
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(tempRoot);
  fs.writeFileSync(join(workdir, "target"), "in-tree target");
  fs.writeFileSync(join(parent, "sentinel"), "sentinel");
  fs.symlinkSync(join(workdir, "target"), join(parent, "link"));
  fs.chmodSync(parent, 0o750);
  const contents = (dir: string) => ({
    mode: fs.lstatSync(dir).mode,
    entries: fs.readdirSync(dir).sort().map((name) => {
      const path = join(dir, name);
      const stat = fs.lstatSync(path);
      return { name, mode: stat.mode, data: stat.isSymbolicLink() ? fs.readlinkSync(path, "buffer") : fs.readFileSync(path) };
    })
  });
  const realOpen = fs.openSync;
  let before: ReturnType<typeof contents> | undefined;
  let started = 0;
  fs.openSync = (path, flags, mode) => {
    const fd = realOpen(path, flags, mode);
    if (before === undefined && String(path).startsWith("/proc/self/fd/") && basename(String(path)) === "nested") {
      const named = fs.realpathSync.native(`/proc/self/fd/${fd}`);
      if (within(named, tempRoot) && basename(resolve(named, "..")) === "pristine") {
        before = contents(named);
        fs.renameSync(named, outside);
      }
    }
    return fd;
  };
  syncBuiltinESMExports();
  try {
    const fakeAgent: AttemptFactory = () => ({ async runTask(input) {
      started += 1;
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: at, endedAtMs: at };
    } });
    const run = runAttempts(fakeAgent, { taskId: "relink-relocated", goal: "Finish", workdir }, {
      attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [], tempRoot
    });
    const outcome = await run.then(() => "completed", (error: unknown) => String(error));
    expect(before).toBeDefined();
    expect(contents(outside)).toEqual(before);
    expect(outcome).toMatch(/^AttemptsUsageError:/);
    expect(started).toBe(0);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  } finally {
    fs.openSync = realOpen;
    syncBuiltinESMExports();
    fs.chmodSync(parent, 0o700);
    if (fs.existsSync(outside)) fs.chmodSync(outside, 0o700);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("relinks copies below a searchable, unreadable scratch ancestor", async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "attempts-search-only-")));
  const workdir = join(fixture, "work");
  const ancestor = join(fixture, "search-only");
  const tempRoot = join(ancestor, "scratch");
  fs.mkdirSync(join(workdir, "nested"), { recursive: true });
  fs.mkdirSync(tempRoot, { recursive: true });
  fs.writeFileSync(join(workdir, "target"), "in-tree target");
  fs.symlinkSync(join(workdir, "target"), join(workdir, "nested", "link"));
  fs.chmodSync(ancestor, 0o100);
  try {
    const observed: Array<{ actual: string; expected: string }> = [];
    const fakeAgent: AttemptFactory = () => ({ async runTask(input) {
      const copy = input.workdir!;
      observed.push({ actual: fs.realpathSync.native(join(copy, "nested", "link")), expected: join(copy, "target") });
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: at, endedAtMs: at };
    } });
    const run = await runAttempts(fakeAgent, { taskId: "relink-search-only", goal: "Finish", workdir }, {
      attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [], tempRoot
    });
    expect(run.attempts.attemptsRun).toBe(2);
    expect(run.result.status).toBe("completed");
    expect(observed).toHaveLength(2);
    for (const { actual, expected } of observed) expect(actual).toBe(expected);
    expect(fs.lstatSync(ancestor).mode & 0o7777).toBe(0o100);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  } finally {
    fs.chmodSync(ancestor, 0o700);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
