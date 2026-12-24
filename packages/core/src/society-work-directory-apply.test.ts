/**
 * How a merge replaces one path in the work directory: the new version is written under a temporary name in the same
 * folder, checked, and renamed into place. Whatever fails before the rename, the work directory keeps what it had, the
 * failure gives the true reason, and no temporary name is left. A member's file is read only as the regular file that
 * was listed: anything else at its path is left out, never waited for. Real temporary directories; wrapped file-system
 * calls stand for a full disk and for a copy or a work directory that changes meanwhile.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  /** A new version is about to be written to this temporary path. */
  temporary: undefined as ((path: string) => void) | undefined,
  /** This path was just looked at (`lstat`). */
  looked: undefined as ((path: string) => void) | undefined,
  rename: undefined as ((from: string, to: string) => void) | undefined,
  unlink: undefined as ((path: string) => void) | undefined,
  symlink: undefined as (() => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      if (String(args[1]).includes(".omega-apply-")) hooks.temporary?.(String(args[1]));
      return actual.copyFile(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (args[1] === "wx" && String(args[0]).includes(".omega-apply-"))
        hooks.temporary?.(String(args[0]));
      return actual.open(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const info = await actual.lstat(...args);
      hooks.looked?.(String(args[0]));
      return info;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      hooks.rename?.(String(args[0]), String(args[1]));
      return actual.rename(...args);
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      hooks.unlink?.(String(args[0]));
      return actual.unlink(...args);
    },
    symlink: async (...args: Parameters<typeof actual.symlink>) => {
      hooks.symlink?.();
      return actual.symlink(...args);
    },
  };
});
const {
  createSocietyWorkDirectoryCopy,
  removeSocietyWorkDirectoryCopy,
  mergeSocietyWorkDirectoryCopies,
  resolveSocietyMemberWorkDirectoryOptions,
  snapshotSocietyWorkDirectory,
} = await import("./society-work-directory.js");

const diskFull = (): never => {
  throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
    code: "ENOSPC",
    errno: -28,
  });
};
let base: string;
let work: string;
/** The copy the last `merge` made. */
let copyAt: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "omega-apply-"));
  work = join(base, "work");
  mkdirSync(work);
  writeFileSync(join(work, "a.txt"), "the original\n");
});
afterEach(() => {
  for (const name of Object.keys(hooks) as (keyof typeof hooks)[]) hooks[name] = undefined;
  rmSync(base, { recursive: true, force: true });
});
/** Copies the work directory, lets `change` edit the copy, and merges it; `during` is set for the merge only. */
async function merge(
  change: (copy: string) => void,
  during: Partial<typeof hooks> = {},
  afterShown?: (copy: string) => void,
) {
  const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: base });
  const snapshot = await snapshotSocietyWorkDirectory(work, options);
  const copy = await createSocietyWorkDirectoryCopy(snapshot, options);
  change(copy.path);
  const expected = afterShown && (await snapshotSocietyWorkDirectory(copy.path, options));
  afterShown?.(copy.path);
  copyAt = copy.path;
  Object.assign(hooks, during);
  const outcome = await mergeSocietyWorkDirectoryCopies({
    snapshot,
    copies: [{ subtaskId: "part", memberId: "member", copy, ...(expected && { expected }) }],
    waveIndex: 0,
    options,
  });
  return { ...outcome.merges[0]!, conflicts: outcome.conflicts };
}
/** Runs `then` once, the first time the merge looks at `path()`. */
function onceLookedAt(path: () => string, then: () => void): (looked: string) => void {
  let done = false;
  return (looked) => {
    if (done || looked !== path()) return;
    done = true;
    then();
  };
}
const read = (name: string): string => readFileSync(join(work, name), "utf8");
/** What a merge names as left out, with the text of the member's version it says it saved. */
const leftOut = (failed: { path: string; reason: string; savedPath?: string }[] | undefined) =>
  failed?.map(({ savedPath, ...said }) =>
    savedPath === undefined ? said : { ...said, saved: readFileSync(savedPath, "utf8") },
  );

