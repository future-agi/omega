/** Only Windows has paths on another computer. Here a folder with a name of its own stands for one, and every look at it is noted. */
import {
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
  const seen = <F extends (...args: never[]) => unknown>(look: F): F =>
    Object.assign((...args: Parameters<F>) => {
      looked.push(String(args[0]));
      return look(...args);
    }, look) as unknown as F;
  return {
    ...fs,
    lstatSync: seen(fs.lstatSync as never),
    readFileSync: seen(fs.readFileSync as never),
    readdirSync: seen(fs.readdirSync as never),
  };
});
vi.mock("./disk-paths.js", async (original) => {
  const own = await original<typeof import("./disk-paths.js")>();
  const lookup = (place: string) => (place.includes("other-computer") ? undefined : place);
  return {
    ...own,
    lookupSpelling: lookup,
    isOnThisComputer: (place: string) => own.isOnThisComputer(place, lookup, "win32"),
  };
});
const { hasFarRepositoryBelow, repositoryLeadsAway } = await import("./git-leads-away.js");
const leadsAway = (all = false): boolean => repositoryLeadsAway(root, undefined, all);
const { wayOut } = await vi.importActual<typeof import("./disk-paths.js")>("./disk-paths.js");

let base = "";
let root = "";
const put = (name: string, text = "x\n"): void => {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), text);
};
/** A part of the project that is a link to there. */
const link = (name: string) => (): void => {
  const there = path.join(base, AWAY, "part");
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  try {
    renameSync(path.join(root, name), there);
  } catch {
    // Git makes this part only when it needs it.
  }
  symlinkSync(there, path.join(root, name));
};
const config = (text: string) => (): void => put(".git/config", `[core]\n\tbare = false\n${text}`);
const looksThere = (): string[] => looked.filter((place) => place.includes(AWAY));

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-git-away-")));
  root = path.join(base, "project");
  mkdirSync(path.join(base, AWAY));
  put(".git/HEAD", "ref: refs/heads/main\n");
  put(".git/refs/heads/main", "0000\n");
  put(".git/config", "[core]\n\tbare = false\n");
  put("src/a.ts");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  looked.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

