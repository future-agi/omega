// Saved points and runs named for people, through the BUILT omega dev (Studio fixture `nested`, keyless, loopback only).
// Two turns in one conversation, the first with topic "refunds", the second with topic "llamas": History names each saved
// point by its step and the turn's own input ("After Research · topic = refunds"), never by counts of items or fields;
// opening an older turn's saved point moves the map to that turn, at that point's step; and Runs titles each run by its
// own input, not the conversation's first one.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S, startRun, turnAction } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("Saved points and runs are named by their own input (Chromium, built omega dev)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("tt6-history-names");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("names saved points by step and input, moves the map to a picked older turn, and titles each run by its own input", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "nested", name: "refunds" });
      const first = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { topic: "refunds", depth: 2 } });
      expect(first.status).toBe("succeeded");
      const second = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { topic: "llamas", depth: 3 } });
      expect(second.status).toBe("succeeded");
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(second.id)}`);
      await page.locator(`[data-testid="turn"][data-run-id="${second.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      await expect.poll(() => page.getByTestId("map-where").innerText()).toContain("Turn 2");

      await turnAction(page, "thread-history");
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const titles = (await drawer.locator('[data-testid="thread-history-checkpoint"] > summary').allInnerTexts()).map((text) => text.split("\n")[0]!.replace(/ · On the map$/, "").trim());
      expect(titles).toContain("Step 2 of 3 · After Research · topic = refunds, depth = 2");
      expect(titles).toContain("Step 2 of 3 · After Research · topic = llamas, depth = 3");
      for (const title of titles) expect(title).not.toMatch(/\b(items?|fields?)\b/);

      // Open Turn 1's "After Research": the map shows Turn 1 at that step.
      const turn1 = drawer.locator("section", { hasText: /^Turn 1/ });
      const point = turn1.getByRole("group").filter({ has: page.locator("summary", { hasText: "After Research" }) }).first();
      await point.locator("summary").click();
      await expect.poll(() => page.getByTestId("map-where").innerText(), { timeout: 10_000 }).toContain("Turn 1");
      await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain(`run=${first.id}`);
      expect(new URL(page.url()).hash).toMatch(/[?&]step=2(&|$)/);
      expect(await drawer.isVisible()).toBe(true);

      // The next message, sent with History open: it stays, follows the new turn, and the message box keeps the focus from it.
      await startRun(page, { topic: "ferries", depth: 1 });
      await expect.poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), { timeout: 30_000 }).toBe(3);
      expect(await drawer.isVisible()).toBe(true);
      await expect.poll(() => drawer.locator('[data-testid="thread-history-checkpoint"] > summary').allInnerTexts().then((texts) => texts.join("\n")), { timeout: 15_000 })
        .toContain("topic = ferries");
      expect(await drawer.evaluate((element) => element.contains(document.activeElement))).toBe(false);

      // Runs: each run is titled by its own input.
      await page.evaluate(() => { window.location.hash = "#/runs"; });
      const rows = page.getByTestId("runs-row");
      await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(3);
      const name = (runId: string) => page.locator(`[data-testid="runs-row"][data-run-id="${runId}"] .preset-row-name`).innerText();
      await expect.poll(() => name(second.id), { timeout: 15_000 }).toContain("llamas");
      await expect.poll(() => name(first.id), { timeout: 15_000 }).toContain("refunds");
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 180_000);
});
