import { afterEach, describe, expect, it } from "vitest";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

/**
 * `omega web` at phone width (390×844). The page is one inline stylesheet with no build step, so these
 * read the CSS and markup GET / serves. Before the narrow-width rule, the header's nine tabs wrapped
 * inside a fixed 56 px header and spilled over the page, and Home, Chat and Tools were cut off. The
 * same wrap-and-overlap happened at any width where the row did not fit (601-900 px and long models).
 */

/** The narrow-width block is the stylesheet's `max-width` media query, whatever its width. */
const NARROW_MEDIA = "@media (max-width:";

/**
 * The narrowest viewport, in CSS px, where the header still fits on one row, computed from the page's
 * own CSS (web-command.ts lines 1045-1052) plus estimated glyph widths:
 *   - exact: 9 tabs × (12 + 12 px padding + 1 + 1 px border) = 234, 8 gaps × 4 px = 32 → strip chrome 266;
 *     header padding 20 + 20, gaps 12 + 12 (brand|model|tabs), brand dot 18 + gap 9 → 91. Total 357.
 *   - estimated: the 54 label characters (Home Chat Tools Memory Conventions Evaluate Safety Ship Traces)
 *     at 13 px. About 370 px in SF Pro / Roboto, and about 425 px in a wider fallback such as DejaVu Sans
 *     (the stack ends in `sans-serif`; a Linux box may use it). "Omega" at 16 px bold: about 56 / 64 px.
 *   - the model label ellipsizes, but it keeps at least 48 px ("model: …").
 * Wide fallback: 357 + 425 + 64 + 48 = 894. SF with the full "model: echo" (about 69 px): 357 + 370 + 56 + 69 = 852.
 * The breakpoint must cover the wider case.
 */
const ONE_ROW_MIN_WIDTH = 894;

const TAB_IDS = [
  "tab-home", "tab-chat", "tab-tools", "tab-memory", "tab-learning", "tab-eval", "tab-safety", "tab-ship", "tab-trace"
] as const;

/** The page's inline stylesheet (empty when there is none). */
function styleOf(html: string): string {
  const open = html.indexOf("<style");
  if (open < 0) return "";
  const start = html.indexOf(">", open) + 1;
  const end = html.indexOf("</style>", start);
  return end < 0 ? "" : html.slice(start, end);
}

/** The page's inline script (empty when there is none). */
function scriptOf(html: string): string {
  const open = html.indexOf("<script");
  if (open < 0) return "";
  const start = html.indexOf(">", open) + 1;
  const end = html.indexOf("</script>", start);
  return end < 0 ? "" : html.slice(start, end);
}

/** The body of the narrow-width media block, or undefined when the stylesheet has none. */
function narrowBlock(css: string): string | undefined {
  const at = css.indexOf(NARROW_MEDIA);
  if (at < 0) return undefined;
  const open = css.indexOf("{", at);
  if (open < 0) return undefined;
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  return undefined;
}

/** The narrow-width block's max-width in px, or undefined when the stylesheet has none. */
function narrowBreakpoint(css: string): number | undefined {
  const at = css.indexOf(NARROW_MEDIA);
  if (at < 0) return undefined;
  const close = css.indexOf(")", at);
  const width = Number.parseFloat(css.slice(at + NARROW_MEDIA.length, close));
  return Number.isFinite(width) ? width : undefined;
}

/**
 * Every rule in the stylesheet, media blocks included, as [selector, declarations]. Each chunk
 * up to a `}` holds at most one rule: its declarations follow the chunk's last `{`. Its selector
 * is the text between that brace and any earlier `{` (an `@media (...) {` opener).
 */
function everyRule(css: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const chunk of css.split("}")) {
    const brace = chunk.lastIndexOf("{");
    if (brace < 0) continue;
    const head = chunk.slice(0, brace);
    const declarations = chunk.slice(brace + 1);
    for (const selector of head.slice(head.lastIndexOf("{") + 1).split(",")) {
      const key = selector.trim().split(/\s+/).join(" ");
      if (key.length > 0) out.push([key, declarations]);
    }
  }
  return out;
}

