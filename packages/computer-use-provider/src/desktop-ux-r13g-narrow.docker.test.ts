import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page, type Route } from "playwright";
import { describe, expect, it } from "vitest";

import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";

/**
 * Round 13g on a live Docker desktop in headless Chromium: Take over says "Taking over…" and is disabled while its report is held, a failed
 * Take over's error hint is still shown after 4 s, and at 390 px wide the bar wraps so the paused note is whole and nothing overlaps.
 *
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-ux-r13g-narrow.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image; OMEGA_COMPUTER_USE_IMAGE names another tag. The screenshots go to
 * the ignored `.omega/w1g-screens/`.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));

// Round 13i: the paused note says the agent's actions wait for Hand back.
const PAUSED = "The agent is paused while you have control; its actions wait for Hand back.";
const TAKE_OVER_FAILED = "Take over did not reach the desktop. Select Take over to try again.";

function screenPath(name: string): string {
  const directory = join(process.cwd(), "../../.omega/w1g-screens");
  mkdirSync(directory, { recursive: true });
  return join(directory, name);
}

/** Opens a viewer at `width` x 844 and waits for the agent in control and the desktop's 1280 x 800 canvas; an aborted load is retried with a new viewer. */
async function openNarrow(desktop: DockerDesktop, browser: Awaited<ReturnType<typeof chromium.launch>>, width: number): Promise<{ page: Page; close(): Promise<void> }> {
  for (let attempt = 1; ; attempt += 1) {
    const endpoint = await desktop.openViewer();
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    const failures: string[] = [];
    page.on("requestfailed", (entry) => failures.push(entry.failure()?.errorText ?? ""));
    try {
      await page.goto(endpoint.url!, { waitUntil: "commit" });
      await page.waitForSelector("body[data-state=connected][data-control=agent]", { timeout: 20_000 });
      await page.waitForFunction(() => { const canvas = document.querySelector<HTMLCanvasElement>("#screen canvas"); return canvas !== null && canvas.width === 1280; }, undefined, { timeout: 20_000 });
      return { page, close: async () => { await page.close(); await endpoint.close(); } };
    } catch (error) {
      await page.close();
      await endpoint.close();
      if (attempt >= 3 || !failures.some((text) => text.includes("ERR_NETWORK_CHANGED"))) throw error;
    }
  }
}

/** The bar's boxes and overflow, in the page: whether the note is whole, and which shown boxes overlap. */
function barLayout(): {
  note: { text: string; shown: boolean; scrollWidth: number; clientWidth: number; inBar: boolean; inViewport: boolean };
  bar: { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number; bottom: number };
  overlaps: string[];
  screenTop: number;
} {
  const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
  const shown = (id: string) => { const element = document.getElementById(id); return element !== null && !element.hidden && element.getBoundingClientRect().width > 0; };
  const bar = document.getElementById("status")!;
  const note = document.getElementById("control-note")!;
  const barBox = bar.getBoundingClientRect();
  const noteBox = note.getBoundingClientRect();
  const within = (inner: DOMRect, outer: { left: number; top: number; right: number; bottom: number }) =>
    inner.left >= outer.left && inner.top >= outer.top && inner.right <= outer.right + 0.5 && inner.bottom <= outer.bottom + 0.5;
  const cross = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  // The bar's text and note against the buttons and the hints; the hints against the bar.
  const ids = ["status-text", "control-note", "take-over", "hand-back", "hint", "hint-fallback"].filter(shown);
  const overlaps: string[] = [];
  for (const [index, a] of ids.entries()) for (const b of ids.slice(index + 1)) if (cross(box(a), box(b))) overlaps.push(`${a}/${b}`);
  for (const id of ["hint", "hint-fallback"].filter(shown)) if (cross(box(id), barBox)) overlaps.push(`${id}/status`);
  return {
    note: { text: note.textContent ?? "", shown: !note.hidden, scrollWidth: note.scrollWidth, clientWidth: note.clientWidth, inBar: within(noteBox, barBox), inViewport: within(noteBox, { left: 0, top: 0, right: innerWidth, bottom: innerHeight }) },
    bar: { scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth, scrollHeight: bar.scrollHeight, clientHeight: bar.clientHeight, bottom: barBox.bottom },
    overlaps,
    screenTop: document.getElementById("screen")!.getBoundingClientRect().top
  };
}

