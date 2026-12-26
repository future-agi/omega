/** Only Windows has paths on another computer. Here a folder with a name of its own stands for one, and every look at it is noted. */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const readdir = (...args: Parameters<typeof fs.readdir>) => {
    looked.push(String(args[0]));
    return fs.readdir(...args);
  };
  return { ...fs, readdir };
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
const { ownGitAt } = await import("./own-git.js");
const { namesInIndex } = await import("./git-index.js");

let base = "";
let root = "";
const put = (name: string, text = "x\n"): void => {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), text);
};
const git = (...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
    cwd: root,
    encoding: "utf8",
  });
/** An index as git writes it, with any names. */
function writeIndex(file: string, names: readonly string[], link?: string): void {
  const entries = names.map((name) => {
    const text = Buffer.from(name, "utf8");
    const entry = Buffer.alloc((62 + text.length + 8) & ~7);
    entry.writeUInt32BE(0o100644, 24);
    entry.writeUInt16BE(Math.min(text.length, 0xfff), 60);
    text.copy(entry, 62);
    return entry;
  });
  const head = Buffer.alloc(12);
  head.write("DIRC", "latin1");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(names.length, 8);
  const shared = Buffer.from(link === undefined ? "" : `6c696e6b00000014${link}`, "hex");
  const at = path.join(root, file);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, Buffer.concat([head, ...entries, shared, Buffer.alloc(20, 1)]));
}
/** A part of the project that is a link to there. */
const link = (name: string): void => {
  const at = path.join(root, name);
  mkdirSync(path.dirname(at), { recursive: true });
  rmSync(at, { recursive: true, force: true });
  symlinkSync(path.join(base, "other-computer", "part"), at);
};
/** After the answer has got old a new look goes on beside the chat. */
async function later(is: "open" | "closed"): Promise<void> {
  vi.advanceTimersByTime(3_600_000);
  await vi.waitFor(() => expect(ownGitAt(root)).toBe(is));
}
const looksThere = (): string[] => looked.filter((place) => place.includes("other-computer"));

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-own-git-")));
  root = path.join(base, "project");
  mkdirSync(root);
  git("init", "--quiet");
  put("src/a.ts");
  put("src/deep/b.ts");
  put(".gitignore", "node_modules\ndist/\n/build\n*.log\n");
  git("add", ".");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  looked.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

