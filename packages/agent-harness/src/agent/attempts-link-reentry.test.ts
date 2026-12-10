import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { caseFoldUnavailable, mountCaseFold, type CaseFoldMount } from "./casefold-mount.fixture.js";
import { AttemptsUsageError, runAttempts, type AttemptFactory } from "./run-attempts.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { force: true, recursive: true });
});

const modes = [{ mode: "isolated", swarm: false }, { mode: "swarm", swarm: true }] as const;

/** A project, a scratch root and an outside directory side by side; `inspect` runs in each copy. */
function fixture(swarm: boolean, inspect: (copy: string) => void = () => {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "attempt-link-reentry-")));
  roots.push(root);
  const workdir = join(root, "project"), tempRoot = join(root, "scratch"), outside = join(root, "outside");
  for (const dir of [workdir, tempRoot, outside]) fs.mkdirSync(dir);
  fs.writeFileSync(join(workdir, "file"), "original");
  const start = vi.fn<AttemptFactory>(() => ({
    async runTask(input) {
      inspect(input.workdir!);
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, startedAtMs: at, endedAtMs: at };
    }
  }));
  const run = () => runAttempts(start, { taskId: "links", goal: "Inspect the draft", workdir }, {
    attempts: 2, budgetUsd: 1, budgetMs: 5000, graderPaths: [], tempRoot,
    ...(swarm ? { swarm: { critic: "own-check" as const } } : {})
  });
  return { root, workdir, tempRoot, outside, start, run };
}

