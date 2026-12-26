/** A path on another computer is decided by its text. A folder with a name of its own stands for one here: only Windows has them. */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AWAY = "other-computer";
const looked = vi.hoisted((): string[] => []);
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const { basename, dirname, join } = await import("node:path");
  /** Where a look ends: behind the links on the way, and behind the last one too unless it asks about the link itself. */
  const endOf = (place: string, isLink: boolean): string => {
    try {
      return isLink
        ? join(fs.realpathSync(dirname(place)), basename(place))
        : fs.realpathSync(place);
    } catch {
      return place;
    }
  };
  const seen = <F extends (...args: never[]) => unknown>(look: F): F =>
    Object.assign((...args: Parameters<F>) => {
      const place = String(args[0]);
      looked.push(place, endOf(place, (look as unknown) === fs.lstatSync));
      return look(...args);
    }, look) as unknown as F;
  return {
    ...fs,
    accessSync: seen(fs.accessSync),
    existsSync: seen(fs.existsSync),
    lstatSync: seen(fs.lstatSync as never),
    readFileSync: seen(fs.readFileSync as never),
    readdirSync: seen(fs.readdirSync as never),
    realpathSync: seen(fs.realpathSync as never),
    statSync: seen(fs.statSync as never),
  };
});
vi.mock("./disk-paths.js", async (original) => {
  const own = await original<typeof import("./disk-paths.js")>();
  const lookupSpelling = (place: string): string | undefined =>
    place.includes("other-computer") ? undefined : own.lookupSpelling(place);
  // The way of Windows, which reads each link on the way.
  const isOnThisComputer = (place: string) => own.isOnThisComputer(place, lookupSpelling, "win32");
  return { ...own, isOnThisComputer, lookupSpelling };
});
const { gitWorkOf } = await import("./sandbox-git-work.js");
const { isOnThisComputer } =
  await vi.importActual<typeof import("./disk-paths.js")>("./disk-paths.js");

