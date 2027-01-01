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

describe("word-boundary diff wrapping & inline diff card preview", () => {
  it("wraps long diff lines cleanly at word boundaries without splitting words like Hermes", async () => {
    const { wrapTextAtWordBoundary, wrapDiffLineAtWords } = await import("./tool-diff-evidence.js");
    const line =
      "+Comprehensive forensic audit of investor outreach, warm introductions, partner feedback, and term-sheet diligence across archived Hermes records.";
    const wrapped = wrapDiffLineAtWords(line, 68);
    expect(wrapped.length).toBeGreaterThan(1);
    expect(wrapped[0]!.startsWith("+")).toBe(true);
    // Must NEVER split "Hermes" or "records" across lines
    const joined = wrapped.join(" ");
    expect(joined).toContain("Hermes");
    expect(joined).toContain("records.");
    for (const part of wrapped) {
      expect(part).not.toMatch(/\bHerm$/u);
      expect(part).not.toMatch(/^es\b/u);
    }
    // Plain wrapper also preserves leading indentation on line 0 and never splits ordinary words
    const indented = wrapTextAtWordBoundary("    archived Hermes records and pipeline milestones", 28);
    expect(indented[0]!.startsWith("    ")).toBe(true);
    expect(indented.some((seg) => seg.includes("Hermes"))).toBe(true);
  });

  it("formats clean +added -removed · path header badges and bounded gutter-aligned preview rows", async () => {
    const { formatDiffHeaderBadge, formatDiffCardPreview } = await import("./tool-diff-evidence.js");
    expect(
      formatDiffHeaderBadge({ path: "fundraise-forensic-analysis.md", added: 207, removed: 0 }),
    ).toBe("+207 -0 · fundraise-forensic-analysis.md");
    expect(
      formatDiffHeaderBadge({ oldPath: "old.ts", path: "new.ts", added: 4, removed: 2 }),
    ).toBe("+4 -2 · old.ts → new.ts");

    const diff = [
      "diff --git a/fundraise-forensic-analysis.md b/fundraise-forensic-analysis.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/fundraise-forensic-analysis.md",
      "@@ -0,0 +1,3 @@",
      "+# Fundraise Forensic Analysis",
      "+Comprehensive forensic audit across archived Hermes records with zero mid-word splitting.",
      "+Third line.",
    ].join("\n");

    const preview = formatDiffCardPreview(diff, {
      width: 52,
      maxLines: 10,
      diffSummary: {
        files: [{ path: "fundraise-forensic-analysis.md", state: "added", added: 207, removed: 0 }],
        totalAdded: 207,
        totalRemoved: 0,
      },
    });
    expect(preview.files).toHaveLength(1);
    const file = preview.files[0]!;
    expect(file.badge).toBe("+207 -0 · fundraise-forensic-analysis.md");
    expect(file.state).toBe("added");
    const wrappedCont = file.rows.filter((r) => r.continuation);
    expect(wrappedCont.length).toBeGreaterThan(0);
    // Continuation rows have blank lineNo of matching digit width and space sign
    for (const row of wrappedCont) {
      expect(row.lineNo).toBe(" ".repeat(file.digits));
      expect(row.sign).toBe(" ");
    }
    expect(file.rows.some((r) => r.text.includes("Hermes"))).toBe(true);
  });
});