describe.skipIf(!LIVE)("the browser viewer at 390 px on a live Docker desktop", () => {
  it("shows Taking over… while the report is held, keeps a failed Take over's error hint after 4 s, and wraps the bar so the paused note is whole", async () => {
    const desktop = new DockerDesktop({ image: IMAGE, name: `omega-cu-viewer-narrow-${randomBytes(3).toString("hex")}` });
    await desktop.start();
    const browser = await chromium.launch({ headless: true });
    try {
      const { page, close } = await openNarrow(desktop, browser, 390);
      try {
        const button = () => page.evaluate(() => { const element = document.getElementById("take-over") as HTMLButtonElement; return { text: element.textContent, disabled: element.disabled, shown: !element.hidden }; });

        // The Take over report is held at the route: the button says Taking over… and is disabled until the answer is let through.
        let held: Route | undefined;
        await page.route("**/control", (route) => { held = route; });
        await page.click("#take-over");
        await page.waitForFunction(() => document.getElementById("take-over")!.textContent === "Taking over…", undefined, { timeout: 5_000 });
        expect(await button()).toEqual({ text: "Taking over…", disabled: true, shown: true });
        expect((await page.evaluate(barLayout)).overlaps).toEqual([]);
        await page.screenshot({ path: screenPath("1-taking-over-pending-390.png") });
        // Let the held answer through first: unroute() would settle a route it still holds.
        await held!.continue();
        await page.unroute("**/control");
        await page.waitForSelector('body[data-control="you"]', { timeout: 10_000 });
        expect(await button()).toEqual({ text: "Take over", disabled: false, shown: false });

        // The person is in control at 390 px: the bar wraps, the paused note is whole inside it, nothing overlaps, and the desktop starts below it.
        await page.waitForTimeout(300);
        const paused = await page.evaluate(barLayout);
        expect(paused.note).toMatchObject({ text: PAUSED, shown: true, inBar: true, inViewport: true });
        expect(paused.note.clientWidth).toBeGreaterThan(0);
        expect(paused.note.scrollWidth).toBeLessThanOrEqual(paused.note.clientWidth);
        expect(paused.bar.scrollWidth).toBeLessThanOrEqual(paused.bar.clientWidth);
        expect(paused.bar.scrollHeight).toBeLessThanOrEqual(paused.bar.clientHeight);
        expect(paused.bar.bottom).toBeGreaterThan(38);
        expect(paused.overlaps).toEqual([]);
        expect(paused.screenTop).toBeGreaterThanOrEqual(paused.bar.bottom - 0.5);
        await page.screenshot({ path: screenPath("3-paused-note-390.png") });

        // Hand back, then a Take over the bridge never hears: the error hint is still shown after more than 4 s, below the bar and over nothing.
        await page.click("#hand-back");
        await page.waitForSelector('body[data-control="agent"]', { timeout: 10_000 });
        await page.route("**/control", (route) => route.abort());
        await page.click("#take-over");
        await page.waitForFunction((text) => { const hint = document.getElementById("hint")!; return !hint.hidden && hint.textContent === text; }, TAKE_OVER_FAILED, { timeout: 10_000 });
        await page.waitForTimeout(4_500);
        const hint = await page.evaluate(() => { const element = document.getElementById("hint")!; return { shown: !element.hidden, text: element.textContent, error: element.classList.contains("hint-error") }; });
        expect(hint).toEqual({ shown: true, text: TAKE_OVER_FAILED, error: true });
        expect(await button()).toEqual({ text: "Take over", disabled: false, shown: true });
        const failed = await page.evaluate(barLayout);
        expect(failed.overlaps).toEqual([]);
        expect(failed.bar.scrollWidth).toBeLessThanOrEqual(failed.bar.clientWidth);
        await page.screenshot({ path: screenPath("2-failed-take-over-after-4s-390.png") });
      } finally {
        await close();
      }
    } finally {
      await browser.close();
      await desktop.stop();
    }
  }, 180_000);
});
