// Fork from here in History's Edit state on a phone (390 x 844, touch) against the BUILT omega dev and the Studio fixture
// `nested` (keyless, deterministic, loopback only), on Turn 1 of two. After the fork is made, its result (Continue / Open run) stays on the
// sheet while the page moves to the fork; it is not replaced by a fresh Edit state form. Continue then runs the fork.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("Fork from here on a phone keeps its result on screen (Chromium, built omega dev, real CSP)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("tt6-phone-fork-stays");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("shows Continue / Open run for at least 3 s after Fork from here, and Continue runs the fork", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "nested" });
      const first = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { topic: "refunds", depth: 2 } });
      expect(first.status).toBe("succeeded");
      const run = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { topic: "llamas", depth: 3 } });
      expect(run.status).toBe("succeeded");
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
      await page.locator(`[data-testid="turn"][data-run-id="${run.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });

      await page.getByTestId("history-open").click();
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      // Turn 1's "After Research", an older turn than the one on the page.
      const point = drawer.locator("section", { hasText: /^Turn 1/ }).getByRole("group").filter({ has: page.locator("summary", { hasText: "After Research" }) }).first();
      // Opened first, as a person reads a point before editing it: the map moves to its turn and step.
      await point.locator("summary").tap();
      await page.waitForTimeout(300);
      await point.getByTestId("thread-history-edit-state").tap();
      const form = drawer.getByTestId("state-form");
      await form.waitFor();
      const content = drawer.getByTestId("state-field-content");
      await content.fill(JSON.stringify({ name: "edited", value: 7 }));

      const saved = page.waitForResponse((response) => response.request().method() === "POST" && /\/studio\/v1\/threads\/[^/]+\/state$/.test(new URL(response.url()).pathname));
      await drawer.getByRole("button", { name: "Fork from here", exact: true }).tap();
      const forkId = ((await (await saved).json()) as { run: StudioRunView }).run.id;
      const cont = page.getByTestId("edit-state-continue");
      await cont.waitFor({ timeout: 10_000 });
      // The page moves to the fork meanwhile; the result must hold through that.
      const seen: boolean[] = [];
      for (let tick = 0; tick < 15; tick += 1) { await page.waitForTimeout(200); seen.push(await cont.isVisible()); }
      expect(seen.every(Boolean), `Continue stays visible for 3 s (each 200 ms tick): ${seen.join(",")}`).toBe(true);
      expect(await page.getByTestId("edit-state-open-run").isVisible(), "Open run stays visible").toBe(true);

      await cont.tap();
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      const continued = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(forkId)}`);
      expect(continued.status).toBe("succeeded");
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 180_000);
});
