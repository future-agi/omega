// Edit state from History on a phone (390 x 844, touch) against the BUILT omega dev and the Studio fixture `nested`
// (keyless, deterministic, loopback only). With the saved point after Research open (its Details, its raw JSON and its
// nested graph state read in its own sheet, then closed), Edit state opens as its own full-screen sheet: it covers the screen, has its own
// heading and Back, its form starts on the first screen without scrolling, and the Fork from here / Cancel bar sits at
// its foot. Back returns to the history with that point's Details closed and focus on that point's line. The sheet is a modal
// dialog named by its heading with focus on Back, and Esc acts as Back (the history stays open).

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("Edit state on a phone opens as a full-screen sheet (Chromium, built omega dev, real CSP)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("tt6-phone-edit-sheet");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("covers the screen with its own heading, shows the form on the first screen, and Back returns with Details closed", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "nested" });
      const run = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { topic: "refunds" } });
      expect(run.status).toBe("succeeded");
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
      await page.locator(`[data-testid="turn"][data-run-id="${run.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });

      await page.getByTestId("history-open").click();
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const point = drawer.getByRole("group").filter({ has: page.locator("summary", { hasText: "After Research" }) }).first();
      await point.locator("summary").tap();
      await point.getByTestId("thread-history-raw").tap();
      await point.getByTestId("thread-history-subgraphs").tap();
      // The nested graph state opens as its own sheet at page level (outside the history list); read, then closed.
      const nested = page.getByTestId("nested-state-sheet");
      await nested.locator('[data-testid="subgraph-recorded"], [data-testid="subgraph-none"], [data-testid="subgraph-list"]').first().waitFor({ timeout: 10_000 });
      await nested.getByTestId("nested-state-close").tap();
      await nested.waitFor({ state: "detached" });
      await point.getByTestId("thread-history-edit-state").tap();
      const form = drawer.getByTestId("state-form");
      await form.waitFor();
      await page.waitForTimeout(400);

      const at = await form.evaluate((element) => {
        const sheet = element.closest('[data-testid="history-edit-sheet"]');
        const box = sheet?.getBoundingClientRect();
        const heading = sheet?.querySelector("h2, h3");
        const back = sheet?.querySelector('[data-testid="history-edit-back"]');
        // What the browser draws at the screen's centre and corners belongs to the sheet.
        const covers = [[195, 422], [4, 4], [386, 4], [4, 840], [386, 840]].every(([x, y]) => {
          const hit = document.elementFromPoint(x!, y!);
          return sheet !== null && sheet !== undefined && hit !== null && sheet.contains(hit);
        });
        let scrolled = 0;
        // Scrolled inside the sheet (or, with no sheet, anywhere above the form).
        for (let node: Element | null = element.parentElement; node !== null; node = node === sheet ? null : node.parentElement) scrolled += node.scrollTop;
        return { sheet: sheet !== null, left: Math.round(box?.left ?? -1), top: Math.round(box?.top ?? -1), width: Math.round(box?.width ?? 0), height: Math.round(box?.height ?? 0),
          heading: heading?.textContent ?? "", back: back !== null && back !== undefined, covers, formTop: Math.round(element.getBoundingClientRect().top), scrolled };
      });
      expect.soft(at.sheet, "Edit state opens in its own sheet").toBe(true);
      expect.soft(at, "the sheet covers the whole screen").toSatisfy((a: typeof at) => a.left <= 0 && a.top <= 0 && a.width >= 390 && a.height >= 800 && a.covers);
      expect.soft(at.heading, "the sheet has its own heading").toContain("Edit state");
      expect.soft(at.back, "the sheet has its own Back").toBe(true);
      expect.soft(at, "the form starts on the first screen without scrolling").toSatisfy((a: typeof at) => a.formTop >= 0 && a.formTop < 844 && a.scrolled === 0);
      const bar = await drawer.getByTestId("edit-state-actions").boundingBox();
      expect.soft(bar !== null && bar.y + bar.height <= 844 + 0.5, "the Fork from here / Cancel bar is on screen").toBe(true);

      await drawer.getByTestId("history-edit-back").tap();
      await form.waitFor({ state: "detached" });
      expect.soft(await point.locator("details").evaluate((element) => (element as HTMLDetailsElement).open), "Back returns with that point's Details closed").toBe(false);
      // With its Details closed, focus returns to the point's line (its Edit state button is inside the closed Details).
      await expect.poll(() => point.locator("summary").evaluate((element) => element === document.activeElement), { timeout: 5_000 })
        .toBe(true);

      // To assistive tech it is a modal dialog named by its heading, focus starts on Back, and Esc goes Back without closing the history.
      await point.locator("summary").tap();
      await point.getByTestId("thread-history-edit-state").tap();
      const sheet = page.getByRole("dialog", { name: "Edit state", exact: true });
      await sheet.getByTestId("state-form").waitFor();
      expect.soft(await sheet.getAttribute("aria-modal"), "the sheet is modal").toBe("true");
      await expect.poll(() => sheet.getByTestId("history-edit-back").evaluate((element) => element === document.activeElement), { timeout: 5_000 }).toBe(true);
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
      expect.soft(await drawer.isVisible(), "Esc leaves the history open").toBe(true);
      await expect.poll(() => point.locator("summary").evaluate((element) => element === document.activeElement), { timeout: 5_000 })
        .toBe(true);
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 180_000);
});
