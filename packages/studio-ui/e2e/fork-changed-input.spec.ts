// Fork with a changed input, through the page (built omega dev, Studio fixture `support`: input -> support -> final;
// keyless, deterministic, loopback only). Turn 1 asks "Where is order 42?". Thread state history's saved point after
// Input opens Edit state on the Input step; the person changes 42 to 43 and chooses Fork from here. The write is
// accepted (no 422 patch_invalid_pointer: the plain-text input is sent as the whole new value, not as one key per
// character), the page moves to the new run, and that run answers the new question.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Response } from "playwright";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { turnAction } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const ASKED = "Where is order 42?";
const CHANGED = "Where is order 43?";
const runIdOf = (url: string) => new URLSearchParams(new URL(url).hash.split("?")[1] ?? "").get("run");

describe("Fork from a saved point with a changed plain-text input (Chromium, built omega dev)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("fork-changed-input");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("forks with the edited input, and the new run answers the new question", async () => {
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "support" });
    const first = await dev.api<StudioRunView>(`/studio/v1/threads/${thread.id}/runs`, { input: ASKED });
    expect(first.status).toBe("succeeded");

    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
      const page = await watched.context.newPage();
      const writes: Response[] = [];
      page.on("response", (response) => {
        const path = new URL(response.url()).pathname;
        if (response.request().method() === "POST" && !response.url().includes("dryRun") && (path.endsWith("/state") || path.endsWith("/fork"))) writes.push(response);
      });
      await page.goto(dev.link);
      await page.locator(HOME_READY).waitFor();
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(first.id)}`);
      // An agent opens in Chat; its turns, with their menus, are in Graph.
      const graph = page.getByRole("radio", { name: "Graph", exact: true }).or(page.getByRole("tab", { name: "Graph", exact: true }))
        .or(page.getByRole("button", { name: "Graph", exact: true })).first();
      await graph.waitFor({ timeout: 30_000 });
      await graph.click();
      await page.locator(`[data-testid="turn"][data-run-id="${first.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });

      await turnAction(page, "thread-history");
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const point = drawer.locator('[role="group"]').filter({ has: page.locator("summary", { hasText: "After Input" }) })
        .filter({ has: page.getByTestId("thread-history-edit-state") }).first();
      await point.locator("summary").click();
      await point.getByTestId("thread-history-edit-state").click();
      const step = page.getByTestId("edit-state-node").first();
      await step.waitFor({ timeout: 15_000 });
      expect(await step.locator("option:checked").innerText()).toBe("Input");

      // The input as the person sees it: they change the order number in place and keep the rest as it is.
      const field = page.getByRole("textbox", { name: /input/i }).first();
      const shown = () => field.evaluate((element) => element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement ? element.value : (element as HTMLElement).innerText);
      await expect.poll(async () => (await field.count()) > 0 ? shown() : "", { timeout: 15_000 }).toContain(ASKED);
      const edited = (await shown()).replace("42", "43");
      await field.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(edited);
      await expect.poll(shown).toContain(CHANGED);

      await page.getByRole("button", { name: "Fork from here", exact: true }).click();
      await expect.poll(() => writes.length, { timeout: 15_000 }).toBeGreaterThan(0);
      const write = writes[0]!;
      const sent = write.request().postData() ?? "";
      expect(sent, "the input is not sent one key per character").not.toContain('"0":"W"');
      expect(write.status(), `the fork was refused: ${await write.text()}`).toBeLessThan(300);
      expect(await page.locator('[role="alert"]').allInnerTexts()).toEqual([]);

      // The page moves to the new run, which runs with the new input and answers it.
      const forkId = ((await write.json()) as { run: StudioRunView }).run.id;
      expect(forkId).not.toBe(first.id);
      // The drawer says what was made, and the page beside it follows the new run.
      await page.getByTestId("edit-state-forked").waitFor({ timeout: 15_000 });
      await expect.poll(() => runIdOf(page.url()), { timeout: 15_000 }).toBe(forkId);
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      const forked = await dev.api<StudioRunView & { input?: unknown }>(`/studio/v1/runs/${encodeURIComponent(forkId)}`);
      expect(forked.status).toBe("succeeded");
      expect(JSON.stringify(forked.output)).toContain("43");
      expect(JSON.stringify(forked.output)).not.toContain("42");
      const answer = await page.locator(`[data-testid="turn"][data-run-id="${forkId}"]`).getByTestId("answer").innerText();
      expect(answer).toContain("43");
      // The run it came from is as it was.
      const parent = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(first.id)}`);
      expect(JSON.stringify(parent.output)).toContain("42");

      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 240_000);
});
