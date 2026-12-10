// Chat at a phone's width (390 px): the chat bar wraps onto as many lines as it needs and its row grows with it, so the
// transcript under it does not cover Chat | Graph or ⋯ (a tap on Graph reached the chat list), and nothing in the bar is
// wider than the window (the page was 447 px wide). In Graph the Tools legend takes its own line under the page header
// instead of lying over it. A browser walk at 390 px measures the same; this reads the rules that make it so.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "chat/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of `selector` inside `@media (max-width: 599px)` blocks. */
function narrow(selector: string): string {
  const blocks: string[] = [];
  const opener = /@media\s*\(max-width:\s*599px\)\s*\{/g;
  for (let match = opener.exec(css); match !== null; match = opener.exec(css)) {
    let depth = 1;
    let at = opener.lastIndex;
    while (depth > 0 && at < css.length) { if (css[at] === "{") depth += 1; else if (css[at] === "}") depth -= 1; at += 1; }
    blocks.push(css.slice(opener.lastIndex, at - 1));
  }
  const rules = blocks.flatMap((block) => [...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)]);
  return rules.filter((rule) => rule[1]!.split(",").map((part) => part.trim()).includes(selector)).map((rule) => rule[2]!).join(";");
}

describe("Chat's bar at a phone's width", () => {
  it("its row grows with the bar, so the transcript starts under it", () => {
    expect(narrow(".chat-main")).toMatch(/grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)/);
    expect(narrow(".bridge-chat > .chat-main")).toMatch(/grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)/);
  });

  it("wraps its controls instead of running past the window", () => {
    expect(narrow(".chat-bar .run-bar-main")).toMatch(/flex-wrap:\s*wrap/);
    expect(narrow(".chat-bar .run-bar-main")).toMatch(/max-width:\s*100%/);
    expect(narrow(".chat-bar .run-title")).toMatch(/min-width:\s*0/);
    expect(narrow(".chat-bar .run-title")).toMatch(/text-overflow:\s*ellipsis/);
    expect(narrow(".chat-bar .run-bar-side")).toMatch(/flex-wrap:\s*wrap/);
  });

  it("keeps the transcript from covering the bar", () => {
    expect(narrow(".chat-bar")).toMatch(/position:\s*relative/);
    expect(narrow(".chat-bar")).toMatch(/z-index:\s*\d+/);
  });

  it("puts Graph's Tools legend on its own line instead of over the header", () => {
    expect(narrow(".agent-graph-bar")).toMatch(/position:\s*static/);
    expect(narrow(".agent-graph:has(> .agent-graph-bar)")).toMatch(/grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)/);
  });
});
