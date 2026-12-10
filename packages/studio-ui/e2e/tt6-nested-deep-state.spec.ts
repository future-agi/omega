// A grandchild graph's state, through the BUILT omega dev (Studio fixture `nested`: input -> research [input -> echo ->
// deep [input -> note -> done] -> done] -> final; keyless, deterministic, loopback only). History's "Nested graph state"
// opens wide (not squeezed into the history column) and shows Deep's state too, read from Deep's own saved record; a node
// two levels down on the map (Research, then Deep, then Note) shows one status and what it was given and returned.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("A grandchild graph's state reads as recorded (Chromium, built omega dev, real CSP)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("tt6-nested-deep-state");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("Nested graph state opens wide with Deep's state, and Note two levels down reads Done with its input and output", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "nested" });
      const run = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { topic: "refunds", depth: 2 } });
      expect(run.status).toBe("succeeded");
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
      await page.locator(`[data-testid="turn"][data-run-id="${run.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });

      await turnAction(page, "thread-history");
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const point = drawer.getByRole("group").filter({ has: page.locator("summary", { hasText: "After Research" }) }).first();
      // A saved point is one line; it opens to its actions.
      await point.locator("summary").click();
      await point.getByTestId("thread-history-subgraphs").click();
      const nested = page.getByTestId("subgraph-recorded");
      await nested.waitFor({ timeout: 10_000 });
      // Wide: the nested state is not a ~290 px column beside the map.
      const box = await nested.boundingBox();
      expect(box?.width ?? 0, "nested state width at 1440").toBeGreaterThanOrEqual(600);
      // Deep (inside Research) shows its own state, not just its steps.
      const deep = nested.locator('[data-testid="subgraph-recorded-row"][data-node="deep"]');
      await expect.poll(async () => (await deep.innerText()).replace(/\s+/g, " "), { timeout: 10_000 }).toContain("STUDIO_FIXTURE_VAR");
      expect(await deep.locator('[data-testid="subgraph-recorded-step"]').allInnerTexts()).toEqual(["Input · Done", "Note · Done", "Done · Done"]);
      await page.keyboard.press("Escape");
      await nested.waitFor({ state: "hidden" });
      await drawer.getByTestId("thread-history-close").click();

      // The map, two levels down: Research, then Deep, then Note.
      await page.locator('[data-testid="studio-node"][data-node-id="research"] [data-testid="node-expand"]').click();
      await page.locator('[data-testid="studio-node"][data-node-id="research:deep"] [data-testid="node-expand"]').click();
      const note = page.locator('[data-testid="studio-node"][data-node-id="research:deep:note"]');
      await note.waitFor();
      await expect.poll(() => note.getAttribute("data-status")).toBe("done");
      await note.click();
      const step = page.getByTestId("step-view");
      await step.waitFor();
      expect(await step.getByTestId("step-view-title").innerText()).toContain("Done");
      await expect.poll(async () => (await step.innerText()).replace(/\s+/g, " "), { timeout: 10_000 }).toContain("STUDIO_FIXTURE_VAR");
      const stepText = (await step.innerText()).replace(/\s+/g, " ");
      expect(stepText).not.toContain("Not run in this turn");
      expect(stepText).not.toContain("has not run in this run");
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 120_000);

  it("At 390 the nested graph state fills the phone's width and shows Deep's state", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "nested" });
      const run = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { topic: "refunds" } });
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
      await page.locator(`[data-testid="turn"][data-run-id="${run.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      await turnAction(page, "thread-history");
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const point = drawer.getByRole("group").filter({ has: page.locator("summary", { hasText: "After Research" }) }).first();
      // A saved point is one line; it opens to its actions.
      await point.locator("summary").click();
      await point.getByTestId("thread-history-subgraphs").click();
      const sheet = page.getByRole("dialog", { name: /^Inside nested steps/ });
      const deep = sheet.locator('[data-testid="subgraph-recorded-row"][data-node="deep"]');
      await expect.poll(async () => (await deep.innerText()).replace(/\s+/g, " "), { timeout: 10_000 }).toContain("STUDIO_FIXTURE_VAR");
      const box = await sheet.boundingBox();
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(360);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await sheet.getByTestId("nested-state-close").click();
      await sheet.waitFor({ state: "detached" });
      expect(await drawer.count()).toBe(1);
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 120_000);
});