let root = "";
const git = (...args: string[]): void => {
  const done = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (done.status !== 0) throw new Error(done.stderr);
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-git-places-")));
  mkdirSync(path.join(root, AWAY, "hooks"), { recursive: true });
  for (const file of ["a.txt", `${AWAY}/x`, `${AWAY}/hooks/pre-commit`, `${AWAY}/settings`])
    writeFileSync(path.join(root, file), "", { mode: 0o755 });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Ada");
  git("config", "user.email", "ada@example.com");
  git("add", "a.txt");
  git("commit", "-qm", "first");
  looked.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const workOf = (line: string, cwd = root) => gitWorkOf(["bash", "-lc", line], root, cwd);
const looksThere = (): string[] => looked.filter((place) => place.includes(AWAY));

describe("a line of git commands with a path on another computer", () => {
  it.each([
    `cd ${AWAY} && git add x`,
    `git -C ${AWAY} add x`,
    `git -C ${AWAY} status && git add a.txt`,
    `git add ${AWAY}/x`,
    `git add '${AWAY}/*'`,
    `git add a.txt ${AWAY}/x`,
    `git rm ${AWAY}/x`,
    `git mv a.txt ${AWAY}/a.txt`,
    `git restore ${AWAY}/x`,
    `git checkout ${AWAY}/x`,
    `git checkout ${AWAY}`,
    `git switch ${AWAY}`,
    `git switch -c new ${AWAY}`,
    `git clean -f ${AWAY}`,
    `git init ${AWAY}`,
    `git push ${AWAY}/shop.git main`,
    `git commit -F ${AWAY}/x`,
    `git commit -F${AWAY}/x`,
    `git commit --file=${AWAY}/x`,
    `git add a.txt && cat ${AWAY}/x`,
  ])("%s: is no git work here, and nothing there is looked at", (line) => {
    expect(workOf(line)).toBeUndefined();
    expect(looksThere()).toEqual([]);
  });

  it("the same when the command starts there", () => {
    expect(workOf("git add x", path.join(root, AWAY))).toBeUndefined();
    expect(looksThere()).toEqual([]);
  });

  const config = (text: string) => (): void =>
    writeFileSync(path.join(root, ".git", "config"), text, { flag: "a" });
  /** Commands whose words are read with the settings, the branch, the branches or the remotes. */
  const LINES = [
    "git add a.txt",
    "git add -A && git commit -am second",
    "git push origin main",
    "git fetch origin",
    "git checkout main",
    "git checkout other",
    "git switch other",
    "git restore a.txt",
  ];
  /** A part of `.git` that is a link to there. */
  const link = (name: string) => (): void => {
    const there = path.join(root, AWAY, path.basename(name));
    if (existsSync(path.join(root, ".git", name))) renameSync(path.join(root, ".git", name), there);
    else writeFileSync(there, "");
    symlinkSync(there, path.join(root, ".git", name));
  };
  it.each([
    ["an included file", config(`[include]\n\tpath = ../${AWAY}/settings\n`)],
    ["one in quotes", config(`[include] path = "../${AWAY}/settings"\n`)],
    ["one over two rows", config(`[include]\n\tpath = ../other-\\\ncomputer/settings\n`)],
    ["one for a branch", config(`[includeIf "onbranch:main"]\n\tpath=../${AWAY}/settings\n`)],
    ["a work tree", config(`[core]\n\tworktree = ../${AWAY}\n`)],
    ["a list of ignored files", config(`[core]\n\texcludesFile = ../${AWAY}/settings\n`)],
    [
      "another store of objects",
      (): void =>
        writeFileSync(
          path.join(root, ".git", "objects", "info", "alternates"),
          `# of another\n../../${AWAY}/objects\n`,
        ),
    ],
    [
      "one by its whole path",
      (): void => {
        const there = path.join(root, AWAY, "objects");
        writeFileSync(path.join(root, ".git", "objects", "info", "alternates"), `"${there}"\n`);
      },
    ],
    ["a linked list of such stores", link("objects/info/alternates")],
    ["linked packs", link("objects/pack")],
    ["a linked history of the branches", link("logs/HEAD")],
    ["linked settings", link("config")],
    ["a linked HEAD", link("HEAD")],
    ["linked refs", link("refs")],
    ["linked objects", link("objects")],
    ["linked branches", link("refs/heads")],
    ["linked tags", link("refs/tags")],
    ["linked branches of the remotes", link("refs/remotes")],
    ["linked packed branches", link("packed-refs")],
    ["linked settings of the work tree", link("config.worktree")],
    ["a linked list of ignored files", link("info/exclude")],
    [
      "a common folder",
      (): void => writeFileSync(path.join(root, ".git", "commondir"), `../${AWAY}\n`),
    ],
  ])("starts no git where the repository leads there: %s", (_name, change) => {
    change();
    for (const line of LINES) {
      looked.length = 0;
      expect(workOf(line), line).toBeUndefined();
      expect(looksThere(), line).toEqual([]);
    }
  });

  it("takes a branch whose file is a link to there for a branch, and does not look at it", () => {
    git("branch", "other");
    link("refs/heads/other")();
    for (const line of LINES) {
      looked.length = 0;
      workOf(line);
      expect(looksThere(), line).toEqual([]);
    }
    expect(workOf("git checkout other")).toContain("Sandbox command is refused");
  });

  it("follows no `.git` that is a link to there, at the top or below", () => {
    mkdirSync(path.join(root, "sub"));
    symlinkSync(path.join(root, AWAY), path.join(root, "sub", ".git"));
    looked.length = 0;
    expect(workOf("cd sub && git add x")).toBeUndefined();
    renameSync(path.join(root, ".git"), path.join(root, AWAY, "repository"));
    symlinkSync(path.join(root, AWAY, "repository"), path.join(root, ".git"));
    expect(workOf("git add a.txt")).toBeUndefined();
    expect(workOf("git init && git add a.txt")).toBeUndefined();
    expect(looksThere()).toEqual([]);
  });

  it("starts no git on Windows where the settings include another file, which could lead there", () => {
    config("[include]\n\tpath = ../a.txt\n")();
    expect(workOf("git add a.txt")).toContain("include.path"); // git was asked, and the line is refused
    const spy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(workOf("git add a.txt")).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    [
      "another store of objects, which can name others",
      (): void =>
        writeFileSync(path.join(root, ".git", "objects", "info", "alternates"), "../../sub\n"),
    ],
    ["a linked branch", link("refs/heads/other")],
    ["a linked pack", link("objects/pack/x.pack")],
    ["a linked mark of a merge", link("MERGE_HEAD")],
  ])("starts no git on Windows with %s", (_name, change) => {
    git("branch", "other");
    change();
    looked.length = 0;
    const spy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      for (const line of LINES) expect(workOf(line), line).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(looksThere()).toEqual([]);
  });

  it("says that hooks which lie there do not run, and does not look at them", () => {
    git("config", "core.hooksPath", `${AWAY}/hooks`);
    const work = workOf("git commit --allow-empty -m second");
    expect(work).toMatchObject({ commands: ["git commit"] });
    const { leaves, notes } = work as Exclude<typeof work, string | undefined>;
    const place = path.join(root, AWAY, "hooks");
    expect(leaves).toContain(`the project's own checks ("${place}") do not run here`);
    expect(notes[0]!.split(place)).toHaveLength(3);
    expect(looksThere()).toEqual([]);
  });

  it.each([
    [".git/hooks/pre-commit", undefined, '".git/hooks/pre-commit"'],
    ["hk/pre-commit", "hk", '"hk/pre-commit"'],
    [".husky/pre-commit", ".husky/_", "husky"],
  ])("says the same of a hook that is a link to there: %s", (hook, folder, named) => {
    if (folder !== undefined) {
      mkdirSync(path.join(root, folder), { recursive: true });
      git("config", "core.hooksPath", folder);
    }
    if (folder === ".husky/_") writeFileSync(path.join(root, folder, "h"), "");
    symlinkSync(path.join(root, AWAY, "x"), path.join(root, hook));
    looked.length = 0;
    const work = workOf("git commit --allow-empty -m second");
    expect(work).toMatchObject({ commands: ["git commit"] });
    const { leaves } = work as Exclude<typeof work, string | undefined>;
    expect(leaves).toContain(`the project's own checks (${named}) do not run here`);
    expect(looksThere()).toEqual([]);
  });

  it("takes husky's own file that is a link to there for none", () => {
    mkdirSync(path.join(root, ".husky", "_"), { recursive: true });
    git("config", "core.hooksPath", ".husky/_");
    symlinkSync(path.join(root, AWAY, "x"), path.join(root, ".husky", "_", "h"));
    looked.length = 0;
    expect(workOf("git commit --allow-empty -m second")).toMatchObject({
      commands: ["git commit"],
    });
    expect(looksThere()).toEqual([]);
  });

  it("changes nothing for paths of this computer", () => {
    expect(workOf("git add a.txt")).toMatchObject({ commands: ["git add"] });
    expect(workOf("git switch -c new")).toMatchObject({ commands: ["git switch"] });
    for (const words of [`-m 'about ${AWAY}/x'`, `-am '${AWAY}/x'`, `--message='${AWAY}/x'`])
      expect(workOf(`git commit ${words}`), words).toMatchObject({ commands: ["git commit"] });
    config("[core]\n\texcludesFile = ../a.txt\n")();
    expect(workOf("git add a.txt")).toMatchObject({ commands: ["git add"] });
  });
});

describe("a link that leads to another computer", () => {
  const lookup = (place: string): string | undefined => (place.includes(AWAY) ? undefined : place);
  const isHere = (name: string): boolean =>
    isOnThisComputer(path.join(root, name), lookup, "win32");
  beforeEach(() => {
    mkdirSync(path.join(root, "sub"));
    symlinkSync(path.join(root, AWAY), path.join(root, "away"));
    symlinkSync(path.join("..", "away"), path.join(root, "sub", "again"));
    symlinkSync("a.txt", path.join(root, "near"));
    symlinkSync("round", path.join(root, "round"));
    symlinkSync("\\??\\GLOBALROOT\\Device\\Mup\\there\\share", path.join(root, "device"));
    looked.length = 0;
  });

  it.each(["away", "away/x", "sub/again/x", "sub/../away/x", "round/x"])(
    "%s is not on this computer, and nothing behind the link is looked at",
    (name) => {
      expect(isHere(name)).toBe(false);
      expect(looksThere()).toEqual([]);
    },
  );

  it("asks about the name of a device as Windows writes it elsewhere", () => {
    const asked: string[] = [];
    const answer = isOnThisComputer(
      path.join(root, "device", "x"),
      (place) => (asked.push(place), place),
      "win32",
    );
    expect(answer).toBe(true);
    expect(asked.at(-1)).toBe(path.join(root, "\\\\?\\GLOBALROOT\\Device\\Mup\\there\\share"));
  });

  it.each(["a.txt", "near", "sub", "sub/new.txt", "not/there/yet"])("%s is", (name) => {
    expect(isHere(name)).toBe(true);
  });
});
