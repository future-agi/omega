// At phone width the header's controls (Deploy, Schedules, Projects, Runs, Review and the theme) wrap onto a second line instead of
// running past the screen's right edge, where the last controls could not be reached.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const phoneRules = () => [...readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8").matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)]
  .map((found) => found[1]!).join("\n");

describe("the header at phone width", () => {
  it("keeps its controls on one row and lets the header row grow with them", () => {
    const block = phoneRules();
    expect(block).toMatch(/\.header-side\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(block).toMatch(/\.header-side\s*\{[^}]*flex:\s*0 1 auto/);
    expect(block).toMatch(/\.studio\s*\{[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\)/);
    expect(block).toMatch(/\.header\s*\{[^}]*min-height:\s*48px/);
  });
  it("trims the buttons' side padding and puts Projects, Runs and Review behind one menu button, so the common phone width keeps one line", () => {
    const block = phoneRules();
    expect(block).toMatch(/\.header-places-list\s*\{[^}]*display:\s*none/);
    expect(block).toMatch(/\.header-side \.button\s*\{[^}]*padding:\s*0 8px/);
  });
});
