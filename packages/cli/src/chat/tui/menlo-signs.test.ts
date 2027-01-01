import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The signs outside of ASCII that these files write, each checked against the font Menlo, which the Terminal of macOS uses.
 * Menlo draws a box for a sign that it does not have. Check a new one before it goes in here:
 * `fc-list ":family=Menlo:charset=25c7" family` prints the font's name when it has the sign.
 */
const IN_MENLO = new Set("±·–—“”‘’•…›↑→↓←↩⇒⇧⌃⌥⏎─│┌└◇●○▸⚠⚡✓✗✕✶×");
const FILES = [
  "./App.tsx",
  "./workflow-mode-action.ts",
  "./access-profile.ts",
  "./turn-error-copy.ts",
  "./notify-policy.ts",
  "./managed-controller.ts",
  "./components/MessageLine.tsx",
  "./components/ApprovalOverlay.tsx",
  "../approval-decline-copy.ts",
];

/** Each text that the program can write, with its line. What is said in comments and in patterns is left out. */
function textsOf(file: string): readonly { readonly line: number; readonly text: string }[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(new URL(file, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: { line: number; text: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    )
      found.push({
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        text: node.text,
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("what the chat writes", () => {
  it.each(FILES)("has only signs that Menlo can draw: %s", (file) => {
    const texts = textsOf(file);
    expect(texts.length).toBeGreaterThan(5);
    const missing = texts.flatMap(({ line, text }) =>
      [...text]
        .filter((sign) => sign.codePointAt(0)! > 0x7f && !IN_MENLO.has(sign))
        .map((sign) => `${file}:${line} ${sign} U+${sign.codePointAt(0)!.toString(16)}`),
    );
    expect(missing).toEqual([]);
  });
});
