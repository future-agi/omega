// The reviewer's Done and Skip row stays pinned at the bottom of the form without covering the note box (jsdom draws no layout, so the stylesheet is read as written).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = path.dirname(fileURLToPath(import.meta.url));
const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

function declarations(selector: string): Map<string, string> {
  const text = readFileSync(path.join(dir, "reviewer.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const found = new Map<string, string>();
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (!match[1]!.split(",").map(squeeze).includes(selector)) continue;
    for (const part of match[2]!.split(";")) { const colon = part.indexOf(":"); if (colon > 0) found.set(squeeze(part.slice(0, colon)), squeeze(part.slice(colon + 1))); }
  }
  return found;
}
const pixels = (value: string | undefined) => { const match = /^(\d+(?:\.\d+)?)px$/.exec(value ?? ""); return match === null ? 0 : Number(match[1]); };

describe("reviewer form layout", () => {
  it("pins the Done and Skip row to the bottom of the form", () => {
    const rule = declarations(".reviewer-form .reviewer-actions");
    expect(rule.get("position")).toBe("sticky");
    expect(rule.get("bottom")).toBe("0");
    expect(rule.get("background")).toBeDefined();
  });

  it("leaves room below the note box so the pinned row never covers it", () => {
    const form = declarations(".reviewer-form");
    const note = declarations(".reviewer-form textarea");
    const room = Math.max(pixels(form.get("padding-bottom")), pixels(form.get("scroll-padding-bottom")), pixels(note.get("scroll-margin-bottom")));
    expect(room).toBeGreaterThanOrEqual(64);
  });
});
