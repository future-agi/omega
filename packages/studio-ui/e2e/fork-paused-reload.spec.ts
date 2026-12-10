// A fork that is not continued right away stays continuable after a reload (built omega dev, fixture project, Nested:
// deterministic, no model). Two turns in one thread; Turn 1 is forked at its middle saved point (after Research) with an
// edit, which makes a paused run that Turn 2 did not continue. The page is reloaded, so nothing of the fork is in its
// memory: the paused fork's own turn offers Continue (the bar under the turns is for sending on Turn 2's branch), and
// Continue runs the fork to its end.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';

describe("A paused fork after a reload", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("fork-paused-reload");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("offers Continue on the forked turn after a reload, and Continue runs the fork to its end", async () => {
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "nested" });
    const first = await dev.api<StudioRunView>(`/studio/v1/threads/${thread.id}/runs`, { input: { topic: "alpha" } });
    const second = await dev.api<StudioRunView>(`/studio/v1/threads/${thread.id}/runs`, { input: { topic: "sample-1" } });
    expect([first.status, second.status]).toEqual(["succeeded", "succeeded"]);
    const middle = first.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("research"));
    expect(middle, "Turn 1's saved point after Research").toBeDefined();
    const written = await dev.api<StudioThreadStateUpdateResult>(`/studio/v1/threads/${thread.id}/state`,
      { checkpointId: middle!.id, asNode: "research", values: { note: "edited by hand" } });
    const forkId = written.run.id;
    expect(written.run.status).toBe("paused");

    const watched = await watchedContext(browser);
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.locator(HOME_READY).waitFor();
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(forkId)}`);
      const fork = page.locator(`[data-testid="turn"][data-run-id="${forkId}"]`);
      await fork.waitFor({ timeout: 30_000 });
      await page.reload();
      await fork.waitFor({ timeout: 30_000 });
      // The story stops at Turn 2's branch, as before; its bar is for sending a message there.
      await page.getByTestId("branch-note").waitFor();
      expect(await fork.innerText()).not.toContain("Continue below");
      const proceed = fork.getByTestId("run-action");
      await proceed.waitFor({ timeout: 15_000 });
      expect(await proceed.isVisible()).toBe(true);
      expect(await proceed.isEnabled()).toBe(true);
      await proceed.scrollIntoViewIfNeeded();
      await proceed.click();
      await expect.poll(async () => (await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(forkId)}`)).status, { timeout: 30_000 }).toBe("succeeded");
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 180_000);
});
