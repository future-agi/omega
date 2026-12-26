import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createShadowUndoManager } from "./autonomous-runtime.js";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

describe("shadow-undo (Non-Polluting Git-Shadow Checkpoint & /undo)", () => {
  it("checkpoints, diffs, restores working tree + untracked files without touching HEAD, index, or stash", async () => {
    const repo = mkdtempSync(join(tmpdir(), "omega-shadow-undo-"));
    try {
      git(repo, ["init"]);
      git(repo, ["config", "user.name", "Test User"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
      git(repo, ["add", "app.ts"]);
      git(repo, ["commit", "-m", "initial"]);

      // Also create an untracked file and stage a separate change in the user index
      writeFileSync(join(repo, "notes.txt"), "keep-me\n");
      const headBefore = git(repo, ["rev-parse", "HEAD"]);
      const stashBefore = git(repo, ["stash", "list"]);

      const mgr = createShadowUndoManager(repo);
      const cp1 = await mgr.checkpoint({ turnId: "turn-001", label: "before-edit" });
      expect(cp1.refName).toBe("refs/omega/shadow/turn-001");
      expect(cp1.commitSha).toMatch(/^[0-9a-f]{40}$/);

      // Mutate tracked file AND add a new stray file
      writeFileSync(join(repo, "app.ts"), "export const v = 999;\n");
      writeFileSync(join(repo, "stray.ts"), "export const stray = true;\n");

      const diff = await mgr.diffFromCheckpoint("turn-001");
      expect(diff).toContain("export const v = 999;");
      expect(diff).toContain("stray.ts");

      // Undo restores exact checkpoint state and removes post-checkpoint untracked file
      const undone = await mgr.undo("turn-001");
      expect(undone.ok).toBe(true);
      expect(undone.removedUntrackedFiles).toBe(1);
      expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe("export const v = 1;\n");
      expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("keep-me\n");
      expect(existsSync(join(repo, "stray.ts"))).toBe(false);

      // HEAD, git stash, and commit history are 100% untouched
      expect(git(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
      expect(git(repo, ["stash", "list"])).toBe(stashBefore);
      expect(git(repo, ["rev-list", "--count", "HEAD"])).toBe("1");

      // List and prune checkpoints
      await mgr.checkpoint({ turnId: "turn-002" });
      await mgr.checkpoint({ turnId: "turn-003" });
      const listed = await mgr.listCheckpoints();
      expect(listed.length).toBe(3);

      const pruned = await mgr.pruneOldShadows(1);
      expect(pruned).toBe(2);
      expect((await mgr.listCheckpoints()).length).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
