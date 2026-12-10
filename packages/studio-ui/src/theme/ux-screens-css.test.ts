// Studio's screens at 1440, 1280 and 1024 (the three-width walk): Home scrolls inside itself, never the page behind it;
// the Settings and Tests sheets give their body the rest of their height and keep Save in sight; a key chip reads on a
// filled button and is never split; small text actions and a map card's actions are at least 24 px to hit; the run line
// never starts a line with its " · "; the failure card has no empty band and its text actions sit on its text's edge.
// Every stylesheet here is read as written, rule by rule, and the markup the rules depend on is read beside it.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAP_ZOOM_FLOOR } from "../graph/map-scale.js";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (file: string) => readFileSync(path.join(src, file), "utf8");

interface Rule {
  /** The @media condition the rule sits in; undefined at the top level. */
  readonly media: string | undefined;
  readonly selectors: readonly string[];
  readonly declarations: ReadonlyMap<string, string>;
}

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

/** A stylesheet's style rules (comments left out; @media looked into; @font-face and @keyframes left out). */
function rulesOf(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: Rule[] = [];
  const walk = (body: string, media: string | undefined) => {
    let at = 0;
    for (;;) {
      const open = body.indexOf("{", at);
      if (open < 0) return;
      let depth = 1;
      let end = open + 1;
      while (depth > 0 && end < body.length) {
        if (body[end] === "{") depth += 1;
        else if (body[end] === "}") depth -= 1;
        end += 1;
      }
      const prelude = squeeze(body.slice(at, open));
      const inner = body.slice(open + 1, end - 1);
      if (prelude.startsWith("@media")) walk(inner, squeeze(prelude.slice("@media".length)));
      else if (!prelude.startsWith("@")) {
        const declarations = new Map<string, string>();
        for (const part of inner.split(";")) {
          const colon = part.indexOf(":");
          if (colon > 0) declarations.set(squeeze(part.slice(0, colon)), squeeze(part.slice(colon + 1)));
        }
        found.push({ media, selectors: prelude.split(",").map(squeeze), declarations });
      }
      at = end;
    }
  };
  walk(text, undefined);
  return found;
}

const sheets = new Map<string, Rule[]>();
const rules = (file: string): Rule[] => {
  const known = sheets.get(file);
  if (known !== undefined) return known;
  const parsed = rulesOf(read(file));
  sheets.set(file, parsed);
  return parsed;
};

/** What `selector` (one of a rule's selectors, as written) last declares for `property` in `file`, at the top level or in `media`. */
function declared(file: string, selector: string, property: string, media?: string): string | undefined {
  let value: string | undefined;
  for (const rule of rules(file)) {
    if (rule.media !== media || !rule.selectors.includes(selector)) continue;
    const said = rule.declarations.get(property);
    if (said !== undefined) value = said;
  }
  return value;
}

/** Every property any rule for `selector` declares in `file`, wherever it sits. */
function propertiesOf(file: string, selector: string): string[] {
  return rules(file).filter((rule) => rule.selectors.includes(selector)).flatMap((rule) => [...rule.declarations.keys()]);
}

