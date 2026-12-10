import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptsUsageError, runAttempts, type AttemptFactory } from "./run-attempts.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "attempt-link-policy-")));
  roots.push(root);
  const workdir = join(root, "project"), tempRoot = join(root, "scratch"), assets = join(root, "assets");
  for (const dir of [workdir, tempRoot, assets]) mkdirSync(dir);
  writeFileSync(join(workdir, "draft.txt"), "draft fixture");
  writeFileSync(join(assets, "reference.txt"), "reference fixture");
  return { workdir, tempRoot, assets };
}

function factory(inspect: (copy: string) => void = () => {}) {
  return vi.fn<AttemptFactory>(() => ({
    async runTask(input) {
      inspect(input.workdir!);
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, startedAtMs: at, endedAtMs: at };
    }
  }));
}

const modes = [{ mode: "isolated", swarm: false }, { mode: "swarm", swarm: true }] as const;
const options = { attempts: 2, budgetUsd: 1, budgetMs: 5000, graderPaths: [] };

describe.each(modes)("$mode inherited links", ({ swarm }) => {
  it.each([
    ["relative climb to the filesystem root", (workdir: string) => relative(workdir, parse(workdir).root)],
    ["absolute reference to an ancestor directory", (workdir: string) => join(workdir, "..")],
    ["reference to the workdir root itself", (workdir: string) => workdir],
    ["unverifiable relative path out of the copy", () => "../missing/reference.txt"]
  ] as const)("refuses %s before creating workers", async (_, targetOf) => {
    const { workdir, tempRoot, assets } = fixture();
    const link = join(workdir, "reference");
    const target = targetOf(workdir);
    symlinkSync(target, link);
    const start = factory();
    const outcome = await runAttempts(start, { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) }).catch((error: unknown) => error);
    expect(start).not.toHaveBeenCalled();
    expect(outcome).toBeInstanceOf(AttemptsUsageError);
    expect((outcome as Error).message).toBe("attempt copies require verifiable in-workdir symbolic links");
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(readlinkSync(link)).toBe(target);
    expect(readFileSync(join(workdir, "draft.txt"), "utf8")).toBe("draft fixture");
    expect(readFileSync(join(assets, "reference.txt"), "utf8")).toBe("reference fixture");
  });

  it("refuses a relative parent traversal through an otherwise allowed alias", async () => {
    const { workdir, tempRoot, assets } = fixture();
    mkdirSync(join(workdir, "aliases"));
    symlinkSync(assets, join(workdir, "aliases", "outside"));
    const run = (start: AttemptFactory) => runAttempts(start, { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect((await run(factory())).attempts.attemptsRun).toBe(2);

    symlinkSync("aliases/outside/..", join(workdir, "reference"));
    const start = factory();
    await expect(run(start)).rejects.toThrow(AttemptsUsageError);
    expect(start).not.toHaveBeenCalled();
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("preserves a venv-style absolute link to an outside executable", async () => {
    const { workdir, tempRoot, assets } = fixture();
    const bin = join(workdir, "venv", "bin");
    mkdirSync(bin, { recursive: true });
    const target = join(assets, "python3");
    writeFileSync(target, "python fixture", { mode: 0o755 });
    symlinkSync(target, join(bin, "python"));
    const inspect = vi.fn((copy: string) => {
      const link = join(copy, "venv", "bin", "python");
      return [readlinkSync(link), readFileSync(link, "utf8")];
    });
    const { result, attempts } = await runAttempts(factory(inspect), { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(result.status).toBe("completed");
    expect(attempts.attemptsRun).toBe(2);
    expect(inspect.mock.results.map(({ value }) => value)).toEqual(Array(2).fill([target, "python fixture"]));
    expect(readlinkSync(join(bin, "python"))).toBe(target);
  });

  it.each([
    ["a dangling absolute link", ({ assets }: ReturnType<typeof fixture>) => join(assets, "missing", "reference.txt")],
    ["an unverifiable relative link inside the copy", () => "missing/reference.txt"]
  ] as const)("preserves %s", async (_, targetOf) => {
    const paths = fixture();
    const { workdir, tempRoot } = paths;
    const original = targetOf(paths);
    symlinkSync(original, join(workdir, "reference"));
    const inspect = vi.fn((copy: string) => readlinkSync(join(copy, "reference")));
    const { result, attempts } = await runAttempts(factory(inspect), { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(result.status).toBe("completed");
    expect(attempts.attemptsRun).toBe(2);
    expect(inspect.mock.results.map(({ value }) => value)).toEqual([original, original]);
    expect(readlinkSync(join(workdir, "reference"))).toBe(original);
  });

  it.each([
    ["an absolute link whose in-tree hop leads outside to a missing leaf", ({ assets, workdir }: ReturnType<typeof fixture>) => {
      symlinkSync(join(assets, "future.txt"), join(workdir, "hop"));
      return "hop";
    }],
    ["an absolute link whose in-tree hop is a loop", ({ workdir }: ReturnType<typeof fixture>) => {
      symlinkSync("loop", join(workdir, "loop"));
      return "loop";
    }]
  ] as const)("rebases %s into the copies only", async (_, hopOf) => {
    const paths = fixture();
    const { workdir, tempRoot } = paths;
    const hop = hopOf(paths);
    const original = join(workdir, hop);
    symlinkSync(original, join(workdir, "reference"));
    const inspect = vi.fn((copy: string) => readlinkSync(join(copy, "reference")));
    const { result, attempts } = await runAttempts(factory(inspect), { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(result.status).toBe("completed");
    expect(attempts.attemptsRun).toBe(2);
    expect(inspect.mock.results.map(({ value }) => value)).toEqual([hop, hop]);
    expect(readlinkSync(join(workdir, "reference"))).toBe(original);
  });

  it("repoints a relative link to its outside physical target in the copies only", async () => {
    const { workdir, tempRoot, assets } = fixture();
    const original = "../assets/reference.txt";
    const target = join(assets, "reference.txt");
    symlinkSync(original, join(workdir, "reference"));
    const inspect = vi.fn((copy: string) => {
      const link = join(copy, "reference");
      return [readlinkSync(link), readFileSync(link, "utf8")];
    });
    const onEvent = vi.fn();
    const { result, attempts } = await runAttempts(factory(inspect), { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, onEvent, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(result.status).toBe("completed");
    expect(attempts.attemptsRun).toBe(2);
    expect(inspect.mock.results.map(({ value }) => value)).toEqual(Array(2).fill([target, "reference fixture"]));
    expect(readlinkSync(join(workdir, "reference"))).toBe(original);
    expect(onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "attempts.workdir_touched" }));
  });

  it.each(["inside", "outside"] as const)("preserves the directory-only suffix when rewriting a link %s the workdir", async (location) => {
    const { workdir, tempRoot, assets } = fixture();
    mkdirSync(join(workdir, "config"));
    mkdirSync(join(workdir, "state"));
    const inside = location === "inside";
    const original = inside ? "config/../state/" : "../assets/";
    const copiedText = inside ? "state/" : `${assets}/`;
    symlinkSync(original, join(workdir, "reference"));
    const inspect = vi.fn((copy: string) => readlinkSync(join(copy, "reference")));
    const { attempts } = await runAttempts(factory(inspect), { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(attempts.attemptsRun).toBe(2);
    expect(inspect.mock.results.map(({ value }) => value)).toEqual([copiedText, copiedText]);
    expect(readlinkSync(join(workdir, "reference"))).toBe(original);
  });

  it("rebases an absolute link through in-tree hops to a missing leaf", async () => {
    const { workdir, tempRoot } = fixture();
    mkdirSync(join(workdir, "nested"));
    const current = join(workdir, "current");
    symlinkSync("nested/next", current);
    symlinkSync("../future.txt", join(workdir, "nested", "next"));
    symlinkSync(current, join(workdir, "latest"));
    const inspect = vi.fn((copy: string) => {
      const future = join(copy, "future.txt"), latest = join(copy, "latest");
      writeFileSync(future, "copy fixture");
      try {
        return [readlinkSync(latest), existsSync(latest) ? readFileSync(latest, "utf8") : undefined];
      } finally {
        rmSync(future);
      }
    });
    const { attempts } = await runAttempts(factory(inspect), { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(attempts.attemptsRun).toBe(2);
    expect(inspect.mock.results.map(({ value }) => value)).toEqual(Array(2).fill(["current", "copy fixture"]));
    expect(readlinkSync(join(workdir, "latest"))).toBe(current);
    expect(existsSync(join(workdir, "future.txt"))).toBe(false);
  });

  it("rebases a missing leaf under a verified in-tree directory", async () => {
    const { workdir, tempRoot } = fixture();
    mkdirSync(join(workdir, "nested"));
    const original = join(workdir, "nested", "future.txt");
    symlinkSync(original, join(workdir, "reference"));
    const inspect = vi.fn((copy: string) => readlinkSync(join(copy, "reference")));
    const result = await runAttempts(factory(inspect), { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(result.attempts.attemptsRun).toBe(2);
    expect(inspect.mock.results.map(({ value }) => value)).toEqual([join("nested", "future.txt"), join("nested", "future.txt")]);
    expect(readlinkSync(join(workdir, "reference"))).toBe(original);
  });

  it("preserves an ordinary relative link into the copy", async () => {
    const { workdir, tempRoot } = fixture();
    mkdirSync(join(workdir, "nested"));
    symlinkSync("../draft.txt", join(workdir, "nested", "reference"));
    const inspect = vi.fn((copy: string) => {
      const link = join(copy, "nested", "reference");
      return [readlinkSync(link), realpathSync(link) === join(copy, "draft.txt")];
    });
    const start = factory(inspect);
    const result = await runAttempts(start, { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(result.attempts.attemptsRun).toBe(2);
    expect(inspect.mock.results.map(({ value }) => value)).toEqual([["../draft.txt", true], ["../draft.txt", true]]);
    expect(readlinkSync(join(workdir, "nested", "reference"))).toBe("../draft.txt");
    expect(readdirSync(tempRoot)).toEqual([]);
  });
});
