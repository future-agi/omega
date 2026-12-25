import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeReviewDiff, computeStat, parseReviewScope } from "../git-diff.js";
import {
  decodeGitPath,
  describeUnreadFiles,
  findChangedFile,
  NEW_FILES_SHOWN_BYTES,
  OPENED_FILE_BYTES,
  parseChangedFiles,
  quoteGitPath,
  readChangedFiles,
} from "./changed-files.js";

const openFiles = vi.hoisted(() => ({ now: 0, most: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      openFiles.now += 1;
      openFiles.most = Math.max(openFiles.most, openFiles.now);
      const close = handle.close.bind(handle);
      handle.close = () => {
        openFiles.now -= 1;
        return close();
      };
      return handle;
    },
  };
});

const folders: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const made = mkdtempSync(path.join(tmpdir(), "omega-changed-files-"));
  folders.push(made);
  return made;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
  });
}

function repository(tracked: Readonly<Record<string, string>> = {}): string {
  const root = folder();
  git(root, "init", "-q");
  for (const [name, text] of Object.entries(tracked)) writeFileSync(path.join(root, name), text);
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "start");
  return root;
}

const uncommitted = parseReviewScope("--uncommitted");
const counts = async (root: string, scope = uncommitted) => {
  const { changed } = await readChangedFiles(root, scope);
  return Object.fromEntries(
    changed.files.map((file) => [file.path, [file.additions, file.deletions]]),
  );
};

