// Computed layout in real Chromium for the two readable state views: a saved point's Details in the history dock (a long
// contributions record keeps readable line lengths) and the fork's result at 390 px (no sideways scroll). The markup is the
// components' own, laid out with the shipped stylesheets, so no running server is needed.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EditedFields } from "../src/fork/EditedFields.js";
import { ReadableState } from "../src/fork/ReadableState.js";
import { HistoryValue } from "../src/threads/HistoryValue.js";

const sheet = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const css = ["theme/studio.css", "receipts/receipts.css", "threads/threads.css", "threads/history-value.css", "compare/compare.css", "fork/fork.css", "fork/fork-result.css"].map(sheet).join("\n");
const page = (body: string) => `<!doctype html><meta name="viewport" content="width=device-width"><style>${css}</style><body>${body}</body>`;

const long = "A long reply that the reviewer wrote for the customer, with enough words to wrap over several lines in a narrow column.";
const barrier = { base: { latest: "seed" }, contributions: [
  { nodeId: "write", order: 0, update: null },
  { nodeId: "review", order: 1, update: { draft: long, meta: { source: "reviewer", notes: [long, long] } } }
] };
const state = { answer: long, nodes: { review: { content: long, token: "x".repeat(120) } }, state: { title: long, log: [long, long] }, contributions: barrier.contributions };

let browser: Browser | undefined;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

describe("readable state layout in Chromium", () => {
  it("keeps a nested contributions record at a readable width in the history dock", async () => {
    const markup = renderToStaticMarkup(<aside className="drawer thread-history-dock"><div className="drawer-body"><div className="receipt"><dl className="history-fields">
      <dt>contributions</dt><dd><HistoryValue label="contributions" value={barrier.contributions} /></dd></dl></div></div></aside>);
    const tab = await browser!.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await tab.setContent(page(markup));
      const widths = await tab.$$eval(".history-value-fields dd", (nodes) => nodes.map((node) => node.getBoundingClientRect().width));
      expect(widths.length).toBeGreaterThan(3);
      for (const width of widths) expect(width, "a value is wider than a few characters").toBeGreaterThanOrEqual(120);
      // The longest value keeps about a dozen characters or more on a line, not one.
      const perLine = await tab.$$eval(".history-value-text", (nodes) => nodes.filter((node) => (node.textContent ?? "").length >= 40).map((node) =>
        (node.textContent ?? "").length / Math.max(1, Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight || "18")))));
      expect(perLine.length).toBeGreaterThan(0);
      for (const count of perLine) expect(count, "characters per line").toBeGreaterThanOrEqual(12);
    } finally { await tab.close(); }
  });

  it("fits the fork result in 390 px without sideways scroll", async () => {
    const before = { nodes: { review: { content: "short", token: "y".repeat(120) } }, state: { title: "old", log: ["x"] } };
    const markup = renderToStaticMarkup(<aside className="drawer thread-history-dock"><div className="drawer-body"><section className="fork-stage">
      <EditedFields before={before} after={state} testId="edit-state-edited" />
      <ReadableState value={state} label="State after the fork" testId="edit-state-after" />
      <div className="fork-actions fork-actions-bar"><button type="button" className="button" data-variant="primary">Continue</button></div></section></div></aside>);
    const tab = await browser!.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await tab.setContent(page(markup));
      for (const selector of ["html", ".drawer", ".drawer-body"]) {
        const { scroll, client } = await tab.$eval(selector, (node) => ({ scroll: node.scrollWidth, client: node.clientWidth }));
        expect(scroll, `${selector} scrolls sideways`).toBeLessThanOrEqual(client);
      }
    } finally { await tab.close(); }
  });
});
