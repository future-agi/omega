// The header and the turn's ⋯ at phone width (390 px). jsdom has no layout, so the stylesheets are read rule by rule:
// every control in the header is at least 44 px to hit, the header wraps rather than push a control past the window's
// edge (the theme button stays in view beside a waiting count), and the waiting list opens inside the window.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { Header } from "./Header.js";

vi.mock("../connection/embed.js", () => ({ isEmbedded: () => false }));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({ project: { threads: {}, runs: {} } }),
  useWaiting: () => ({ decisions: [{ id: "a", runId: "run_1", threadId: null, entryId: "x", workflowId: "x", kind: "approval", nodeId: "n", label: null, createdAt: "2026-10-13T10:00:00.000Z" }] satisfies Partial<StudioInterrupt>[] })
}));

const PHONE = "(max-width: 599px)";
const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

interface Rule { readonly media: string | undefined; readonly selectors: readonly string[]; readonly declarations: ReadonlyMap<string, string> }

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

const sheets = {
  studio: rulesOf(read("../theme/studio.css")),
  waiting: rulesOf(read("../interrupts/interrupts.css")),
  story: rulesOf(read("../story/story.css")),
  reconnect: rulesOf(read("../connection/reconnect.css"))
};

/** What the last rule naming `selector` declares for `property`, at the top level or inside `media`. */
function declared(sheet: keyof typeof sheets, selector: string, property: string, media?: string): string | undefined {
  let value: string | undefined;
  for (const rule of sheets[sheet]) {
    if (rule.media !== media || !rule.selectors.includes(selector)) continue;
    const said = rule.declarations.get(property);
    if (said !== undefined) value = said;
  }
  return value;
}
const length = (value: string | undefined): number => {
  const match = /^(\d+(?:\.\d+)?)px$/.exec(value ?? "");
  expect(match, `a px length, not ${value}`).not.toBeNull();
  return Number(match![1]);
};

