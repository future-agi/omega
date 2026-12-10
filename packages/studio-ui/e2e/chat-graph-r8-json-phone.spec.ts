// The Graph composer's Advanced input on the Studio fixture's Support agent, at 1440 and 390 px on the built `omega dev`:
// the JSON box fits the screen's width and shows a three-line object whole (no inner scroll), its "Input (JSON)" label is
// in sight, the hint under it wraps instead of ending in "…", and an object (which Support reads as one message, its
// JSON text) is flagged under the box before Run.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env.STUDIO_E2E_SHOTS;

describe.each([[1440, 900], [390, 844]] as const)("Advanced input on Support's Graph at %i px", (width, height) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const phone = width < 600;

  beforeAll(async () => {
    ws = await workspace(`chat-graph-r8-json-phone-${width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, hasTouch: phone });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => { await browser?.close(); killAllDevServers(); });

  it("fits the JSON box to the screen, shows its label and whole hint, and flags an object before Run", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    // Advanced input is in the composer's Options.
    if (!(await page.locator('[data-testid="input-mode"]').isVisible())) await page.locator('[data-testid="composer-options"]').click();
    await page.locator('[data-testid="input-mode"]').click();
    const box = page.locator('[data-testid="run-input"]');
    await box.fill('{\n  "order_id": 7,\n  "note": "gift"\n}');
    await page.waitForSelector('[data-testid="input-json-shape"]', { timeout: 5_000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/r8-json-${String(width)}.png` });

    const seen = await page.evaluate(() => {
      const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const area = find("run-input")!;
      const r = area.getBoundingClientRect();
      const label = document.querySelector<HTMLElement>('label[for="run-input"]');
      const lr = label?.getBoundingClientRect();
      const note = find("input-note");
      const flag = find("input-json-shape");
      return {
        left: r.left, right: r.right, scrollHeight: area.scrollHeight, clientHeight: area.clientHeight,
        label: lr === undefined ? 0 : Math.min(lr.width, lr.height), labelText: label?.textContent ?? "",
        note: note === null ? undefined : { scroll: note.scrollWidth, client: note.clientWidth, overflow: getComputedStyle(note).textOverflow },
        flag: flag?.textContent ?? "",
        sideways: document.documentElement.scrollWidth - window.innerWidth
      };
    });

    expect(seen.left >= 0 && seen.right <= width, `the JSON box fits ${width} px (${seen.left}..${seen.right})`).toBe(true);
    expect(seen.scrollHeight <= seen.clientHeight + 1, `a three-line object shows whole (${seen.scrollHeight} > ${seen.clientHeight})`).toBe(true);
    expect(seen.label > 4 && seen.labelText === "Input (JSON)", "the Input (JSON) label is in sight").toBe(true);
    expect(seen.note !== undefined && seen.note.scroll <= seen.note.client && seen.note.overflow !== "ellipsis", "the hint wraps, never cut with …").toBe(true);
    expect(seen.flag, "an object on Support is flagged before Run").toContain("sent as one message");
    expect(seen.sideways <= 0, "no sideways scroll").toBe(true);
  }, 90_000);
});
