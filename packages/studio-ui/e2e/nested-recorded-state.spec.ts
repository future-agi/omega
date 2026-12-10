// A finished child graph's state, read from the run record the page already has, through the BUILT omega dev (Studio
// fixture `nested`: input -> research [input -> echo -> deep [input -> note -> done] -> done] -> final; keyless,
// deterministic, loopback only). History's "Nested graph state" on the saved point after Research shows what the
// Research child ran and ended with, not "No nested graph was waiting"; and a child step opened from the map (Echo
// inside Research) reads the same status as its card says, never "Not run in this turn".

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("A finished child graph reads as recorded (Chromium, built omega dev, real CSP)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("nested-recorded-state");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("Nested graph state after Research shows the child's recorded steps and values, and Echo's step view agrees with its Done card", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "nested" });
      const run = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { topic: "refunds" } });
      expect(run.status).toBe("succeeded");
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
      await page.locator(`[data-testid="turn"][data-run-id="${run.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });

      // History: the saved point after Research holds the Research child it ran; its nested state shows that child.
      await turnAction(page, "thread-history");
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const point = drawer.getByRole("group").filter({ has: page.locator("summary", { hasText: "After Research" }) }).first();
      // A saved point is one line; it opens to its actions.
      await point.locator("summary").click();
      await point.getByTestId("thread-history-subgraphs").click();
      // It opens over the page, wide, not in the history's column.
      const sheet = page.getByRole("dialog", { name: /^Inside nested steps/ });
      const nested = sheet.getByTestId("subgraph-recorded");
      await sheet.locator('[data-testid="subgraph-recorded"], [data-testid="subgraph-none"], [data-testid="subgraph-list"]').first().waitFor({ timeout: 10_000 });
      const text = (await sheet.innerText()).replace(/\s+/g, " ");
      expect(text).not.toContain("No nested graph was waiting");
      expect(text).toContain("Research · finished in step 2");
      // Research's own steps, then Deep's inside it (a grandchild, from Research's saved record).
      const research = nested.locator('[data-testid="subgraph-recorded-row"][data-node="research"]');
      expect(await research.locator(':scope > ol > [data-testid="subgraph-recorded-step"]').allInnerTexts()).toEqual(["Input · Done", "Echo · Done", "Deep · Done", "Done · Done"]);
      expect(await research.locator('[data-testid="subgraph-recorded-row"][data-node="deep"] [data-testid="subgraph-recorded-step"]').allInnerTexts())
        .toEqual(["Input · Done", "Note · Done", "Done · Done"]);
      expect((await nested.innerText()).replace(/\s+/g, " ")).toContain("STUDIO_FIXTURE_VAR");
      await sheet.getByTestId("nested-state-close").click();
      await sheet.waitFor({ state: "detached" });
      // A saved point before Research ran has no child: the button is not offered there.
      const before = drawer.getByRole("group").filter({ has: page.locator("summary", { hasText: "After Input" }) }).first();
      expect(await before.getByTestId("thread-history-subgraphs").count()).toBe(0);
      await drawer.getByTestId("thread-history-close").click();

      // The map inside Research: Echo's card is Done, and its step view says so too.
      await page.locator('[data-testid="studio-node"][data-node-id="research"] [data-testid="node-expand"]').click();
      const echo = page.locator('[data-testid="studio-node"]').filter({ hasText: "Echo" }).first();
      await echo.waitFor();
      await expect.poll(() => echo.getAttribute("data-status")).toBe("done");
      await echo.click();
      const step = page.getByTestId("step-view");
      await step.waitFor();
      const stepText = (await step.innerText()).replace(/\s+/g, " ");
      expect(stepText).not.toContain("Not run in this turn");
      expect(stepText).not.toContain("has not run in this run");
      expect(await step.getByTestId("step-view-title").innerText()).toContain("Done");
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 120_000);
});
