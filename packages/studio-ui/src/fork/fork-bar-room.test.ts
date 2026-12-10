// The sticky Fork bar must never cover the field being edited: the scroll container keeps the bar's height clear below
// the field in focus, and the height it keeps is the height the bar has at each width (two rows of 44 px buttons on a phone).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./fork.css", import.meta.url), "utf8");
const block = (selector: string): string => new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
const px = (text: string, name: string): number => Number(new RegExp(`${name}:\\s*(\\d+)px`).exec(text)?.[1] ?? NaN);

describe("the sticky Fork bar leaves the field in focus in view", () => {
  it("names the bar's height once and clears it below the scroll container's content", () => {
    expect(block(":root")).toMatch(/--fork-bar-height:\s*\d+px/);
    expect(block(".drawer-body")).toMatch(/scroll-padding-bottom:\s*calc\(var\(--fork-bar-height\)/);
  });
  it("keeps the room for fields of every kind, the code editor included", () => {
    const rule = /([^{}]*)\{[^}]*scroll-margin-bottom:\s*calc\(var\(--fork-bar-height\)[^}]*\}/.exec(css)?.[1] ?? "";
    for (const kind of ["input", "select", "textarea", ".cm-editor"]) expect(rule).toContain(kind);
  });
  it("is tall enough at 1440 px for one row and at 390 px for the wrapped two rows", () => {
    expect(px(block(":root"), "--fork-bar-height")).toBeGreaterThanOrEqual(44 + 20 + 16);
    const phone = /@media \(max-width: 599px\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(px(phone, "--fork-bar-height")).toBeGreaterThanOrEqual(2 * 44 + 8 + 20 + 16);
  });
});
