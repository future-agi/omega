import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unifiedDiff } from "./unified-diff.js";

/**
 * UI-G1 proof: the diffs `unifiedDiff` emits must reverse-apply with `git apply -R` (that IS the /undo mechanism)
 * and forward-apply with `git apply` (/redo). This validates the OUTPUT FORMAT against real git, not just shape.
 */
function git(args: readonly string[], cwd: string, input?: string): void {
  // git apply needs a trailing newline (the controller's applyEditDiffs adds it the same way).
  const stdin = input !== undefined ? (input.endsWith("\n") ? input : `${input}\n`) : undefined;
  execFileSync("git", args, { cwd, ...(stdin !== undefined ? { input: stdin } : {}), stdio: ["pipe", "ignore", "ignore"], timeout: 5_000 });
}

describe("unifiedDiff ⇄ git apply round-trip (UI-G1 undo/redo)", () => {
  it("reverse-applies (undo) then forward-applies (redo) an edit", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-undo-"));
    try {
      git(["init"], root);
      git(["config", "user.email", "t@t"], root);
      git(["config", "user.name", "t"], root);
      const v1 = "line a\nline b\nline c\n";
      const v2 = "line a\nLINE B CHANGED\nline c\nline d\n";
      writeFileSync(path.join(root, "f.ts"), v1);
      git(["add", "."], root);
      git(["commit", "-m", "v1"], root);

      // edit happened: file is now v2, and we have the diff the tool emitted
      writeFileSync(path.join(root, "f.ts"), v2);
      const diff = unifiedDiff("f.ts", v1, v2);

      // /undo → git apply -R → back to v1
      git(["apply", "-R", "--recount", "-"], root, diff);
      expect(readFileSync(path.join(root, "f.ts"), "utf8")).toBe(v1);

      // /redo → git apply → back to v2
      git(["apply", "--recount", "-"], root, diff);
      expect(readFileSync(path.join(root, "f.ts"), "utf8")).toBe(v2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reverse-applies an ADDED file (undo removes it)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-undo-add-"));
    try {
      git(["init"], root);
      git(["config", "user.email", "t@t"], root);
      git(["config", "user.name", "t"], root);
      mkdirSync(path.join(root, "src"));
      const content = "export const x = 1;\n";
      writeFileSync(path.join(root, "src/new.ts"), content);
      const diff = unifiedDiff("src/new.ts", "", content);
      // /undo → reverse-apply removes the newly-added file
      git(["apply", "-R", "--recount", "-"], root, diff);
      expect(() => readFileSync(path.join(root, "src/new.ts"), "utf8")).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
