// Chat's bar on a phone (390 px): the entry's name, Chat | Graph and ⋯ share the first line, the name cuts with an ellipsis
// where it shares the row with them, the Run settings summary takes the second on one line (cut with an ellipsis), the other choices wrap under them inside the
// window, and every target is at least 44 px. A browser walk measures the same (e2e/phone-chat-bar.spec.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "chat/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const view = readFileSync(path.join(src, "chat/ChatView.tsx"), "utf8");
const bar = readFileSync(path.join(src, "presets/RunSettingsBar.tsx"), "utf8");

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

describe("Chat's bar at 390 px", () => {
  it("keeps the name and Chat | Graph on one line, the Run settings summary on the next", () => {
    expect(narrow(".chat-bar")).toMatch(/display:\s*flex/);
    expect(narrow(".chat-bar")).toMatch(/flex-wrap:\s*wrap/);
    expect(narrow(".chat-bar .run-bar-main")).toMatch(/display:\s*contents/);
    expect(narrow(".chat-bar .run-title")).toMatch(/white-space:\s*nowrap/);
    expect(narrow(".chat-bar .run-title")).toMatch(/text-overflow:\s*ellipsis/);
    expect(narrow(".chat-bar .run-title")).toMatch(/flex:\s*1 1 0/);
    expect(narrow(".chat-bar .run-title")).toMatch(/max-width:\s*fit-content/);
    expect(narrow(".chat-bar .run-bar-main > .run-settings-bar")).toMatch(/order:\s*1/);
    // On a phone "Ran with …", Recorded in and the effort go into the Run settings sheet, not a row of the bar.
    expect(view).toMatch(/\{\.\.\.\(phone \? \{ more: moreChoices \} : \{\}\)\}/);
    expect(view).toMatch(/\{!phone && moreChoices\}/);
    // Which assistant a reply ran with is on the reply's own line, not in the bar.
    expect(view).not.toMatch(/ranWith/);
  });
  it("keeps the Run settings summary to one line, cut with an ellipsis, its full words in its title and accessible name", () => {
    const summary = narrow(".chat-bar .run-settings-summary");
    expect(summary).toMatch(/white-space:\s*nowrap/);
    expect(summary).toMatch(/overflow:\s*hidden/);
    expect(summary).toMatch(/display:\s*flex/);
    // Its words are cut with an ellipsis in their parts; a pinned version's part does not shrink.
    for (const part of [".chat-bar .run-settings-summary-text", ".chat-bar .run-settings-summary-tail"]) {
      expect(narrow(part)).toMatch(/text-overflow:\s*ellipsis/);
      expect(narrow(part)).toMatch(/min-width:\s*0/);
    }
    expect(narrow(".chat-bar .run-bar-main > .run-settings-bar")).toMatch(/min-width:\s*0/);
    expect(bar).toMatch(/className="run-settings-summary"[^>]*title=\{summary\}/);
  });
  it("puts Chat | Graph last on the first line, at the right edge where the Graph view's bar has it", () => {
    expect(narrow(".chat-bar .chat-menu")).toMatch(/order:\s*-2/);
    expect(narrow(".chat-bar .chat-menu")).toMatch(/margin-left:\s*auto/);
    expect(narrow(".chat-bar .mode-toggle")).toMatch(/order:\s*-1/);
    expect(narrow(".chat-bar .mode-toggle")).not.toMatch(/margin-left/);
  });
  it("gives the entry name its full text as a title", () => {
    expect(view).toMatch(/<h1 className="run-title" title=\{title\}>/);
  });
  it("makes every target in the bar at least 44 px", () => {
    expect(narrow(".chat-bar .mode-segment")).toMatch(/height:\s*44px/);
    expect(narrow(".chat-bar .mode-segment")).toMatch(/min-width:\s*44px/);
    expect(narrow(".chat-bar .chat-menu .icon-button")).toMatch(/min-height:\s*44px/);
    expect(narrow(".chat-bar select")).toMatch(/min-height:\s*44px/);
  });
  it("lets the choices share the line without a sideways scroll", () => {
    expect(narrow(".chat-bar .run-bar-main > *")).toMatch(/flex:\s*1 1 100%/);
    expect(narrow(".chat-bar .run-bar-main > *")).toMatch(/min-width:\s*0/);
    expect(narrow(".chat-bar .run-bar-main > .run-settings-bar")).toMatch(/flex:\s*1 1 100%/);
    expect(narrow(".chat-bar .run-bar-main > .run-settings-bar")).toMatch(/min-width:\s*0/);
    expect(narrow(".chat-bar .run-bar-main > .run-settings-bar")).toMatch(/max-width:\s*100%/);
  });
});
