import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { unifiedDiff, type ToolResult } from "@omega/core";
import { MessageLine } from "./MessageLine.js";
import { defaultTuiTheme } from "../theme.js";
import { previewToolResult } from "../tool-output-preview.js";
import { summarizeToolResult } from "../tool-result-summary.js";

/**
 * F28 — a shell run whose OUTPUT contains git-diff text was drawn as an EDIT card. Measured on gpt-6-luna
 * in the real TUI: the model ran `npm test && printf '\n--- final diff ---\n' && git diff HEAD` and the
 * card read "3 files changed +5 −1 · • Edited final diff --- +0 −0 · • Edited calc.js · • Edited
 * calc.test.js". The printf separator became a file, and a command that edited nothing was presented as
 * the agent editing three files. A diff inside command output is command output; only an edit/write
 * tool's own diff evidence (and Omega's own `/diff` view) is a file-change summary.
 */

const GIT_DIFF_HEAD = [
  "diff --git a/calc.js b/calc.js",
  "index 3f1c2ab..8e2d9f0 100644",
  "--- a/calc.js",
  "+++ b/calc.js",
  "@@ -1,5 +1,5 @@",
  " function add(a, b) {",
  "-  return a - b;",
  "+  return a + b;",
  " }",
  " ",
  " module.exports = { add };",
  "diff --git a/calc.test.js b/calc.test.js",
  "index 1a2b3c4..5d6e7f8 100644",
  "--- a/calc.test.js",
  "+++ b/calc.test.js",
  "@@ -6,3 +6,7 @@ test('adds two numbers', () => {",
  "   assert.equal(add(2, 3), 5);",
  " });",
  " ",
  "+test('adds a negative number', () => {",
  "+  assert.equal(add(5, -3), 2);",
  "+});",
  "+",
  ""
].join("\n");

/** The measured stdout: `npm test && printf '\n--- final diff ---\n' && git diff HEAD`. */
const MEASURED_STDOUT = [
  "",
  "> calc@1.0.0 test",
  "> node --test",
  "",
  "✔ adds two numbers (0.61ms)",
  "ℹ tests 1",
  "ℹ pass 1",
  "ℹ fail 0",
  "",
  "--- final diff ---",
  GIT_DIFF_HEAD
].join("\n");

/** Render a settled tool result exactly as the live controller does: preview → summary → card. */
function renderSettledTool(result: ToolResult, detail: string, outputMax?: number): string {
  const summary = summarizeToolResult(result.name, result.content, result.ok !== false);
  const preview = previewToolResult(result, summary);
  const { lastFrame } = render(
    <MessageLine
      theme={defaultTuiTheme}
      columns={120}
      {...(outputMax !== undefined ? { outputMax } : {})}
      message={{
        id: `card-${result.name}`,
        role: "tool",
        text: "",
        tool: {
          name: result.name,
          state: "ok",
          detail,
          output: preview.output,
          ...(preview.raw !== undefined ? { raw: preview.raw } : {}),
          ...(summary !== undefined ? { summary } : {})
        }
      }}
    />
  );
  return lastFrame() ?? "";
}

function shellResult(command: string, stdout: string): ToolResult {
  return {
    id: "call-shell",
    name: "shell",
    ok: true,
    content: {
      exitCode: 0,
      timedOut: false,
      stdout,
      stderr: "",
      evidence: { commandLine: ["bash", "-lc", command], stdoutPreview: stdout.slice(0, 200) }
    }
  };
}

