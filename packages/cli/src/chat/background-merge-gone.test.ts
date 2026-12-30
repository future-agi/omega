/** What the turn of a `/merge-task` learns of a task whose checkout is gone. Real git, real files. */
import { copyFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backgroundMergeCheckout } from "./background-merge-checkout.js";
import { gitWorkspace, writeFiles } from "./background-merge.test-helper.js";
import {
  exportBackgroundWorktreePatch,
  prepareBackgroundWorktree,
  removeBackgroundWorktree,
  summarizeBackgroundWorktree,
} from "./background-worktrees.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function goneLane(files: Readonly<Record<string, string | Uint8Array>>) {
  const project = gitWorkspace({ "a.txt": "base\n" });
  roots.push(project);
  const made = await prepareBackgroundWorktree({
    workspaceRoot: project,
    sessionId: "merge-gone",
    taskId: "bg-1",
  });
  if (!made.ok) throw new Error(made.reason);
  writeFiles(made.worktree.path, files);
  const worktree = await summarizeBackgroundWorktree(made.worktree);
  const patch = (await exportBackgroundWorktreePatch({
    workspaceRoot: project,
    taskId: "bg-1",
    worktree,
  }))!;
  await removeBackgroundWorktree({ workspaceRoot: project, worktree });
  expect(existsSync(worktree.path)).toBe(false);
  const told = (recoveryPatch?: typeof patch) => {
    const checkout = backgroundMergeCheckout({ workspaceRoot: project, worktree, recoveryPatch });
    return { ...checkout, text: checkout.lines.join("\n") };
  };
  return { project, worktree, patch, told };
}

describe("a task whose checkout is gone", () => {
  it("sends the turn to no folder, and names the new files that the diff does not hold", async () => {
    const { worktree, told } = await goneLane({ "a.txt": "lane\n", "new/one.txt": "new\n" });
    const { isThere, readRoot, text, lines } = told();
    expect(isThere).toBe(false);
    expect(readRoot).toBeUndefined();
    expect(text).toContain("checkout no longer exists");
    expect(text).not.toContain(worktree.path);
    expect(lines).toContain("- new/one.txt");
    expect(text).toMatch(/do not make them up/i);
    expect(text).toContain("all that is left");
  });

  it("names the saved patch for them, and only one that this project holds", async () => {
    const { project, patch, told } = await goneLane({ "new.bin": Uint8Array.from([0, 1, 2]) });
    expect(told(patch).text).toContain(patch.path);
    expect(told(patch).text).not.toContain("all that is left");
    const elsewhere = path.join(project, path.basename(patch.path));
    copyFileSync(patch.path, elsewhere);
    for (const other of [
      { ...patch, path: elsewhere },
      { ...patch, files: 0 },
      { ...patch, path: `${patch.path}.gone` },
    ])
      expect(told(other).text).toContain("all that is left");
  });

  it("says when the recorded diff is cut", async () => {
    const whole = await goneLane({ "a.txt": "lane\n" });
    expect(whole.told().text).not.toContain("cut");
    const cut = await goneLane({ "a.txt": "a long line of the lane\n".repeat(1_000) });
    expect(cut.told().text).toContain("The diff is cut");
  });
});