describe("the header at phone width", () => {
  it("makes every header control at least 44 px to hit", () => {
    for (const selector of [".brand", ".crumbs a", ".header .icon-button", ".header .button", "button.waiting-badge"]) {
      expect(length(declared(selector === "button.waiting-badge" ? "waiting" : "studio", selector, "min-height", PHONE)), `${selector} height`).toBeGreaterThanOrEqual(44);
    }
    expect(length(declared("studio", ".header .icon-button", "min-width", PHONE))).toBeGreaterThanOrEqual(44);
    expect(length(declared("studio", ".brand", "min-width", PHONE))).toBeGreaterThanOrEqual(44);
    expect(length(declared("studio", ".view-toggle-item", "min-height", PHONE))).toBeGreaterThanOrEqual(44);
    expect(length(declared("studio", ".view-toggle-one", "min-height", PHONE))).toBeGreaterThanOrEqual(44);
  });

  it("keeps its controls on one row that shrinks rather than push one past the edge of the window", () => {
    expect(declared("studio", ".header", "flex-wrap", PHONE)).toBe("nowrap");
    expect(declared("studio", ".header-side", "flex-wrap", PHONE)).toBe("nowrap");
    expect(declared("studio", ".header-side", "min-width", PHONE)).toBe("0");
    expect(declared("studio", ".header-side", "max-width", PHONE)).toBe("100%");
    // The row grows with its content instead of keeping a 48 px strip that a second line would spill out of.
    expect(declared("studio", ".studio", "grid-template-rows", PHONE)).toBe("auto minmax(0, 1fr)");
    expect(declared("reconnect", '.studio[data-banner="true"]', "grid-template-rows", PHONE)).toBe("auto auto minmax(0, 1fr)");
    expect(length(declared("studio", ".header", "min-height", PHONE))).toBeGreaterThanOrEqual(48);
  });

  it("never lets a control keep a width wider than the window", () => {
    for (const rule of sheets.studio) {
      if (rule.media !== PHONE) continue;
      if (!rule.selectors.some((selector) => selector.startsWith(".header") || selector === ".brand")) continue;
      const width = rule.declarations.get("width");
      if (width !== undefined && /px$/.test(width)) expect(parseFloat(width), rule.selectors.join(", ")).toBeLessThanOrEqual(390 - 16);
    }
    // Deployment words give way to the controls: cut to fit, not a fixed share of the row.
    expect(declared("studio", ".header-deployment", "overflow")).toBe("hidden");
    expect(declared("studio", ".header-deployment", "text-overflow")).toBe("ellipsis");
    expect(declared("studio", ".header-deployment", "flex", PHONE)).toBe("0 1 auto");
    expect(declared("studio", ".header-deployment", "max-width", PHONE)).toBe("100%");
  });

  it("opens the waiting list inside the window, under the header, with rows that are 44 px", () => {
    expect(declared("studio", ".header", "position")).toBe("relative");
    expect(declared("waiting", ".waiting", "position", PHONE)).toBe("static");
    expect(declared("waiting", ".waiting-list", "left", PHONE)).toBe("8px");
    expect(declared("waiting", ".waiting-list", "right", PHONE)).toBe("8px");
    expect(declared("waiting", ".waiting-list", "width", PHONE)).toBe("auto");
    expect(length(declared("waiting", ".waiting-list a", "min-height", PHONE))).toBeGreaterThanOrEqual(44);
  });

  it("shortens the waiting count to its number and one word on a phone, keeping the whole sentence for a reader", () => {
    expect(declared("waiting", ".waiting-more", "display", PHONE)).toBe("none");
    const html = renderToStaticMarkup(<Header project="p" entry={{ id: "a", label: "Agent" }} waiting={1} live theme="system" onTheme={() => undefined} />);
    const badge = html.match(/<button\b[^>]*data-testid="waiting-badge"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(badge).toContain('aria-label="1 waiting for you in all conversations"');
    expect(badge.replace(/<[^>]+>/g, "")).toBe("1 waiting for you");
    expect(badge).toContain('waiting <span class="waiting-more">for you</span>');
    expect(html).toContain('data-testid="theme-toggle"');
  });
});

describe("the waiting count beside the theme at 390", () => {
  it("keeps its width and one line, and the row stays one row rather than pushing the theme out", () => {
    expect(declared("studio", ".header .waiting", "flex", PHONE)).toBe("none");
    expect(declared("studio", ".header button.waiting-badge", "white-space", PHONE)).toBe("nowrap");
    expect(declared("studio", ".header-slot", "flex", PHONE)).toBe("none");
    expect(declared("studio", ".header-slot", "max-width", PHONE)).toBe("100%");
    expect(declared("studio", ".header-side", "flex-wrap", PHONE)).toBe("nowrap");
  });

  it("fits one row of 374 px with the Story / Map / History group and the theme (Schedules and Deploy leave a workspace's header at every width)", () => {
    // Widths at 13 px Inter, padding 0 8px, 44 px minimum: "1 waiting" 12+58+12, Story 8+34+8, Map 8+28+8 (44), History 8+46+8, theme 44.
    const badge = 82, group = 50 + 44 + 62, theme = 44, gaps = 3 * 4;
    expect(badge + group + theme + gaps).toBeLessThanOrEqual(390 - 8 - 8);
    expect(declared("studio", '.header[data-workspace="true"] .header-schedules', "display")).toBe("none");
    expect(declared("studio", '.header[data-workspace="true"] .header-deploy', "display")).toBe("none");
  });

  it("renders before the view's slot and the theme, so the theme stays last in the row", () => {
    const html = renderToStaticMarkup(<Header project="p" entry={{ id: "a", label: "Agent" }} thread="T" waiting={1} live theme="system" onTheme={() => undefined} />);
    const order = ["waiting-badge", "header-slot", "theme-toggle"].map((id) => html.indexOf(`data-testid="${id}"`));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("the turn's ⋯ button", () => {
  it("is at least 44 by 44 px on a phone", () => {
    for (const selector of [".turn-more", ".story-pane .turn-more"]) {
      expect(length(declared("story", selector, "min-width", "(max-width: 720px)")), `${selector} width`).toBeGreaterThanOrEqual(44);
      expect(length(declared("story", selector, "min-height", "(max-width: 720px)")), `${selector} height`).toBeGreaterThanOrEqual(44);
    }
  });

  it("keeps its quiet look on a wide screen", () => {
    expect(declared("story", ".turn-more", "font-size")).toBe("16px !important");
    // Quiet, but still a 24 px tap target (its ::after widens the hit area to 44 px).
    expect(declared("story", ".turn-more", "min-height")).toBe("24px");
  });
});
