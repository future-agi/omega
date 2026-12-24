/**
 * No work of a member is dropped at the merge without a word.
 *
 * A file that goes away while a copy is read (a member's tool still renaming its output or cleaning up its temporary
 * files) is merged under its new name, or is not there: the rest of the copy is merged. What appears in such a copy
 * after the last reading is left out by name, and the copy is kept. A copy that holds work which was neither merged nor saved is left on disk, and its
 * record names it (`keptCopy`); a single file that could not be brought in is saved beside the conflicts' versions.
 *
 * Real temporary directories. `lstat`, `readdir`, `readlink` and `open` are wrapped, so a test can remove or
 * rename a file at the moment it is read, or fail that read.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createSocietyWorkDirectoryCopy,
  mergeSocietyWorkDirectoryCopies,
  removeSocietyWorkDirectoryCopy,
  resolveSocietyMemberWorkDirectoryOptions,
  snapshotSocietyWorkDirectory,
  societyMergeLeftWorkOut,
} from "./society-work-directory.js";

type Call = "lstat" | "readdir" | "readlink" | "open";
const state = vi.hoisted(() => ({
  before: undefined as ((call: Call, path: string) => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrap = <T extends (...args: never[]) => Promise<unknown>>(call: Call, real: T): T =>
    (async (...args: never[]) => {
      state.before?.(call, String(args[0]));
      return real(...args);
    }) as unknown as T;
  const wrapped = {
    lstat: wrap("lstat", actual.lstat as never),
    readdir: wrap("readdir", actual.readdir as never),
    readlink: wrap("readlink", actual.readlink as never),
    open: wrap("open", actual.open as never),
  };
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

const scratch: string[] = [];
afterEach(() => {
  state.before = undefined;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-society-kept-")));
  scratch.push(dir);
  return dir;
}

/** A work directory with `seed.txt`, and one member's copy of it. */
async function oneCopy() {
  const root = join(scratchDir(), "work");
  mkdirSync(root);
  writeFileSync(join(root, "seed.txt"), "seed");
  const options = resolveSocietyMemberWorkDirectoryOptions({
    parentDirectory: scratchDir(),
  });
  const snapshot = await snapshotSocietyWorkDirectory(root, options);
  const copy = await createSocietyWorkDirectoryCopy(snapshot, options);
  const merge = async (notMerged?: string) =>
    mergeSocietyWorkDirectoryCopies({
      snapshot,
      copies: [
        {
          subtaskId: "part-1",
          memberId: "member-1",
          copy,
          ...(notMerged !== undefined ? { notMerged } : {}),
        },
      ],
      waveIndex: 0,
      options,
      conflictsDirectory: join(options.parentDirectory, "conflicts"),
    });
  return { root, options, copy, merge };
}

/** Removes `path` the first time `call` reaches it. */
function removeAt(call: Call, path: string): () => boolean {
  let done = false;
  state.before = (made, at) => {
    if (done || made !== call || at !== path) return;
    done = true;
    rmSync(path, { recursive: true, force: true });
  };
  return () => done;
}

