// At phone width (up to 599 px) a link-style action is a tap target of at least 44 px, and the chat bar and the run page toolbar do
// not sit over the message bubbles: the bar takes the height of its wrapped rows.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = ["theme/studio.css", "presets/presets.css", "chat/chat.css", "story/story.css"].map((file) => readFileSync(path.join(src, file), "utf8")).join("\n");
/** The text of every `@media (max-width: 599px) { … }` block. */
function narrow(source: string): string {
  const blocks: string[] = [];
  for (const start of source.matchAll(/@media \(max-width: 599px\) \{/g)) {
    let depth = 1, at = start.index! + start[0].length;
    while (depth > 0 && at < source.length) { const c = source[at++]; if (c === "{") depth += 1; else if (c === "}") depth -= 1; }
    blocks.push(source.slice(start.index! + start[0].length, at - 1));
  }
  return blocks.join("\n");
}

describe("finding 6: phone width", () => {
  it("link-style actions are at least 44 px tall and wide", () => {
    expect(narrow(css)).toMatch(/\.link-button[^{]*\{[^}]*min-height: 44px/);
    expect(narrow(css)).toMatch(/\.link-button[^{]*\{[^}]*min-width: 44px/);
  });

  it("the chat bar takes the height of its rows, so it never sits over a bubble", () => {
    expect(css).toMatch(/\.chat-workspace > \.chat-main[^{]*\{[^}]*grid-template-rows: auto minmax\(0, 1fr\) auto auto/);
  });
});
