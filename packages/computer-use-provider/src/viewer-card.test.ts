import { afterEach, describe, expect, it } from "vitest";

import { closePages, declared, get, pages, rulesFor } from "./viewer.test-support.js";

/** One style for the used and the closed pages: the markup and the CSS the bridge serves. */
afterEach(closePages);

const FOOTER = 'Viewer: noVNC 1.6.0 (MPL-2.0) with pako (MIT). <a href="/THIRD-PARTY-NOTICES" target="_blank" rel="noopener noreferrer">Licenses</a>';

describe("the used-link page and the closed state share one card", () => {
  it("styles #gone and the closed #status in one rule: background, border, radius and font size", async () => {
    const { css } = await pages();
    const goneRules = rulesFor(css, "#gone").filter((entry) => ["background", "border", "border-radius", "font-size"].every((property) => declared(entry.body, property) !== undefined));
    expect(goneRules).toHaveLength(1);
    const shared = goneRules[0]!;
    expect(shared.selectors).toContain('body[data-state="closed"] #status');
    for (const property of ["background", "border", "border-radius", "font-size"]) {
      expect(declared(shared.body, property)).toBeDefined();
    }
  });

  it("gives the used page the footer the viewer page carries", async () => {
    const { used, page } = await pages();
    expect(page).toContain(FOOTER);
    expect(used).toContain(FOOTER);
    expect(used).toContain('<footer id="notice">');
  });

  it("keeps the used page free of script, inline style and any address outside the viewer", async () => {
    const { used } = await pages();
    expect(used).not.toMatch(/<script|style=|<style|https?:\/\//u);
  });

  it("answers byte-identically for a used, an unissued and a wrong token", async () => {
    const { viewer, used } = await pages();
    const base = `http://127.0.0.1:${viewer.port}`;
    const wrong = (await get(`${base}/v/${"A".repeat(32)}`)).body;
    const empty = (await get(`${base}/v/`)).body;
    expect(wrong).toBe(used);
    expect(empty).toBe(used);
  });
});