describe("a file that goes away while a member's copy is read", () => {
  it.each([
    ["before it is looked at", "lstat", "tmp/scratch.tmp"],
    ["before its bytes are read", "open", "tmp/scratch.tmp"],
    ["with its whole directory, before that is listed", "readdir", "tmp"],
    ["as a symbolic link, before its target is read", "readlink", "tmp/link"],
  ] as const)("%s: it is not there, and the rest of the copy is merged", async (_, call, path) => {
    const { root, copy, merge } = await oneCopy();
    writeFileSync(join(copy.path, "answer.txt"), "the member's work");
    mkdirSync(join(copy.path, "tmp"));
    writeFileSync(join(copy.path, "tmp", "scratch.tmp"), "temporary");
    symlinkSync("scratch.tmp", join(copy.path, "tmp", "link"));
    const removed = removeAt(call, join(copy.path, ...path.split("/")));

    const [record] = (await merge()).merges;

    expect(removed()).toBe(true);
    expect(record?.notMerged).toBeUndefined();
    expect(record?.failed).toBeUndefined();
    expect(record?.keptCopy).toBeUndefined();
    expect(record?.merged.map((change) => change.path)).toContain("answer.txt");
    expect(record?.merged.map((change) => change.path)).not.toContain(path);
    expect(readFileSync(join(root, "answer.txt"), "utf8")).toBe("the member's work");
    expect(existsSync(join(root, ...path.split("/")))).toBe(false);
  });

  it("a directory that goes away while its files are read is not made in the work directory", async () => {
    const { root, copy, merge } = await oneCopy();
    writeFileSync(join(copy.path, "answer.txt"), "the member's work");
    mkdirSync(join(copy.path, "tmp"));
    writeFileSync(join(copy.path, "tmp", "scratch.tmp"), "temporary");
    symlinkSync("scratch.tmp", join(copy.path, "tmp", "link"));
    let done = false;
    state.before = (call, at) => {
      if (done || call !== "open" || !at.endsWith("scratch.tmp")) return;
      done = true;
      rmSync(join(copy.path, "tmp"), { recursive: true });
    };
    const [record] = (await merge()).merges;
    expect(done).toBe(true);
    expect(record?.merged.map((change) => change.path)).toEqual(["answer.txt"]);
    expect(readdirSync(root).sort()).toEqual(["answer.txt", "seed.txt"]);
  });

  it("a new file that goes away after it was read, before it is brought in, is no failure", async () => {
    const { root, copy, merge } = await oneCopy();
    writeFileSync(join(copy.path, "answer.txt"), "the member's work");
    writeFileSync(join(copy.path, "scratch.tmp"), "temporary");
    state.before = (call, at) => {
      if (call === "lstat" && at === join(root, "scratch.tmp"))
        rmSync(join(copy.path, "scratch.tmp"), { force: true });
    };
    const [record] = (await merge()).merges;
    expect(record?.failed).toBeUndefined();
    expect(record?.merged.map((change) => change.path)).toEqual(["answer.txt"]);
    expect(readdirSync(root).sort()).toEqual(["answer.txt", "seed.txt"]);
  });

  it("a file of the work directory that goes away while the wave's snapshot is read is not in it", async () => {
    const { root, options } = await oneCopy();
    writeFileSync(join(root, "gone.txt"), "x");
    removeAt("open", join(root, "gone.txt"));
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    expect([...snapshot.entries.keys()]).toEqual(["seed.txt"]);
  });

  it("a work directory that is not there at all still fails", async () => {
    const { root, options } = await oneCopy();
    rmSync(root, { recursive: true });
    await expect(snapshotSocietyWorkDirectory(root, options)).rejects.toThrow(/ENOENT/);
  });
});

describe("a file that moves into a directory of the copy that was listed already", () => {
  it("is merged there", async () => {
    const { root, copy, merge } = await oneCopy();
    for (const name of ["a", "m", "z"]) mkdirSync(join(copy.path, name));
    writeFileSync(join(copy.path, "z", "out.json"), "finished");
    let done = false;
    state.before = (call, at) => {
      if (done || call !== "readdir" || at !== join(copy.path, "m")) return;
      done = true;
      renameSync(join(copy.path, "z", "out.json"), join(copy.path, "a", "out.json"));
    };
    const [record] = (await merge()).merges;
    expect(done).toBe(true);
    expect(record?.failed).toBeUndefined();
    expect(record?.keptCopy).toBeUndefined();
    expect(readFileSync(join(root, "a", "out.json"), "utf8")).toBe("finished");
    expect(existsSync(join(root, "z", "out.json"))).toBe(false);
  });

  it("is named, and the copy kept, when it moves at every reading", async () => {
    const { copy, merge } = await oneCopy();
    for (const name of ["a", "m", "z"]) mkdirSync(join(copy.path, name));
    writeFileSync(join(copy.path, "z", "out.json"), "finished");
    state.before = (call, at) => {
      if (call !== "readdir" || at !== join(copy.path, "m")) return;
      // Listed: a before m, z after it. The file is always in the one that is not read next.
      const [from, to] = existsSync(join(copy.path, "z", "out.json")) ? ["z", "a"] : ["a", "z"];
      renameSync(join(copy.path, from!, "out.json"), join(copy.path, to!, "out.json"));
    };
    const [record] = (await merge()).merges;
    expect(record?.keptCopy).toBe(copy.path);
    expect(record?.failed?.map((failure) => failure.path)).toEqual(["a/out.json", "z/out.json"]);
  });
});

