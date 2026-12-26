// What a phone's stylesheet must show and give a fingertip to: exactly one of the header's two ways to Help at every width, an
// earlier turn's Why? without a hover, Home's "Open newest chat" and a card's "Show all" at 44 px, and a rest pause ring that is
// 3:1 or more against the map and the card. Read from the stylesheets as written; what a browser draws is e2e's
// (assistant-r4, phone-run-controls, ui-phone-polish, p14-density).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAP_ZOOM_FLOOR } from "../graph/map-scale.js";

const read = (file: string) =>
  readFileSync(new URL(`../${file}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

interface Rule {
  readonly media: string;
  readonly selector: string;
  readonly body: string;
}
/** The style rules in source order, one per selector, each with the @media it sits in ("" at the top level). */
function rulesOf(css: string, media = ""): Rule[] {
  const found: Rule[] = [];
  for (let at = 0; ; ) {
    const open = css.indexOf("{", at);
    if (open < 0) return found;
    let end = open + 1;
    for (let depth = 1; depth > 0 && end < css.length; end += 1)
      depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
    const head = css.slice(at, open).replace(/\s+/g, " ").trim(),
      body = css.slice(open + 1, end - 1);
    if (head.startsWith("@media")) found.push(...rulesOf(body, head));
    else if (!head.startsWith("@"))
      for (const selector of head.split(/,(?![^(]*\))/))
        found.push({ media, selector: selector.trim(), body });
    at = end;
  }
}
const declared = (rules: readonly Rule[], media: string, selector: string, property: string) =>
  rules
    .filter(
      (rule) =>
        rule.media.includes(media) &&
        (media !== "" || rule.media === "") &&
        rule.selector === selector,
    )
    .flatMap((rule) => [...rule.body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)])
    .filter(([, name]) => name === property)
    .at(-1)?.[2]
    ?.trim();
/** Classes, attributes and pseudo-classes: enough to order these rules, none of which has an id. */
const weight = (selector: string) => (selector.replace(/:not\(/g, "").match(/[.[:]/g) ?? []).length;

const PHONE = "max-width: 599px";
const studio = rulesOf(read("theme/studio.css"));

describe("the phone's targets", () => {
  it("draws one way to Help: the header's button from 600 px, the menu's item on a phone", () => {
    expect(declared(studio, "", ".header-places .header-menu-help", "display")).toBe("none");
    expect(declared(studio, PHONE, ".header-places .header-menu-help", "display")).toBe("flex");
    expect(declared(studio, PHONE, ".header:has(.header-places) .header-help", "display")).toBe(
      "none",
    );
  });

  it("shows an earlier turn's Why? where there is no hover: the phone's rule outweighs the one that hides it", () => {
    const story = rulesOf(read("story/story.css")).filter((rule) =>
      rule.selector.startsWith('.turn[data-at-rest="false"] .turn-actions >'),
    );
    const hides = story.findIndex((rule) => rule.media === "" && /opacity:\s*0\b/.test(rule.body));
    const shows = story.findIndex(
      (rule) =>
        rule.media.includes(PHONE) &&
        rule.media.includes("pointer: coarse") &&
        /opacity:\s*1\b/.test(rule.body),
    );
    expect(hides).toBeGreaterThanOrEqual(0);
    expect(shows).toBeGreaterThan(hides);
    expect(weight(story[shows]!.selector)).toBeGreaterThanOrEqual(weight(story[hides]!.selector));
    expect(story[shows]!.body).toMatch(/pointer-events:\s*auto/);
  });

  it("gives Open newest chat and a card's Show all 44 px on a phone", () => {
    const home = rulesOf(read("home/home.css"));
    expect(declared(home, "", ".home-section > a", "min-height")).toBe("24px");
    expect(declared(home, PHONE, ".home-column .home-section > a", "min-height")).toBe("44px");
    const more = declared(
      rulesOf(read("graph/map.css")),
      PHONE,
      ".map-instructions-more",
      "height",
    );
    expect(
      Number.parseFloat(more ?? "0") * MAP_ZOOM_FLOOR,
      "a card's Show all at the map's zoom floor",
    ).toBeGreaterThanOrEqual(44);
  });
});

describe("a touch screen's targets at any width", () => {
  const TOUCH = "(max-width: 599px), (pointer: coarse)";
  it("gives the Close of every sheet and drawer 44 px, which a long title does not squeeze", () => {
    for (const head of [
      ".sheet-head",
      ".preset-sheet-head",
      ".drawer-head",
      ".events-head",
      ".panel-head",
      ".memory-detail-head",
      ".handoff-card-head",
    ]) {
      const close = studio.find(
        (rule) =>
          rule.media.includes(TOUCH) &&
          rule.selector.includes(head) &&
          rule.selector.endsWith(".icon-button"),
      );
      expect(close?.body, head).toMatch(/flex:\s*none;\s*width:\s*44px;\s*height:\s*44px/);
    }
    const presets = rulesOf(read("presets/presets.css"));
    expect(declared(presets, "", ".preset-sheet-head .icon-button", "flex")).toBe("none");
    // The buttons of the caller's popover, its Close too, and the field and Show of its key form.
    expect(declared(studio, TOUCH, ".caller-popover-actions > .button", "height")).toBe("44px");
    expect(declared(studio, TOUCH, ".caller-key-row > .button", "height")).toBe("44px");
    expect(declared(studio, TOUCH, ".caller-key-field", "min-height")).toBe("44px");
    // And the Try again of a sheet, page or panel whose code did not load.
    expect(declared(studio, TOUCH, '[data-testid="chunk-retry"]', "height")).toBe("44px");
  });
});

it("lets the approval card scroll as one in a low window, where its stuck head and foot would hide the call's arguments", () => {
  const chat = rulesOf(read("chat/chat.css"));
  for (const part of [".chat-decision .decision-head", ".chat-decision .decision-foot"]) {
    expect(declared(chat, "", part, "position"), part).toBe("sticky");
    for (const low of ["(max-height: 640px)", "(max-width: 599px) and (max-height: 760px)"])
      expect(declared(chat, low, part, "position"), `${part} in ${low}`).toBe("static");
  }
});

describe("the rest pause ring", () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5]
      .map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (light! + 0.05) / (dark! + 0.05);
  };
  it.each([
    ["light", ":root"],
    ["dark", ':root[data-theme="dark"]'],
  ] as const)("is 3:1 or more against the map and the card in %s", (_theme, root) => {
    const colour = (name: string): string => {
      const value = declared(studio, "", root, name) ?? declared(studio, "", ":root", name);
      const inner = /^var\((--[\w-]+)\)$/.exec(value ?? "")?.[1];
      return inner === undefined ? value! : colour(inner);
    };
    const edge = /border:[^;]*var\((--[\w-]+)\)/.exec(
      rulesOf(read("breakpoints/breakpoints.css")).find(
        (rule) => rule.selector === ".bp-dot::before",
      )!.body,
    )![1]!;
    for (const ground of ["--bg", "--surface"]) {
      expect(colour(edge), edge).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrast(colour(edge), colour(ground)), `${edge} on ${ground}`).toBeGreaterThanOrEqual(
        3,
      );
    }
  });
});