describe("the files of /diff", () => {
  it("lists tracked and new files with the counts git gives, whatever they contain", async () => {
    const root = repository({
      "schema.sql": "-- one\n-- two\nkeep\n",
      "notes.md": "a\n",
      "gone.txt": "x\ny\n",
      "old name.txt": "1\n2\n3\n4\n5\n",
    });
    writeFileSync(path.join(root, "schema.sql"), "keep\n");
    writeFileSync(path.join(root, "notes.md"), "a\n++ b/src/auth.ts\n++i;\ndiff --git a/x b/x\n");
    rmSync(path.join(root, "gone.txt"));
    renameSync(path.join(root, "old name.txt"), path.join(root, "new name.txt"));
    git(root, "add", "-A");
    writeFileSync(path.join(root, "created.ts"), "one\ntwo");
    writeFileSync(path.join(root, "empty new.txt"), "");
    writeFileSync(path.join(root, "bin file.dat"), Buffer.from([1, 0, 2]));
    expect(await counts(root)).toEqual({
      "schema.sql": [0, 2],
      "notes.md": [3, 0],
      "gone.txt": [0, 2],
      "new name.txt": [0, 0],
      "created.ts": [2, 0],
      "empty new.txt": [0, 0],
      "bin file.dat": [0, 0],
    });
    const { changed } = await readChangedFiles(root, uncommitted);
    const byName = new Map(changed.files.map((file) => [file.path, file]));
    expect(byName.get("created.ts")).toMatchObject({ isNew: true, isBinary: false });
    expect(byName.get("bin file.dat")).toMatchObject({ isNew: true, isBinary: true });
    expect(byName.get("notes.md")).toMatchObject({ isNew: false });
    expect(byName.get("notes.md")!.diff).not.toContain("schema.sql");
  });

  it.runIf(process.platform !== "win32")("keeps every name git can hold", async () => {
    const root = repository();
    const names = [
      "é.txt",
      "漢字.txt",
      "a\u202eb.txt",
      "tab\there.txt",
      "line\nbreak.txt",
      'quo"te.txt',
      "back\\nslash.txt",
      " end ",
      "a b/c d.txt",
      "x b/x",
    ];
    for (const name of names) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), "x\n");
    }
    const sorted = (list: readonly string[]) => [...list].sort();
    expect(sorted(Object.keys(await counts(root)))).toEqual(sorted(names));
    // The same names once git prints their diff itself.
    git(root, "add", "-A");
    expect(sorted(Object.keys(await counts(root)))).toEqual(sorted(names));
    for (const name of names) expect(decodeGitPath(quoteGitPath(name))).toBe(name);
  });

  it.runIf(process.platform !== "win32")("prints a new file as git does", async () => {
    const root = repository();
    const contents: Readonly<Record<string, string | Buffer>> = {
      "new1.txt": "one\n",
      "two.txt": "one\r\ntwo\n\n",
      "no end.txt": "a\nb",
      'quo"te.txt': "x\n",
      "back\\slash.txt": "x\n",
      "é.txt": "é\n",
      "empty.txt": "",
      "bin.dat": Buffer.from([0, 1]),
      "run.sh": "#!/bin/sh\n",
    };
    for (const [name, text] of Object.entries(contents)) writeFileSync(path.join(root, name), text);
    chmodSync(path.join(root, "run.sh"), 0o755);
    symlinkSync("two.txt", path.join(root, "link"));
    const { diff } = await readChangedFiles(root, uncommitted);
    // The text /review sends is git's own. The list leaves out only the line with the content ids.
    const review = await computeReviewDiff(root, uncommitted);
    expect(diff).toBe(review.diff!.replaceAll(/^index [0-9a-f.]+(?: \d+)?\n/gmu, ""));
    expect(diff).toContain("+++ b/new1.txt\n");
  });

  it("leaves the text for /review as git prints it, name by name", async () => {
    const root = repository({ "kept.txt": "a\n" });
    writeFileSync(path.join(root, "kept.txt"), "b\n");
    const names = ["new1.txt", "sp ace.txt", "é.txt"];
    for (const name of names) writeFileSync(path.join(root, name), "x\n");
    const printed = (args: readonly string[]): string => {
      try {
        return git(root, ...args);
      } catch (error) {
        return (error as { stdout: string }).stdout;
      }
    };
    const review = await computeReviewDiff(root, uncommitted);
    expect(review.command).toBe("git diff HEAD");
    expect(review.diff).toBe(
      [
        printed(["diff", "HEAD"]),
        ...names.map((name) => printed(["diff", "--no-index", "--", "/dev/null", name])),
      ].join("\n"),
    );
  });

  it("reads plain git output, whatever diff settings the person has", async () => {
    const root = repository({ "kept.txt": "a\n" });
    for (const [key, value] of [
      ["diff.mnemonicPrefix", "true"],
      ["diff.noprefix", "true"],
      ["color.ui", "always"],
      ["diff.external", "false"],
    ]) {
      git(root, "config", key!, value!);
    }
    writeFileSync(path.join(root, "kept.txt"), "b\n");
    writeFileSync(path.join(root, "new.txt"), "x\n");
    expect(await counts(root)).toEqual({ "kept.txt": [1, 1], "new.txt": [1, 0] });
  });

  it.each(["log", "diff"])(
    "lists a submodule that moved, also when git prints its diff as a %s",
    async (setting) => {
      const root = repository({ "kept.txt": "a\n" });
      const inner = path.join(root, "mod");
      mkdirSync(inner);
      git(inner, "init", "-q");
      git(inner, "commit", "-q", "--allow-empty", "-m", "one");
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "with the submodule");
      git(root, "config", "diff.submodule", setting);
      writeFileSync(path.join(inner, "inside.txt"), "x\n");
      git(inner, "add", "-A");
      git(inner, "commit", "-q", "-m", "two");
      expect(await counts(root)).toEqual({ mod: [1, 1] });
      writeFileSync(path.join(root, "kept.txt"), "b\n");
      const { changed } = await readChangedFiles(root, uncommitted);
      expect(changed.files.map((file) => file.path)).toEqual(["kept.txt", "mod"]);
      expect(changed.files[0]!.diff).not.toContain("ubmodule");
    },
  );

  it("works before the first commit, and names files from the top of the repository", async () => {
    const root = folder();
    git(root, "init", "-q");
    mkdirSync(path.join(root, "sub"));
    writeFileSync(path.join(root, "staged.txt"), "x\n");
    git(root, "add", "-A");
    writeFileSync(path.join(root, "sub", "new.txt"), "x\n");
    expect(await counts(path.join(root, "sub"))).toEqual({
      "staged.txt": [1, 0],
      "sub/new.txt": [1, 0],
    });
  });

  it("lists the other scopes too, with the file that was asked for", async () => {
    const root = repository({ "kept.txt": "a\n" });
    writeFileSync(path.join(root, "kept.txt"), "b\n");
    writeFileSync(path.join(root, "new.txt"), "x\n");
    git(root, "add", "kept.txt");
    const { changed } = await readChangedFiles(root, parseReviewScope("--staged kept.txt"));
    expect(changed.files.map((file) => file.path)).toEqual(["kept.txt"]);
    expect(changed.path).toBe("kept.txt");
  });

  it.runIf(process.platform !== "win32")(
    "shows where a new link points and never opens what it points to",
    async () => {
      const root = repository();
      const outside = folder();
      writeFileSync(path.join(outside, "private.txt"), "PRIVATE-CONTENT\n");
      execFileSync("mkfifo", [path.join(outside, "pipe")]);
      for (const name of ["private.txt", "pipe", "nothing"]) {
        symlinkSync(path.join(outside, name), path.join(root, name));
      }
      const { diff, changed } = await readChangedFiles(root, uncommitted);
      expect(changed.files.map((file) => file.additions)).toEqual([1, 1, 1]);
      expect(diff).toContain("new file mode 120000");
      expect(diff).toContain(`+${path.join(outside, "private.txt")}\n`);
      expect(diff).not.toContain("PRIVATE-CONTENT");
    },
  );
});