const inPlaceOf = (path: string, make: () => void): void => {
  unlinkSync(path);
  make();
};
/** What can be at a listed file's path (it held 16 bytes) by the time the file is read. */
const LATER: [string, (path: string) => void][] = [
  ["other bytes of the same length", (path) => writeFileSync(path, "written later!!\n")],
  ["more bytes", (path) => writeFileSync(path, "the new version\nand more\n")],
  ["fewer bytes", (path) => writeFileSync(path, "the new\n")],
  ["nothing", (path) => unlinkSync(path)],
  [
    "a link to another file",
    (path) => {
      writeFileSync(join(base, "outside.txt"), "the new version\n");
      inPlaceOf(path, () => symlinkSync(join(base, "outside.txt"), path));
    },
  ],
  ...(process.platform === "win32"
    ? []
    : ([
        ["a pipe", (path) => inPlaceOf(path, () => execFileSync("mkfifo", [path]))],
        ["a link to a device", (path) => inPlaceOf(path, () => symlinkSync("/dev/zero", path))],
      ] satisfies [string, (path: string) => void][])),
];

describe("a path is replaced only once its new version is whole", () => {
  it("a full disk keeps the original file and says so", async () => {
    const outcome = await merge((copy) => writeFileSync(join(copy, "a.txt"), "the new version\n"), {
      temporary: (to) => {
        writeFileSync(to, "the n");
        diskFull();
      },
    });
    expect(read("a.txt")).toBe("the original\n");
    expect(outcome.merged).toEqual([]);
    expect(outcome.conflicts).toEqual([]);
    expect(leftOut(outcome.failed)).toEqual([
      {
        path: "a.txt",
        reason: "the new version could not be written to its folder: no space left on device",
        saved: "the new version\n",
      },
    ]);
    expect(readdirSync(work)).toEqual(["a.txt"]);
  });
  it("a file that could not become a link is kept", async () => {
    const outcome = await merge(
      (copy) => {
        unlinkSync(join(copy, "a.txt"));
        symlinkSync("elsewhere", join(copy, "a.txt"));
      },
      { symlink: diskFull },
    );
    expect(read("a.txt")).toBe("the original\n");
    expect(outcome.failed).toHaveLength(1);
  });
  it.each(LATER)(
    "a copy that holds %s by the time it is brought in is not",
    async (_what, swap) => {
      const outcome = await merge(
        (copy) => writeFileSync(join(copy, "a.txt"), "the new version\n"),
        {
          looked: onceLookedAt(
            () => join(work, "a.txt"),
            () => swap(join(copyAt, "a.txt")),
          ),
        },
      );
      expect(read("a.txt")).toBe("the original\n");
      expect(outcome.failed).toEqual([
        {
          path: "a.txt",
          reason: "the copy changed while its changes were brought in, so this version was not",
        },
      ]);
      expect(readdirSync(work)).toEqual(["a.txt"]);
    },
  );
  it("a file edited in the work directory while its new version is written keeps the edit", async () => {
    const outcome = await merge((copy) => writeFileSync(join(copy, "a.txt"), "the new version\n"), {
      temporary: () => writeFileSync(join(work, "a.txt"), "my edit\n"),
    });
    expect(read("a.txt")).toBe("my edit\n");
    expect(leftOut(outcome.failed)).toEqual([
      {
        path: "a.txt",
        reason: "it changed in the work directory while the new version was written",
        saved: "the new version\n",
      },
    ]);
  });
});

