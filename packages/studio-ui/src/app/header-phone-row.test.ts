// The signed-in header on a phone (390 x 844, behind omega serve, so the caller chip shows) is one row on every page, a run's
// page with the conversations button and the Story / Map / History toggle in it too: every control a 44 px target with a gap
// before the next, and a short caller name ("Deployment token") whole in the chip, at one width on every page (no page's own
// controls narrow it). jsdom has no layout, so the stylesheet's rules for the phone width are read one by one.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PHONE = "(max-width: 480px)";
const WIDTH = 390;
const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

interface Rule { readonly selectors: readonly string[]; readonly declarations: ReadonlyMap<string, string> }

/** The rules inside `@media ${media}` blocks, in source order (comments left out). */
function phoneRules(media: string): Rule[] {
  const css = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  let from = 0;
  for (;;) {
    const start = css.indexOf(`@media ${media}`, from);
    if (start < 0) return rules;
    const open = css.indexOf("{", start);
    let depth = 1;
    let end = open + 1;
    while (depth > 0 && end < css.length) { if (css[end] === "{") depth += 1; else if (css[end] === "}") depth -= 1; end += 1; }
    const body = css.slice(open + 1, end - 1);
    for (const found of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const declarations = new Map<string, string>();
      for (const part of found[2]!.split(";")) {
        const colon = part.indexOf(":");
        if (colon > 0) declarations.set(squeeze(part.slice(0, colon)), squeeze(part.slice(colon + 1)));
      }
      rules.push({ selectors: found[1]!.split(",").map(squeeze), declarations });
    }
    from = end;
  }
}

/** The last value the phone block gives `property` for exactly `selector`. */
const declared = (selector: string, property: string) =>
  phoneRules(PHONE).filter((rule) => rule.selectors.includes(selector) && rule.declarations.has(property)).at(-1)?.declarations.get(property);

/** A length at 390 px wide: px, vw and min() of them. */
function px(value: string | undefined): number {
  if (value === undefined) return Number.NaN;
  const min = /^min\((.*)\)$/.exec(value);
  if (min !== null) return Math.min(...min[1]!.split(",").map((part) => px(squeeze(part))));
  if (value.endsWith("vw")) return (Number.parseFloat(value) / 100) * WIDTH;
  if (value.endsWith("px")) return Number.parseFloat(value);
  return Number.NaN;
}

const SIGNED_IN = ".header:has(.caller)";
const WITH_VIEW_CONTROLS = ".header:has(.caller):has(.header-slot > *)";

describe("the signed-in header on a phone", () => {
  it("is one row with a view's own controls in it, its controls 44 px targets with a gap between them", () => {
    expect(declared(SIGNED_IN, "flex-wrap"), "a signed-in phone header does not wrap").toBe("nowrap");
    expect(declared(`${SIGNED_IN} .header-side`, "flex-wrap"), "the header's controls share one line").toBe("nowrap");
    const holding = phoneRules(PHONE).filter((rule) => rule.selectors.some((selector) => selector.startsWith(WITH_VIEW_CONTROLS)));
    for (const rule of holding) {
      expect(rule.declarations.get("flex-wrap"), "a header holding view controls is not set to wrap").not.toBe("wrap");
      expect(rule.declarations.get("display"), "a header holding view controls keeps its controls' group").not.toBe("contents");
      expect(rule.declarations.has("order"), "a header holding view controls is not reordered into rows").toBe(false);
    }
    expect(px(declared(`${SIGNED_IN} .header-side`, "gap")), "the controls have a visible gap between them").toBeGreaterThanOrEqual(4);
    expect(px(declared(`${SIGNED_IN} .view-toggle-item`, "min-width")), "a view toggle item is a 44 px target").toBeGreaterThanOrEqual(44);
  });

  it("keeps the named chip at one width on every page: a view's own controls do not narrow it to its icon", () => {
    const narrowing = phoneRules(PHONE).filter((rule) => rule.selectors.some((selector) => selector.startsWith(WITH_VIEW_CONTROLS) && selector.includes(".caller-chip")));
    for (const rule of narrowing) {
      for (const property of ["width", "max-width", "min-width", "padding"]) {
        expect(rule.declarations.has(property), `beside view controls the chip keeps its ${property}`).toBe(false);
      }
      expect(rule.declarations.get("position"), "beside view controls the chip keeps its name on screen").not.toBe("absolute");
    }
  });

  it("shows a short caller name whole in the chip", () => {
    // "Deployment token" at the chip's 12 px is about 104 px of words, plus the 20 px icon, its 6 px gap and 2 x 10 px padding.
    expect(px(declared(`${SIGNED_IN} .caller-chip-named`, "max-width")), "the chip has room for a short name").toBeGreaterThanOrEqual(152);
  });
});
