// Fork from here in History's Edit state against the BUILT omega dev and the Studio fixture `nested` (keyless, deterministic,
// loopback only), with both turns sent from the page itself (topic refunds depth 2, then "shipping delays" depth 3), as a
// person does. Turn 1's "After Research" is opened (the map moves to that turn and step), edited and forked, on a phone
// (390 x 844, touch) three times over and once at 1440: each time the fork's result (Continue / Open run) stays on screen
// while the page moves to the fork, and the history stays open, until the person acts.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContextOptions } from "playwright";
import type { StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" };
const WIDE: BrowserContextOptions = { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" };

describe("Fork from here after turns sent from the page keeps its result on screen (Chromium, built omega dev, real CSP)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("tt6-phone-fork-stays-ui");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const forkOnce = async (options: BrowserContextOptions, attempt: string) => {
    const touch = options.hasTouch === true;
    const watched = await watchedContext(browser, options);
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "nested" });
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}`);
      // Both turns are sent from the page.
      for (const [turn, input] of [[1, { topic: "refunds", depth: 2 }], [2, { topic: "shipping delays", depth: 3 }]] as const) {
        await page.getByTestId("run-input").fill(JSON.stringify(input));
        await page.getByTestId("run-submit").click();
        await page.locator(`[data-testid="turn"][data-turn="${turn}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      }
      await page.waitForTimeout(500);

      await page.getByTestId(touch ? "history-open" : "map-history-tab").click();
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const point = drawer.locator("section", { hasText: /^Turn 1/ }).getByRole("group").filter({ has: page.locator("summary", { hasText: "After Research" }) }).first();
      // Opened first, as a person reads a point before editing it: the map moves to its turn and step.
      if (touch) await point.locator("summary").tap(); else await point.locator("summary").click();
      await page.waitForTimeout(300);
      if (touch) await point.getByTestId("thread-history-edit-state").tap(); else await point.getByTestId("thread-history-edit-state").click();
      const content = drawer.getByTestId("state-field-content").first();
      await content.waitFor();
      const value = JSON.parse(await content.inputValue()) as Record<string, unknown>;
      await content.fill(JSON.stringify({ ...value, value: "Refunds are issued within 14 days." }, null, 2));

      const saved = page.waitForResponse((response) => response.request().method() === "POST" && /\/studio\/v1\/threads\/[^/]+\/state$/.test(new URL(response.url()).pathname));
      const fork = drawer.getByRole("button", { name: "Fork from here", exact: true });
      if (touch) await fork.tap(); else await fork.click();
      const forkId = ((await (await saved).json()) as { run: StudioRunView }).run.id;
      const cont = page.getByTestId("edit-state-continue");
      await cont.waitFor({ timeout: 10_000 }).catch(() => undefined);
      // The page moves to the fork meanwhile; the result must hold through that.
      const seen: boolean[] = [];
      for (let tick = 0; tick < 20; tick += 1) { await page.waitForTimeout(200); seen.push(await cont.isVisible()); }
      expect(seen.every(Boolean), `${attempt}: Continue stays visible for 4 s after the fork is made (each 200 ms tick): ${seen.join(",")}`).toBe(true);
      expect(await page.getByTestId("edit-state-open-run").isVisible(), `${attempt}: Open run stays visible`).toBe(true);
      expect(await drawer.isVisible(), `${attempt}: the history stays open`).toBe(true);
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"]`).first().waitFor({ state: "attached", timeout: 10_000 });

      if (touch) await cont.tap(); else await cont.click();
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  };

  it("on a phone, three times over: Continue / Open run stay after Fork from here, and Continue runs the fork", async () => {
    for (const attempt of ["phone 1", "phone 2", "phone 3"]) await forkOnce(PHONE, attempt);
  }, 420_000);

  it("at 1440: Continue / Open run stay after Fork from here, and Continue runs the fork", async () => {
    await forkOnce(WIDE, "wide");
  }, 180_000);
});
