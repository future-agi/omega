import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { caseFoldUnavailable, mountCaseFold, type CaseFoldMount } from "./casefold-mount.fixture.js";
import { AttemptsUsageError, runAttempts, type AttemptFactory } from "./run-attempts.js";

const unavailable = caseFoldUnavailable();
let mount: CaseFoldMount | undefined;
const scratch: string[] = [];

beforeAll(async () => { if (unavailable === undefined) mount = await mountCaseFold(); });
afterAll(async () => { await mount?.unmount(); });
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { force: true, recursive: true });
  if (mount) for (const name of readdirSync(mount.root)) rmSync(join(mount.root, name), { force: true, recursive: true });
});

/** A workdir named `proj` on the case-insensitive mount; `PROJ` and `DATA` name the same directories. */
function fixture() {
  const root = mount!.root;
  const workdir = join(root, "data", "proj");
  mkdirSync(join(workdir, "sub"), { recursive: true });
  writeFileSync(join(workdir, "x"), "draft fixture");
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "attempt-link-identity-")));
  scratch.push(tempRoot);
  return { root, workdir, tempRoot };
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

const sameEntry = (a: string, b: string) => {
  const left = statSync(a), right = statSync(b);
  return left.dev === right.dev && left.ino === right.ino;
};

const modes = [{ mode: "isolated", swarm: false }, { mode: "swarm", swarm: true }] as const;
const options = { attempts: 2, budgetUsd: 1, budgetMs: 5000, graderPaths: [] };

describe.skipIf(unavailable !== undefined).each(modes)("$mode links on a case-insensitive filesystem", ({ swarm }) => {
  const run = (start: AttemptFactory, workdir: string, tempRoot: string) =>
    runAttempts(start, { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });

  it.each([
    ["a relative link to the workdir root in another case", () => "../../PROJ"],
    ["an absolute link to the workdir root in another case", (root: string) => join(root, "data", "PROJ")],
    ["a relative link to a workdir ancestor in another case", () => "../../../DATA"],
    ["an absolute link to a workdir ancestor in another case", (root: string) => join(root, "DATA")],
  ] as const)("refuses %s before creating workers", async (_, targetOf) => {
    const { root, workdir, tempRoot } = fixture();
    const target = targetOf(root);
    symlinkSync(target, join(workdir, "sub", "l"));
    expect(sameEntry(join(workdir, "sub", "l"), target.startsWith("/") ? target : join(workdir, "sub", target))).toBe(true);
    const start = factory();
    const outcome = await run(start, workdir, tempRoot).catch((error: unknown) => error);
    expect(start).not.toHaveBeenCalled();
    expect(outcome).toBeInstanceOf(AttemptsUsageError);
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(readlinkSync(join(workdir, "sub", "l"))).toBe(target);
    expect(readFileSync(join(workdir, "x"), "utf8")).toBe("draft fixture");
  });

  it("rebases an absolute link to a workdir entry spelled in another case into each copy", async () => {
    const { root, workdir, tempRoot } = fixture();
    const target = join(root, "data", "PROJ", "x");
    symlinkSync(target, join(workdir, "sub", "b"));
    const seen: boolean[] = [];
    const start = factory((copy) => {
      seen.push(sameEntry(join(copy, "sub", "b"), join(copy, "x")), sameEntry(join(copy, "sub", "b"), join(workdir, "x")));
    });
    const outcome = await run(start, workdir, tempRoot);
    expect(outcome.attempts.attemptsRun).toBe(2);
    expect(seen).toEqual([true, false, true, false]);
    expect(readlinkSync(join(workdir, "sub", "b"))).toBe(target);
    expect(readFileSync(join(workdir, "x"), "utf8")).toBe("draft fixture");
  });

  it("rebases an absolute link to a workdir directory spelled in another case to its stored name", async () => {
    const { root, workdir, tempRoot } = fixture();
    symlinkSync(join(root, "DATA", "PROJ", "SUB"), join(workdir, "c"));
    const seen: unknown[] = [];
    const start = factory((copy) => { seen.push(readlinkSync(join(copy, "c")), sameEntry(join(copy, "c"), join(copy, "sub"))); });
    const outcome = await run(start, workdir, tempRoot);
    expect(outcome.attempts.attemptsRun).toBe(2);
    expect(seen).toEqual(["sub", true, "sub", true]);
  });

  it("keeps a simple relative in-tree link that matches the stored case", async () => {
    const { workdir, tempRoot } = fixture();
    symlinkSync("../x", join(workdir, "sub", "same"));
    const seen: string[] = [];
    const start = factory((copy) => { seen.push(readlinkSync(join(copy, "sub", "same"))); });
    const outcome = await run(start, workdir, tempRoot);
    expect(outcome.attempts.attemptsRun).toBe(2);
    expect(seen).toEqual(["../x", "../x"]);
  });
});

describe.each(modes)("$mode links to other names for workdir entries", ({ swarm }) => {
  it("rebases an absolute link to an outside hard link of a workdir file into each copy", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "attempt-link-hardlink-")));
    scratch.push(root);
    const workdir = join(root, "project"), tempRoot = join(root, "scratch"), outside = join(root, "outside");
    for (const dir of [workdir, tempRoot, outside]) mkdirSync(dir);
    writeFileSync(join(workdir, "x"), "draft fixture");
    linkSync(join(workdir, "x"), join(outside, "alias"));
    symlinkSync(join(outside, "alias"), join(workdir, "l"));
    const seen: unknown[] = [];
    const start = factory((copy) => {
      seen.push(readlinkSync(join(copy, "l")), sameEntry(join(copy, "l"), join(workdir, "x")));
      writeFileSync(join(copy, "l"), "attempt edit");
    });
    const outcome = await runAttempts(start, { taskId: "links", goal: "Inspect the draft", workdir },
      { ...options, tempRoot, ...(swarm ? { swarm: { critic: "own-check" as const } } : {}) });
    expect(outcome.attempts.attemptsRun).toBe(2);
    expect(seen).toEqual(["x", false, "x", false]);
    expect(readlinkSync(join(workdir, "l"))).toBe(join(outside, "alias"));
  });
});