describe("a listed file that is something else by the time it is read", () => {
  it("is left out and named, and the files after it are still brought in", async () => {
    const outcome = await merge(
      (copy) => {
        for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(copy, name), "new\n");
      },
      {
        looked: onceLookedAt(
          () => join(work, "a.txt"),
          () => LATER.at(-2)![1](join(copyAt, "b.txt")),
        ),
      },
    );
    expect(outcome.merged.map((change) => change.path)).toEqual(["a.txt", "c.txt"]);
    expect(outcome.failed?.map((failure) => failure.path)).toEqual(["b.txt"]);
  });
  it.skipIf(process.platform === "win32").each(LATER.slice(-2))(
    "ends the comparison at the start of the merge when it is %s",
    async (_what, swap) => {
      const outcome = await merge((copy) => writeFileSync(join(copy, "a.txt"), "new\n"), {
        looked: onceLookedAt(
          () => join(copyAt, "a.txt"),
          () => swap(join(copyAt, "a.txt")),
        ),
      });
      expect(outcome.notMerged).toContain("its copy could not be read");
      expect(read("a.txt")).toBe("the original\n");
    },
  );
  it.each(LATER)("is not saved as a conflict's version when it is %s", async (_what, swap) => {
    const outcome = await merge((copy) => writeFileSync(join(copy, "a.txt"), "the new version\n"), {
      looked: onceLookedAt(
        () => join(work, "a.txt"),
        () => {
          writeFileSync(join(work, "a.txt"), "my edit\n");
          swap(join(copyAt, "a.txt"));
        },
      ),
    });
    expect(read("a.txt")).toBe("my edit\n");
    expect(outcome.conflicts).toHaveLength(1);
    expect(outcome.conflicts[0]!.members[0]!.savedPath).toBeUndefined();
  });
});

describe("a path that becomes another kind", () => {
  const denied = (): never => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", errno: -13 });
  };
  /** The user's `x` and the member's: a file that becomes a folder, or an empty folder that becomes a file. */
  const kinds: [string, () => void, (copy: string) => void, () => void, saved?: string][] = [
    [
      "a file that becomes a folder",
      () => writeFileSync(join(work, "x"), "the original\n"),
      (copy) => {
        unlinkSync(join(copy, "x"));
        mkdirSync(join(copy, "x"));
      },
      () => expect(read("x")).toBe("the original\n"),
    ],
    [
      "a folder that becomes a file",
      () => mkdirSync(join(work, "x")),
      (copy) => {
        rmSync(join(copy, "x"), { recursive: true });
        writeFileSync(join(copy, "x"), "a file now\n");
      },
      () => expect(lstatSync(join(work, "x")).isDirectory()).toBe(true),
      "a file now\n",
    ],
  ];
  it.each(kinds)(
    "%s is still there when the new version cannot be renamed in",
    async (_what, make, change, unchanged, saved) => {
      make();
      let refused = false;
      const outcome = await merge(change, {
        rename: (_from, to) => {
          if (refused || to !== join(work, "x")) return;
          refused = true;
          denied();
        },
      });
      unchanged();
      expect(leftOut(outcome.failed)).toEqual([
        { path: "x", reason: "permission denied", ...(saved === undefined ? {} : { saved }) },
      ]);
      expect(outcome.merged).toEqual([]);
      expect(readdirSync(work).sort()).toEqual(["a.txt", "x"]);
    },
  );
  it("what was there is kept and named when it cannot be put back", async () => {
    kinds[0]![1]();
    const outcome = await merge(kinds[0]![2], {
      rename: (_from, to) => {
        if (to === join(work, "x")) denied();
      },
    });
    const [kept] = readdirSync(work).filter((name) => name.startsWith(".omega-apply-"));
    expect(read(kept!)).toBe("the original\n");
    expect(readdirSync(work)).toHaveLength(2);
    expect(outcome.failed).toEqual([
      {
        path: "x",
        reason: `permission denied; what was there could not be put back and is kept as ${kept} in the same folder`,
      },
    ]);
  });
  it("what was there is named when it cannot be removed after the new version is in place", async () => {
    kinds[0]![1]();
    const outcome = await merge(kinds[0]![2], {
      unlink: (path) => {
        if (path.includes(".omega-apply-")) denied();
      },
    });
    const [kept] = readdirSync(work).filter((name) => name.startsWith(".omega-apply-"));
    expect(lstatSync(join(work, "x")).isDirectory()).toBe(true);
    expect(outcome.failed).toEqual([
      {
        path: "x",
        reason: `the new version is in place, but what it replaced could not be removed and is left as ${kept} in the same folder: permission denied`,
      },
    ]);
  });
  it("a folder that is no longer empty is kept", async () => {
    kinds[1]![1]();
    const outcome = await merge(kinds[1]![2], {
      temporary: () => writeFileSync(join(work, "x", "mine.txt"), "mine\n"),
    });
    expect(read("x/mine.txt")).toBe("mine\n");
    expect(leftOut(outcome.failed)).toEqual([
      { path: "x", reason: "directory not empty", saved: "a file now\n" },
    ]);
  });
});