describe("a file that is renamed while a member's copy is read or merged", () => {
  /** A copy with `answer.txt` and the finished output of a tool, which has yet to rename it to `out.json`. */
  async function writingCopy() {
    const made = await oneCopy();
    writeFileSync(join(made.copy.path, "answer.txt"), "the member's work");
    writeFileSync(join(made.copy.path, "out.json.tmp"), "finished");
    return made;
  }

  it.each(["lstat", "open"] as const)(
    "before %s reaches it: it is merged under its new name",
    async (call) => {
      const { root, copy, merge } = await writingCopy();
      let done = false;
      state.before = (made, at) => {
        if (done || made !== call || at !== join(copy.path, "out.json.tmp")) return;
        done = true;
        renameSync(at, join(copy.path, "out.json"));
      };
      const [record] = (await merge()).merges;
      expect(done).toBe(true);
      expect(record?.merged.map((change) => change.path)).toEqual(["answer.txt", "out.json"]);
      expect(record?.failed).toBeUndefined();
      expect(record?.keptCopy).toBeUndefined();
      expect(readFileSync(join(root, "out.json"), "utf8")).toBe("finished");
    },
  );

  it("before it is brought in: the new name is left out by name, and the copy is kept", async () => {
    const { root, copy, merge } = await writingCopy();
    let done = false;
    state.before = (call, at) => {
      if (done || call !== "lstat" || at !== join(root, "out.json.tmp")) return;
      done = true;
      renameSync(join(copy.path, "out.json.tmp"), join(copy.path, "out.json"));
    };
    const [record] = (await merge()).merges;
    expect(done).toBe(true);
    expect(record?.merged.map((change) => change.path)).toEqual(["answer.txt"]);
    expect(record?.failed).toMatchObject([
      { path: "out.json", reason: expect.stringContaining("after the member's copy was read") },
    ]);
    expect(record?.keptCopy).toBe(copy.path);
    expect(readFileSync(join(copy.path, "out.json"), "utf8")).toBe("finished");
    expect(record !== undefined && societyMergeLeftWorkOut(record)).toBe(true);
  });

  it("a changed file of the project, before it is brought in: both names are left out", async () => {
    const { root, copy, merge } = await oneCopy();
    writeFileSync(join(copy.path, "seed.txt"), "changed");
    let done = false;
    state.before = (call, at) => {
      if (done || call !== "lstat" || at !== join(root, "seed.txt")) return;
      done = true;
      renameSync(join(copy.path, "seed.txt"), join(copy.path, "plant.txt"));
    };
    const [record] = (await merge()).merges;
    expect(done).toBe(true);
    expect(record?.failed?.map((failure) => failure.path)).toEqual(["plant.txt", "seed.txt"]);
    expect(record?.keptCopy).toBe(copy.path);
    expect(readFileSync(join(root, "seed.txt"), "utf8")).toBe("seed");
  });

  it("before a conflict's version is saved: the copy is kept", async () => {
    const { root, copy, merge } = await oneCopy();
    writeFileSync(join(copy.path, "seed.txt"), "the member's");
    writeFileSync(join(root, "seed.txt"), "somebody else's");
    let looks = 0;
    state.before = (call, at) => {
      // Looked at when it is listed, then again before it is saved.
      if (call !== "lstat" || at !== join(copy.path, "seed.txt") || ++looks !== 2) return;
      renameSync(at, join(copy.path, "plant.txt"));
    };
    const outcome = await merge();
    expect(looks).toBeGreaterThanOrEqual(2);
    expect(outcome.conflicts.map((conflict) => conflict.path)).toEqual(["seed.txt"]);
    expect(outcome.merges[0]?.failed?.map((failure) => failure.path)).toEqual(["plant.txt"]);
    expect(outcome.merges[0]?.keptCopy).toBe(copy.path);
  });

  it("again at every reading: the merge ends, and the copy is kept and named", async () => {
    const { copy, merge } = await writingCopy();
    let last = join(copy.path, "out.json.tmp");
    let renames = 0;
    state.before = (call, at) => {
      if (call !== "open" || at !== last) return;
      renames += 1;
      last = join(copy.path, `out-${renames}.json`);
      renameSync(at, last);
    };
    const [record] = (await merge()).merges;
    expect(renames).toBeGreaterThan(1);
    expect(record?.merged.map((change) => change.path)).toEqual(["answer.txt"]);
    expect(record?.failed).toHaveLength(1);
    expect(record?.keptCopy).toBe(copy.path);
    expect(readFileSync(last, "utf8")).toBe("finished");
  });

  it("in a copy that is not what was approved: nothing is merged, no path is named, and it is kept", async () => {
    const { root, options, copy } = await writingCopy();
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    const expected = await snapshotSocietyWorkDirectory(copy.path, options);
    state.before = (call, at) => {
      if (call === "open" && at === join(copy.path, "out.json.tmp"))
        renameSync(at, join(copy.path, "out.json"));
    };
    const { merges } = await mergeSocietyWorkDirectoryCopies({
      snapshot,
      copies: [{ subtaskId: "part-1", memberId: "member-1", copy, expected }],
      waveIndex: 0,
      options,
    });
    expect(merges[0]?.notMerged).toContain("changed after its changes were shown");
    expect(merges[0]?.failed).toBeUndefined();
    expect(merges[0]?.keptCopy).toBe(copy.path);
    expect(readdirSync(root)).toEqual(["seed.txt"]);
  });

  it("a trial run keeps and names nothing", async () => {
    const { root, options, copy } = await writingCopy();
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    state.before = (call, at) => {
      if (call === "lstat" && at === join(root, "out.json.tmp"))
        rmSync(join(copy.path, "out.json.tmp"), { force: true });
    };
    const { merges } = await mergeSocietyWorkDirectoryCopies({
      snapshot,
      copies: [{ subtaskId: "part-1", memberId: "member-1", copy }],
      waveIndex: 0,
      options,
      dryRun: true,
    });
    expect(merges[0]?.failed).toBeUndefined();
    expect(merges[0]?.keptCopy).toBeUndefined();
  });
});