describe("git of Omega in a folder nobody trusts", () => {
  it("is open in a repository that stays here, and outside one", () => {
    put("node_modules/x/index.js");
    expect(ownGitAt(path.join(root, "src/deep"))).toBe("open");
    expect(ownGitAt(root, ["status", "--ignored"])).toBe("open");
    mkdirSync(path.join(base, "plain"));
    expect(ownGitAt(path.join(base, "plain"))).toBe("open");
  });

  it.each([
    ["a `.gitignore`", "lib/.gitignore"],
    ["a folder with files that git knows", "src/deep"],
    ["a link of any other name", "docs/notes.txt"],
    ["a link in an ignored folder", "node_modules/x/.bin"],
  ])("is closed when a link leads there: %s", (_name, name) => {
    link(name);
    expect(ownGitAt(root)).toBe("closed");
    // It reads no files, but git keeps lists there that can name one behind a link.
    expect(ownGitAt(root, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("closed");
    expect(looksThere()).toEqual([]);
  });

  it("is closed when the settings put the files into another folder", () => {
    mkdirSync(path.join(base, "beside"));
    git("config", "core.worktree", "../../beside");
    expect(ownGitAt(root, ["rev-parse", "HEAD"])).toBe("closed");
    git("--work-tree=.", "config", "core.worktree", "..");
    vi.advanceTimersByTime(1_100);
    expect(ownGitAt(root)).toBe("open");
  });

  it.each([
    ["is empty", () => rmSync(path.join(root, ".git"), { recursive: true })],
    ["has no HEAD", () => rmSync(path.join(root, ".git/HEAD"))],
    ["has a HEAD that says nothing", () => put(".git/HEAD", "nothing\n")],
    ["has no objects", () => rmSync(path.join(root, ".git/objects"), { recursive: true })],
  ])("is closed where `.git` %s, for git takes the repository around it", (_name, make) => {
    make();
    mkdirSync(path.join(root, ".git"), { recursive: true });
    expect(ownGitAt(path.join(root, "src"), ["rev-parse", "HEAD"])).toBe("closed");
  });

  it("finds the repository around a folder that was opened by a link", () => {
    symlinkSync(path.join(root, "src"), path.join(base, "opened"));
    expect(ownGitAt(path.join(base, "opened"))).toBe("open");
    git("config", "core.excludesFile", path.join(base, "other-computer", "x"));
    vi.advanceTimersByTime(1_100);
    expect(ownGitAt(path.join(base, "opened"), ["rev-parse", "HEAD"])).toBe("closed");
    expect(ownGitAt(path.join(base, "not there"))).toBe("closed");
  });

  it("is closed in a folder that is a repository itself", () => {
    renameSync(path.join(root, ".git"), path.join(base, "store"));
    expect(ownGitAt(path.join(base, "store/refs"), ["rev-parse", "HEAD"])).toBe("closed");
    put("near/HEAD");
    expect(ownGitAt(path.join(root, "near"))).toBe("open");
    put("near/commondir");
    expect(ownGitAt(path.join(root, "near"))).toBe("closed");
  });

  it.each([
    "/other/x",
    "a//b/x",
    "..\\other\\x",
    "c:/other/x",
    "../other/x",
    "a/../b/x",
    "node_modules./x",
    "NODE_M~1/x",
    "node_modules::$DATA/x",
  ])("is closed when the index holds a name that git puts in none: %s", async (name) => {
    writeIndex(".git/index", ["src/a.ts", name]);
    expect(ownGitAt(root)).toBe("closed");
    writeIndex(".git/index", ["src/a.ts"]);
    await later("open");
  });

  it("is closed when the length of a name is another one than the index says", () => {
    writeIndex(".git/index", ["src/a.ts", "b"]);
    const at = path.join(root, ".git/index");
    const bytes = readFileSync(at);
    bytes.writeUInt16BE(3, 12 + 60);
    writeFileSync(at, bytes);
    expect(ownGitAt(root)).toBe("closed");
  });

  it("is open with names that only look like those", () => {
    writeIndex(".git/index", [
      "n".repeat(5_000),
      "x~1",
      "a.b/..c/d~e/x",
      ".x/y",
      "x y/z",
      "\u00e9/\u4e2d",
    ]);
    expect(ownGitAt(root)).toBe("open");
  });

  it("is closed when a `.git` file names a folder that nobody can read here", () => {
    for (const sign of ["\0", "\uFFFD"]) {
      put("sub/.git", `gitdir: ../near${sign}/x\n`);
      expect(ownGitAt(path.join(root, "sub"), ["rev-parse", "HEAD"])).toBe("closed");
      expect(ownGitAt(root)).toBe("closed");
    }
  });

  it("is closed when a repository below holds such a name", () => {
    put("sub/.git/HEAD", "ref: refs/heads/main\n");
    writeIndex("sub/.git/index", ["../other/x"]);
    expect(ownGitAt(root)).toBe("closed");
  });

  it("looks through a repository below as deep as git does, when git goes in there", async () => {
    put("sub/.git/HEAD", "ref: refs/heads/main\n");
    mkdirSync(path.join(root, "sub/.git/refs"));
    put("sub/.git/objects/info/alternates", `${path.join(base, "other-computer")}/objects\n`);
    expect(ownGitAt(root)).toBe("open");
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    await later("closed");
  });

  it("follows a link that stays here for the names behind it", async () => {
    mkdirSync(path.join(base, "shared"));
    symlinkSync(path.join(base, "other-computer", "x"), path.join(base, "shared/there"));
    symlinkSync("../shared", path.join(root, "own"));
    expect(ownGitAt(root)).toBe("open");
    writeIndex(".git/index", ["own/there/x"]);
    await later("closed");
    expect(looksThere()).toEqual([]);
  });

  it("comes to an end when a link leads back to its own folder", () => {
    symlinkSync(".", path.join(root, "again"));
    writeIndex(".git/index", ["again/x"]);
    expect(ownGitAt(root)).toBe("closed");
  });

  it("is closed when a list of branches names a table in another folder", () => {
    put(".git/reftable/tables.list", "0x01-0x02-ab.ref\n");
    expect(ownGitAt(root)).toBe("open");
    put(".git/reftable/tables.list", "0x01-0x02-ab.ref\n../../own/x.ref\n");
    vi.advanceTimersByTime(1_100);
    expect(ownGitAt(root, ["rev-parse", "HEAD"])).toBe("closed");
  });

  it("is closed when the place of a worktree or of a repository below leads there", () => {
    const away = path.join(base, "other-computer");
    for (const [name, text] of [
      ["commondir", "../..\n"],
      ["gitdir", `${away}/w/.git\n`],
    ] as const)
      put(`.git/worktrees/w/${name}`, text);
    expect(ownGitAt(root)).toBe("closed");
    put(".git/worktrees/w/gitdir", `${root}/../w/.git\n`);
    vi.advanceTimersByTime(1_100);
    expect(ownGitAt(root)).toBe("open");
    for (const name of ["HEAD", "refs/heads/config"]) put(`.git/modules/m/${name}`, "0\n");
    put(".git/modules/m/objects/info/alternates", `${away}/objects\n`);
    vi.advanceTimersByTime(1_100);
    expect(ownGitAt(root)).toBe("closed");
  });

  it("waits in a large project, and opens or closes when the look has ended beside the chat", async () => {
    for (let n = 0; n < 30; n += 1) put(`many/${n}/x`);
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 40));
    expect(ownGitAt(root)).toBe("looking");
    expect(ownGitAt(root, ["rev-parse", "HEAD"])).toBe("open");
    expect(ownGitAt(root, ["ls-files", "-z", "--", "x"])).toBe("open");
    expect(ownGitAt(root, ["ls-files", "-z", "-o"])).toBe("looking");
    clock.mockRestore();
    await vi.waitFor(() => expect(ownGitAt(root)).toBe("open"));
    // The answer counts while a new look goes on.
    link("many/7/.gitignore");
    vi.advanceTimersByTime(3_600_000);
    expect(ownGitAt(root)).toBe("open");
    await vi.waitFor(() => expect(ownGitAt(root)).toBe("closed"));
    expect(looksThere()).toEqual([]);
  });
});