describe("a copy whose changes were shown for approval", () => {
  it.each([
    [
      "other bytes in a listed file",
      (copy: string) => writeFileSync(join(copy, "a.txt"), "not shown\n"),
    ],
    [
      "a file that was not listed",
      (copy: string) => writeFileSync(join(copy, "late.txt"), "not shown\n"),
    ],
    ["one file less", (copy: string) => unlinkSync(join(copy, "b.txt"))],
    [
      "another link target",
      (copy: string) => {
        unlinkSync(join(copy, "link"));
        symlinkSync("b.txt", join(copy, "link"));
      },
    ],
  ])("is not merged once it holds %s", async (_what, later) => {
    const change = (copy: string): void => {
      writeFileSync(join(copy, "a.txt"), "shown\n");
      writeFileSync(join(copy, "b.txt"), "shown too\n");
      symlinkSync("a.txt", join(copy, "link"));
    };
    const outcome = await merge(change, {}, later);
    expect(outcome.notMerged).toBe(
      "its copy changed after its changes were shown, so nothing from it was merged",
    );
    expect(outcome.merged).toEqual([]);
    expect(read("a.txt")).toBe("the original\n");
    expect(readdirSync(work)).toEqual(["a.txt"]);
    const unchanged = await merge(change, {}, () => undefined);
    expect(unchanged.merged.map((merged) => merged.path)).toEqual(["a.txt", "b.txt", "link"]);
  });
});

describe("what a replaced path keeps", () => {
  it("file modes and the executable bit are the member's; links stay links; a kind can change", async () => {
    mkdirSync(join(work, "folder"));
    writeFileSync(join(work, "to-folder"), "x");
    symlinkSync("a.txt", join(work, "to-file"));
    const outcome = await merge((copy) => {
      writeFileSync(join(copy, "a.txt"), "run me\n");
      chmodSync(join(copy, "a.txt"), 0o750);
      writeFileSync(join(copy, "private.txt"), "p");
      chmodSync(join(copy, "private.txt"), 0o600);
      unlinkSync(join(copy, "to-file"));
      writeFileSync(join(copy, "to-file"), "a file now\n");
      unlinkSync(join(copy, "to-folder"));
      mkdirSync(join(copy, "to-folder"));
      writeFileSync(join(copy, "to-folder", "inner.txt"), "inner\n");
      rmSync(join(copy, "folder"), { recursive: true });
      symlinkSync("a.txt", join(copy, "folder"));
    });
    expect(outcome.failed).toBeUndefined();
    expect(read("a.txt")).toBe("run me\n");
    expect(lstatSync(join(work, "a.txt")).mode & 0o777).toBe(0o750);
    expect(lstatSync(join(work, "private.txt")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(work, "to-file")).isFile()).toBe(true);
    expect(read("to-folder/inner.txt")).toBe("inner\n");
    expect(readlinkSync(join(work, "folder"))).toBe("a.txt");
    expect(readdirSync(work).sort()).toEqual([
      "a.txt",
      "folder",
      "private.txt",
      "to-file",
      "to-folder",
    ]);
  });
  it.skipIf(process.getuid?.() === 0)(
    "a read-only file is not replaced, and the reason says it cannot be written",
    async () => {
      chmodSync(join(work, "a.txt"), 0o444);
      const outcome = await merge((copy) => {
        unlinkSync(join(copy, "a.txt"));
        writeFileSync(join(copy, "a.txt"), "the new version\n");
      });
      expect(read("a.txt")).toBe("the original\n");
      expect(leftOut(outcome.failed)).toEqual([
        {
          path: "a.txt",
          reason: "the file in the work directory cannot be written: permission denied",
          saved: "the new version\n",
        },
      ]);
    },
  );
});