const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}${sep}`);

/** Writes through a copied link; the write must land in the copy or fail, and the run may refuse the link at setup. */
async function expectWriteStaysInCopy(swarm: boolean, arrange: (f: ReturnType<typeof fixture>) => { link: string; created: string }) {
  const landed: string[] = [];
  let created = "";
  const f = fixture(swarm, (copy) => {
    try { fs.writeFileSync(join(copy, "l"), "from the copy"); } catch { /* a refused write is fine */ }
    if (fs.existsSync(created)) landed.push(created);
  });
  const arranged = arrange(f);
  created = arranged.created;
  fs.symlinkSync(arranged.link, join(f.workdir, "l"));
  const outcome = await f.run().catch((error: unknown) => error);
  if (outcome instanceof Error) expect(outcome).toBeInstanceOf(AttemptsUsageError);
  // The kept copy is applied after the run, so the original is checked inside each worker, before the apply step.
  expect(landed).toEqual([]);
}

describe.each(modes)("$mode copies", ({ swarm }) => {
  describe("L8-1: a relative link through an outside directory that links back into the workdir", () => {
    const arrange = (f: ReturnType<typeof fixture>) => {
      fs.symlinkSync(f.outside, join(f.workdir, "a"), "dir");
      fs.symlinkSync(f.workdir, join(f.outside, "back"), "dir");
    };

    it("resolves an existing target inside the copy or is refused", async () => {
      const resolved: string[] = [], originals: string[] = [];
      const f = fixture(swarm, (copy) => {
        const real = fs.realpathSync.native(join(copy, "l"));
        resolved.push(within(real, f.workdir) ? "original" : within(real, fs.realpathSync.native(copy)) ? "copy" : real);
        fs.writeFileSync(join(copy, "l"), "from the copy");
        originals.push(fs.readFileSync(join(f.workdir, "file"), "utf8"));
      });
      arrange(f);
      fs.symlinkSync("a/back/file", join(f.workdir, "l"));
      const outcome = await f.run().catch((error: unknown) => error);
      if (outcome instanceof Error) {
        expect(outcome).toBeInstanceOf(AttemptsUsageError);
        expect(f.start).not.toHaveBeenCalled();
      } else {
        expect(resolved).toEqual(["copy", "copy"]);
        expect(originals).toEqual(["original", "original"]);
      }
    });

    it("creates a missing leaf in the copy or is refused", async () => {
      await expectWriteStaysInCopy(swarm, (f) => {
        arrange(f);
        return { link: "a/back/newfile", created: join(f.workdir, "newfile") };
      });
    });
  });

  describe("an in-tree absolute link to an outside link that names a workdir directory", () => {
    it("checks a prefix whose in-tree directory is itself a link out to a directory that links back", async () => {
      await expectWriteStaysInCopy(swarm, (f) => {
        const outside2 = join(f.root, "outside2");
        fs.mkdirSync(outside2);
        fs.symlinkSync(f.workdir, join(outside2, "up"), "dir");
        fs.symlinkSync(outside2, join(f.workdir, "sub"), "dir");
        fs.symlinkSync(join(f.workdir, "sub"), join(f.outside, "back"), "dir");
        fs.symlinkSync(join(f.outside, "back"), join(f.workdir, "a"), "dir");
        return { link: "a/up/newfile", created: join(f.workdir, "newfile") };
      });
    });
  });

  it("refuses an unverifiable relative link through an outside link back, so a directory made later is not reached", async () => {
    const landed: string[] = [];
    const f = fixture(swarm, (copy) => {
      // The missing directory appears in the original after setup; the copy writes only through its own link.
      fs.mkdirSync(join(f.workdir, "missingdir"), { recursive: true });
      try { fs.writeFileSync(join(copy, "l"), "from the copy"); } catch { /* a refused write is fine */ }
      if (fs.existsSync(join(f.workdir, "missingdir", "x"))) landed.push("missingdir/x");
    });
    fs.symlinkSync(f.outside, join(f.workdir, "a"), "dir");
    fs.symlinkSync(f.workdir, join(f.outside, "back"), "dir");
    fs.symlinkSync("a/back/missingdir/x", join(f.workdir, "l"));
    const outcome = await f.run().catch((error: unknown) => error);
    expect(landed).toEqual([]);
    expect(outcome).toBeInstanceOf(AttemptsUsageError);
    expect(f.start).not.toHaveBeenCalled();
  });

  describe("L8-2: a dangling outside link whose text names a missing workdir path", () => {
    it("follows an absolute link to it at the first hop", async () => {
      await expectWriteStaysInCopy(swarm, (f) => {
        fs.symlinkSync(join(f.workdir, "newfile"), join(f.outside, "dl"));
        return { link: join(f.outside, "dl"), created: join(f.workdir, "newfile") };
      });
    });

    it("follows a relative link to it at the first hop", async () => {
      await expectWriteStaysInCopy(swarm, (f) => {
        fs.symlinkSync(join(f.workdir, "newfile"), join(f.outside, "dl"));
        return { link: "../outside/dl", created: join(f.workdir, "newfile") };
      });
    });

    it("follows a chain of dangling outside links", async () => {
      await expectWriteStaysInCopy(swarm, (f) => {
        fs.symlinkSync(join(f.workdir, "newfile"), join(f.outside, "dl2"));
        fs.symlinkSync(join(f.outside, "dl2"), join(f.outside, "dl"));
        return { link: join(f.outside, "dl"), created: join(f.workdir, "newfile") };
      });
    });
  });

  it("L8-2: refuses absolute text that climbs with .. after a component it cannot resolve", async () => {
    const f = fixture(swarm);
    fs.symlinkSync(`${f.root}/missingdir/../project/file`, join(f.workdir, "l"));
    const outcome = await f.run().catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(AttemptsUsageError);
    expect(f.start).not.toHaveBeenCalled();
  });

  describe("L8-4: one trailing-separator rule through a final link", () => {
    // `sub/..` gives each text a shape that is kept only for a verified target, so the classification is visible.
    it.each([
      ["a separator after a final link to a missing name", "sub/../dl/", "missing"],
      ["a separator on the missing name itself", "sub/../missing/", undefined],
      ["a separator in the final link's own text", "sub/../dl/", "missing/"],
    ] as const)("classifies %s as unverifiable and refuses it", async (_, text, hop) => {
      const f = fixture(swarm);
      fs.mkdirSync(join(f.workdir, "sub"));
      if (hop !== undefined) fs.symlinkSync(hop, join(f.workdir, "dl"));
      fs.symlinkSync(text, join(f.workdir, "l"));
      const outcome = await f.run().catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(AttemptsUsageError);
      expect(f.start).not.toHaveBeenCalled();
    });

    it("keeps the separator when a verified target is rebased", async () => {
      const seen: string[] = [];
      const f = fixture(swarm, (copy) => { seen.push(fs.readlinkSync(join(copy, "l"))); });
      fs.mkdirSync(join(f.workdir, "sub"));
      fs.mkdirSync(join(f.workdir, "dir"));
      fs.symlinkSync("dir", join(f.workdir, "dl"));
      fs.symlinkSync("sub/../dl/", join(f.workdir, "l"));
      await f.run();
      expect(seen).toEqual(["dl/", "dl/"]);
    });
  });
});

describe.each(modes)("$mode copies of an in-tree alias", ({ swarm }) => {
  it("keeps a relative link to an in-tree link whose outside target is missing, so the copy can retarget it", async () => {
    const seen: string[] = [];
    const f = fixture(swarm, (copy) => {
      seen.push(fs.readlinkSync(join(copy, "artifact")));
      fs.writeFileSync(join(copy, "build.txt"), "built");
      fs.rmSync(join(copy, "current"));
      fs.symlinkSync("build.txt", join(copy, "current"));
      seen.push(fs.readFileSync(join(copy, "artifact"), "utf8"));
    });
    fs.symlinkSync("../outside/not-built.txt", join(f.workdir, "current"));
    fs.symlinkSync("current", join(f.workdir, "artifact"));
    await f.run();
    expect(seen).toEqual(["current", "built", "current", "built"]);
  });
});

const unavailable = caseFoldUnavailable();
let mount: CaseFoldMount | undefined;
beforeAll(async () => { if (unavailable === undefined) mount = await mountCaseFold(); });
afterAll(async () => { await mount?.unmount(); });

describe.skipIf(unavailable !== undefined).each(modes)("$mode copies on a case-insensitive filesystem", ({ swarm }) => {
  afterEach(() => { if (mount) for (const name of fs.readdirSync(mount.root)) fs.rmSync(join(mount.root, name), { force: true, recursive: true }); });

  it("L8-1: checks a prefix spelled in another case that leaves the workdir and links back", async () => {
    const root = mount!.root;
    const workdir = join(root, "data", "proj"), outside = join(root, "outside"), tempRoot = join(root, "scratch");
    for (const dir of [workdir, outside, tempRoot]) fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(outside, join(workdir, "a"), "dir");
    fs.symlinkSync(workdir, join(outside, "back"), "dir");
    fs.symlinkSync("A/back/newfile", join(workdir, "l"));
    const landed: boolean[] = [];
    const start = vi.fn<AttemptFactory>(() => ({
      async runTask(input) {
        try { fs.writeFileSync(join(input.workdir!, "l"), "from the copy"); } catch { /* a refused write is fine */ }
        landed.push(fs.existsSync(join(workdir, "newfile")));
        const at = Date.now();
        return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
          toolsUsed: [], toolFailures: 0, startedAtMs: at, endedAtMs: at };
      }
    }));
    const outcome = await runAttempts(start, { taskId: "links", goal: "Inspect the draft", workdir }, {
      attempts: 2, budgetUsd: 1, budgetMs: 5000, graderPaths: [], tempRoot,
      ...(swarm ? { swarm: { critic: "own-check" as const } } : {})
    }).catch((error: unknown) => error);
    if (outcome instanceof Error) expect(outcome).toBeInstanceOf(AttemptsUsageError);
    expect(landed).not.toContain(true);
  });
});