/** CSS specificity as [ids, classes + attributes + pseudo-classes, types + pseudo-elements]; :not(x) counts as x. */
function specificity(selector: string): [number, number, number] {
  const plain = selector.replace(/:not\(([^()]*)\)/g, "$1");
  const ids = (plain.match(/#[\w-]+/g) ?? []).length;
  const pseudoElements = (plain.match(/::[\w-]+/g) ?? []).length;
  const withoutElements = plain.replace(/::[\w-]+/g, "");
  const classes = (withoutElements.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length;
  const types = (withoutElements.replace(/\[[^\]]+\]/g, "").match(/(?:^|[\s>+~(])([a-z][\w-]*)/gi) ?? []).length;
  return [ids, classes, types + pseudoElements];
}
const beats = (a: string, b: string) => {
  const [x, y] = [specificity(a), specificity(b)];
  for (const index of [0, 1, 2] as const) if (x[index] !== y[index]) return x[index] > y[index];
  return false;
};

const px = (value: string | undefined): number => {
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(value ?? "");
  expect(match, `a px length, not ${value}`).not.toBeNull();
  return Number(match![1]);
};

/** The bottom of a `padding` shorthand (1 to 4 lengths). */
function paddingBottom(value: string | undefined): number {
  const parts = (value ?? "").split(" ");
  expect(parts.length).toBeGreaterThanOrEqual(1);
  const bottom = parts.length >= 3 ? parts[2] : parts[0];
  return bottom === "0" ? 0 : px(bottom);
}

/** The left of a `padding` shorthand (1 to 4 lengths). */
function paddingLeft(value: string | undefined): number {
  const parts = (value ?? "").split(" ");
  const left = parts.length === 4 ? parts[3] : parts.length >= 2 ? parts[1] : parts[0];
  return left === "0" ? 0 : px(left);
}

function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    expect(hex).toMatch(/^#[\da-f]{6}$/i);
    const [r, g, bl] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("Studio's screens at 1440, 1280 and 1024", () => {
  it("Home: document does not scroll behind .home-page", () => {
    // Home is the one scroller under the shell's 100vh grid; an absolutely placed thing inside it (a screen reader's
    // label is 1 × 1 px and absolute) is laid out against its nearest positioned ancestor. Unless Home is that ancestor,
    // it was the shell, which does not clip it, and the document grew to hold it (1151 px at every window size).
    expect(declared("theme/studio.css", ".studio", "height")).toBe("100vh");
    expect(declared("theme/studio.css", ".studio", "position")).toBe("relative");
    expect(declared("theme/studio.css", ".sr-only", "position")).toBe("absolute");
    expect(read("home/AgentCard.tsx")).toContain('<label className="sr-only"');
    expect(declared("home/home.css", ".home-page", "overflow")).toBe("auto");
    expect(declared("home/home.css", ".home-page", "min-height")).toBe("0");
    expect(declared("home/home.css", ".home-page", "position")).toBe("relative");
    // Every state of Home is that one scroller.
    const mains = read("home/HomeScreen.tsx").match(/<main [^>]*>/g) ?? [];
    expect(mains.length).toBeGreaterThanOrEqual(4);
    for (const main of mains) expect(main).toContain('className="home-page"');
    // Home being the containing block would carry the narrow-window conversations drawer (absolute under 1100 px) into
    // its scroll: Home keeps the rail in its column at every width, as it is from 1100 px.
    expect(declared("threads/threads.css", ".rail:not(.rail-closed)", "position", "(max-width: 1099px)")).toBe("absolute");
    expect(declared("home/home.css", ".home-history .rail:not(.rail-closed)", "position")).toBe("relative"); // in the column, and the containing block of the list's notice (never the drawer's absolute)
    expect(beats(".home-history .rail:not(.rail-closed)", ".rail:not(.rail-closed)")).toBe(true);
    // The shell itself never clips (a page that would scroll sideways must still be seen to by the 390 px checks).
    expect(propertiesOf("theme/studio.css", ".studio")).not.toContain("overflow");
  });

  it("Home: cards in a row are one height, so their Show conversations bars line up", () => {
    expect(declared("home/home.css", ".agent-grid", "display")).toBe("grid");
    expect(declared("home/home.css", ".agent-slot", "display")).toBe("flex");
    expect(declared("home/home.css", ".agent-slot", "flex-direction")).toBe("column");
    expect(declared("home/home.css", ".agent-slot > .agent-card", "flex-grow")).toBe("1");
    // The card's actions keep to its bottom as it grows.
    expect(declared("home/home.css", ".ask", "margin-top")).toBe("auto");
    expect(declared("home/home.css", ".agent-input", "margin-top")).toBe("auto");
    const screen = read("home/HomeScreen.tsx");
    expect(screen).toMatch(/<div key=\{entry\.id\} className="agent-slot">\s*<AgentCard/);
    expect(read("home/AgentCard.tsx")).toMatch(/<article ref=\{ref\} className="agent-card"/);
  });

  it("sheets: body takes the remaining height and the action row stays reachable", () => {
    // Both sheets wear the same frame.
    expect(read("presets/PresetSheet.tsx")).toContain('className="sheet preset-sheet"');
    expect(read("datasets/DatasetsSheet.tsx")).toContain('className="sheet preset-sheet datasets-sheet"');
    for (const file of ["presets/PresetSheet.tsx", "datasets/DatasetsSheet.tsx"]) {
      expect(read(file)).toMatch(/<header className="preset-sheet-head">[\s\S]*<div className="preset-sheet-body">\s*(?:<div className="preset-side">[\s\S]*?)?<ul className="preset-list"[\s\S]*<div className="preset-main">/);
    }
    // The sheet: its head, then a row that takes what is left of its height (up to the window less 64 px).
    expect(declared("presets/presets.css", ".preset-sheet", "max-height")).toBe("calc(100vh - 64px)");
    expect(declared("presets/presets.css", ".preset-sheet", "overflow")).toBe("hidden");
    expect(declared("presets/presets.css", ".preset-sheet", "display")).toBe("grid");
    expect(declared("presets/presets.css", ".preset-sheet", "grid-template-rows")).toBe("auto minmax(0, 1fr)");
    // Never wider than the sheet: nothing in it runs off its side.
    expect(declared("presets/presets.css", ".preset-sheet", "grid-template-columns")).toBe("minmax(0, 1fr)");
    // The body's one row is that height, so its right column scrolls in it, beside the list or (narrow) under it.
    expect(declared("presets/presets.css", ".preset-sheet-body", "grid-template-rows")).toBe("minmax(0, 1fr)");
    expect(declared("presets/presets.css", ".preset-sheet-body", "min-height")).toBe("0");
    expect(declared("presets/presets.css", ".preset-sheet-body", "grid-template-rows", "(max-width: 899px)")).toBe("auto minmax(0, 1fr)");
    // The column is never capped by a guess at the head's height, and has room under its last line.
    for (const file of ["presets/presets.css", "datasets/datasets.css", "theme/studio.css"]) {
      expect(propertiesOf(file, ".preset-main")).not.toContain("max-height");
      expect(propertiesOf(file, ".preset-main")).not.toContain("height");
      expect(propertiesOf(file, ".datasets-sheet")).not.toContain("max-height");
      expect(propertiesOf(file, ".datasets-sheet")).not.toContain("height");
    }
    expect(declared("presets/presets.css", ".preset-main", "overflow")).toBe("auto");
    expect(declared("presets/presets.css", ".preset-main", "min-height")).toBe("0");
    const room = paddingBottom(declared("presets/presets.css", ".preset-main", "padding"));
    expect(room).toBeGreaterThanOrEqual(8);
    // A setting's Save stays in sight at the column's bottom edge, with what stops it said beside it.
    const editor = read("presets/PresetEditor.tsx");
    const foot = editor.indexOf('<div className="preset-editor-foot">');
    expect(foot).toBeGreaterThan(0);
    const footAndAfter = editor.slice(foot);
    expect(footAndAfter).toMatch(/^<div className="preset-editor-foot">\s*\{problem !== undefined && <p className="problem" role="alert" data-testid="preset-problem">/);
    expect(footAndAfter.indexOf('data-testid="preset-save"')).toBeGreaterThan(0);
    expect(footAndAfter).toMatch(/<\/div>\s*<\/div>\s*<\/form>/);
    expect(editor.match(/data-testid="preset-problem"/g)).toHaveLength(1);
    expect(editor).toMatch(/<button type="submit" className="button" data-variant="secondary" data-testid="preset-save"/);
    expect(declared("presets/presets.css", ".preset-editor-foot", "position")).toBe("sticky");
    // Sticky edges are kept inside the scroller's padding: reaching past it by that much puts the row on the very edge.
    expect(px(declared("presets/presets.css", ".preset-editor-foot", "bottom"))).toBe(-room);
    expect(paddingBottom(declared("presets/presets.css", ".preset-editor-foot", "padding"))).toBeGreaterThanOrEqual(room);
    expect(declared("presets/presets.css", ".preset-editor-foot", "background")).toBe("var(--surface)");
    expect(declared("presets/presets.css", ".preset-editor-foot", "z-index")).toBe("1");
  });

  it("puts the Tests list directly in the Datasets sheet body", () => {
    expect(read("datasets/DatasetsSheet.tsx")).toMatch(/<header className="preset-sheet-head">[\s\S]*<div className="preset-sheet-body">\s*<ul className="preset-list"[\s\S]*<div className="preset-main">/);
  });

  it("kbd inside a filled button is readable; kbd never wraps", () => {
    const studio = read("theme/studio.css");
    const tokens = (selector: string) => {
      const at = studio.indexOf(selector);
      expect(at).toBeGreaterThanOrEqual(0);
      const body = studio.slice(studio.indexOf("{", at) + 1, studio.indexOf("}", at));
      return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]));
    };
    const primary = '.button[data-variant="primary"] kbd';
    // Its glyphs are the button's own ink, on the button's own fill: AA in both themes.
    expect(declared("theme/studio.css", primary, "background")).toBe("transparent");
    expect(declared("theme/studio.css", primary, "color")).toBe("inherit");
    expect(declared("theme/studio.css", primary, "opacity")).toBe("1");
    expect(declared("theme/studio.css", primary, "border-color")).toMatch(/^rgb\(255 255 255 \/ \d+%\)$/);
    expect(declared("theme/studio.css", '.button[data-variant="primary"]', "color")).toBe("var(--on-primary)");
    expect(declared("theme/studio.css", '.button[data-variant="primary"]', "background")).toBe("var(--primary-fill)");
    for (const theme of [tokens(":root {"), tokens(':root[data-theme="dark"]'), tokens(':root:not([data-theme="light"])')]) {
      expect(contrast(theme["--on-primary"]!, theme["--primary-fill"]!)).toBeGreaterThanOrEqual(4.5);
    }
    // Over the page's chip and over Try this call's dimmed one.
    expect(declared("try-call/try-call.css", ".try-call-run kbd", "opacity")).toBe("0.8");
    expect(beats(primary, ".try-call-run kbd")).toBe(true);
    expect(beats(primary, "kbd")).toBe(true);
    expect(beats(primary, ".story-pane kbd")).toBe(true);
    // The Run there is the filled button with the chip in it.
    expect(read("try-call/TryCallView.tsx")).toMatch(/data-variant=\{rerunShown \? "secondary" : "primary"\}[\s\S]{0,160}<kbd>⌘↵<\/kbd><\/button>/);
    // A chip is one piece, and the shortcuts' key column is as wide as its widest chip, the same for every row.
    expect(declared("theme/studio.css", "kbd", "white-space")).toBe("nowrap");
    expect(declared("theme/studio.css", ".shortcuts", "display")).toBe("grid");
    expect(declared("theme/studio.css", ".shortcuts", "grid-template-columns")).toBe("max-content minmax(0, 1fr)");
    expect(declared("theme/studio.css", ".shortcut", "display")).toBe("contents");
    expect(propertiesOf("theme/studio.css", ".shortcut")).not.toContain("grid-template-columns");
    expect(read("app/ShortcutsSheet.tsx")).toContain('<dl className="shortcuts">');
    expect(read("app/ShortcutsSheet.tsx")).toContain('<div key={keys} className="shortcut"><dt><kbd>{keys}</kbd></dt><dd>{action}</dd></div>');
  });

  it("link-button and node-action min target 24px", () => {
    // A text action is at least 24 px high; it stays the button's own inline box, which centres its words at that
    // height and keeps the space in "Edit <code>assist</code>" (a flex box would drop it).
    expect(px(declared("theme/studio.css", ".link-button", "min-height"))).toBeGreaterThanOrEqual(24);
    expect(propertiesOf("theme/studio.css", ".link-button")).not.toContain("display");
    expect(read("fork/ForkActions.tsx")).toMatch(/className=(?:"link-button"|\{`link-button\$\{refused\}`\})[^\n]*data-testid="step-fork-edit"[^\n]*>\s*Edit <code>/);
    // The settings bar's Presets and the rail's Filter are such buttons.
    expect(read("presets/PresetPicker.tsx")).toContain('className="link-button" data-testid="presets-open"');
    expect(read("threads/RailFilters.tsx")).toContain('className="link-button rail-filter-toggle"');
    // A map card's action is drawn at the map's scale, which can go down to its floor: it stays 24 px there.
    const height = px(declared("presets/presets.css", ".node-action", "height"));
    const width = px(declared("presets/presets.css", ".node-action", "min-width"));
    expect(height * MAP_ZOOM_FLOOR).toBeGreaterThanOrEqual(24);
    expect(width * MAP_ZOOM_FLOOR).toBeGreaterThanOrEqual(24);
    // As the pause rings are (30 × 30 px in graph units).
    expect(px(declared("breakpoints/breakpoints.css", ".bp-dot", "height"))).toBe(height);
    // The chip a person sees is the 24 px one it was, under the card's bottom edge, clear of its border and the edges leaving it.
    const inset = px(declared("presets/presets.css", ".node-action::before", "inset"));
    expect(height - 2 * inset).toBe(24);
    expect(declared("presets/presets.css", ".node-action::before", "content")).toBe('""');
    expect(declared("presets/presets.css", ".map-card .node-actions", "top")).toBe("calc(100% + 2px)");
    expect(px(declared("presets/presets.css", ".map-card .node-actions", "left")) + inset).toBe(7);
    expect(declared("presets/presets.css", ".node-action:hover::before", "border-color")).toBe("var(--primary)");
    expect(declared("presets/presets.css", ".node-action:focus-visible::before", "outline")).toBe("2px solid var(--focus)");
    expect(read("presets/NodeActions.tsx").match(/className="node-action"/g)).toHaveLength(2);
  });

  it("run-line separator never leads a line", () => {
    // The line wraps between its parts (each a flex item: status, then the numbers, then the setting).
    expect(declared("story/story.css", ".run-line", "display")).toBe("flex");
    expect(declared("story/story.css", ".run-line", "flex-wrap")).toBe("wrap");
    const view = read("story/RunLineView.tsx");
    // The status comes first, unless it is said next to the line already; then the first part leads.
    expect(view).toMatch(/<div className="run-line"[^>]*>\s*\{!noStatus && <span className=\{`run-line-status/);
    expect(view.match(/className="run-line-part"/g)).toHaveLength(2);
    // So the " · " ends the part before it: nothing draws one in front of a part, which a wrap would put first.
    const leading = rules("story/story.css").flatMap((rule) => rule.selectors).filter((selector) => selector.includes("run-line") && selector.includes("::before"));
    expect(leading).toEqual([]);
    const after = ".run-line > :not(:last-child)::after";
    expect(declared("story/story.css", after, "content")).toBe('"·"');
    // Its own box: the cost part's dotted underline does not run under it.
    expect(declared("story/story.css", after, "display")).toBe("inline-block");
    expect(declared("story/story.css", ".run-line-part[title]", "text-decoration")).toBe("underline dotted");
    // 8 px each side, the status's own 4 px gap counted.
    expect(declared("story/story.css", after, "margin")).toBe("0 8px");
    expect(px(declared("story/story.css", ".run-line > .run-line-status:not(:last-child)::after", "margin-left"))
      + px(declared("story/story.css", ".run-line-status", "gap"))).toBe(8);
  });

  it("failure card: no empty evidence gap; text-buttons align", () => {
    const card = read("failure/FailureCard.tsx");
    const body = card.slice(card.indexOf('<div className="failure-body">'));
    const beforePanel = body.slice(0, body.indexOf("<GatewayEvidencePanel"));
    expect(beforePanel.length).toBeGreaterThan(0);
    // The panel is one of the card body's own rows.
    expect(beforePanel.slice('<div className="failure-body">'.length)).not.toMatch(/<(div|section)\b/);
    expect(read("gateway-evidence/GatewayEvidence.tsx")).toMatch(/<section className="gateway-evidence"[^>]*>\s*<h3>Gateway evidence<\/h3>\s*<p className="quiet">/);
    expect(read("gateway-evidence/GatewayEvidence.tsx")).toContain('return <p className="quiet">Gateway evidence is unavailable for this run.</p>;');
    // The card's rows are spaced by its gap only; elsewhere (the run record, the run bar) the panel keeps its margins.
    expect(declared("failure/failure.css", ".failure-body", "gap")).toBe("10px");
    expect(declared("gateway-evidence/gateway-evidence.css", ".gateway-evidence", "margin-block")).toBe("1rem");
    expect(declared("failure/failure.css", ".failure-body > .gateway-evidence", "margin-block")).toBe("0");
    expect(beats(".failure-body > .gateway-evidence", ".gateway-evidence")).toBe(true);
    // Its lines sit close under its heading: no paragraph margin opens a band, and its list ends with its last line.
    expect(declared("failure/failure.css", ".failure-body > .gateway-evidence > p", "margin-block")).toBe("0");
    expect(declared("failure/failure.css", ".failure-body > .gateway-evidence > h3", "margin-block")).toBe("0 2px");
    expect(beats(".failure-body > .gateway-evidence > h3", ".gateway-evidence h3")).toBe(true);
    expect(declared("failure/failure.css", ".failure-body > .gateway-evidence > .gateway-evidence-rows", "margin-block")).toBe("4px 0");
    expect(beats(".failure-body > .gateway-evidence > .gateway-evidence-rows", ".gateway-evidence-rows")).toBe(true);
    expect(declared("failure/failure.css", ".failure-body > .gateway-evidence > .gateway-evidence-rows > li:last-child", "margin-block-end")).toBe("0");
    expect(beats(".failure-body > .gateway-evidence > .gateway-evidence-rows > li:last-child", ".gateway-evidence-rows li")).toBe(true);
    // A text action that starts a line puts its words on the text's left edge: its side padding hangs outside.
    expect(card).toMatch(/<div className="failure-given">\s*<button type="button" className="text-button"/);
    expect(read("input/SchemaForm.tsx")).toContain('className="text-button form-optional-toggle"');
    for (const pane of [".story-pane", ".map-pane"]) {
      const pad = paddingLeft(declared("story/story.css", `${pane} .text-button`, "padding"));
      expect(pad).toBe(4);
      expect(px(declared("story/story.css", `${pane} .failure-given > .text-button`, "margin-left"))).toBe(-pad);
      expect(px(declared("story/story.css", `${pane} .form-optional-toggle`, "margin-left"))).toBe(-pad);
    }
    // Never the composer's other text actions (JSON, Run settings), which sit at its right.
    const composerWide = rules("story/story.css").flatMap((rule) => rule.selectors).filter((selector) => /\.composer\b.*\.text-button/.test(selector));
    expect(composerWide).toEqual([]);
  });
});

describe("Thread state history docked at desktop width", () => {
  it("lays the map pane out as two columns, map head above the graph on the left and the history across both rows on the right", () => {
    const pane = ".map-pane:has(> .thread-history-dock)", media = "(min-width: 1280px)";
    expect(declared("threads/threads.css", pane, "display", media)).toBe("grid");
    // A row of flex children would put the map head beside the graph as its own column and squeeze the graph.
    expect(declared("threads/threads.css", pane, "flex-direction", media)).toBeUndefined();
    expect(declared("threads/threads.css", pane, "grid-template-rows", media)).toBe("auto minmax(0, 1fr)");
    expect(declared("threads/threads.css", `${pane} > :not(.thread-history-dock)`, "grid-column", media)).toBe("1");
    expect(declared("threads/threads.css", ".map-pane > .thread-history-dock", "grid-row", media)).toBe("1 / -1");
    expect(declared("threads/threads.css", ".map-pane > .thread-history-dock", "position", media)).toBe("static");
    // The graph's own overlays (the pause points box) stay inside its column, not over the history.
    expect(declared("threads/threads.css", `${pane} > .map-view`, "overflow", media)).toBe("hidden");
  });
});

describe("a turn's ⋯ at rest (S7b)", () => {
  const studio = read("theme/studio.css");
  const tokens = (selector: string) => {
    const at = studio.indexOf(selector);
    expect(at).toBeGreaterThanOrEqual(0);
    const body = studio.slice(studio.indexOf("{", at) + 1, studio.indexOf("}", at));
    return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]));
  };
  /** A `var(--name)` (or `var(--name, fallback)`) in a theme: the token's hex. */
  const resolve = (value: string | undefined, theme: Record<string, string>) => {
    const name = /^var\((--[a-z0-9-]+)/.exec(value ?? "")?.[1];
    expect(name, `a token, not ${value}`).toBeDefined();
    return theme[name!]!;
  };

  it("nothing hides the trigger, or the row it sits in, on an earlier turn", () => {
    // Its ancestors in the turn (TurnView: .turn-actions > .turn-menu > .turn-more) and the trigger itself, outside hover and focus.
    const hiding = rules("story/story.css")
      .filter((rule) => { const opacity = rule.declarations.get("opacity"); return opacity !== undefined && Number(opacity) < 1; })
      .flatMap((rule) => rule.selectors)
      .filter((selector) => !/:hover|:focus/.test(selector) && /\.turn-(actions|menu|more)$/.test(selector));
    expect(hiding).toEqual([]);
    expect(declared("story/story.css", ".story-pane .text-button.turn-more", "opacity") ?? "1").toBe("1");
  });

  it("reads at 4.5:1 on the story's surface and on its hover ground, light and dark, as a heavier glyph", () => {
    const trigger = ".story-pane .text-button.turn-more";
    expect(beats(trigger, ".story-pane .text-button")).toBe(true);
    const ink = declared("story/story.css", trigger, "color") ?? declared("story/story.css", ".story-pane .text-button", "color");
    const hover = declared("story/story.css", `${trigger}:hover`, "background") ?? declared("story/story.css", ".story-pane .text-button:hover", "background");
    expect(declared("story/story.css", ".story-pane", "background")).toBe("var(--surface)");
    for (const theme of [tokens(":root {"), tokens(':root[data-theme="dark"]'), tokens(':root:not([data-theme="light"])')]) {
      expect(contrast(resolve(ink, theme), theme["--surface"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(resolve(ink, theme), resolve(hover, theme))).toBeGreaterThanOrEqual(4.5);
    }
    // U+22EF at 16 px and 500 is three dots about 2 px across.
    expect(Number(declared("story/story.css", trigger, "font-weight"))).toBeGreaterThanOrEqual(700);
    expect(px(declared("story/story.css", trigger, "font-size")?.replace(" !important", ""))).toBeGreaterThanOrEqual(18);
  });
});
