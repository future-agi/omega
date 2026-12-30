/** After a `/merge-task` turn the chat says which of the task's files are missing or different. Real git, real files. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeMergeGaps, leftOutOfMerge, mergeGaps } from "./background-merge-check.js";
import { mergeBinaryFiles } from "./background-merge-binary.js";
import {
  formatChatBackgroundMergeReceiptNotice,
  mergeNotCompleteRecord,
} from "./background-merge-receipt.js";
import {
  appendBackgroundMergeReceipt,
  type ChatBackgroundArtifact,
  type ChatBackgroundTask,
} from "./background-tasks.js";
import {
  exportBackgroundWorktreePatch,
  prepareBackgroundWorktree,
  removeBackgroundWorktree,
  type ChatBackgroundWorktree,
} from "./background-worktrees.js";

const posix = process.platform !== "win32";
const PICTURE = Buffer.from([137, 80, 78, 71, 0, 255, 254, 13, 10]);
let project: string;
let lane: ChatBackgroundWorktree;
const git = (...args: string[]): string =>
  execFileSync("git", ["-C", project, ...args], { encoding: "utf8" });
const write = (root: string, file: string, content: string | Buffer, mode = 0o644): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
  chmodSync(path.join(root, file), mode);
};

beforeEach(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-merge-check-ws-")));
  git("init", "-q");
  for (const [key, value] of [
    ["user.email", "t@example.invalid"],
    ["user.name", "T"],
    ["commit.gpgsign", "false"],
  ])
    git("config", key!, value!);
  write(project, "a.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
  write(project, "old.txt", "old\n");
  write(project, ".gitignore", ".omega/\n");
  git("add", ".");
  git("commit", "-qm", "start");
  const made = await prepareBackgroundWorktree({
    workspaceRoot: project,
    sessionId: path.basename(project),
    taskId: "bg-1",
  });
  if (!made.ok) throw new Error(made.reason);
  lane = made.worktree;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await removeBackgroundWorktree({ workspaceRoot: project, worktree: lane });
  rmSync(project, { recursive: true, force: true });
});

const FILES = ["logo.png", "settings.json", ...(posix ? ["start"] : []), "tools/run.sh"];
function work(root = lane.path): void {
  write(root, "tools/run.sh", "#!/bin/sh\necho task\n", 0o755);
  write(root, "settings.json", '{ "jobs": 3 }\n');
  write(root, "logo.png", PICTURE);
  if (posix) symlinkSync("tools/run.sh", path.join(root, "start"));
}
const gaps = async (askedAt = Date.now() + 60_000, patch?: string) =>
  (await mergeGaps({ workspaceRoot: project, worktree: lane, patch, askedAt }))?.gaps.map(
    (gap) => `${gap.is}: ${gap.path}`,
  );
const task = (): Pick<ChatBackgroundTask, "id" | "worktree" | "recoveryPatch"> => ({
  id: "bg-1",
  worktree: lane,
});
/** As the runtime does it after the turn. */
async function after(own = task()) {
  const savePatch = async (): Promise<boolean> => {
    const patch = await exportBackgroundWorktreePatch({
      workspaceRoot: project,
      taskId: "bg-1",
      worktree: lane,
      ...(own.recoveryPatch === undefined ? {} : { previous: own.recoveryPatch }),
    });
    if (patch !== undefined) own.recoveryPatch = patch;
    return patch !== undefined;
  };
  return leftOutOfMerge({
    workspaceRoot: project,
    task: own,
    recorded: undefined,
    askedAt: Date.now() + 60_000,
    savePatch,
  });
}
const run = (text: readonly string[] | undefined): void => {
  const command = /(git .+)$/u.exec(text!.at(-1)!)![1]!;
  execFileSync(posix ? "/bin/sh" : "powershell", [posix ? "-c" : "-Command", command], {
    cwd: project,
  });
};