describe.skipIf(process.getuid?.() === 0)("a dry run", () => {
  it("names what the merge would not bring in, and changes nothing", async () => {
    mkdirSync(join(work, "locked"));
    writeFileSync(join(work, "read-only.txt"), "original\n", { mode: 0o444 });
    writeFileSync(join(work, "mine.txt"), "start\n");
    symlinkSync("a.txt", join(work, "becomes-folder"));
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: base });
    const snapshot = await snapshotSocietyWorkDirectory(work, options);
    const copy = await createSocietyWorkDirectoryCopy(snapshot, options);
    for (const name of ["a.txt", "mine.txt", "locked/new.txt", "read-only.txt"]) {
      rmSync(join(copy.path, name), { force: true });
      writeFileSync(join(copy.path, name), "the new version\n");
    }
    writeFileSync(join(copy.path, "path.txt"), copy.path);
    unlinkSync(join(copy.path, "becomes-folder"));
    mkdirSync(join(copy.path, "becomes-folder"));
    writeFileSync(join(copy.path, "becomes-folder", "inner.txt"), "inner\n");
    chmodSync(join(copy.path, "read-only.txt"), 0o444);
    chmodSync(join(work, "locked"), 0o555);
    writeFileSync(join(work, "mine.txt"), "my edit\n");
    const before = readdirSync(base).sort();
    const merge = async (dryRun?: boolean) => {
      const outcome = await mergeSocietyWorkDirectoryCopies({
        snapshot,
        copies: [{ subtaskId: "part", memberId: "member", copy }],
        waveIndex: 0,
        options,
        ...(dryRun === undefined ? {} : { dryRun }),
      });
      const { merged, failed } = outcome.merges[0]!;
      return { merged, failed, conflicts: outcome.conflicts.map((conflict) => conflict.path) };
    };
    const said = await merge(true);
    expect(read("a.txt")).toBe("the original\n");
    expect(lstatSync(join(work, "becomes-folder")).isSymbolicLink()).toBe(true);
    expect(readdirSync(base).sort()).toEqual(before);
    expect(said.failed).toEqual([
      {
        path: "locked/new.txt",
        reason: "its folder in the work directory cannot be written: permission denied",
      },
      {
        path: "path.txt",
        reason: expect.stringContaining("it holds the path of the member's copy"),
      },
      {
        path: "read-only.txt",
        reason: "the file in the work directory cannot be written: permission denied",
      },
    ]);
    expect(said.conflicts).toEqual(["mine.txt"]);
    // An option the caller did not give, but that every object inherits, does not make it a dry run.
    Object.defineProperty(Object.prototype, "dryRun", { value: true, configurable: true });
    const did = await merge().finally(() => {
      Reflect.deleteProperty(Object.prototype, "dryRun");
    });
    // The merge itself leaves out the same paths, and saves the member's version of each.
    expect({ ...did, failed: leftOut(did.failed) }).toEqual({
      ...said,
      failed: said.failed?.map((left) => ({
        ...left,
        saved: left.path === "path.txt" ? copy.path : "the new version\n",
      })),
    });
    expect(read("a.txt")).toBe("the new version\n");
    chmodSync(join(work, "locked"), 0o755);
  });
});

