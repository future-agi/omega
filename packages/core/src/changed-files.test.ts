// The search with the system's `find` for a change in some folders.
import type { ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FoundIn, findChangedIn } from "./changed-files.js";

const started = vi.hoisted(() => ({
  calls: [] as { readonly program: string; readonly args: string[]; readonly options: object }[],
  running: 0,
  most: 0,
  isThere: true,
  cores: 8,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (program: string, args: string[], options: object): ChildProcess => {
      started.calls.push({ program, args, options });
      started.most = Math.max(started.most, (started.running += 1));
      const child = real.spawn(started.isThere ? program : "/nowhere/find", args, options);
      child.once("close", () => (started.running -= 1));
      return child;
    },
  };
});
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => started.cores,
}));

let root: string, disk: number;
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const never = new AbortController().signal;
/** Every level below `root`, one after the other, as the sandbox asks for them. */
async function findBelow(since: number): Promise<FoundIn> {
  const all = { isChanged: false, links: [] as string[], others: [] as string[] };
  for (let level = [root]; level.length > 0; ) {
    const found = (await findChangedIn(level, since, disk, never))!;
    all.isChanged ||= found.isChanged;
    all.links.push(...found.links);
    all.others.push(...found.others);
    level = found.isChanged ? [] : [...found.folders];
  }
  return { ...all, folders: [], isComplete: true };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-changed-files-")));
  disk = (await stat(root)).dev;
  for (let folder = 0; folder < 30; folder += 1) {
    await mkdir(path.join(root, "deep", String(folder), "below"), { recursive: true });
    for (let file = 0; file < 20; file += 1)
      await writeFile(path.join(root, "deep", String(folder), "below", `f${file}`), "");
  }
  await settle();
  Object.assign(started, { calls: [], most: 0, isThere: true, cores: 8 });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// Elsewhere the system has another `find`, and the sandbox looks itself.
describe.runIf(process.platform === "linux")("the search for a change in some folders", () => {
  it("finds a file that was written, made, renamed or taken away, and nothing where nothing changed", async () => {
    const file = path.join(root, "deep", "17", "below", "f3");
    await expect(findBelow(Date.now())).resolves.toEqual({
      isChanged: false,
      folders: [],
      links: [],
      others: [],
      isComplete: true,
    });
    for (const change of [
      () => writeFile(file, "x"),
      () => writeFile(`${file}-new`, ""),
      () => rm(file),
      () => chmod(path.join(root, "deep", "3"), 0o700),
    ]) {
      await settle();
      const since = Date.now() - 5;
      await expect(findBelow(since)).resolves.toMatchObject({ isChanged: false });
      await change();
      await expect(findBelow(since)).resolves.toMatchObject({ isChanged: true });
    }
  });

  it("follows no link, and leaves to the caller what it cannot read or name", async () => {
    await mkdir(path.join(root, "closed"));
    await mkdir(path.join(root, "a line\nand 'another' \\n"));
    await symlink("..", path.join(root, "deep", "up"));
    await mkdir(Buffer.concat([Buffer.from(`${root}/r`), Buffer.from([0xe9])]));
    await chmod(path.join(root, "closed"), 0o000);
    await settle();
    await expect(findBelow(Date.now())).resolves.toMatchObject({
      isChanged: false,
      links: [path.join(root, "deep", "up")],
      others: expect.toSatisfy((others: string[]) =>
        [...(process.getuid?.() === 0 ? [] : ["closed"]), "r\ufffd"].every(
          (name, _at, all) =>
            others.length === all.length && others.includes(path.join(root, name)),
        ),
      ),
    });
    await chmod(path.join(root, "closed"), 0o755);
    await settle();
    // Folders on another disk are the caller's, too.
    await expect(findChangedIn([root], Date.now(), disk + 1, never)).resolves.toMatchObject({
      isChanged: false,
      folders: [],
      others: expect.arrayContaining([path.join(root, "deep")]),
    });
    // And those of which one went away before they were looked at.
    const given = [path.join(root, "deep"), path.join(root, "gone")];
    await expect(findChangedIn(given, Date.now(), disk, never)).resolves.toMatchObject({
      others: expect.arrayContaining([path.join(root, "gone")]),
    });
  });

  it("tells a changed file whose name is no UTF-8 by its date", async () => {
    const at = Buffer.concat([Buffer.from(`${root}/r`), Buffer.from([0xe9])]);
    await writeFile(at, "one");
    await settle();
    const since = Date.now() - 5;
    await expect(findBelow(since)).resolves.toMatchObject({ isChanged: false, others: [] });
    await writeFile(at, "two");
    await expect(findBelow(since)).resolves.toMatchObject({ isChanged: true });
  });

  it("starts the system's own program only, with nothing of this process and no name of a folder", async () => {
    await findBelow(Date.now());
    expect(started.calls.length).toBeGreaterThan(3);
    for (const { program, args, options } of started.calls) {
      expect(program).toBe("/usr/bin/find");
      expect(options).toMatchObject({ cwd: "/", env: { LC_ALL: "C" } });
      expect(options).not.toHaveProperty("shell");
      expect(args.join(" ")).not.toContain("omega-changed-files");
      expect(
        args.filter((arg) => /^-(exec|execdir|ok|okdir|delete|fls|fprint0?|fprintf)$/u.test(arg)),
      ).toEqual([]);
    }
  });

  it.each([
    [16, 4],
    [4, 2],
    [2, 1],
    [1, 1],
  ])("with %d cores uses %d at most", async (cores, most) => {
    started.cores = cores;
    await findBelow(Date.now());
    expect(started.most).toBe(most);
  });

  it("ends at its time", async () => {
    const found = await findChangedIn([root], Date.now(), disk, AbortSignal.abort());
    expect(found).toMatchObject({ isChanged: false, isComplete: false });
  });

  it("answers nothing where the system has no such program", async () => {
    vi.resetModules();
    started.isThere = false;
    const { findChangedIn: findAnew } = await import("./changed-files.js");
    await expect(findAnew([root], Date.now(), disk, never)).resolves.toBeUndefined();
    await expect(findAnew([root], Date.now(), disk, never)).resolves.toBeUndefined();
    expect(started.calls).toHaveLength(1);
  });
});
