import { Box, renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import { Markdown } from "./Markdown.js";
import { markdownParts, MarkdownParts } from "./MarkdownParts.js";

const SECTION = [
  "## A heading",
  "",
  "A paragraph that is long enough to be broken by the window, with `code`, **bold** and a [link](https://example.com).",
  "",
  "1. one",
  "2. two",
  "   - inner",
  "",
  "3. three after an empty line",
  "",
  "```ts",
  "const a = 1;",
  "",
  "const b = 2;",
  "```",
  "",
  "| name | price |",
  "| --- | --- |",
  "| apple | 2 |",
  "",
  "> a quote",
  "",
  "$$",
  "a^2",
  "",
  "b",
  "$$",
  "",
  "```",
  "",
  "plain",
  "```",
  "",
  "[1] a note",
  "",
  "{ not json",
  "",
  "",
].join("\n");
const LONG = Array.from({ length: 30 }, (_, i) => `Section ${i}\n\n${SECTION}`).join("\n");

const draw = (text: string, isInParts: boolean): string => {
  const Text = isInParts ? MarkdownParts : Markdown;
  return renderToString(
    <Box flexDirection="column" paddingLeft={2}>
      <Text theme={defaultTuiTheme} text={text} columns={80} />
    </Box>,
    { columns: 80 },
  );
};

describe("markdown in parts", () => {
  it("draws the same rows as the whole text, wherever it ends", () => {
    expect(markdownParts(LONG).length).toBeGreaterThan(5);
    for (let end = 3_000; end <= LONG.length; end += 1_357)
      expect(draw(LONG.slice(0, end), true)).toBe(draw(LONG.slice(0, end), false));
  });
  it("keeps the finished parts while the text grows, and loses no letter", () => {
    let before: readonly string[] = [];
    for (let end = 0; end <= LONG.length; end += 211) {
      const parts = markdownParts(LONG.slice(0, end));
      expect(parts.join("\n")).toBe(LONG.slice(0, end));
      expect(parts.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
      before = parts;
    }
  });
  it("leaves alone what is only something as a whole", () => {
    for (const text of [`\`\`\`md\n${LONG}\n\`\`\``, `{"a": "${"x\\n\\n".repeat(2000)}"}`])
      expect(markdownParts(text)).toEqual([text]);
  });
});
