// The header on a phone, read from the markup and the stylesheet as written (jsdom draws no layout; e2e/phone-header-rows.spec.ts
// measures it in Chromium at 390 x 844): Projects, Runs and Review sit behind one menu button there, the button is not drawn on a
// wide screen, and no header control rests see-through (opacity 0) waiting for a hover a phone does not have.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ProjectsLinks } from "../projects/ProjectsLink.js";

vi.mock("../annotation-queues/registrations.js", () => ({ reviewDrawer: { id: "review", label: "Review", Drawer: () => null } }));
vi.mock("../runs/RunsSheet.js", () => ({ RunsSheet: () => null }));

const css = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const phone = () => [...css.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((block) => block[1]!).join("\n");
const outside = () => css.replace(/@media[^{]*\{[\s\S]*?\n\}/g, "");

describe("the header's places on a phone", () => {
  it("are one menu button, closed, with Projects, Runs and Review in the list it opens", () => {
    const html = renderToStaticMarkup(<ProjectsLinks />);
    expect(html).toMatch(/<button[^>]*data-testid="header-menu"[^>]*>/);
    expect(html).toMatch(/data-testid="header-menu"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*data-testid="header-menu"/);
    const list = html.slice(html.indexOf('class="header-places-list"'));
    expect(html.indexOf('class="header-places-list"')).toBeGreaterThan(html.indexOf("header-menu"));
    for (const id of ["projects-link", "runs-open", "review-open"]) expect(list).toContain(`data-testid="${id}"`);
  });

  it("is drawn only on a phone: the list is closed there until the button opens it, and the button is not drawn on a wide screen", () => {
    expect(outside()).toMatch(/\.header-menu\s*\{[^}]*display:\s*none/);
    expect(phone()).toMatch(/\.header-menu\s*\{[^}]*display:\s*inline-flex/);
    expect(phone()).toMatch(/\.header-places-list\s*\{[^}]*display:\s*none/);
    expect(phone()).toMatch(/\.header-places\[data-open="true"\] \.header-places-list\s*\{[^}]*display:\s*flex/);
  });
});

describe("the header's controls at rest", () => {
  // The theme choice stays in view inside an agent too (56278333 took away its resting rule): no header control rests.
  it("are never see-through: no rule sets opacity 0 on a header control (Deploy, Schedules, the theme)", () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector, body]) => /\.header\b/.test(selector!) && /opacity:\s*0\s*(;|$)/.test(body!.trim()));
    expect(rules.map(([, selector]) => selector!.trim())).toEqual([]);
    expect(css).not.toMatch(/theme-toggle[^{}]*\{[^}]*opacity:\s*0\s*(;|\})/);
  });
});