describe("the names in an index", () => {
  const isHere = (): boolean => true;
  const read = (file = ".git/index", idSize = 20) =>
    namesInIndex(path.join(root, file), idSize, isHere);

  it.each([
    ["version 2", () => git("update-index", "--index-version=2")],
    ["version 3", () => git("update-index", "--index-version=3", "--skip-worktree", "z")],
    ["version 4", () => git("update-index", "--index-version=4")],
    ["blocks", () => git("-c", "index.threads=4", "update-index", "--index-version=2")],
    [
      "blocks of version 4",
      () => git("-c", "index.threads=4", "update-index", "--index-version=4"),
    ],
    ["one with a part in another file", () => git("update-index", "--split-index")],
    [
      "one with longer names of objects",
      () => {
        rmSync(path.join(root, ".git"), { recursive: true });
        git("init", "--quiet", "--object-format=sha256");
        git("add", "-f", ".");
      },
    ],
  ])("are read from %s", (_name, make) => {
    for (const name of ["Node_Modules/@a/b/c.js", "node_x/y", "z", `${"long/".repeat(40)}x`])
      put(name);
    git("add", "-f", ".");
    make();
    const threads = _name.startsWith("blocks") ? "4" : "1";
    put("later/x");
    git("-c", `index.threads=${threads}`, "add", ".");
    expect(readFileSync(path.join(root, ".git/index")).includes("IEOT")).toBe(threads === "4");
    const hasLongIds = _name === "one with longer names of objects";
    const names = read(undefined, hasLongIds ? 32 : 20)!;
    expect(read(undefined, hasLongIds ? 20 : 32)).toBeUndefined();
    const listed = git("ls-files", "-z")
      .split("\0")
      .filter((name) => name !== "");
    const wanted = new Set(
      listed.flatMap((name) => {
        const parts = name.toUpperCase().split("/");
        const folders = parts.slice(1).map((_part, at) => `${parts.slice(0, at + 1).join("/")}/`);
        return [...folders, name.toUpperCase()];
      }),
    );
    expect([...names].filter((name) => name !== "").sort()).toEqual([...wanted].sort());
    expect(names.has("NODE_MODULES/@A/")).toBe(true);
  });

  it("are read with the length of the ids that the settings give", () => {
    rmSync(path.join(root, ".git"), { recursive: true });
    git("init", "--quiet", "--object-format=sha256");
    git("add", ".");
    expect(ownGitAt(root)).toBe("open");
    const settings = readFileSync(path.join(root, ".git/config"), "utf8");
    put(".git/config", settings.replace("sha256", "sha1"));
    vi.advanceTimersByTime(3_600_000);
    ownGitAt(root);
    expect(ownGitAt(root)).toBe("closed");
  });

  it("are not known when git could read others in blocks, or with other flags", () => {
    for (const name of ["a1", "a2", "a3", "a4", "a5", "a6"]) put(name);
    git("-c", "index.threads=4", "add", ".");
    const index = path.join(root, ".git/index");
    const bytes = readFileSync(index);
    expect(read()).toBeDefined();
    for (const [part, at] of [
      ["EOIE", 8],
      ["IEOT", 20],
      ["IEOT", 24],
    ] as const) {
      const other = Buffer.from(bytes);
      const place = other.lastIndexOf(part) + at;
      other.writeUInt32BE(other.readUInt32BE(place) + 1, place);
      writeFileSync(index, other);
      expect(read()).toBeUndefined();
    }
    // More flags in version 2, where git writes none and reads them all the same.
    writeIndex(".git/index", ["\0\0b"]);
    const more = readFileSync(index);
    more.writeUInt16BE(0x4001, 12 + 60);
    writeFileSync(index, more);
    expect([...read()!]).toEqual(["B"]);
    more.writeUInt16BE(1, 12 + 62);
    writeFileSync(index, more);
    expect(read()).toBeUndefined();
  });

  it("are not known when a file is cut, is no index, or names a part that is not there", () => {
    const index = path.join(root, ".git", "index");
    const file = ".git/index";
    expect(read(".git/none")).toEqual(new Set());
    writeIndex(file, ["a"], "ab".repeat(20));
    expect(read()).toBeUndefined();
    writeIndex(`.git/sharedindex.${"ab".repeat(20)}`, ["b/c"]);
    expect([...read()!].sort()).toEqual(["A", "B/", "B/C"]);
    // A part that names one more, such as itself.
    writeIndex(`.git/sharedindex.${"ab".repeat(20)}`, ["b/c"], "ab".repeat(20));
    expect(read()).toBeUndefined();
    writeFileSync(index, "DIRC\0\0\0\x02\0\0\0\x09abc");
    expect(read()).toBeUndefined();
    writeFileSync(index, "nothing of the kind");
    expect(read()).toBeUndefined();
  });
});

