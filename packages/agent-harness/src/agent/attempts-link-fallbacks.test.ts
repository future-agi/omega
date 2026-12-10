import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AttemptsUsageError, runAttempts, type AttemptFactory } from "./run-attempts.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "attempt-link-fallbacks-")));
  roots.push(root);
  const workdir = join(root, "project"), tempRoot = join(root, "scratch"), assets = join(root, "assets");
  for (const dir of [workdir, tempRoot, assets]) fs.mkdirSync(dir);
  fs.writeFileSync(join(workdir, "draft.txt"), "draft fixture");
  const start = vi.fn<AttemptFactory>(() => ({
    async runTask(input) {
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, startedAtMs: at, endedAtMs: at };
    }
  }));
  const run = () => runAttempts(start, { taskId: "links", goal: "Inspect the draft", workdir }, {
    attempts: 2, budgetUsd: 1, budgetMs: 5000, graderPaths: [], tempRoot
  });
  return { root, workdir, tempRoot, assets, start, run };
}

it.each([
  ["a physical ancestor inside the workdir", ({ root, workdir }: ReturnType<typeof fixture>) => {
    const inside = join(workdir, "nested"), alias = join(root, "alias");
    fs.mkdirSync(inside);
    fs.symlinkSync(inside, alias, "dir");
    return { target: join(alias, "missing", "entry"), rebased: "nested/missing/entry" };
  }],
  ["a written prefix inside the workdir", ({ workdir, assets }: ReturnType<typeof fixture>) => {
    const hop = join(workdir, "outside");
    fs.symlinkSync(assets, hop, "dir");
    return { target: join(hop, "missing", "entry"), rebased: "outside/missing/entry" };
  }],
  ["an in-tree looping link", ({ workdir }: ReturnType<typeof fixture>) => {
    const loop = join(workdir, "loop");
    fs.symlinkSync("loop", loop);
    return { target: loop, rebased: "loop" };
  }],
  ["an in-tree link to an outside missing leaf", ({ workdir, assets }: ReturnType<typeof fixture>) => {
    const hop = join(workdir, "hop");
    fs.symlinkSync(join(assets, "future.txt"), hop);
    return { target: hop, rebased: "hop" };
  }]
] as const)("rebases an unresolved absolute link through %s into each copy", async (_, linkOf) => {
  const f = fixture();
  const { target, rebased } = linkOf(f), link = join(f.workdir, "link");
  fs.symlinkSync(target, link);
  const seen: string[] = [];
  f.start.mockImplementation(() => ({
    async runTask(input) {
      seen.push(fs.readlinkSync(join(input.workdir!, "link")));
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, startedAtMs: at, endedAtMs: at };
    }
  }));
  const outcome = await f.run();
  expect(outcome.attempts.attemptsRun).toBe(2);
  expect(seen).toEqual([rebased, rebased]);
  expect(fs.readlinkSync(link)).toBe(target);
});

it("refuses an unresolved absolute link that climbs with .. after entering the workdir", async () => {
  const f = fixture();
  const target = `${f.workdir}/missing/../../assets/future.txt`, link = join(f.workdir, "link");
  fs.symlinkSync(target, link);
  const outcome = await f.run().catch((error: unknown) => error);
  expect(outcome).toBeInstanceOf(AttemptsUsageError);
  expect(f.start).not.toHaveBeenCalled();
  expect(fs.readdirSync(f.tempRoot)).toEqual([]);
  expect(fs.readlinkSync(link)).toBe(target);
});

it.each(["ENOTDIR", "ENOENT"])("reports an unavailable descriptor path (%s) before creating workers", async (code) => {
  const f = fixture();
  const target = join(f.workdir, "draft.txt"), link = join(f.workdir, "link");
  fs.symlinkSync(target, link);
  const realOpen = fs.openSync;
  const open = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (/^\/(?:proc\/self\/fd|dev\/fd)\/\d+\//u.test(String(path))) {
      throw Object.assign(new Error("descriptor path unavailable"), { code });
    }
    return realOpen(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    const outcome = await f.run().catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(AttemptsUsageError);
    expect((outcome as Error).message).toBe("attempt copies cannot rewrite inherited links on this platform");
    expect(f.start).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.tempRoot)).toEqual([]);
    expect(fs.readlinkSync(link)).toBe(target);
  } finally {
    open.mockRestore();
    syncBuiltinESMExports();
  }
});

it.each([
  ["a doubled separator after the workdir", (workdir: string) => `${workdir}//future/item`, "future/item"],
  ["a backslash inside a name", (workdir: string) => `${workdir}/future/item\\..\\ext`, "future/item\\..\\ext"],
] as const)("rebases an unresolved absolute link with %s to copy-local text", async (_, textOf, rebased) => {
  const f = fixture();
  const target = textOf(f.workdir), link = join(f.workdir, "link");
  fs.symlinkSync(target, link);
  const seen: string[] = [];
  f.start.mockImplementation(() => ({
    async runTask(input) {
      seen.push(fs.readlinkSync(join(input.workdir!, "link")));
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, startedAtMs: at, endedAtMs: at };
    }
  }));
  const outcome = await f.run();
  expect(outcome.attempts.attemptsRun).toBe(2);
  expect(seen).toEqual([rebased, rebased]);
});

it("rebases a simple relative link that reaches a workdir file through an outside hard link", async () => {
  const f = fixture();
  fs.linkSync(join(f.workdir, "draft.txt"), join(f.assets, "alias"));
  fs.symlinkSync(f.assets, join(f.workdir, "refdir"));
  fs.symlinkSync("refdir/alias", join(f.workdir, "link"));
  const seen: unknown[] = [];
  f.start.mockImplementation(() => ({
    async runTask(input) {
      const copy = input.workdir!, inCopy = fs.statSync(join(copy, "link")), real = fs.statSync(join(f.workdir, "draft.txt"));
      seen.push(fs.readlinkSync(join(copy, "link")), inCopy.dev === real.dev && inCopy.ino === real.ino);
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, startedAtMs: at, endedAtMs: at };
    }
  }));
  const outcome = await f.run();
  expect(outcome.attempts.attemptsRun).toBe(2);
  expect(seen).toEqual(["draft.txt", false, "draft.txt", false]);
});

it("reports a descriptor path whose traversal is denied before creating workers", async () => {
  const f = fixture();
  const target = join(f.workdir, "draft.txt"), link = join(f.workdir, "link");
  fs.symlinkSync(target, link);
  const realOpen = fs.openSync;
  const open = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (/^\/(?:proc\/self\/fd|dev\/fd)\/\d+\//u.test(String(path))) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return realOpen(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    const outcome = await f.run().catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(AttemptsUsageError);
    expect(f.start).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
    syncBuiltinESMExports();
  }
});
