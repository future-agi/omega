// A run started in Graph, then Chat: the built `omega dev` and its real worker on a copy of the Studio fixture project, in
// Chromium at 1440 and 390 px. A run whose input is one user message shows in Chat as that turn, with the agent's reply, and
// Graph and Chat keep the same run selected both ways. A run whose input is not a message opens on the thread's chat (never a
// raw run id or protocol error) with a note that it was started in Graph and a way back to it. Every CSP violation and page
// error is recorded; there must be none.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const hashOf = (page: Page) => new URL(page.url()).hash;

describe.each([[1440, 900], [390, 844]] as const)("Chat after a Graph run at %i px", (width, height) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;

  beforeAll(async () => {
    ws = await workspace(`chat-after-graph-${width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height } });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  const startGraphRun = async (input: unknown): Promise<string> => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await page.locator('[data-testid="mode-graph"]').click();
    // An Agent entry's Graph composer is a message box; fields go in Advanced input.
    await page.waitForSelector('[data-testid="composer-message"]');
    // Advanced input is in the composer's Options.
    if (!(await page.locator('[data-testid="input-mode"]').isVisible())) await page.locator('[data-testid="composer-options"]').click();
    await page.locator('[data-testid="input-mode"]').click();
    await page.waitForSelector(S.runInput);
    await page.locator(S.runInput).fill(JSON.stringify(input));
    await page.locator(S.runSubmit).click();
    await page.waitForFunction(() => /[?&]run=/.test(window.location.hash) && /view=graph/.test(window.location.hash), undefined, { timeout: 30_000 });
    const run = new URLSearchParams(hashOf(page).split("?")[1]).get("run")!;
    expect(run).toMatch(/^workflow_run_/);
    return run;
  };

  it("shows a Graph run whose input is one message as a chat turn, and keeps the run selected going back to Graph", async () => {
    const run = await startGraphRun("Where is order 42?");
    await page.locator('[data-testid="mode-chat"]').click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await page.getByText("Where is order 42?").first().waitFor({ timeout: 15_000 });
    expect(hashOf(page)).toContain(`run=${run}`);
    expect(hashOf(page)).not.toContain("view=graph");
    expect(await page.locator('[data-testid="chat-graph-run"]').count()).toBe(0);
    const body = await page.locator("body").innerText();
    expect(/No reply has the run id|That run was started in Graph/.test(body), "the page shows no run id error").toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    expect(hashOf(page)).toContain(`run=${run}`);
    expect(hashOf(page)).toContain("view=graph");
    expect(watched.violations).toEqual([]);
  }, 120_000);

  it("opens on the thread's chat, not a run id error, and shows a run that is not a message in the transcript, in order", async () => {
    const run = await startGraphRun({ topic: "orders" });
    await page.locator('[data-testid="mode-chat"]').click();
    await page.waitForSelector('[data-testid="chat-view"]');
    const row = page.locator('[data-testid="chat-transcript"] [data-testid="chat-graph-run"]');
    await row.first().waitFor({ timeout: 15_000 });
    const text = await row.last().innerText();
    expect(text.includes("Run started in Graph with topic"), "the row says the run was started in Graph with its fields").toBe(true);
    expect(text.includes("That run was started in Graph."), "the row is not the run id error").toBe(false);
    const body = await page.locator("body").innerText();
    expect(/No reply has the run id|workflow_run_/.test(body), "the page shows no run id error or run id").toBe(false);
    expect(hashOf(page)).not.toContain("run=");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The link leads back to the Graph run, selected.
    await row.last().getByRole("button", { name: "Open in Graph" }).click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    expect(hashOf(page)).toContain(`run=${run}`);
    expect(hashOf(page)).toContain("view=graph");
    expect(watched.violations).toEqual([]);
  }, 120_000);

  it("keeps the chat header whole: no clipping, no sideways scroll, targets of 44 px, the full name in a title", async () => {
    await startGraphRun("Hello from the graph");
    await page.locator('[data-testid="mode-chat"]').click();
    await page.waitForSelector('[data-testid="chat-view"]');
    const bar = page.locator('[data-testid="chat-bar"]');
    await bar.waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const box = (await bar.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    const title = page.locator('[data-testid="chat-bar"] h1.run-title');
    expect((await title.getAttribute("title")) === (await title.innerText()), "the run title carries its full text in a title").toBe(true);
    if (width < 600) {
      const small = await bar.locator("button, select, a").evaluateAll((nodes) => nodes
        .map((node) => { const r = node.getBoundingClientRect(); return { id: node.getAttribute("data-testid") ?? node.tagName, h: r.height, w: r.width }; })
        .filter((n) => n.h > 0 && (n.h < 44 || n.w < 44)));
      expect(small).toEqual([]);
      const clipped = await bar.locator("*").evaluateAll((nodes) => nodes
        .filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflow === "visible")
        .map((node) => node.tagName));
      expect(clipped).toEqual([]);
    }
    expect(watched.violations).toEqual([]);
  }, 120_000);
});
