import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unifiedDiff } from "./unified-diff.js";

describe("unifiedDiff (UI-G5 — edit tools emit a real diff)", () => {
  it("returns empty string when content is unchanged", () => {
    expect(unifiedDiff("a.ts", "x\ny\n", "x\ny\n")).toBe("");
  });

  it("emits a git-style edit diff with correct hunk numbers + ± lines", () => {
    const d = unifiedDiff("app.ts", "a\nb\nc\n", "a\nB\nc\n");
    expect(d).toContain("diff --git a/app.ts b/app.ts");
    expect(d).toContain("--- a/app.ts");
    expect(d).toContain("+++ b/app.ts");
    expect(d).toContain("@@ -1,3 +1,3 @@"); // 3 lines, middle changed, 3-line context spans the file
    expect(d).toContain("-b");
    expect(d).toContain("+B");
    expect(d).toContain(" a"); // context kept
  });

  it("marks a NEW file (old empty) as added, vs /dev/null", () => {
    const d = unifiedDiff("new.ts", "", "one\ntwo\n");
    expect(d).toContain("new file mode 100644");
    expect(d).toContain("--- /dev/null");
    expect(d).toContain("+++ b/new.ts");
    expect(d).toContain("@@ -0,0 +1,2 @@");
    expect(d).toContain("+one");
    expect(d).toContain("+two");
  });

  it("marks a DELETED file (new empty) vs /dev/null", () => {
    const d = unifiedDiff("gone.ts", "x\ny\n", "");
    expect(d).toContain("deleted file mode 100644");
    expect(d).toContain("+++ /dev/null");
    expect(d).toContain("@@ -1,2 +0,0 @@");
    expect(d).toContain("-x");
    expect(d).toContain("-y");
  });

  it("output shape satisfies the CLI's looksLikeDiff contract (a @@ hunk AND a ---/+++/diff --git header)", () => {
    const d = unifiedDiff("app.ts", "a\nb\n", "a\nc\n");
    expect(d.split("\n").some((l) => /^@@ -\d/.test(l))).toBe(true);
    expect(d.split("\n").some((l) => l.startsWith("--- ") || l.startsWith("+++ ") || l.startsWith("diff --git"))).toBe(true);
  });

  it("bails to empty string on a too-large file pair (no crash, caller falls back)", () => {
    const big = Array.from({ length: 1500 }, (_, i) => `l${i}`).join("\n");
    const big2 = big + "\nextra";
    // 1501 × 1502 > 1,000,000 cells → bail
    expect(unifiedDiff("big.ts", big, big2)).toBe("");
  });

  it("with changedMiddle, diffs only the changed middle of a too-large file pair", () => {
    const big = Array.from({ length: 1500 }, (_, i) => `l${i}\n`).join("");
    const one = big.replace("l700\n", "changed\n");
    expect(unifiedDiff("big.ts", big, one, { changedMiddle: true })).toBe([
      "diff --git a/big.ts b/big.ts", "--- a/big.ts", "+++ b/big.ts",
      "@@ -698,7 +698,7 @@", " l697", " l698", " l699", "-l700", "+changed", " l701", " l702", " l703",
    ].join("\n"));
    expect(unifiedDiff("big.ts", big, `${big}extra`, { changedMiddle: true })).toBe([
      "diff --git a/big.ts b/big.ts", "--- a/big.ts", "+++ b/big.ts",
      "@@ -1498,3 +1498,4 @@", " l1497", " l1498", " l1499", "+extra", "\\ No newline at end of file",
    ].join("\n"));
    // A middle past the budget too: still nothing.
    const other = Array.from({ length: 1500 }, (_, i) => `m${i}\n`).join("");
    expect(unifiedDiff("big.ts", big, other, { changedMiddle: true })).toBe("");
  });

  it("SC-005: emits '\\ No newline at end of file' so git apply -R / git apply round-trips no-newline files cleanly", () => {
    const cases: readonly [string, string, string][] = [
      ["missing-both", "line1\nalpha", "line1\nbeta"],
      ["added-nl", "line1\nalpha", "line1\nalpha\n"],
      ["removed-nl", "line1\nalpha\n", "line1\nalpha"],
      ["new-no-nl", "", "hello"],
      ["delete-no-nl", "hello", ""]
    ];
    const dir = mkdtempSync(path.join(tmpdir(), "omega-udiff-sc005-"));
    try {
      for (const [name, before, after] of cases) {
        const diff = unifiedDiff(`${name}.txt`, before, after);
        expect(diff, name).toContain("\\ No newline at end of file");
        const target = path.join(dir, `${name}.txt`);
        if (after.length > 0) writeFileSync(target, after, "utf8");
        execFileSync("git", ["apply", "-R", "--whitespace=nowarn", "-"], { cwd: dir, input: `${diff}\n`, encoding: "utf8" });
        if (before.length > 0) {
          expect(readFileSync(target, "utf8"), `${name} after reverse`).toBe(before);
        }
        execFileSync("git", ["apply", "--whitespace=nowarn", "-"], { cwd: dir, input: `${diff}\n`, encoding: "utf8" });
        if (after.length > 0) {
          expect(readFileSync(target, "utf8"), `${name} after forward`).toBe(after);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
