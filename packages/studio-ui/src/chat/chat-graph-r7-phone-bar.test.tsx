// On a phone the Graph view's bar is one row of switches: the conversations button, Story / Map (/ History) and
// Chat | Graph, then the open run and the agent's tools under them. Never a row per switch, stacked down the screen.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const phone = (css: string) => [...css.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((found) => found[1]!).join("\n");
const rules = (css: string) => [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((found) => ({ selector: found[1]!.trim(), body: found[2]! }));
/** The flex order the phone block gives the bar's item named by `part`, or 0 (the default) when none does. */
function order(block: string, part: string): number {
  const rule = rules(block).find((item) => item.selector.includes(".agent-graph-bar") && item.selector.includes(part) && /order:/.test(item.body));
  return rule === undefined ? 0 : Number(/order:\s*(-?\d+)/.exec(rule.body)![1]);
}

describe("the Graph view's bar on a phone", () => {
  it("holds Story / Map / History in Chat | Graph's row, with the open run and the tools under them", () => {
    const block = phone(read("./chat.css"));
    const bar = rules(block).find((item) => item.selector === ".agent-graph-bar")?.body ?? "";
    expect(/display:\s*flex/.test(bar) && /flex-wrap:\s*wrap/.test(bar), "the bar is one wrapping flex row").toBe(true);
    const end = order(block, "::after");
    expect(rules(block).some((item) => item.selector.includes(".agent-graph-bar::after") && /flex:\s*0 0 100%/.test(item.body)), "a break closes the switches' row").toBe(true);
    expect(order(block, ".icon-button") < end, "the conversations button is in the first row").toBe(true);
    expect(order(block, ".view-toggle") < end, "Story / Map / History is in the first row").toBe(true);
    expect(order(block, ".mode-toggle") <= end, "Chat | Graph is in the first row").toBe(true);
    expect(order(block, ".graph-run-label") > end, "the open run is under the switches").toBe(true);
    expect(order(block, ".agent-tools") > end, "the tools are under the switches").toBe(true);
    expect(rules(block).some((item) => item.selector.includes(".view-toggle") && /grid-column:\s*1\s*\/\s*-1/.test(item.body)), "Story / Map takes no row of its own").toBe(false);
  });

  it("shows Edit and Retry at rest as 44 px targets and hides the Ctrl ↑ hint on a phone or touch screen", () => {
    const chat = read("./chat.css");
    const touch = [...chat.matchAll(/@media \(max-width: 599px\), \(pointer: coarse\) \{([\s\S]*?)\n\}/g)].map((found) => found[1]!).join("\n");
    const action = rules(touch).find((item) => item.selector === ".chat-message .chat-action")?.body ?? "";
    expect(/opacity:\s*1/.test(action) && /pointer-events:\s*auto/.test(action), "Edit and Retry are seen and take a tap").toBe(true);
    expect(/min-height:\s*44px/.test(action), "Edit and Retry are 44 px tall").toBe(true);
    const input = read("../input/input.css");
    expect(/@media \(pointer: coarse\) \{\s*\.composer-hint \{ display: none; \}/.test(input), "the keyboard hint is hidden on touch").toBe(true);
  });
});
