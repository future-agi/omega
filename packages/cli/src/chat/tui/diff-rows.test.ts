import { describe, expect, it } from "vitest";
import {
  changedFiles,
  diffRows,
  isWholeFile,
  currentHunkNumber,
  DIFF_HIGHLIGHT_MAX_LINES,
  hunkStartIndices,
  nextHunkRowIndex,
  splitDiffRows,
  statusLetter,
  wrapCodeLine,
} from "./diff-rows.js";

const NEW = [
  "diff --git a/a.css b/a.css",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/a.css",
  "@@ -0,0 +1,2 @@",
  "+a {",
  "+}",
];
const GONE = [
  "diff --git a/b.js b/b.js",
  "deleted file mode 100644",
  "--- a/b.js",
  "+++ /dev/null",
  "@@ -1,1 +0,0 @@",
  "-let b;",
];
const CHANGED = [
  "diff --git a/c.js b/c.js",
  "--- a/c.js",
  "+++ b/c.js",
  "@@ -1,2 +1,2 @@",
  " let a;",
  "-let b;",
  "+let c;",
];

describe("the rows of a comparison", () => {
  it("say which lines belong to a file that comes or goes as a whole, also the rest of a long one", () => {
    const long = `+${"word ".repeat(12)}`;
    const files = changedFiles([...NEW, long, ...GONE, ...CHANGED].join("\n"));
    expect(files.map(({ state }) => isWholeFile(state))).toEqual([true, true, false]);
    const rows = diffRows(files, 40).filter(({ kind }) => kind === "add" || kind === "del");
    const whole = rows.filter(({ isWholeFile: is }) => is === true).map(({ text }) => text);
    expect(whole.slice(0, 2)).toEqual(["+a {", "+}"]);
    expect(whole).toContain("-let b;");
    expect(rows.some(({ goesOn, isWholeFile: is }) => goesOn === true && is === true)).toBe(true);
    expect(rows.filter(({ isWholeFile: is }) => is !== true).map(({ text }) => text)).toEqual([
      "-let b;",
      "+let c;",
    ]);
  });
});

