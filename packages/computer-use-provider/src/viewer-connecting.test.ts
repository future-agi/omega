import { afterEach, describe, expect, it } from "vitest";

import { closePages, declared, pages, rule, rulesFor } from "./viewer.test-support.js";

/** A visible connecting state: the markup, the CSS and the state flow the bridge serves. */
afterEach(closePages);

describe("the connecting state", () => {
  it("starts the page in data-state=connecting with the sentence 'Connecting to the desktop…'", async () => {
    const { page } = await pages();
    expect(page).toContain('<body data-state="connecting">');
    // The sentence keeps its place; the spinner before it and the hidden control note after it are the additions inside the card.
    expect(page).toMatch(/<div id="status" role="status" aria-live="polite"><span id="spinner" aria-hidden="true"><\/span><span id="status-text">Connecting to the desktop…<\/span><span id="control-note" hidden><\/span><\/div>/u);
  });

  it("keeps the page background and gives the card the width and padding of the used and closed cards", async () => {
    const { css } = await pages();
    expect(declared(rule(css, 'body[data-state="connecting"] #screen'), "background")).toBeUndefined();
    expect(declared(rule(css, "html,body"), "background")).toBe("#1e1e1e");
    const shared = rulesFor(css, 'body[data-state="connecting"] #status').filter((entry) => declared(entry.body, "border-radius") !== undefined)[0]!;
    expect(shared.selectors).toEqual(expect.arrayContaining(["#gone", 'body[data-state="closed"] #status']));
    expect(declared(shared.body, "width")).toBeDefined();
    expect(declared(shared.body, "padding")).toBe("24px 28px");
    expect(declared(shared.body, "box-sizing")).toBe("border-box");
  });

  it("shows a small spinner in the card that stops for prefers-reduced-motion and shows a static ellipsis", async () => {
    const { css } = await pages();
    const spinner = rule(css, "#spinner");
    expect(declared(spinner, "animation")).toMatch(/infinite/u);
    expect(css).toMatch(/@keyframes\s+\w+/u);
    const reduced = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?\}\s*)\}/u.exec(css)?.[1] ?? "";
    expect(reduced).toMatch(/#spinner[^{]*\{[^}]*animation:\s*none/u);
    expect(reduced).toMatch(/#spinner::before\{[^}]*content:\s*"…"/u);
  });

  it("centres the status as a card over a dimmed screen area, in the same card style", async () => {
    const { css } = await pages();
    const status = rule(css, 'body[data-state="connecting"] #status');
    expect(status).toContain("position:fixed");
    expect(status).toContain("translate(-50%,-50%)");
    const screen = rule(css, 'body[data-state="connecting"] #screen');
    expect(screen).toContain("pointer-events:none");
    expect(Number(/opacity:\s*(\.?\d*\.?\d+)/u.exec(screen)?.[1])).toBeLessThan(1);
    const card = rulesFor(css, 'body[data-state="connecting"] #status').filter((entry) => declared(entry.body, "border-radius") !== undefined);
    expect(card).toHaveLength(1);
    expect(card[0]!.selectors).toContain("#gone");
  });

  it("leaves the card on connect: the state flips to connected and the card rules name only connecting and closed", async () => {
    const { css, script } = await pages();
    expect(script).toMatch(/addEventListener\("connect", \(\) => \{ document\.body\.dataset\.state = "connected"/u);
    for (const entry of rulesFor(css, 'body[data-state="connecting"] #status')) {
      expect(entry.selectors.every((selector) => /data-state="(connecting|closed)"|^#gone$/u.test(selector))).toBe(true);
    }
    expect(css).not.toContain('body[data-state="connected"] #status{position:fixed');
  });
});