/** Selector → declarations for the flat rules of a CSS fragment (a media block body: no nesting). */
function rulesOf(fragment: string): Map<string, string> {
  const rules = new Map<string, string>();
  for (const chunk of fragment.split("}")) {
    const brace = chunk.indexOf("{");
    if (brace < 0) continue;
    const declarations = chunk.slice(brace + 1).trim();
    for (const selector of chunk.slice(0, brace).split(",")) {
      const key = selector.trim().split(/\s+/).join(" ");
      if (key.length === 0) continue;
      rules.set(key, `${rules.get(key) ?? ""}; ${declarations}`);
    }
  }
  return rules;
}

/** Property → value for a declaration list, whitespace-normalized and lower-cased; the last one wins. */
function declarationsOf(text: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (text ?? "").split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const property = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim().split(/\s+/).join(" ").toLowerCase();
    if (property.length > 0) out.set(property, value);
  }
  return out;
}

/** The base (desktop) rule for one selector: the text between `  selector {` and its `}`. */
function baseRule(css: string, selector: string): string {
  const at = css.indexOf(`  ${selector} {`);
  if (at < 0) return "";
  const open = css.indexOf("{", at);
  return css.slice(open + 1, css.indexOf("}", open));
}

describe("omega web — the header and tabs at phone width (390×844)", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  /** The served page, its stylesheet and the narrow-width rules; fails first when there is no narrow block. */
  async function page(): Promise<{ html: string; css: string; narrow: Map<string, string> }> {
    handle = await createWebChatServer({ backend: "echo" });
    const resp = await fetch(`${handle.url}/`);
    expect(resp.status).toBe(200);
    const html = await resp.text();
    const css = styleOf(html);
    const block = narrowBlock(css);
    expect(block, `the page stylesheet has a ${NARROW_MEDIA} block`).toBeDefined();
    return { html, css, narrow: rulesOf(block ?? "") };
  }

  it("has a narrow-width (max-width) rule for the header and for the tab strip", async () => {
    const { narrow } = await page();
    expect(narrow.has("header")).toBe(true);
    expect(narrow.has(".tabs")).toBe(true);
  });

  it("at narrow widths the tab strip stays on one line and scrolls sideways, with no visible scrollbar", async () => {
    const { narrow } = await page();
    const tabs = declarationsOf(narrow.get(".tabs"));
    expect(tabs.get("flex-wrap")).toBe("nowrap");
    expect(["auto", "scroll"]).toContain(tabs.get("overflow-x"));
    expect(tabs.get("min-width")).toBe("0");
    expect(tabs.get("scrollbar-width")).toBe("none");
    expect(declarationsOf(narrow.get(".tabs::-webkit-scrollbar")).get("display")).toBe("none");
    const tab = declarationsOf(narrow.get(".tab"));
    expect(tab.get("white-space")).toBe("nowrap");
    expect(tab.get("flex") === "none" || tab.get("flex-shrink") === "0").toBe(true);
  });

  it("at narrow widths the header grows with its content and never sits over the page", async () => {
    const { css, narrow } = await page();
    const header = declarationsOf(narrow.get("header"));
    // The base header is a fixed 56 px; a two-row header must be free to grow so the views follow it.
    expect(header.get("height")).toBe("auto");
    const base = declarationsOf(baseRule(css, "header"));
    for (const position of [header.get("position"), base.get("position")]) {
      expect(position === "fixed" || position === "absolute").toBe(false);
    }
    // The header is a flex: none child of the column body, so the views start below it.
    expect(base.get("flex")).toBe("none");
  });

  it("at narrow widths the brand and the model stay on one line and the model text ellipsizes", async () => {
    const { narrow } = await page();
    const small = declarationsOf(narrow.get("header small"));
    expect(small.get("white-space")).toBe("nowrap");
    expect(small.get("overflow")).toBe("hidden");
    expect(small.get("text-overflow")).toBe("ellipsis");
    expect(small.get("min-width")).toBe("0");
    const brand = declarationsOf(narrow.get(".brand"));
    expect(brand.get("flex")).toBe("none");
    expect(brand.get("white-space")).toBe("nowrap");
  });

  it("at narrow widths all nine tabs stay reachable: present, in order, and none hidden", async () => {
    const { html, narrow } = await page();
    const strip = html.indexOf('<span class="tabs">');
    expect(strip).toBeGreaterThan(-1);
    let last = strip;
    for (const id of TAB_IDS) {
      const at = html.indexOf(`<button class="tab${id === "tab-chat" ? " active" : ""}" id="${id}" type="button">`, last);
      expect(at, `${id} is in the tab strip, after the one before it`).toBeGreaterThan(last);
      last = at;
    }
    for (const [selector, declarations] of narrow) {
      if (selector.endsWith("::-webkit-scrollbar")) continue;
      const namesTabs = selector.includes(".tab") || selector.includes("#tab-") || selector.includes("button");
      if (namesTabs) expect(declarationsOf(declarations).get("display"), selector).not.toBe("none");
    }
  });

  it("scrolls the active tab into view on load and on every tab switch", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const script = scriptOf(await (await fetch(`${handle.url}/`)).text());
    expect(script).toContain('function revealActiveTab(which = "chat") { const active = document.getElementById("tab-" + which);');
    expect(script).toContain('typeof active.scrollIntoView === "function"'); // a page without scrolling (or a test DOM) is left as it is
    expect(script).toContain('scrollIntoView({ block: "nearest", inline: "nearest" })');
    // One call inside show(), with the tab shown, and one at load for the default tab.
    expect(script).toContain("revealActiveTab(); //");
    const show = script.indexOf("function show(which)");
    expect(show).toBeGreaterThan(-1);
    const inShow = script.indexOf("revealActiveTab(which);", show);
    expect(inShow).toBeGreaterThan(show);
    expect(inShow).toBeLessThan(script.indexOf("\n  }", show));
  });

  it("switches to the two-row header at or above the width where the one-row header stops fitting", async () => {
    const { css } = await page();
    const breakpoint = narrowBreakpoint(css);
    expect(breakpoint, "the narrow block's max-width parses as a number").toBeDefined();
    expect(breakpoint ?? 0).toBeGreaterThanOrEqual(ONE_ROW_MIN_WIDTH);
  });

  it("no rule lets the tab strip wrap, at any width", async () => {
    const { css } = await page();
    const stripRules = everyRule(css).filter(([selector]) => selector.includes(".tabs") && !selector.includes("::"));
    // The base rule and the narrow rule both name the strip.
    expect(stripRules.length).toBeGreaterThanOrEqual(2);
    for (const [selector, declarations] of stripRules) {
      const parsed = declarationsOf(declarations);
      const wrap = parsed.get("flex-wrap");
      expect(wrap === undefined || wrap === "nowrap", `${selector} flex-wrap: ${wrap}`).toBe(true);
      const flow = (parsed.get("flex-flow") ?? "").split(" ");
      expect(flow.includes("wrap") || flow.includes("wrap-reverse"), `${selector} flex-flow`).toBe(false);
    }
  });

  it("keeps the one-row desktop header and only adds rules that change nothing while the row fits", async () => {
    const { css } = await page();
    // Unchanged base rules.
    expect(css).toContain("  header { padding: 0 20px; height: 56px; flex: none; border-bottom: 1px solid var(--line);");
    expect(css).toContain("  .brand { display: flex; align-items: center; gap: 9px; font-weight: 700; letter-spacing: .2px; font-size: 16px; }");
    expect(css).toContain("         padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; transition: all .14s ease; }");
    // A one-line model label that fits is drawn the same with or without ellipsis. A strip that fits is
    // drawn the same with nowrap. A long model name now ellipsizes; it no longer pushes the tabs onto a second line.
    expect(css).toContain("  header small { font-weight: 400; color: var(--muted); font-size: 12.5px; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }");
    expect(css).toContain("  .tabs { margin-left: auto; display: flex; gap: 4px; flex-wrap: nowrap; }");
    // Later in the sheet than every base rule, so it overrides them at narrow widths only.
    expect(css.indexOf(NARROW_MEDIA)).toBeGreaterThan(css.indexOf("#attach:hover:not(:disabled)"));
  });

  it("the composer's text field can shrink, so Send stays inside the composer at phone width", async () => {
    // Measured at 390×844 in headless Chromium (rig t16-web390c): the composer ran 20-370 px and Send 304-377 px. A flex
    // item's min-width is auto by default, so the input kept its intrinsic width and pushed Send past the border.
    const { css } = await page();
    const inputRules = everyRule(css).filter(([selector]) => selector.trim() === "input");
    expect(inputRules.length).toBeGreaterThanOrEqual(1);
    expect(inputRules.some(([, declarations]) => declarationsOf(declarations).get("min-width") === "0")).toBe(true);
  });
});
