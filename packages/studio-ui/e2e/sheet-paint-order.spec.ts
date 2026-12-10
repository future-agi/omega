import { rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Browser } from "playwright";
import { StudioClient } from "@omega/studio-protocol/client";
import { routeHash } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
let browser: Browser;
let link: string;

beforeAll(async () => {
  ws = await workspace("sheet-paint-order");
  server = await startDev(ws.project, ws.env);
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const run = await client.run({ entry: "router", input: { question: "Show the saved result." } });
  expect(run.status).toBe("succeeded");
  link = `${server.link}&${routeHash({ kind: "entry", entryId: "router", runId: run.id, xray: 0 }).slice(1)}`;
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  server?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each([{ width: 1440, height: 900 }, { width: 390, height: 844 }])(
  "paints the sheet that owns Tab above Evaluators at $width × $height",
  async (viewport) => {
    const watched = await watchedContext(browser, { viewport, reducedMotion: "reduce" });
    try {
      const page = await watched.context.newPage();
      await page.goto(link);
      await page.locator(S.turnMenu).last().click();
      await page.getByTestId("turn-action-evaluators").click();
      const evaluators = page.getByRole("dialog", { name: "Evaluators", exact: true });
      await evaluators.getByTestId("evaluator-new").waitFor();

      // The Evaluators backdrop blocks the pointer route to the header.
      // The header's Deploy opens the sheet here (under omega dev the header also has Schedules, a sheet of its own).
      // A run's workspace hides Deploy below 600 px (theme/studio.css), so it is found by its class, not its role.
      await page.locator("button.header-deploy").evaluate((button) => (button as HTMLButtonElement).click());
      const sheet = page.getByRole("dialog", { name: /^Deploy / });
      const close = sheet.getByRole("button", { name: "Close", exact: true });
      await close.waitFor();
      await page.keyboard.press("Tab");
      expect(await sheet.evaluate((sheet) => sheet.contains(document.activeElement))).toBe(true);
      const hit = await close.evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
      expect(hit, "Deploy Close receives the hit at its centre").toBe(true);

      await close.click();
      await sheet.waitFor({ state: "hidden" });
      expect(await evaluators.isVisible()).toBe(true);
      expect(watched.errors).toEqual([]);
      expect(watched.violations).toEqual([]);
      expect(watched.elsewhere).toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 30_000
);