describe("large new files", () => {
  it("lists names and sizes above the limit for all new files together, the small ones with their text", async () => {
    const root = repository({ "kept.txt": "a\n" });
    writeFileSync(path.join(root, "kept.txt"), "b\n");
    const half = Buffer.alloc(NEW_FILES_SHOWN_BYTES / 2, "0123456789\n");
    for (const name of ["data1.csv", "data2.csv", "data3.csv"])
      writeFileSync(path.join(root, name), half);
    writeFileSync(path.join(root, "source.ts"), "one\n");
    const { diff, changed } = await readChangedFiles(root, uncommitted);
    expect(changed.files.map((file) => [file.path, file.unreadBytes])).toEqual([
      ["kept.txt", undefined],
      ["data1.csv", undefined],
      ["source.ts", undefined],
      ["data2.csv", half.length],
      ["data3.csv", half.length],
    ]);
    expect(diff!.length).toBeLessThan(NEW_FILES_SHOWN_BYTES);
    expect(describeUnreadFiles(changed.files)).toBe("2 new files (1.0 MB) are");
    expect(describeUnreadFiles(changed.files.slice(0, 3))).toBeUndefined();

    const opened = await changed.open(changed.files[4]!);
    expect(opened).toMatchObject({ path: "data3.csv", isNew: true });
    expect(opened.additions).toBe(Math.ceil(half.length / 11));
    expect(opened.diff).toContain("\n+0123456789\n");
    expect(opened.unreadBytes).toBeUndefined();
    expect(opened.cutFromBytes).toBeUndefined();
  });

  it("counts thousands of small files completely", async () => {
    const root = repository();
    mkdirSync(path.join(root, "d"));
    for (let index = 0; index < 5_000; index += 1)
      writeFileSync(path.join(root, "d", `${index}.ts`), "x\n");
    openFiles.most = 0;
    const { diff, changed } = await readChangedFiles(root, uncommitted);
    expect(changed.files).toHaveLength(5_000);
    expect(openFiles.most).toBeGreaterThan(0);
    expect(openFiles.most).toBeLessThanOrEqual(32);
    // Their headers are text for the card too.
    expect(diff!.length).toBeLessThan(NEW_FILES_SHOWN_BYTES);
    expect(changed.files.filter((file) => file.unreadBytes !== undefined).length).toBeGreaterThan(
      0,
    );
  });

  it("opens the start of a file that is larger than one diff may be, cut at a line", async () => {
    const root = repository();
    writeFileSync(
      path.join(root, "huge.log"),
      Buffer.alloc(OPENED_FILE_BYTES + 100, "0123456789\n"),
    );
    const { changed } = await readChangedFiles(root, uncommitted);
    const opened = await changed.open(changed.files[0]!);
    expect(opened.cutFromBytes).toBe(OPENED_FILE_BYTES + 100);
    expect(opened.additions).toBe(Math.floor(OPENED_FILE_BYTES / 11));
    expect(opened.diff.endsWith("\n+0123456789")).toBe(true);
  });

  it("says so when an opened file is gone, and shows a binary one as binary", async () => {
    const root = repository();
    writeFileSync(path.join(root, "big.bin"), Buffer.alloc(NEW_FILES_SHOWN_BYTES + 1));
    writeFileSync(path.join(root, "gone.csv"), Buffer.alloc(NEW_FILES_SHOWN_BYTES + 1, "x\n"));
    const { changed } = await readChangedFiles(root, uncommitted);
    expect(await changed.open(changed.files[0]!)).toMatchObject({ isBinary: true, additions: 0 });
    rmSync(path.join(root, "gone.csv"));
    await expect(changed.open(changed.files[1]!)).rejects.toThrow("ENOENT");
    if (process.platform === "win32") return;
    // Opening a pipe would wait for somebody who writes to it.
    execFileSync("mkfifo", [path.join(root, "gone.csv")]);
    await expect(changed.open(changed.files[1]!)).rejects.toThrow("not a regular file");
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "keeps a new file in the list that may not be read, and says why when it is opened",
    async () => {
      const root = repository();
      writeFileSync(path.join(root, "locked.txt"), "secret\n", { mode: 0o000 });
      writeFileSync(path.join(root, "plain.txt"), "x\n");
      const { diff, changed } = await readChangedFiles(root, uncommitted);
      expect(changed.files.map((file) => [file.path, file.unreadBytes])).toEqual([
        ["plain.txt", undefined],
        ["locked.txt", 7],
      ]);
      expect(diff).not.toContain("locked.txt");
      await expect(changed.open(changed.files[1]!)).rejects.toThrow("EACCES");
    },
  );

  it("does not make a string for each line of a diff", () => {
    const diff = `diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n-x\n+y\n+z\n`;
    const split = vi.spyOn(String.prototype, "split");
    const files = parseChangedFiles(diff);
    const stat = computeStat(diff);
    expect(split).not.toHaveBeenCalled();
    split.mockRestore();
    expect(files).toMatchObject([{ path: "a", additions: 2, deletions: 1 }]);
    expect(stat).toEqual({ files: 1, insertions: 2, deletions: 1 });
  });
});

describe("the file /diff <path> means", () => {
  const files = parseChangedFiles(
    ["src/a.ts", "lib/a.ts", "lib/b c.ts"]
      .map((name) => `diff --git a/${name} b/${name}\nold mode 100644\nnew mode 100755\n`)
      .join(""),
  );
  it("takes the whole name, or an end that only one file has", () => {
    expect(findChangedFile(files, "lib/a.ts")).toBe(1);
    expect(findChangedFile(files, "./lib/a.ts")).toBe(1);
    expect(findChangedFile(files, "b c.ts")).toBe(2);
    expect(findChangedFile(files, "a.ts")).toBe(-1);
    expect(findChangedFile(files, "nosuch")).toBe(-1);
  });
});
