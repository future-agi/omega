// The reason a refused control is off is seen where the control is, at rest, on its own line (theme/studio.css, chat/chat.css):
// the transcript's Edit and Retry, off for a caller whose role may not run the agent, are drawn at rest (a live one shows on hover),
// their reason said once on the screen by the composer's note, not again under every message's tools; and a
// node card's chip (Code) that is off is in the one refused look (muted, not-allowed cursor, its box's quiet border, no hover
// colour), its reason under it in a .refused-control column, never beside it on one unbreakable line. These read the stylesheets'
// rules; what a browser draws is checked by the e2e walk.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (file: string) => readFileSync(path.join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const studio = read("theme/studio.css");
const chat = read("chat/chat.css");

/** Every rule (inside @media too) as its selector list and body. */
function rules(css: string): { readonly selector: string; readonly body: string }[] {
  return [...css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1]!.trim(), body: match[2]! }));
}

describe("a refused transcript action's reason shows at rest", () => {
  it("no rule hides a .refused-note inside a chat message (opacity 0) or shows it only on hover", () => {
    for (const css of [studio, chat]) {
      for (const rule of rules(css)) {
        if (!rule.selector.includes(".refused-note")) continue;
        expect(rule.body, rule.selector).not.toMatch(/opacity:\s*0(?![.\d])/);
        expect(rule.selector, "a reason never depends on hover").not.toMatch(/:hover[^,]*\.refused-note/);
      }
    }
  });

  it("a disabled Edit or Retry is drawn at rest, and no line under each message's tools repeats the composer's reason", () => {
    const shown = rules(chat).find((rule) => /\.chat-message \.chat-action:disabled/.test(rule.selector));
    expect(shown?.body).toMatch(/opacity:\s*1/);
    expect(rules(chat).find((rule) => /\.chat-tools > \.refused-note/.test(rule.selector))).toBeUndefined();
  });
});

describe("a node card's refused chip", () => {
  it("is in the one refused look: muted, not-allowed, no hover colour, its box's border quiet", () => {
    const look = rules(studio).filter((rule) => rule.selector.startsWith(":root") && rule.selector.includes(".node-action") && rule.selector.includes(":disabled"));
    expect(look.some((rule) => !rule.selector.includes(":hover") && /cursor:\s*not-allowed/.test(rule.body) && /color:\s*var\(--muted\)/.test(rule.body))).toBe(true);
    expect(look.some((rule) => rule.selector.includes(":hover") && /background:\s*none/.test(rule.body))).toBe(true);
    expect(look.some((rule) => rule.selector.includes("::before") && /border-color:\s*var\(--border\)/.test(rule.body))).toBe(true);
  });

  it("puts its reason under it: no rule keeps a node card's reason beside it on one unbreakable line", () => {
    for (const rule of rules(studio)) {
      if (rule.selector.includes(".node-action") && rule.selector.includes(".refused-note")) expect(rule.body, rule.selector).not.toMatch(/white-space:\s*nowrap/);
    }
    const column = rules(studio).find((rule) => rule.selector === ".refused-control");
    expect(column?.body).toMatch(/flex-direction:\s*column/);
  });
});