describe("split diff alignment, word-boundary wrap, hunk nav & hunk-level highlighting", () => {
  it("never splits Promise<CartItem> mid-identifier when wrapping narrow split columns", () => {
    const line =
      "export async function priceCart(items: readonly CartItem[]): Promise<CartItem> {";
    for (const width of [24, 28, 32, 36, 40, 48]) {
      const pieces = wrapCodeLine(line, width);
      expect(pieces.join("")).toBe(line);
      for (const piece of pieces) {
        expect(piece).not.toMatch(/CartIt$/u);
        expect(piece).not.toMatch(/^em>/u);
        expect(piece).not.toMatch(/Promis$/u);
        expect(piece).not.toMatch(/^e</u);
      }
      expect(pieces.some((p) => p.includes("CartItem"))).toBe(true);
      expect(pieces.some((p) => p.includes("Promise"))).toBe(true);
    }

    const diff = [
      "diff --git a/src/cart.ts b/src/cart.ts",
      "--- a/src/cart.ts",
      "+++ b/src/cart.ts",
      "@@ -1,1 +1,1 @@",
      "-export async function priceCart(items: readonly CartItem[]): Promise<CartItem> {",
      "+export async function priceCart(items: readonly CartItem[], region: string): Promise<CartItem> {",
      "",
    ].join("\n");
    const split = splitDiffRows(changedFiles(diff), 36);
    const rightText = split
      .filter((r) => r.kind === "pair" && r.right !== undefined)
      .map((r) => r.right!.text);
    expect(rightText.join("")).toContain("Promise<CartItem>");
    for (const piece of rightText) {
      expect(piece).not.toMatch(/CartIt$/u);
      expect(piece).not.toMatch(/^em>/u);
    }
    expect(rightText.some((p) => p.includes("CartItem"))).toBe(true);
  });

  it("pairs deletions and additions in split view, preserving intra-line word-diff spans and hunk indices", () => {
    const diff = [
      "diff --git a/src/pricing.ts b/src/pricing.ts",
      "--- a/src/pricing.ts",
      "+++ b/src/pricing.ts",
      "@@ -1,3 +1,4 @@",
      " const base = 10;",
      "-const tax = 0.08;",
      "+const tax = 0.12;",
      "+const currency = 'EUR';",
      " export { base, tax };",
      "@@ -20,2 +21,2 @@",
      "-export const minOrder = 80;",
      "+export const minOrder = 50;",
      " export const maxOrder = 500;",
      "",
    ].join("\n");
    const files = changedFiles(diff);
    expect(statusLetter(files[0]!.state)).toBe("M");
    const rows = splitDiffRows(files, 52);
    const hunkStarts = hunkStartIndices(rows);
    expect(hunkStarts).toHaveLength(2);
    expect(nextHunkRowIndex(rows, hunkStarts[0]!, 1)).toBe(hunkStarts[1]);
    expect(nextHunkRowIndex(rows, hunkStarts[1]!, -1)).toBe(hunkStarts[0]);
    expect(currentHunkNumber(rows, hunkStarts[1]!)).toEqual({ current: 2, total: 2 });

    // Paired tax line has intra-line changed spans on both left (0.08) and right (0.12).
    const taxRow = rows.find((r) => r.left?.text.includes("0.08") && r.right?.text.includes("0.12"));
    expect(taxRow).toBeDefined();
    expect(taxRow!.left?.changed).toBeDefined();
    expect(taxRow!.right?.changed).toBeDefined();

    // Extra added line has empty left side and populated right side.
    const currencyRow = rows.find((r) => r.right?.text.includes("currency"));
    expect(currencyRow).toBeDefined();
    expect(currencyRow!.left).toBeUndefined();
  });

  it("highlights multi-line block comments and template literals once per hunk across split and unified rows", () => {
    const diff = [
      "diff --git a/src/comments.ts b/src/comments.ts",
      "--- a/src/comments.ts",
      "+++ b/src/comments.ts",
      "@@ -1,7 +1,7 @@",
      " /*",
      "- * old multi-line comment body",
      "+ * new multi-line comment body",
      "  */",
      " const tpl = `hello",
      "-old template line",
      "+new template line",
      " end`;",
      "",
    ].join("\n");
    const files = changedFiles(diff);
    const unified = diffRows(files, 80);
    const oldCommentUnified = unified.find((r) => r.text.includes("old multi-line comment body"));
    const newCommentUnified = unified.find((r) => r.text.includes("new multi-line comment body"));
    const newTplUnified = unified.find((r) => r.text.includes("new template line"));
    expect(oldCommentUnified?.tokens?.some((t) => t.kind === "comment")).toBe(true);
    expect(newCommentUnified?.tokens?.some((t) => t.kind === "comment")).toBe(true);
    expect(newTplUnified?.tokens?.some((t) => t.kind === "string")).toBe(true);

    const split = splitDiffRows(files, 50);
    const commentPair = split.find((r) => r.left?.text.includes("old multi-line comment body"));
    expect(commentPair?.left?.tokens?.some((t) => t.kind === "comment")).toBe(true);
    expect(commentPair?.right?.tokens?.some((t) => t.kind === "comment")).toBe(true);
    const tplPair = split.find((r) => r.right?.text.includes("new template line"));
    expect(tplPair?.right?.tokens?.some((t) => t.kind === "string")).toBe(true);
  });

  it("caps hunk-level syntax highlighting above DIFF_HIGHLIGHT_MAX_LINES to avoid event-loop stalls", () => {
    const manyLines = Array.from(
      { length: DIFF_HIGHLIGHT_MAX_LINES + 10 },
      (_, i) => `+const v${i} = ${i};`,
    );
    const bigDiff = [
      "diff --git a/src/huge.ts b/src/huge.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/huge.ts",
      `@@ -0,0 +1,${manyLines.length} @@`,
      ...manyLines,
      "",
    ].join("\n");
    const rows = splitDiffRows(changedFiles(bigDiff), 50);
    expect(rows.length).toBeGreaterThan(DIFF_HIGHLIGHT_MAX_LINES);
    expect(rows.some((r) => r.right?.tokens !== undefined)).toBe(false);
  });
});