describe("work that is not merged is kept, and the record says where", () => {
  it("a copy that cannot be read", async () => {
    const { root, copy, merge } = await oneCopy();
    writeFileSync(join(copy.path, "answer.txt"), "the member's work");
    state.before = (call, at) => {
      if (call === "open" && at === join(copy.path, "answer.txt"))
        throw Object.assign(new Error("injected read failure"), {
          code: "EIO",
        });
    };
    const [record] = (await merge()).merges;
    expect(record?.notMerged).toContain("injected read failure");
    expect(record?.keptCopy).toBe(copy.path);
    expect(existsSync(join(root, "answer.txt"))).toBe(false);
  });

  it("a copy whose member was still writing: kept when it holds a change, not when it holds none", async () => {
    const changed = await oneCopy();
    writeFileSync(join(changed.copy.path, "answer.txt"), "half");
    const [kept] = (await changed.merge("its member did not stop")).merges;
    expect(kept?.keptCopy).toBe(changed.copy.path);
    expect(kept?.notMerged).toBe("its member did not stop");

    const unchanged = await oneCopy();
    const [bare] = (await unchanged.merge("its member did not stop")).merges;
    expect(bare?.notMerged).toBe("its member did not stop");
    expect(bare).not.toHaveProperty("keptCopy");
  });

  it("a copy in a git repository stays a worktree, which git can remove", async () => {
    const root = join(scratchDir(), "work");
    mkdirSync(root);
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=T",
          "-c",
          "user.email=t@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        {
          cwd: root,
          encoding: "utf8",
        },
      );
    git("init", "-q");
    writeFileSync(join(root, "seed.txt"), "seed");
    git("add", "seed.txt");
    git("commit", "-q", "-m", "seed");
    const options = resolveSocietyMemberWorkDirectoryOptions({
      parentDirectory: scratchDir(),
    });
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    const kept = await createSocietyWorkDirectoryCopy(snapshot, options);
    const other = await createSocietyWorkDirectoryCopy(snapshot, options);
    writeFileSync(join(kept.path, "answer.txt"), "half");
    const { merges } = await mergeSocietyWorkDirectoryCopies({
      snapshot,
      copies: [
        { subtaskId: "a", memberId: "m-a", copy: kept, notMerged: "stopped" },
        { subtaskId: "b", memberId: "m-b", copy: other },
      ],
      waveIndex: 0,
      options,
    });
    expect(merges.map((merge) => merge.keptCopy)).toEqual([kept.path, undefined]);
    // Removing the other member's copy prunes the worktrees that are gone, not the one that is kept.
    await removeSocietyWorkDirectoryCopy(other);
    expect(git("worktree", "list")).toContain(kept.path);
    expect(git("-C", kept.path, "status", "--porcelain").trim()).toBe("?? answer.txt");
    git("worktree", "remove", "--force", kept.path);
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("a file that cannot be brought in is saved, and its copy is not kept for it", async () => {
    const { root, options, copy, merge } = await oneCopy();
    writeFileSync(join(copy.path, "cache.json"), JSON.stringify({ at: copy.path }));
    const outcome = await merge();
    const [record] = outcome.merges;
    const saved = join(options.parentDirectory, "conflicts", "wave-0", "part-1", "cache.json");
    expect(record?.failed).toMatchObject([{ path: "cache.json", savedPath: saved }]);
    expect(readFileSync(saved, "utf8")).toBe(JSON.stringify({ at: copy.path }));
    expect(record?.keptCopy).toBeUndefined();
    expect(existsSync(join(root, "cache.json"))).toBe(false);
  });

  it("the copy is kept when such a file cannot be saved either", async () => {
    const { options, copy, merge } = await oneCopy();
    writeFileSync(join(copy.path, "cache.json"), JSON.stringify({ at: copy.path }));
    // A file where the folder for the saved versions would be made.
    writeFileSync(join(options.parentDirectory, "conflicts"), "");
    const [record] = (await merge()).merges;
    expect(record?.failed?.[0]).not.toHaveProperty("savedPath");
    expect(record?.keptCopy).toBe(copy.path);
  });
});
