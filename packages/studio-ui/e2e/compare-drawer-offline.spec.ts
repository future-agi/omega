// A browser-only disconnect with a comparison drawer open against a live local server.
import { rm } from "node:fs/promises";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routeHash } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const drawerName = "Compare checkpoints across runs";
let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
let client: StudioClient;
let leftRun: string, rightRun: string;

beforeAll(async () => {
  ws = await workspace("compare-drawer-offline");
  dev = await startDev(ws.project, ws.env);
  client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const left = await client.run({ entry: "router", input: { question: "Compare the first route" } });
  const right = await client.run({ entry: "router", input: { question: "Compare the second route" } });
  expect(left.status).toBe("succeeded");
  expect(right.status).toBe("succeeded");
  leftRun = left.id;
  rightRun = right.id;
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (dev !== undefined) { dev.child.kill("SIGKILL"); await dev.exited; }
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each(viewports)("browser connection loss in Chromium at $width × $height", (viewport) => {
  it("keeps the drawer visible and focused offline, then refreshes its reads", async () => {
    const { context, errors, elsewhere, violations } = await watchedContext(browser, { viewport });
    try {
      const page = await context.newPage();
      const goto = new URL(dev.link);
      goto.hash += `&${routeHash({ kind: "entry", entryId: "router", runId: leftRun, xray: 0 }).slice(1)}`;
      await page.goto(goto.href);
      await page.locator(S.turnMenu).last().click();
      await page.getByRole("menuitem", { name: "Compare checkpoints across runs", exact: true }).click();
      const drawer = page.getByRole("dialog", { name: drawerName, exact: true });
      const picker = drawer.getByTestId("compare-right-run");
      const checkpoint = drawer.getByTestId("compare-right-checkpoint");
      const comparison = drawer.getByRole("region", { name: "Comparison", exact: true });
      const row = comparison.locator('[data-testid="checkpoint-compare-row"][data-kind="changed"]').first();
      await picker.locator(`option[value="${rightRun}"]`).waitFor({ state: "attached" });
      await picker.selectOption(rightRun);
      await row.waitFor();
      const originalRow = await row.innerText();
      const originalCheckpoint = await checkpoint.inputValue();
      await picker.focus();

      const lost = page.getByText("Connection lost. Reconnecting…", { exact: true });
      const stale = comparison.getByTestId("compare-stale");
      await context.setOffline(true);
      await lost.waitFor({ timeout: 5_000 });
      await stale.waitFor();
      expect(await lost.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })).toBe(true);
      expect(await drawer.isVisible()).toBe(true);
      expect(await row.innerText()).toBe(originalRow);
      expect(await picker.evaluate((element) => element === document.activeElement)).toBe(true);
      expect(await page.getByText(/omega dev stopped/).count()).toBe(0);

      const added = await client.run({ entry: "router", input: { question: `Added during disconnect at ${viewport.width}` } });
      expect(added.status).toBe("succeeded");
      const addedOption = picker.locator(`option[value="${added.id}"]`);
      expect(await addedOption.count()).toBe(0);
      const checkpointPath = `/studio/v1/runs/${encodeURIComponent(rightRun)}/checkpoints/${encodeURIComponent(originalCheckpoint)}`;
      await Promise.all([page.waitForResponse((response) => response.request().method() === "GET" && response.ok() &&
        new URL(response.url()).pathname === checkpointPath), context.setOffline(false)]);
      await stale.waitFor({ state: "hidden" });
      await lost.waitFor({ state: "hidden" });
      await addedOption.waitFor({ state: "attached" });
      expect(await checkpoint.inputValue()).toBe(originalCheckpoint);
      expect(await row.innerText()).toBe(originalRow);
      expect(await picker.evaluate((element) => element === document.activeElement)).toBe(true);
      expect(errors).toEqual([]);
      expect(elsewhere).toEqual([]);
      expect(violations).toEqual([]);
    } finally {
      await context.close();
    }
  }, 90_000);
});
