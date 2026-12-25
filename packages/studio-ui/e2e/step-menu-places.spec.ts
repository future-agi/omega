// Where the step view's ⋯ takes a person: Show raw events brings the raw record into view with the focus on its title, and
// closing Compare before and after gives the focus back to the ⋯ it was opened from. A desktop and a phone, by keyboard.
import { rm } from "node:fs/promises";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routeHash } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";
import { clickStepRow } from "./u2-support.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
let runId: string;

beforeAll(async () => {
  ws = await workspace("step-menu-places");
  dev = await startDev(ws.project, ws.env);
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const threadId = (await client.createThread({ entryId: "router" })).id;
  const run = await client.runOnThread(threadId, { input: { question: "Which route is this?" } });
  expect(run.status).toBe("succeeded");
  runId = run.id;
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await dev?.exited;
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const focused = (page: Page) =>
  page.evaluate(
    () => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName,
  );

/** Opens the step view's ⋯ and picks an item, by keyboard. */
async function pick(page: Page, item: string): Promise<void> {
  await page.locator('[data-testid="step-menu"]').focus();
  await page.keyboard.press("Enter");
  await page.locator(`[data-testid="${item}"]`).focus();
  await page.keyboard.press("Enter");
}

describe.each([
  [1440, 900],
  [390, 844],
] as const)("the step view's ⋯ at %i px", (width, height) => {
  it("Show raw events brings the raw record into view, and Compare before and after gives the focus back", async () => {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    try {
      await page.goto(dev.link);
      await page.locator(S.entriesHome).waitFor();
      await page.evaluate(
        (hash) => {
          location.hash = hash;
        },
        routeHash({ kind: "entry", entryId: "router", runId, xray: 0 }),
      );
      await clickStepRow(page, runId, "route");
      // With Story, Map and History beside it, the header still names the agent.
      const crumb = await page.locator(".crumbs .crumb-entry").evaluate((element) => ({
        name: element.textContent,
        cut: element.scrollWidth > element.clientWidth,
      }));
      expect(crumb, "the agent's name in the header").toEqual({ name: "Router", cut: false });

      await pick(page, "step-view-raw-toggle");
      await expect
        .poll(() => focused(page), { message: "the raw record has the focus" })
        .toBe("step-raw-title");
      const raw = await page.evaluate(() => {
        const title = document.querySelector('[data-testid="step-raw-title"]')!;
        const box = title.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + 4, box.top + box.height / 2);
        return {
          inView: box.top >= 0 && box.bottom <= innerHeight,
          onTop: hit !== null && title.contains(hit),
        };
      });
      expect(raw, "its title is in view with nothing over it").toEqual({
        inView: true,
        onTop: true,
      });

      if (width === 1440) {
        // Another step, opened with the raw record still shown, is read from its own title.
        const open = async (node: string) => {
          await page.locator(`[data-testid="studio-node"][data-node-id="${node}"]`).click();
          await page.waitForSelector(`[data-testid="step-view"][data-node-id="${node}"]`);
          await expect.poll(() => page.locator('[data-testid="step-view-raw"]').count()).toBe(0);
          const top = await page
            .locator('[data-testid="step-view-title"]')
            .evaluate((title) => title.getBoundingClientRect().top);
          expect([await focused(page), top >= 0], `${node} opens at its title`).toEqual([
            "step-view-title",
            true,
          ]);
        };
        await open("final");
        await pick(page, "step-view-raw-toggle");
        await open("route");
        await pick(page, "step-view-raw-toggle");
      }
      await pick(page, "step-view-raw-toggle");
      await expect.poll(() => page.locator('[data-testid="step-view-raw"]').count()).toBe(0);
      expect(await focused(page), "hiding it leaves the focus on the ⋯").toBe("step-menu");

      await pick(page, "step-view-compare");
      const comparison = page.getByRole("dialog", { name: "Compare saved points", exact: true });
      await comparison.waitFor();
      await expect
        .poll(() => comparison.evaluate((element) => element.contains(document.activeElement)))
        .toBe(true);
      await page.keyboard.press("Escape");
      await comparison.waitFor({ state: "detached" });
      await expect
        .poll(() => focused(page), { message: "closing the comparison gives the focus back" })
        .toBe("step-menu");
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 90_000);
});
