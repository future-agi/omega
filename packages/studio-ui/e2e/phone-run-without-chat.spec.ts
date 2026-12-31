// A run without a chat on a phone, end to end against the BUILT `omega dev`: the header keeps its menu inside the window.
import { rm } from "node:fs/promises";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

describe.each(e2eEngines())("a run without a chat on a phone in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`phone-run-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it.each([360, 390, 430])(
    "has the menu in the window and opens it, at %i px",
    async (width) => {
      const { entries } = (await dev.api("/studio/v1/entries")) as {
        entries: { id: string; kind: string }[];
      };
      const entry = entries.find((item) => item.kind === "workflow")!.id;
      const run = (await dev.api("/studio/v1/runs", { entry, input: { message: "hello" } })) as {
        id: string;
      };
      const { context } = await watchedContext(browser, { viewport: { width, height: 844 } });
      try {
        const page = await context.newPage();
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="entries-home"]');
        await page.goto(`${dev.link.split("#")[0]!}#/e/${entry}?run=${run.id}`);
        const menu = page.locator(".header-menu");
        await page.locator('[data-testid="view-toggle"]').waitFor();
        const box = (await menu.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        await menu.click();
        await page.locator(".header-places-list").waitFor({ state: "visible" });
      } finally {
        await context.close();
      }
    },
    90_000,
  );
});
