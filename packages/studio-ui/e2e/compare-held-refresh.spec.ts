import { rm } from "node:fs/promises";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routeHash, type CheckpointPair } from "../src/router/routes.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
let threadId: string, pair: CheckpointPair;

beforeAll(async () => {
  ws = await workspace("compare-held-refresh");
  dev = await startDev(ws.project, ws.env);
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  threadId = (await client.createThread({ entryId: "router" })).id;
  const left = await client.runOnThread(threadId, { input: { question: "Compare the first route" } });
  const right = await client.runOnThread(threadId, { input: { question: "Compare the second route" } });
  expect(left.status).toBe("succeeded");
  expect(right.status).toBe("succeeded");
  pair = {
    left: { runId: left.id, checkpointId: left.checkpoints.at(-1)!.id },
    right: { runId: right.id, checkpointId: right.checkpoints.at(-1)!.id }
  };
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (dev !== undefined) { dev.child.kill("SIGKILL"); await dev.exited; }
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each(viewports)("held comparison refresh in Chromium at $width × $height", (viewport) => {
  it("keeps the last same-thread comparison and focused checkpoint during reconnect reads", async () => {
    const { context, errors, elsewhere, violations } = await watchedContext(browser, { viewport });
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    try {
      const page = await context.newPage();
      const url = `${dev.link}&${routeHash({ kind: "thread", threadId, runId: pair.left.runId, xray: 0, compare: pair }).slice(1)}`;
      await page.goto(url);
      const drawer = page.getByRole("dialog", { name: "Compare checkpoints across runs", exact: true });
      const comparison = drawer.getByRole("region", { name: "Comparison" });
      const row = comparison.locator('[data-testid="checkpoint-compare-row"][data-kind="changed"]').first();
      const stale = comparison.getByTestId("compare-stale");
      const checkpoint = drawer.getByTestId("compare-right-checkpoint");
      const rightRun = drawer.getByTestId("compare-right-run");
      await row.waitFor();
      await drawer.getByRole("checkbox", { name: "Same chat only" }).check();
      expect(await rightRun.inputValue()).toBe(pair.right.runId);
      const originalRow = await row.innerText();
      await checkpoint.focus();

      await context.setOffline(true);
      await stale.waitFor();
      const checkpointsPath = (id: string) => `/studio/v1/runs/${encodeURIComponent(id)}/checkpoints`;
      const pending = new Set(["/studio/v1/runs?limit=100", ...[pair.left, pair.right].map(({ runId }) => `${checkpointsPath(runId)}?limit=100`)]);
      const reads = new Set([...pending, ...[pair.left, pair.right].map(({ runId, checkpointId }) => `${checkpointsPath(runId)}/${encodeURIComponent(checkpointId)}`)]);
      await page.route((url) => reads.has(`${url.pathname}${url.search}`), async (route) => {
        const url = new URL(route.request().url());
        pending.delete(`${url.pathname}${url.search}`);
        await held;
        await route.fallback();
      });
      await context.setOffline(false);
      await page.locator('[data-testid="studio"][data-gate="ready"]').waitFor();
      await expect.poll(() => [...pending]).toEqual([]);

      async function expectPairAndFocus() {
        expect(await row.innerText({ timeout: 3_000 })).toBe(originalRow);
        expect(await rightRun.inputValue()).toBe(pair.right.runId);
        expect(await checkpoint.inputValue()).toBe(pair.right.checkpointId);
        expect(await checkpoint.isEnabled()).toBe(true);
        expect(await checkpoint.evaluate((element) => element === document.activeElement)).toBe(true);
      }
      expect(await stale.isVisible(), "last comparison must be marked stale while reads are held").toBe(true);
      await expectPairAndFocus();
      release();
      await stale.waitFor({ state: "hidden" });
      await expectPairAndFocus();
      expect(errors).toEqual([]);
      expect(elsewhere).toEqual([]);
      expect(violations).toEqual([]);
    } finally {
      release();
      await context.close();
    }
  }, 90_000);
});