describe("a path that already holds the member's version", () => {
  it("counts as merged, not as a conflict", async () => {
    mkdirSync(join(work, "old"));
    writeFileSync(join(work, "old", "gone.txt"), "gone\n");
    writeFileSync(join(work, "mine.txt"), "mine\n");
    const edit = (root: string): void => {
      writeFileSync(join(root, "a.txt"), "the new version\n");
      mkdirSync(join(root, "new"));
      writeFileSync(join(root, "new", "b.txt"), "new\n");
      rmSync(join(root, "old"), { recursive: true });
    };
    const outcome = await merge((copy) => {
      edit(copy);
      writeFileSync(join(copy, "mine.txt"), "the member's\n");
      edit(work);
      writeFileSync(join(work, "mine.txt"), "my edit\n");
    });
    expect(outcome.merged.map((change) => change.path)).toEqual([
      "a.txt",
      "new",
      "new/b.txt",
      "old",
      "old/gone.txt",
    ]);
    expect(outcome.conflicts.map((conflict) => conflict.path)).toEqual(["mine.txt"]);
    expect(read("mine.txt")).toBe("my edit\n");
  });
  it.skipIf(process.platform === "win32")("does not count through a link", async () => {
    mkdirSync(join(work, "p"));
    const outcome = await merge((copy) => {
      writeFileSync(join(copy, "p", "b.txt"), "new\n");
      mkdirSync(join(base, "outside"));
      writeFileSync(join(base, "outside", "b.txt"), "new\n");
      rmSync(join(work, "p"), { recursive: true });
      symlinkSync(join(base, "outside"), join(work, "p"));
    });
    expect(outcome.merged).toEqual([]);
    expect(outcome.conflicts.map((conflict) => conflict.path)).toEqual(["p/b.txt"]);
  });
});
describe("a folder that is no longer part of the work directory", () => {
  it.skipIf(process.platform === "win32").each([
    ["a new file", undefined],
    ["a changed file", "the original\n"],
  ])("does not get %s", async (_what, before) => {
    const outside = join(base, "outside");
    mkdirSync(outside);
    mkdirSync(join(work, "p"));
    if (before !== undefined) {
      writeFileSync(join(work, "p", "b.txt"), before);
      writeFileSync(join(outside, "b.txt"), before);
    }
    const outcome = await merge(
      (copy) => writeFileSync(join(copy, "p", "b.txt"), "the new version\n"),
      {
        temporary: () => {
          renameSync(join(work, "p"), join(work, "moved"));
          symlinkSync(outside, join(work, "p"));
        },
      },
    );
    expect(outcome.merged).toEqual([]);
    expect(leftOut(outcome.failed)).toEqual([
      {
        path: "p/b.txt",
        reason: "p is not a directory in the work directory",
        saved: "the new version\n",
      },
    ]);
    for (const folder of [outside, join(work, "moved")])
      expect(
        readdirSync(folder).map((name) => [name, readFileSync(join(folder, name), "utf8")]),
      ).toEqual(before === undefined ? [] : [["b.txt", before]]);
  });
});
describe("removing a copy", () => {
  it.skipIf(process.getuid?.() === 0)(
    "removes its read-only folders and never touches what a link in it names",
    async () => {
      const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: base });
      const copy = await createSocietyWorkDirectoryCopy(
        await snapshotSocietyWorkDirectory(work, options),
        options,
      );
      const outside = join(base, "outside");
      mkdirSync(outside, { mode: 0o555 });
      mkdirSync(join(copy.path, "cache", "deep"), { recursive: true });
      writeFileSync(join(copy.path, "cache", "deep", "x"), "x");
      symlinkSync(outside, join(copy.path, "cache", "deep", "outside"));
      chmodSync(join(copy.path, "cache", "deep"), 0o500);
      chmodSync(join(copy.path, "cache"), 0o555);
      await removeSocietyWorkDirectoryCopy(copy);
      expect(existsSync(copy.path)).toBe(false);
      expect(lstatSync(outside).mode & 0o777).toBe(0o555);
    },
  );
});