describe("F28 — a diff inside shell output is command output, never an edit card", () => {
  const measuredCommand = "npm test && printf '\\n--- final diff ---\\n' && git diff HEAD";

  it("the measured `npm test && printf … && git diff HEAD` run is not labelled as edits", () => {
    const frame = renderSettledTool(shellResult(measuredCommand, MEASURED_STDOUT), measuredCommand);
    expect(frame).toContain("Shell");
    expect(frame).not.toContain("Edited");
    expect(frame).not.toContain("files changed");
    // The card shows what the command printed, from the top.
    expect(frame).toContain("> calc@1.0.0 test");
    expect(frame).toContain("✔ adds two numbers");
  });

  it("with /verbose the whole output reads as printed: the separator is a line, not a file header", () => {
    const frame = renderSettledTool(shellResult(measuredCommand, MEASURED_STDOUT), measuredCommand, 1000);
    expect(frame).not.toContain("Edited");
    expect(frame).not.toContain("files changed");
    expect(frame).toContain("--- final diff ---");
    // Command output keeps its shape — git's own header lines are what the command printed.
    expect(frame).toContain("diff --git a/calc.js b/calc.js");
    expect(frame).toContain("+++ b/calc.test.js");
    expect(frame).toContain("-  return a - b;");
    expect(frame).toContain("+  return a + b;");
  });

  it("a plain `git diff` through the shell tool is command output too", () => {
    const frame = renderSettledTool(shellResult("git diff", GIT_DIFF_HEAD), "git diff", 1000);
    expect(frame).toContain("Shell");
    expect(frame).not.toContain("Edited");
    expect(frame).not.toContain("files changed");
    expect(frame).toContain("diff --git a/calc.js b/calc.js");
    expect(frame).toContain("@@ -1,5 +1,5 @@");
    expect(frame).toContain("+  return a + b;");
  });

  it("terminal_exec printing a diff is not an edit either", () => {
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={120}
        message={{ id: "te", role: "tool", text: "", tool: { name: "terminal_exec", state: "ok", detail: "git diff", output: GIT_DIFF_HEAD } }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("Edited");
    expect(frame).toContain("diff --git a/calc.js b/calc.js");
  });
});

describe("F28 — real file-change evidence keeps its edit summary", () => {
  const editDiff = [
    "diff --git a/calc.js b/calc.js",
    "--- a/calc.js",
    "+++ b/calc.js",
    "@@ -1,3 +1,3 @@",
    " function add(a, b) {",
    "-  return a - b;",
    "+  return a + b;",
    " }",
    ""
  ].join("\n");

  it("an edit_file result (evidence.diff) still renders the clean edit card", () => {
    const result: ToolResult = {
      id: "call-edit",
      name: "edit_file",
      ok: true,
      content: { path: "calc.js", replacements: 1, evidence: { path: "calc.js", diff: editDiff } }
    };
    const frame = renderSettledTool(result, "calc.js");
    expect(frame).toContain("Edit");
    expect(frame).toContain("• Edited calc.js");
    expect(frame).toContain("+1");
    expect(frame).toContain("−1");
    // The clean body: the change reads, git's header rows are dropped (ST12).
    expect(frame).toContain("-  return a - b;");
    expect(frame).toContain("+  return a + b;");
    expect(frame).not.toContain("diff --git");
    expect(frame).not.toContain("+++ b/calc.js");
  });

  it("an edit_file that removes a `-- comment` line shows that removal (a lone `---` is not a header)", () => {
    const diff = unifiedDiff("q.sql", "-- header comment\nselect 1;\n", "select 1;\nselect 2;\n");
    const result: ToolResult = {
      id: "call-edit-sql",
      name: "edit_file",
      ok: true,
      content: { path: "q.sql", replacements: 1, evidence: { path: "q.sql", diff } }
    };
    const frame = renderSettledTool(result, "q.sql");
    expect(frame).toContain("• Edited q.sql");
    expect(frame).toContain("--- header comment");
    expect(frame).toContain("+select 2;");
    expect(frame).not.toContain("+++ b/q.sql");
  });

  it("a file_write creating a file is still 'Added'", () => {
    const created = "diff --git a/notes.md b/notes.md\nnew file mode 100644\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1,2 @@\n+# Notes\n+hello\n";
    const result: ToolResult = {
      id: "call-write",
      name: "file_write",
      ok: true,
      content: { path: "notes.md", bytes: 14, evidence: { path: "notes.md", diff: created } }
    };
    const frame = renderSettledTool(result, "notes.md");
    expect(frame).toContain("✚ Added notes.md");
    expect(frame).not.toContain("new file mode");
  });

  it("the `/diff` working-tree card still summarizes the changed files (UI-G4)", () => {
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={120}
        message={{ id: "diff-1", role: "tool", text: "", tool: { name: "diff", state: "ok", detail: "working tree", output: GIT_DIFF_HEAD } }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("2 files changed");
    expect(frame).toContain("• Edited calc.js");
    expect(frame).toContain("• Edited calc.test.js");
    expect(frame).not.toContain("diff --git");
  });
});
