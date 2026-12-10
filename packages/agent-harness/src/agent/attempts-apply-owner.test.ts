import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { caseFoldUnavailable, mountCaseFold } from "./casefold-mount.fixture.js";
import { runAttempts, type AttemptFactory, type AttemptsEvent } from "./run-attempts.js";

const dirs: string[] = [];
const options = { attempts: 2, budgetUsd: 1, budgetMs: 5000, graderPaths: [] };
const task = (workdir: string) => ({ taskId: "apply", goal: "Revise the files", workdir });

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "attempts-apply-owner-"));
  dirs.push(dir);
  return dir;
}

function agents(edit: (copy: string) => void): AttemptFactory {
  return () => ({ async runTask(input) {
    const startedAtMs = Date.now();
    edit(input.workdir!);
    return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
      toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

it.skipIf(!process.geteuid || process.geteuid() === 0 || caseFoldUnavailable() !== undefined)(
  "refuses the entire plan for a mode change on a writable directory owned by another user", async () => {
    const path = "data/proj/shared";
    const mount = await mountCaseFold({ ownerUid: 0, owned: [path] });
    try {
      const workdir = join(mount.root, "data", "proj");
      const shared = join(mount.backing, path);
      mkdirSync(shared, { recursive: true });
      chmodSync(shared, 0o777);
      const events: AttemptsEvent[] = [];
      const run = await runAttempts(agents((copy) => {
        writeFileSync(join(copy, "a-new"), "candidate");
        chmodSync(join(copy, "shared"), 0o775);
      }), task(workdir), { ...options, onEvent: (event) => events.push(event) });
      expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied" });
      expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsRun: 2 });
      expect(events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
      expect(readdirSync(workdir)).toEqual(["shared"]);
      expect(statSync(shared).mode & 0o777).toBe(0o777);
    } finally {
      await mount.unmount();
    }
  });

it.each([false, true])("retains the receipt when a copy fails at write time (earlier write: %s)", async (earlierWrite) => {
  const dir = workspace();
  const target = join(dir, "z-new");
  const events: AttemptsEvent[] = [];
  const cp = fs.cpSync;
  vi.spyOn(fs, "cpSync").mockImplementation((source, dest, opts) => {
    if (dest === target) throw Object.assign(new Error("test disk is full"), { code: "ENOSPC" });
    cp(source, dest, opts);
  });
  syncBuiltinESMExports();
  const run = await runAttempts(agents((copy) => {
    if (earlierWrite) writeFileSync(join(copy, "a-new"), "first file");
    writeFileSync(join(copy, "z-new"), "second file");
  }), task(dir), { ...options, onEvent: (event) => events.push(event) });
  expect(run.result).toMatchObject({ status: "failed", failureCode: earlierWrite ? "attempts_partially_applied" : "attempts_not_applied" });
  expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsRun: 2 });
  expect(events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
  expect(existsSync(join(dir, "a-new"))).toBe(earlierWrite);
  expect(existsSync(target)).toBe(false);
});

it("reports a partial apply when a file was copied but its mode update fails", async () => {
  const dir = workspace();
  const target = join(dir, "new");
  const events: AttemptsEvent[] = [];
  const chmod = fs.chmodSync;
  vi.spyOn(fs, "chmodSync").mockImplementation((path, mode) => {
    if (path === target) throw Object.assign(new Error("test chmod denied"), { code: "EPERM" });
    chmod(path, mode);
  });
  syncBuiltinESMExports();
  const run = await runAttempts(agents((copy) => writeFileSync(join(copy, "new"), "candidate")),
    task(dir), { ...options, onEvent: (event) => events.push(event) });
  expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_partially_applied" });
  expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsRun: 2 });
  expect(events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
  expect(existsSync(target)).toBe(true);
});

it.skipIf(!process.geteuid || process.geteuid() === 0 || caseFoldUnavailable() !== undefined)(
  "refuses the entire plan for removing another user's entry from a sticky directory", async () => {
    const mount = await mountCaseFold({ ownerUid: 0, owned: ["data/proj/shared", "data/proj/shared/theirs"] });
    try {
      const workdir = join(mount.root, "data", "proj");
      const shared = join(mount.backing, "data", "proj", "shared");
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(shared, "theirs"), "kept");
      chmodSync(shared, 0o1777);
      const events: AttemptsEvent[] = [];
      const run = await runAttempts(agents((copy) => {
        writeFileSync(join(copy, "a-new"), "candidate");
        rmSync(join(copy, "shared", "theirs"));
      }), task(workdir), { ...options, onEvent: (event) => events.push(event) });
      expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied" });
      expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsRun: 2 });
      expect(events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
      expect(readdirSync(workdir)).toEqual(["shared"]);
      expect(readdirSync(join(workdir, "shared"))).toEqual(["theirs"]);
    } finally {
      await mount.unmount();
    }
  });
