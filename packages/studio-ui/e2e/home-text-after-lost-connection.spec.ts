// A question that is typed on the start page and not sent, over a short loss of the connection, against the built `omega dev`
// behind a loopback proxy that refuses connections: once the page is connected again the text is in its own field, and not in the
// closed "Saved input" line. Nothing is sent.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import {
  e2eEngines,
  killAllDevServers,
  launchEngine,
  loopbackProxy,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
  type EngineName,
  type WatchedContext,
} from "./harness.js";

const TYPED = "Where is my parcel A-10";
const READY = '[data-testid="entries-home"][data-state="ready"]';
const BOX = '[data-testid="agent-card"][data-entry-id="router"] [data-testid="ask-box"]';

describe.each(e2eEngines())("typed text on the start page in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext | undefined;

  beforeAll(async () => {
    ws = await workspace(`home-text-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await watched?.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("is in its field again after the connection was lost, twice", async () => {
    const proxy = await loopbackProxy(dev.port);
    try {
      watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await watched.context.newPage();
      const sent: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          /\/(threads|runs|messages)$/.test(new URL(request.url()).pathname)
        )
          sent.push(request.url());
      });
      await page.goto(`http://127.0.0.1:${proxy.port}/#t=${dev.token}`);
      await page.waitForSelector(READY);
      for (const typed of [TYPED, `${TYPED}01 today`]) {
        await page.locator(BOX).fill(typed);
        proxy.refuse(true);
        proxy.cut();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="gate"]') !== null,
          undefined,
          { timeout: 15_000 },
        );
        proxy.refuse(false);
        await page.waitForFunction(
          () => document.querySelector('[data-testid="gate"]') === null,
          undefined,
          { timeout: 20_000 },
        );
        await page.waitForSelector(READY);
        await expect.poll(() => page.locator(BOX).inputValue(), { timeout: 5_000 }).toBe(typed);
        expect(await page.locator('[data-testid="home-draft-review"]').count()).toBe(0);
      }
      expect(sent).toEqual([]);
    } finally {
      await proxy.close();
    }
  }, 120_000);
});
