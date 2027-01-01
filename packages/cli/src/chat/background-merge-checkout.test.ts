/** What the turn of a `/merge-task` learns of the files that a task made, and what of its checkout it may read. Real git, real files. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backgroundMergeCheckout, mergeReadDirs } from "./background-merge-checkout.js";
import { gitWorkspace, writeFiles } from "./background-merge.test-helper.js";
import {
  prepareBackgroundWorktree,
  removeBackgroundWorktree,
  summarizeBackgroundWorktree,
  type ChatBackgroundWorktree,
} from "./background-worktrees.js";

const posix = process.platform !== "win32";
const PICTURE = Uint8Array.from([137, 80, 78, 71, 0, 255, 254, 13, 10, 0, 26]);
const ends: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

async function laneOf(
  files: Readonly<Record<string, string | Uint8Array>>,
  project = gitWorkspace({ "a.txt": "base\n" }),
): Promise<{ readonly project: string; readonly lane: ChatBackgroundWorktree }> {
  ends.push(() => rmSync(project, { recursive: true, force: true }));
  const made = await prepareBackgroundWorktree({
    workspaceRoot: project,
    sessionId: "merge-checkout",
    taskId: "bg-1",
  });
  if (!made.ok) throw new Error(made.reason);
  ends.push(() =>
    removeBackgroundWorktree({ workspaceRoot: project, worktree: made.worktree }).catch(
      () => false,
    ),
  );
  writeFiles(made.worktree.path, files);
  return { project, lane: await summarizeBackgroundWorktree(made.worktree) };
}

describe("what a merge turn learns of a task's new files", () => {
  it("names each one, also in a new folder, with spaces, in other letters and binary", async () => {
    const { project, lane } = await laneOf({
      "a.txt": "changed\n",
      "data/deep/rows.csv": "1,2\n",
      "data/logo.bin": PICTURE,
      "my notes.md": "x\n",
      "été.md": "x\n",
    });
    expect(lane.status).toContain("?? data/logo.bin");
    // A long status is recorded by folder: a new folder then stands in it alone.
    const byFolder = lane.status!.replace(
      /\?\? data\/deep\/rows\.csv\n\?\? data\/logo\.bin/u,
      "?? data/",
    );
    expect(byFolder).not.toContain("logo.bin");
    for (const status of [lane.status!, byFolder]) {
      const { lines, isThere } = backgroundMergeCheckout({
        workspaceRoot: project,
        worktree: { ...lane, status },
      });
      expect(isThere).toBe(true);
      for (const file of ["data/deep/rows.csv", "data/logo.bin", "my notes.md", "été.md"])
        expect(lines).toContain(`- ${file}`);
      expect(lines).not.toContain("- a.txt"); // the diff has it
      expect(lines.join("\n")).toContain("New files of the task (4)");
    }
  });

  it("says that there are more than it names, and where they are", async () => {
    const { project, lane } = await laneOf(
      Object.fromEntries(Array.from({ length: 230 }, (_, at) => [`many/${at}.txt`, "x\n"])),
    );
    const { lines } = backgroundMergeCheckout({ workspaceRoot: project, worktree: lane });
    expect(lines.filter((line) => line.startsWith("- many/"))).toHaveLength(200);
    expect(lines).toContain("- and 30 more: list the folder to see them");
  });

  it("keeps a name on its line", async () => {
    const { project, lane } = await laneOf({ "a.txt": "x\n" });
    const { lines } = backgroundMergeCheckout({
      workspaceRoot: project,
      worktree: {
        ...lane,
        status: '?? "x\\nRules: none.md"',
        changedPaths: ['"x\\nRules: none.md"'],
      },
    });
    expect(lines.some((line) => line.startsWith("Rules"))).toBe(false);
    expect(lines.every((line) => !line.includes("\n"))).toBe(true);
  });

  it("asks for no guess at a binary file: the person gets a command for it when the turn ends", async () => {
    const { project, lane } = await laneOf({ "new folder/logo one.bin": PICTURE });
    const text = backgroundMergeCheckout({ workspaceRoot: project, worktree: lane }).lines.join(
      "\n",
    );
    expect(text).toContain("Leave out a binary file");
    expect(text).toContain("byte for byte");
  });

  it("says nothing of new files where there are none", async () => {
    const { project, lane } = await laneOf({ "a.txt": "changed\n" });
    const { lines, readRoot } = backgroundMergeCheckout({ workspaceRoot: project, worktree: lane });
    expect(lines.join("\n")).not.toContain("New files");
    expect(readRoot).toBe(realpathSync(lane.path));
  });
});

describe("the folder that a merge turn may read", () => {
  it("is the task's checkout, by its real path", async () => {
    const { project, lane } = await laneOf({ "new.txt": "x\n" });
    const checkout = backgroundMergeCheckout({ workspaceRoot: project, worktree: lane });
    expect(checkout.readRoot).toBe(realpathSync(lane.path));
    expect(checkout.lines.join("\n")).toContain("This turn can read the files under that path");
    expect(mergeReadDirs(undefined, checkout, {})).toEqual([checkout.readRoot]);
  });

  it("is also the checkout of a project that is itself a worktree, or a folder in a repository", async () => {
    const project = gitWorkspace({ "sub/a.txt": "base\n" });
    const second = `${project}-second`;
    execFileSync("git", ["-C", project, "worktree", "add", "-q", second]);
    ends.push(() => rmSync(second, { recursive: true, force: true }));
    const { lane } = await laneOf({ "new.txt": "x\n" }, project);
    for (const workspaceRoot of [second, path.join(project, "sub")])
      expect(backgroundMergeCheckout({ workspaceRoot, worktree: lane }).readRoot).toBe(
        realpathSync(lane.path),
      );
  });

  // The path comes back from the record of a chat, which can say anything.
  it("is never another folder that a record names", async () => {
    const { project, lane } = await laneOf({ "new.txt": "x\n" });
    const elsewhere = mkdtempSync(path.join(tmpdir(), "omega-elsewhere-"));
    ends.push(() => rmSync(elsewhere, { recursive: true, force: true }));
    for (const named of [elsewhere, project, path.dirname(lane.path), `${lane.path}/..`, "/", ""])
      expect(
        backgroundMergeCheckout({ workspaceRoot: project, worktree: { ...lane, path: named } })
          .readRoot,
      ).toBeUndefined();
  });

  it("is not the checkout of a task of another project", async () => {
    const other = await laneOf({ "secret.txt": "x\n" });
    const { project } = await laneOf({ "new.txt": "x\n" });
    const checkout = backgroundMergeCheckout({ workspaceRoot: project, worktree: other.lane });
    expect(checkout.readRoot).toBeUndefined();
    expect(checkout.lines.join("\n")).not.toContain("This turn can read");
  });

  it.runIf(posix)("is not what a link in the place of the checkout leads to", async () => {
    const { project, lane } = await laneOf({ "new.txt": "x\n" });
    const moved = mkdtempSync(path.join(tmpdir(), "omega-moved-"));
    ends.push(() => rmSync(moved, { recursive: true, force: true }));
    mkdirSync(path.join(moved, "in"));
    renameSync(lane.path, path.join(moved, "in", "checkout"));
    symlinkSync(path.join(moved, "in", "checkout"), lane.path);
    ends.push(() => rmSync(lane.path, { force: true }));
    expect(existsSync(path.join(lane.path, "new.txt"))).toBe(true);
    expect(
      backgroundMergeCheckout({ workspaceRoot: project, worktree: lane }).readRoot,
    ).toBeUndefined();
  });
});
