// The story's last rows end clear of the composer under it (and of its "Turn N continues Branch M" note): the scroller
// keeps a gap at its end, and a row scrolled into view stops above that gap, on a wide screen and on a phone.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./story.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const px = (rule: string, property: string) => {
  const found = new RegExp(`${property}:\\s*(\\d+)px`).exec(rule);
  return found === null ? 0 : Number(found[1]);
};
/** The stylesheet without its @media blocks: the rules a wide screen reads. */
const wideCss = (() => {
  let out = "", depth = 0, inMedia = false;
  for (let i = 0; i < css.length; i++) {
    if (!inMedia && css.startsWith("@media", i)) { inMedia = true; depth = 0; }
    if (!inMedia) { out += css[i]; continue; }
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) inMedia = false;
  }
  return out;
})();
const rules = (selector: string) => [...wideCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((match) => match[1]!.split(",").map((part) => part.trim()).includes(selector)).map((match) => match[2]!);

describe("the story's end and the composer", () => {
  it("keeps at least 24 px between the last row and the composer on a wide screen", () => {
    const wide = rules(".story-scroll").map((rule) => ({ pad: px(rule, "padding-bottom"), scroll: px(rule, "scroll-padding-bottom") }));
    expect(wide.some(({ pad, scroll }) => pad >= 24 && scroll >= 24), JSON.stringify(wide)).toBe(true);
  });

  it("keeps the phone's gap at 32 px", () => {
    expect(css).toMatch(/\.story-scroll \{ padding-bottom: 32px; scroll-padding-bottom: 32px; \}/);
  });
});