describe("COMP-1/COMP-2 upgrades: hunk-level syntax highlighting, ANSI-16 tint safety, tail-first shell & URL fitting", () => {
  it("highlights multi-line comments and template literals in ONE hunk pass and gates ANSI-16 background fills", async () => {
    const { diffLineTintBackground, formatDiffCardPreview } = await import("./tool-diff-evidence.js");
    const { defaultTuiTheme } = await import("./theme.js");
    const tsDiff = [
      "diff --git a/src/example.ts b/src/example.ts",
      "--- a/src/example.ts",
      "+++ b/src/example.ts",
      "@@ -1,2 +1,5 @@",
      "+/* multi-line block comment",
      "+   still inside comment across hunk lines */",
      "+const template = `hello",
      "+  world`;",
      "+export const ok = true;",
    ].join("\n");

    const preview = formatDiffCardPreview(tsDiff, { width: 80, maxLines: 10 });
    const rows = preview.files[0]!.rows;
    // Line 2 (`   still inside comment...`) MUST be tokenized as comment (impossible under single-line highlighting!)
    expect(rows[1]!.syntaxTokens?.some((t) => t.kind === "comment")).toBe(true);
    // Line 4 (`  world\`;`) MUST be tokenized as string (multi-line template literal preserved!)
    expect(rows[3]!.syntaxTokens?.some((t) => t.kind === "string")).toBe(true);

    // ANSI-16 safety: background fill is strictly suppressed below 256 colors
    expect(diffLineTintBackground("add", defaultTuiTheme, { colorDepth: 16 })).toBeUndefined();
    expect(diffLineTintBackground("del", defaultTuiTheme, { colorDepth: 16 })).toBeUndefined();
    expect(diffLineTintBackground("add", defaultTuiTheme, { colorDepth: 16_777_216 })).toMatch(/^#/u);
    expect(diffLineTintBackground("del", defaultTuiTheme, { colorDepth: 16_777_216 })).toMatch(/^#/u);
  });

  it("collapses shell output tail-first, handles \\r progress bars in LiveShellOutputBuffer, and shrinks URLs cleanly", async () => {
    const { collapseShellOutputTailFirst, LiveShellOutputBuffer, PendingLine } = await import("./tool-output-preview.js");
    const { fitToolDetail } = await import("./tool-format.js");

    // Tail-first keeps first 2 lines + (N earlier lines) + bottom test failure
    const lines = [
      "$ pnpm test",
      "Running 40 suites...",
      ...Array.from({ length: 25 }, (_, i) => `PASS suite-${i}.test.ts`),
      "FAIL auth.test.ts",
      "AssertionError: expected 200 to equal 401",
    ];
    const collapsed = collapseShellOutputTailFirst(lines.join("\n"), { headLines: 2, tailLines: 3 });
    expect(collapsed).toContain("$ pnpm test");
    expect(collapsed).toContain("(24 earlier lines)");
    expect(collapsed).toContain("FAIL auth.test.ts");
    expect(collapsed).toContain("AssertionError: expected 200 to equal 401");

    // PendingLine handles \r overwrites cleanly and caps runaway newline-free chunks at 4 KiB
    const pending = new PendingLine();
    pending.append("Downloading 10%\rDownloading 55%\rDownloading 100%");
    expect(pending.value()).toBe("Downloading 100%");
    pending.append("x".repeat(10_000));
    expect(pending.value().length).toBeLessThanOrEqual(4_096);

    // LiveShellOutputBuffer transitions cleanly to bounded head + tail after maxFullBytes
    const buf = new LiveShellOutputBuffer({ maxFullBytes: 1024, headLines: 2, tailLines: 2 });
    for (let i = 1; i <= 80; i += 1) {
      buf.push(`line-${i}: ${"a".repeat(30)}\n`);
    }
    buf.push("progress 20%\rprogress 99%");
    const snap = buf.snapshot();
    expect(snap.bounded).toBe(true);
    expect(snap.omittedLines).toBeGreaterThan(0);
    expect(snap.lines[0]).toContain("line-1:");
    expect(snap.lines.at(-1)).toContain("line-80:");
    expect(snap.pendingLine).toBe("progress 99%");

    // URL-aware fitToolDetail shrinks middle path before stripping hostname
    const fitted = fitToolDetail(
      "curl https://api.enterprise.example.com/v2/orgs/acme/workspaces/prod/telemetry/events?limit=50",
      58,
    );
    expect(fitted).toContain("https://api.enterprise.example.com");
    expect(fitted).toContain("events");
    expect(fitted.length).toBeLessThanOrEqual(58);
  });
});