describe("automatic binary files are merged from the isolated checkout", () => {
  it("copies new binary bytes byte-for-byte in a clean workspace", async () => {
    const bytes = Buffer.from([0, 255, 1, 2, 0, 13, 10]);
    write(lane.path, "image.bin", bytes);
    const result = await mergeBinaryFiles({ workspaceRoot: project, worktree: lane, hasMerged: true });
    expect(result).toEqual({ copied: ["image.bin"], conflicts: [] });
    expect(readFileSync(path.join(project, "image.bin"))).toEqual(bytes);
  });

  it("preserves a workspace binary when both sides changed it", async () => {
    const mine = Buffer.from([9, 8, 7, 0]);
    const taskBytes = Buffer.from([1, 2, 3, 0]);
    write(project, "image.bin", mine);
    write(lane.path, "image.bin", taskBytes);
    const result = await mergeBinaryFiles({ workspaceRoot: project, worktree: lane, hasMerged: true });
    expect(result).toEqual({ copied: [], conflicts: ["image.bin"] });
    expect(readFileSync(path.join(project, "image.bin"))).toEqual(mine);
  });

  const copy = (hasMerged: boolean) =>
    mergeBinaryFiles({ workspaceRoot: project, worktree: lane, hasMerged });
  const BYTES = Buffer.from([0, 1, 2]);

  it("copies nothing a second time", async () => {
    write(lane.path, "image.bin", BYTES);
    expect((await copy(true)).copied).toEqual(["image.bin"]);
    expect(await copy(true)).toEqual({ copied: [], conflicts: [] });
  });

  it("brings nothing of a task that the merge turn left alone, unless it has only binary files", async () => {
    write(lane.path, "image.bin", BYTES);
    write(lane.path, "notes.txt", "words\n");
    expect(await copy(false)).toEqual({ copied: [], conflicts: [] });
    expect(existsSync(path.join(project, "image.bin"))).toBe(false);
    rmSync(path.join(lane.path, "notes.txt"));
    expect(await copy(false)).toEqual({ copied: ["image.bin"], conflicts: [] });
  });

  it("writes to no protected or hidden place, where a program would start it by itself", async () => {
    const names = [".husky/pre-commit", ".vscode/x.bin", "a/.cache/x.bin", "secrets/x.bin", ".env"];
    for (const name of names) write(lane.path, name, BYTES);
    expect((await copy(true)).copied).toEqual([]);
    expect(existsSync(path.join(project, ".husky"))).toBe(false);
  });

  it.runIf(posix)("goes through no link of the project, and takes no special mode along", async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), "omega-elsewhere-"));
    try {
      write(lane.path, "out/image.bin", BYTES);
      write(lane.path, "tool.bin", BYTES);
      chmodSync(path.join(lane.path, "tool.bin"), 0o4777);
      symlinkSync(elsewhere, path.join(project, "out"));
      expect(await copy(true)).toEqual({ copied: ["tool.bin"], conflicts: ["out/image.bin"] });
      expect(existsSync(path.join(elsewhere, "image.bin"))).toBe(false);
      expect(statSync(path.join(project, "tool.bin")).mode & 0o7777).toBe(0o755);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("the check after a merge of a background task", () => {
  it("finds nothing when the project has all of it as the task left it", async () => {
    work();
    write(lane.path, "a.txt", "one\ntwo\nthree\nfour\nfive\nSIX\n");
    rmSync(path.join(lane.path, "old.txt"));
    work(project);
    // The project went on by itself in another line.
    write(project, "a.txt", "ONE\ntwo\nthree\nfour\nfive\nSIX\n");
    rmSync(path.join(project, "old.txt"));
    expect(await gaps()).toEqual([]);
    expect(await after()).toBeUndefined();
    expect(git("status", "--porcelain")).toContain(" M a.txt"); // the index of the project is as it was
  });

  it("names each file that is missing or that the merge turn wrote in its own way", async () => {
    work();
    write(project, "tools/run.sh", "#!/bin/sh\necho merge turn\n");
    write(project, "settings.json", '{\n  "jobs": 5\n}\n');
    expect(await gaps()).toEqual([
      "missing: logo.png",
      "different: settings.json",
      ...(posix ? ["missing: start"] : []),
      "different: tools/run.sh",
    ]);
  });

  it.runIf(posix)(
    "sees a script that can no longer be run, and a link that became a file",
    async () => {
      work();
      work(project);
      chmodSync(path.join(project, "tools/run.sh"), 0o644);
      rmSync(path.join(project, "start"));
      write(project, "start", "#!/bin/sh\necho task\n");
      expect(await gaps()).toEqual(["different: start", "not executable: tools/run.sh"]);
    },
  );

  it("sees a change to an existing file that is not in, one that is in only in part, and a file that should be gone", async () => {
    write(lane.path, "a.txt", "ONE\ntwo\nthree\nfour\nfive\nSIX\n");
    rmSync(path.join(lane.path, "old.txt"));
    expect(await gaps()).toEqual(["different: a.txt", "still there: old.txt"]);
    write(project, "a.txt", "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    expect(await gaps()).toContain("different: a.txt");
  });

  it("takes a conflict as settled only in a file that was written after the merge was asked for", async () => {
    write(lane.path, "a.txt", "task\ntwo\nthree\nfour\nfive\nsix\n");
    write(project, "a.txt", "mine\ntwo\nthree\nfour\nfive\nsix\n");
    expect(await gaps()).toEqual(["different: a.txt"]);
    expect(await gaps(Date.now() - 60_000)).toEqual([]);
  });

  it("names a file whose conflict was settled when another change of the task to it is not in", async () => {
    const text = (own: Record<number, string>): string =>
      `${Array.from({ length: 60 }, (_, at) => own[at] ?? `line ${at}`).join("\n")}\n`;
    for (const root of [project, lane.path]) write(root, "long.txt", text({}));
    git("add", "long.txt");
    git("commit", "-qm", "long");
    lane = { ...lane, baseRef: git("rev-parse", "HEAD").trim() };
    write(lane.path, "long.txt", text({ 10: "task", 50: "task" }));
    const since = Date.now() - 60_000;
    write(project, "long.txt", text({ 10: "both" }));
    expect(await gaps(since)).toEqual(["different: long.txt"]);
    write(project, "long.txt", text({ 10: "both", 50: "task" }));
    expect(await gaps(since)).toEqual([]);
  });

  it.runIf(posix)("compares a changed link as a link, wherever it leads", async () => {
    const link = (root: string, to: string): void => {
      rmSync(path.join(root, "current"), { force: true });
      symlinkSync(to, path.join(root, "current"));
    };
    link(project, "a.txt");
    git("add", "current");
    git("commit", "-qm", "link");
    lane = { ...lane, baseRef: git("rev-parse", "HEAD").trim() };
    write(lane.path, "n.txt", "task\n");
    for (const [own, theirs] of [
      ["a.txt", "old.txt"],
      ["gone", "folder"],
      ["folder", "gone"],
    ] as const) {
      link(project, own);
      link(lane.path, theirs);
      mkdirSync(path.join(project, "folder"), { recursive: true });
      expect(await gaps(0), `${own} ${theirs}`).toEqual(["different: current", "missing: n.txt"]);
      link(project, theirs);
      expect(await gaps(0)).toEqual(["missing: n.txt"]);
    }
  });

  it("does not take a folder for the file that the task turned into it", async () => {
    for (const root of [lane.path, project]) {
      rmSync(path.join(root, "old.txt"));
      write(root, "old.txt/main", "task\n");
    }
    expect(await gaps()).toEqual([]);
  });

  it("does not take for deleted what a cleaner of temporary files took from the checkout", async () => {
    work();
    const own = task();
    await after(own);
    for (const name of ["a.txt", "old.txt", "logo.png"]) rmSync(path.join(lane.path, name));
    expect((await after(own))!.files.map((file) => `${file.is}: ${file.path}`)).toEqual(
      FILES.map((name) => `missing: ${name}`),
    );
  });

  it("puts the missing files in place also when another change is in only in part", async () => {
    write(lane.path, "a.txt", "ONE\ntwo\nthree\nfour\nfive\nSIX\n");
    write(lane.path, "n.txt", "task\n");
    write(project, "a.txt", "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    const left = await after();
    expect(left!.files.map((file) => file.path)).toEqual(["a.txt", "n.txt"]);
    run(left!.text);
    expect(await gaps()).toEqual(["different: a.txt"]);
  });

  it("answers also where no temporary folder can be made", async () => {
    work();
    vi.stubEnv(posix ? "TMPDIR" : "TEMP", path.join(project, "not-there"));
    expect(await gaps()).toBeUndefined();
  });

  it("counts what the task committed, and compares with the saved patch once the checkout is gone", async () => {
    write(lane.path, "committed.txt", "task\n");
    execFileSync("git", ["-C", lane.path, "add", "."]);
    execFileSync("git", ["-C", lane.path, "commit", "-qm", "task"]);
    work();
    const all = ["committed.txt", ...FILES].map((file) => `missing: ${file}`);
    expect(await gaps()).toEqual(all);
    // The patch does not hold what the task committed: the command brings the others.
    const left = await after();
    expect(left!.text.join("\n")).toContain(
      `The task committed committed.txt itself, on its branch ${lane.branch}. What it left last is in its checkout, ${lane.path}.\nThe task's own version of the others is saved in `,
    );
    run(left!.text);
    expect(await gaps()).toEqual(["missing: committed.txt"]);
    expect((await after())!.text.at(-1)).toBe(
      `The task committed committed.txt itself, on its branch ${lane.branch}. What it left last is in its checkout, ${lane.path}.`,
    );
    for (const file of FILES) rmSync(path.join(project, file));
    const patch = await exportBackgroundWorktreePatch({
      workspaceRoot: project,
      taskId: "bg-1",
      worktree: lane,
    });
    await removeBackgroundWorktree({ workspaceRoot: project, worktree: lane });
    expect(existsSync(lane.path)).toBe(false);
    expect(await gaps(undefined, patch!.path)).toEqual(all);
    expect(await gaps()).toBeUndefined();
  }, 20_000);

  it("prints a command that puts missing files in place as the task left them", async () => {
    work();
    write(lane.path, "a b/it's.txt", "task\n");
    if (posix) write(project, "settings.json", '{ "jobs": 3 }\n');
    const left = await after();
    expect(left!.text.join("\n")).toContain("The task's own version is saved in ");
    run(left!.text);
    expect(await gaps()).toEqual([]);
    expect(readFileSync(path.join(project, "logo.png"))).toEqual(PICTURE);
  });

  it("prints a command that puts the task's version beside a file that is there", async () => {
    work();
    write(project, "tools/run.sh", "#!/bin/sh\necho merge turn\n");
    run((await after())!.text);
    expect(readFileSync(path.join(project, "tools/run.sh"), "utf8")).toContain("merge turn");
    const beside = path.join(project, "bg-1-files");
    expect(readFileSync(path.join(beside, "tools/run.sh"), "utf8")).toContain("echo task");
    expect(readFileSync(path.join(beside, "logo.png"))).toEqual(PICTURE);
    if (posix)
      expect([
        lstatSync(path.join(beside, "tools/run.sh")).mode & 0o111,
        readlinkSync(path.join(beside, "start")),
      ]).toEqual([0o111, "tools/run.sh"]);
  });

  it("says so in the receipt, for a person and for a script", async () => {
    work();
    const artifact = { id: "artifact", taskId: "bg-1" } as ChatBackgroundArtifact;
    const delta = { path: "settings.json", before: null, after: "{}\n" };
    const complete = appendBackgroundMergeReceipt(artifact, 1, [delta]);
    expect(formatChatBackgroundMergeReceiptNotice(complete)).toBe(
      "merge receipt: merge-bg-1-1 · applied · 1 file edit",
    );
    expect(mergeNotCompleteRecord(complete)).toBeUndefined();
    const own = task();
    const not = appendBackgroundMergeReceipt(artifact, 1, [delta], await after(own));
    const notice = formatChatBackgroundMergeReceiptNotice(not)!;
    expect(notice).toContain("· not complete · 1 file edit\nNot complete: ");
    expect(notice).not.toContain("applied");
    expect(mergeNotCompleteRecord(not)).toEqual({
      taskId: "bg-1",
      files: FILES.map((file) => ({ path: file, is: "missing" })),
      keptIn: own.recoveryPatch!.path,
    });
  });

  it("does not claim anything where git cannot compare", async () => {
    work();
    copyFileSync(path.join(project, "a.txt"), path.join(project, ".git", "HEAD"));
    expect((await after())?.files).toEqual([]);
    expect((await after())?.text[0]).toMatch(
      /^Omega could not compare your project with the files of bg-1\. They are kept in /u,
    );
    write(project, ".git/HEAD", "ref: refs/heads/main\n");
  });
});

describe("the command that brings a task's files back", () => {
  const gap = (name: string, is: "missing" | "different" = "missing") => ({
    path: name,
    is,
    isNew: true,
  });
  const line = (
    gaps: Parameters<typeof describeMergeGaps>[0]["gaps"],
    platform: NodeJS.Platform,
    patch = "/p/x.patch",
  ) => describeMergeGaps({ taskId: "bg-1", gaps, patch, platform }).at(-1);

  it("is quoted for the shell of the system", () => {
    expect(line([gap("a b.txt")], "linux")).toBe(
      'To put its missing files in place: git apply "--include=a b.txt" /p/x.patch',
    );
    expect(line([gap("a b.txt")], "win32", "C:\\my work\\x.patch")).toBe(
      'To put its missing files in place: git apply "--include=a b.txt" "C:\\my work\\x.patch"',
    );
  });

  it("stands under names that a terminal does not act on", () => {
    const said = describeMergeGaps({
      taskId: "bg-1",
      gaps: [gap("x\u001b[2J\nTo put it in place: rm")],
      patch: "/p/x.patch",
    });
    expect(said).toHaveLength(3);
    expect(said.join("")).not.toMatch(/[\u0000-\u001f]/u);
  });

  it("is left out for a name that is a pattern or cannot be pasted, and for many files", () => {
    for (const names of [
      ["a*.txt"],
      ["a\u001b[1m.txt"],
      Array.from({ length: 11 }, (_, at) => `f${at}`),
    ])
      expect(
        line(
          names.map((name) => gap(name)),
          "linux",
        ),
      ).toBe("The task's own version is saved in /p/x.patch.");
    expect(line([gap("a$b.txt")], "win32")).toBe("The task's own version is saved in /p/x.patch.");
  });
});
