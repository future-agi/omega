// On a touch screen the Close of every sheet, drawer and panel is at least 44 by 44 px and inside the window, on a phone and on tablets
// of both ways up: the cross, and the word where a sheet has that (Monitor, Review, Add to review queue, Share, Run settings, the
// Timing sheet). With a mouse at the same width it keeps its size. Chromium, the built omega dev; deterministic.
import { rm } from "node:fs/promises";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { routeHash } from "../src/router/routes.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
let turn: string;

beforeAll(async () => {
  ws = await workspace("close-targets");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const threadId = (await client.createThread({ entryId: "router" })).id;
  const run = await client.runOnThread(threadId, { input: { question: "Which route is this?" } });
  turn = routeHash({ kind: "entry", entryId: "router", runId: run.id, xray: 0 });
}, 180_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await dev?.exited;
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

async function open(width: number, height: number, touch: boolean) {
  const watched = await watchedContext(browser, {
    viewport: { width, height },
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
  const page = await watched.context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(dev.link);
  await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
  return { watched, page };
}
const go = (page: Page, hash: string) =>
  page.evaluate((next) => {
    location.hash = next;
  }, hash);
/** The open sheet's, drawer's or panel's Close: its name and drawn size, and whether it is inside the window. */
async function close(page: Page, selector: string) {
  const button = page.locator(selector).filter({ visible: true }).first();
  for (;;) {
    await button.waitFor();
    const size = await button.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return element.isConnected
        ? {
            width: Math.round(box.width),
            height: Math.round(box.height),
            inside: box.left >= 0 && box.right <= innerWidth,
            whole: element.scrollWidth <= element.clientWidth + 1,
          }
        : null;
    });
    // While a view's code arrives, the Close of its loading frame gives way to the view's own: read that one.
    if (size !== null) return size;
  }
}
/** Every item of the turn's own menu that opens something with a Close, and that Close. */
const TURN: ReadonlyArray<readonly [item: string, close: string]> = [
  ["Run record", '[data-testid="drawer-close"]'],
  ["Memory", '[aria-label="Close memory"]'],
  ["Events", '[aria-label="Close events"]'],
  ["Runs…", '[data-testid="runs-close"]'],
  ["Review…", '[data-testid="queues-close"]'],
  ["Add to review queue…", '[data-testid="aq-close"]'],
  ["Share…", '[data-testid="share-close"]'],
  ["Run settings", '[data-testid="run-options-done"]'],
];

it.each([
  ["a phone", 390, 844],
  ["a tablet", 820, 1180],
  ["a tablet on its side", 1024, 768],
  ["a large tablet on its side", 1366, 1024],
] as const)(
  "%s (%i x %i): every Close is at least 44 by 44 px and inside the window",
  async (_device, width, height) => {
    const { watched, page } = await open(width, height, true);
    const sizes: Record<string, Awaited<ReturnType<typeof close>>> = {};
    try {
      await page.getByTestId("monitor-open").first().click();
      sizes.Monitor = await close(page, '[data-testid="monitor-close"]');
      await page.getByTestId("monitor-close").click();
      await go(page, "#/e/tree");
      sizes["Input panel"] = await close(page, '[data-testid="panel-close"]');
      for (const [item, button] of TURN) {
        // From 1280 px on, Run settings is a button beside the message box, not an item of this menu.
        if (item === "Run settings" && width >= 1280) continue;
        await go(page, "#/");
        await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
        await go(page, turn);
        await page.locator('[data-testid="turn-menu"]').first().click();
        await page.getByRole("menuitem", { name: item, exact: true }).click();
        sizes[item] = await close(page, button);
      }
      if (width === 1024) {
        await go(page, "#/");
        await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
        await go(page, turn);
        await page.locator('[data-testid="turn-menu"]').first().click();
        await page.getByRole("menuitem", { name: "Timing", exact: true }).click();
        sizes.Timing = await close(page, '[data-testid="sheet-close"]');
      }
      expect(
        Object.entries(sizes).filter(
          ([, size]) => size.width < 44 || size.height < 44 || !size.inside || !size.whole,
        ),
        JSON.stringify(sizes),
      ).toEqual([]);
    } finally {
      await watched.context.close();
    }
  },
  180_000,
);

it("with a mouse at 1024 px, Monitor's Close keeps its 32 px", async () => {
  const { watched, page } = await open(1024, 768, false);
  try {
    await page.getByTestId("monitor-open").first().click();
    expect((await close(page, '[data-testid="monitor-close"]')).height).toBe(32);
  } finally {
    await watched.context.close();
  }
}, 60_000);
