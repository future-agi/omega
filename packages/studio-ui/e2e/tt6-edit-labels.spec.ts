// What a continued fork's edit changed, and which later step used it, read in labels (built omega dev, Studio fixture
// `nested`: input -> research -> final; keyless, deterministic, loopback only). Turn 1 is forked at its saved point after
// Research with `content` set to an object, then continued. The turn's line names the field and the step that read it
// by their labels ("content at Research · read by Final"), with no raw JSON; on the map Final carries a "Uses edit"
// mark beside Research's "◆ Edited"; the Compare pickers name the agent ("Nested"), not its id; and History's Edit state
// names the step to edit "Research", not "research".

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import { turnAction } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';

describe("A fork's edit in labels (Chromium, built omega dev)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("tt6-edit-labels");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("names the change and its reader by label, marks the reader on the map, and keeps ids out of Compare and Edit state", async () => {
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "nested" });
    const first = await dev.api<StudioRunView>(`/studio/v1/threads/${thread.id}/runs`, { input: { topic: "refunds", depth: 2 } });
    expect(first.status).toBe("succeeded");
    const middle = first.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("research"));
    expect(middle, "Turn 1's saved point after Research").toBeDefined();
    const written = await dev.api<StudioThreadStateUpdateResult>(`/studio/v1/threads/${thread.id}/state`,
      { checkpointId: middle!.id, asNode: "research", values: { content: { name: "REFUND_POLICY", value: "Refunds are issued within 14 days." } } });
    const forkId = written.run.id;

    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.locator(HOME_READY).waitFor();
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(forkId)}`);
      const fork = page.locator(`[data-testid="turn"][data-run-id="${forkId}"]`);
      await fork.waitFor({ timeout: 30_000 });
      const proceed = page.locator('[data-testid="composer-bar"][data-phase="paused"]').getByRole("button", { name: "Continue", exact: true });
      await proceed.waitFor({ timeout: 15_000 });
      await proceed.click();
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });

      // The turn's line: labels, not ids or raw JSON.
      const line = fork.getByTestId("state-changed").first();
      await expect.poll(async () => (await line.count()) > 0 ? (await line.innerText()).replace(/\s+/g, " ") : "", { timeout: 15_000 }).toContain("read by");
      const summary = (await line.innerText()).replace(/\s+/g, " ");
      expect(summary).not.toContain("read by step final");
      expect(summary).toContain("read by Final");
      expect(summary).toContain("content at Research");
      expect(/[{}]/.test(summary), `raw JSON in the line: ${summary}`).toBe(false);

      // The turn's lineage line names the edited step by its label too ("edited Research"), never by its id.
      const lineage = (await fork.getByTestId("lineage-note").first().innerText()).replace(/\s+/g, " ");
      expect(lineage).toContain("edited Research");
      expect(/\b(research|final|input)\b/.test(lineage), `a step id in the lineage line: ${lineage}`).toBe(false);

      // The map: Research is Edited, Final is marked as using the edit.
      const final = page.locator('[data-testid="studio-node"][data-node-id="final"]');
      await final.waitFor({ timeout: 15_000 });
      await expect.poll(() => page.locator('[data-testid="studio-node"][data-node-id="research"]').getAttribute("data-edited")).toBe("true");
      await expect.poll(() => final.getAttribute("data-uses-edit"), { timeout: 15_000 }).toBe("true");
      expect(await final.innerText()).toContain("Uses edit");

      // Compare saved points: the runs are named by the agent's label, not its id.
      await turnAction(page, "compare-checkpoints");
      const fromRun = page.getByTestId("compare-from-run");
      await fromRun.waitFor({ timeout: 15_000 });
      await expect.poll(async () => (await fromRun.locator("option").allInnerTexts()).join("|"), { timeout: 15_000 }).toContain("Nested");
      const options = await fromRun.locator("option").allInnerTexts();
      expect(options.some((text) => /(^| · )nested · /.test(text)), `an id in the options: ${options.join(" | ")}`).toBe(false);
      await page.keyboard.press("Escape");

      // History's Edit state on Turn 1's saved point after Research: the step is named "Research".
      await page.locator(`[data-testid="turn"][data-run-id="${first.id}"], [data-testid="turn"][data-turn="1"]`).first().waitFor();
      await turnAction(page, "thread-history");
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const point = drawer.locator('[role="group"]').filter({ has: page.locator("summary", { hasText: "After Research" }) })
        .filter({ has: page.getByTestId("thread-history-edit-state") }).first();
      // A saved point is one line; it opens to its actions.
      await point.locator("summary").click();
      await point.getByTestId("thread-history-edit-state").click();
      const step = page.getByTestId("edit-state-node").first();
      await step.waitFor({ timeout: 15_000 });
      expect(await step.locator("option:checked").innerText()).toBe("Research");
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 240_000);
});