describe("a repository that leads git to another computer", () => {
  it.each([
    ["HEAD", link(".git/HEAD")],
    ["its settings", link(".git/config")],
    ["its branches", link(".git/refs/heads")],
    ["the branch in use", link(".git/refs/heads/main")],
    ["the list of ignored files", link(".git/info/exclude")],
    ["all of it", link(".git")],
    [
      "a file that names it",
      (): void => (
        rmSync(path.join(root, ".git"), { recursive: true }),
        put(".git", `gitdir: ../${AWAY}/git\n`)
      ),
    ],
    ["a common folder", (): void => put(".git/commondir", `../../${AWAY}\n`)],
    ["an included file", config(`[include]\n\tpath = ../../${AWAY}/settings\n`)],
    [
      "one on the line of its section",
      config(`[include] path = "../../${AWAY}/settings" ; ours\n`),
    ],
    [
      "one with a condition",
      config(`[includeIf "gitdir/i:x]y"]\n\tpath = ../../${AWAY}/settings\n`),
    ],
    [
      "one that a file of the project includes",
      (): void => {
        config("[include]\n\tpath = ../git/shared\n")();
        put("git/shared", "[include]\n\tpath = more\n");
        put("git/more", `[core]\n\texcludesFile = ../${AWAY}/ignored\n`);
      },
    ],
    [
      "files that include each other",
      (): void => {
        config("[include]\n\tpath = ../a\n")();
        put("a", "[include]\n\tpath = a\n");
      },
    ],
    ["a list of attributes", config(`[core]\n\tattributesFile = ../${AWAY}/attributes\n`)],
    [
      "the address of a partial clone",
      config(
        `[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\tpromisor\n\turl = ../${AWAY}/x\n`,
      ),
    ],
    [
      "another address for one",
      config(
        `[remote "o"]\n\tpromisor = true\n\turl = x:y\n[url "../${AWAY}/"]\n\tinsteadOf = x:\n`,
      ),
    ],
    [
      "an old address for one",
      (): void => {
        config(`[extensions]\n\tpartialClone = o\n`)();
        put(".git/remotes/o", `URL: ../${AWAY}/x\nPull: main\n`);
      },
    ],
    ["the order of a diff", config(`[diff]\n\torderFile = ../${AWAY}/order\n`)],
    ["a list of names", config(`[mailmap]\n\tfile = "../${AWAY}/names" # all of them\n`)],
    ["a setting that nobody knows yet", config(`[new "one"]\n\tthing = ../${AWAY}/x\n`)],
  ])("is known by its text: %s", (_name, make) => {
    make();
    looked.length = 0;
    expect(leadsAway()).toBe(true);
    expect(looksThere()).toEqual([]);
  });

  it.each([
    ["as git makes it", (): void => {}],
    [
      "with a file of the project included",
      (): void => {
        config("[include]\n\tpath = ../shared\n")();
        put("shared", "[alias]\n\ts = status\n");
      },
    ],
    ["with one that is not there", config("[include]\n\tpath = ~/not-there\n")],
    [
      "with programs there, which this call does not start",
      config(`[diff "x"]\n\tcommand = ${AWAY}/x\n[mergetool "y"]\n\tpath = ${AWAY}/y\n`),
    ],
    [
      "with a comment about it",
      config(`# [include] path = ${AWAY}/x\n\t; excludesFile = ${AWAY}/y\n`),
    ],
  ])("is not one %s", (_name, make) => {
    make();
    expect(leadsAway()).toBe(false);
  });

  it.each([
    ["a pack", link(".git/objects/pack/pack-1.pack")],
    ["one object", link(".git/objects/ab/cdef")],
    ["another branch", link(".git/refs/heads/topic/a")],
    ["a log", link(".git/logs/HEAD")],
    ["a merge that is under way", link(".git/MERGE_HEAD")],
    [
      "a link that stays here, with another behind it",
      (): void => {
        link("shared/refs/a")();
        symlinkSync("../shared", path.join(root, ".git", "more"));
      },
    ],
    [
      "objects of another repository",
      (): void => put(".git/objects/info/alternates", `# ours\n../../../${AWAY}/objects\n`),
    ],
    [
      "objects of one that has them from there",
      (): void => {
        put(".git/objects/info/alternates", "../../near/objects\n");
        put("near/objects/info/alternates", `"../../../${AWAY}/objects"\n`);
      },
    ],
  ])("is known where git looks deeper: %s", (_name, make) => {
    put(".git/objects/pack/pack-0.pack");
    put(".git/lfs/objects/ab/cd");
    symlinkSync("refs", path.join(root, ".git", "own"));
    link(".git/lfs/objects/ab/away")();
    rmSync(path.join(base, AWAY, "part"), { force: true });
    expect(leadsAway(true)).toBe(false);
    make();
    looked.length = 0;
    expect(leadsAway(true)).toBe(true);
    expect(looksThere()).toEqual([]);
  });

  it("is found below the project, where git lists new files", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    // An answer counts for a second.
    const isFar = (): boolean => {
      vi.advanceTimersByTime(1_100);
      return hasFarRepositoryBelow(root);
    };
    try {
      put("lib/deep/x");
      expect(isFar()).toBe(false);
      put("lib/deep/.git/HEAD");
      expect(isFar()).toBe(false);
      link("lib/deep/.git/objects")();
      expect(hasFarRepositoryBelow(root)).toBe(false);
      expect(isFar()).toBe(true);
      rmSync(path.join(root, "lib"), { recursive: true });
      link("lib/deep/.git")();
      looked.length = 0;
      expect(isFar()).toBe(true);
      expect(looksThere()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("is nothing that macOS and Linux know", () => {
    link("lib/.git")();
    vi.restoreAllMocks();
    expect(hasFarRepositoryBelow(root)).toBe(false);
  });
});

describe("the way of a path", () => {
  const lookup = (place: string) => (place.includes(AWAY) ? undefined : place);
  const out = (name: string) => wayOut(path.join(root, name), lookup, "win32");

  it("ends at the place its links name on another computer", () => {
    symlinkSync(path.join(base, AWAY), path.join(root, "far"));
    symlinkSync("../far/docs", path.join(root, "src", "docs"));
    expect(out("far")).toEqual({ place: path.join(base, AWAY) });
    expect(out("far/x/y")).toEqual({ place: path.join(base, AWAY, "x", "y") });
    expect(out("src/docs/a.md")).toEqual({ place: path.join(base, AWAY, "docs", "a.md") });
  });

  it("goes on through links that stay here, and past what is not there", () => {
    symlinkSync("src", path.join(root, "near"));
    expect(out("near/a.ts")).toBeUndefined();
    expect(out("near/none/b")).toBeUndefined();
    expect(wayOut(path.join(root, "near"), lookup, "linux")).toBeUndefined();
  });

  it("has no end when links lead in a circle", () => {
    symlinkSync("two", path.join(root, "one"));
    symlinkSync("one", path.join(root, "two"));
    expect(out("one/a")).toEqual({ place: undefined });
  });
});
