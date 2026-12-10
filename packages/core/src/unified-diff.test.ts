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
});
