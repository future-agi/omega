import { describe, expect, it } from "vitest";
import { commandDiffTints, isFileChangeDiffTool, isFileWriterTool } from "./tool-diff-evidence.js";

/** F28 — which tool cards may summarize a diff as file changes, and how a diff INSIDE command output is tinted. */

describe("isFileChangeDiffTool — only a writer's own diff (or `/diff`) is a file-change record", () => {
  it("the writing tools and the `/diff` working-tree card qualify", () => {
    expect(isFileChangeDiffTool("edit_file")).toBe(true);
    expect(isFileChangeDiffTool("file_write")).toBe(true);
    expect(isFileChangeDiffTool("diff")).toBe(true);
  });

  it("a helper agent's lane-prefixed write still qualifies", () => {
    expect(isFileChangeDiffTool("society:edit_file")).toBe(true);
    expect(isFileChangeDiffTool("elastic:file_write")).toBe(true);
  });

  it("shells and every other tool do not — a diff they print is not an edit they made", () => {
    for (const name of ["shell", "terminal_exec", "bash", "run_command", "exec", "file_read", "grep", "github_create_issue", "society:shell"]) {
      expect(isFileChangeDiffTool(name), name).toBe(false);
    }
    expect(isFileChangeDiffTool(undefined)).toBe(false);
    expect(isFileChangeDiffTool("")).toBe(false);
  });
});

describe("isFileWriterTool — the tools whose diff means files changed (what 'files touched' may count)", () => {
  it("the writers, a helper agent's included", () => {
    for (const name of ["edit_file", "file_write", "society:edit_file", "elastic:file_write", " Edit_File "]) {
      expect(isFileWriterTool(name), name).toBe(true);
    }
  });

  it("not `/diff` (it shows the whole working tree), not a shell, not an unknown tool", () => {
    for (const name of ["diff", "shell", "terminal_exec", "society:shell", "some_future_writer", ""]) {
      expect(isFileWriterTool(name), name).toBe(false);
    }
    expect(isFileWriterTool(undefined)).toBe(false);
  });
});

describe("commandDiffTints — tint a diff only where the output structurally IS one", () => {
  it("the measured output: test lines and the printf separator stay plain; the git diff is tinted", () => {
    const lines = [
      "> calc@1.0.0 test",
      "- all green",
      "",
      "--- final diff ---",
      "diff --git a/calc.js b/calc.js",
      "index 3f1c2ab..8e2d9f0 100644",
      "--- a/calc.js",
      "+++ b/calc.js",
      "@@ -1,3 +1,3 @@",
      " function add(a, b) {",
      "-  return a - b;",
      "+  return a + b;",
      " }"
    ];
    expect(commandDiffTints(lines)).toEqual([
      undefined, undefined, undefined, undefined,
      "meta", "meta", "header", "header", "hunk",
      "context", "del", "add", "context"
    ]);
  });

  it("the diff ends where its hunk counts end — later `-`/`+` output is not tinted", () => {
    const lines = [
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "- done",
      "+ extra note"
    ];
    expect(commandDiffTints(lines)).toEqual(["header", "header", "hunk", "del", "add", undefined, undefined]);
  });

  it("a removed `-- comment` line inside a hunk is a deletion, not a file header", () => {
    const lines = ["--- a/q.sql", "+++ b/q.sql", "@@ -1,2 +1,1 @@", "--- drop me", " select 1;"];
    expect(commandDiffTints(lines)).toEqual(["header", "header", "hunk", "del", "context"]);
  });

  it("a lone `--- …` / `+++ …` / `@@` line outside a diff is plain output", () => {
    expect(commandDiffTints(["--- a/x.ts", "not the new side"])).toEqual([undefined, undefined]);
    expect(commandDiffTints(["+++ b/x.ts"])).toEqual([undefined]);
    expect(commandDiffTints(["@@ -1 +1 @@", "-x", "+y"])).toEqual([undefined, undefined, undefined]);
  });

  it("multi-hunk, multi-file, and the no-newline marker", () => {
    const lines = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "\\ No newline at end of file",
      "@@ -9,0 +10,1 @@",
      "+tail",
      "diff --git a/b.ts b/b.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/b.ts",
      "@@ -0,0 +1 @@",
      "+fresh",
      "exit 0"
    ];
    expect(commandDiffTints(lines)).toEqual([
      "meta", "header", "header", "hunk", "del", "add", "meta",
      "hunk", "add",
      "meta", "meta", "header", "header", "hunk", "add",
      undefined
    ]);
  });

  it("plain output yields no tints at all", () => {
    expect(commandDiffTints(["total 24", "README.md", "- a bullet", "+ a plus"])).toEqual([undefined, undefined, undefined, undefined]);
    expect(commandDiffTints([])).toEqual([]);
  });
});