describe("the settings of a repository", () => {
  const away = "../other-computer/x";
  const said = (text: string): string => {
    writeFileSync(path.join(root, ".git/config"), text);
    vi.advanceTimersByTime(1_100);
    return ownGitAt(root, ["rev-parse", "HEAD"]);
  };

  it.each([
    ["a return without a new line", `[include]\n\tpath = ${away}\r;x\n`],
    ["a second section on the line", `[a][include]path = ${away}\n`],
    ["one behind a name in quotes", `[a "b"] [include] path = ${away}\n`],
    ["a backslash at the end of a comment", `[a]\n# x \\\n[include] path = ${away}\n`],
    ["one behind a value", `[a]\nb = c # x \\\n[include] path = ${away}\n`],
    ["a sign that ends lines elsewhere", `[include]\n\tpath = ${away}\u2028\n`],
    ["a path that need not be there", `[core]\n\texcludesFile = :(optional)${away}\n`],
    ["quotes in the middle", `[include]\n\tpath = ../"other"-comp"uter/x"\n`],
    ["a value over two lines", `[core]\n\texcludesFile = ../other-\\\ncomputer/x\n`],
    ["a sign where git stops", "[include]\n\tpath = ../inc\0x\n"],
    [
      "a slash as a number in an address",
      '[extensions]\n\tpartialClone = o\n[remote "o"]\n\turl = file:///%2Fother/x\n',
    ],
    ["bytes that are no UTF-8", Buffer.from("[include]\n\tpath = ../\xe9/x\n", "latin1") as never],
    ["an address of the branches", "[extensions]\n\trefStorage = files:///x\n"],
    ["what git cannot read either", "[include\n"],
    ["a value without its end", `[a]\n\tb = "c\n`],
  ])("are read as git reads them: %s", (_name, text) => {
    expect(said(text)).toBe("closed");
  });

  it("stay open with everything that people write there", () => {
    expect(
      said(
        [
          "\uFEFF# ours\r",
          "[core]\r",
          "\trepositoryformatversion = 0 ; first\r",
          "\tbare = false\r",
          "\tautocrlf",
          `[remote "origin"] url = ${away}`,
          "\tfetch = +refs/heads/*:refs/remotes/origin/*",
          '[branch "topic/#12 \\"x\\""]',
          "\tremote = origin\n\tmerge = refs/heads/topic/#12",
          "[alias]",
          `\tl = "!f() { git log --format='%h %s' \\"$@\\"; }; f"`,
          '\tst = status \\\n\t\t--short # with a "quote',
          "[user]\n\tname = J\u00f6rg",
          '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\trequired = true',
          "[new.old]\n\tkey-1 =",
        ].join("\n"),
      ),
    ).toBe("open");
    const inLatin = Buffer.from("[user]\n\tname = J\xf6rg\n", "latin1");
    expect(said(inLatin as never)).toBe("open");
  });

  it("stay closed for objects from a place in another spelling", () => {
    const list = path.join(root, ".git/objects/info/alternates");
    writeFileSync(list, '"/a b/objects"\n');
    expect(said("")).toBe("open");
    writeFileSync(list, '"\\057other/objects"\n');
    expect(said("")).toBe("closed");
  });
});
