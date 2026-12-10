import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const EDITED_TITLE = "Edited title";
const ADDED_NOTE = "added by hand";
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");

function clean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

describe("A state edit reaches the continued run, through the Edit state drawer", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("state-edit-continue");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function read<T = unknown>(page: Page, route: string): Promise<T> {
    return page.evaluate(async ({ route, token }) => {
      const response = await fetch(route, { headers: { authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`GET ${route}: ${response.status}`);
      return response.json();
    }, { route, token: dev.token });
  }

  it("edits a replace channel and adds to an append channel, forks, continues, and the output holds both", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.locator(HOME_READY).waitFor();
      await page.locator('[data-testid="entry-row"][data-entry-id="state-edit"]').click();
      await page.locator('[data-testid="entry-view"][data-entry-id="state-edit"]').waitFor();
      await page.getByTestId("composer-message").fill("Write the notes.");
      await page.keyboard.press("Enter");
      const turn = page.locator('[data-testid="turn"][data-turn="1"][data-status="succeeded"]');
      await turn.waitFor({ timeout: 30_000 });
      const parentId = (await turn.getAttribute("data-run-id"))!;
      await expect.poll(() => runIdOf(page)).toBe(parentId);
      const threadId = (await page.getByTestId("entry-view").getAttribute("data-thread-id"))!;

      await turn.getByTestId("turn-menu").click();
      await turn.getByRole("menuitem", { name: "Edit state", exact: true }).click();
      const drawer = page.getByRole("dialog", { name: "Edit state", exact: true });
      await drawer.waitFor();
      // The replace channel and the append channel are each entered in their own field, and the page says which is which.
      await drawer.getByTestId("edit-state-channel-add-title").fill(JSON.stringify(EDITED_TITLE));
      await drawer.getByTestId("edit-state-channel-add-notes").fill(JSON.stringify([ADDED_NOTE]));
      const [saved] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/studio/v1/threads/${encodeURIComponent(threadId)}/state`),
        drawer.getByRole("button", { name: "Fork from here", exact: true }).click()
      ]);
      expect(saved.status()).toBe(201);
      // The drawer shows the state the server holds after the reducers ran, then Open run follows.
      const result = page.getByTestId("edit-state-result");
      await result.waitFor();
      expect(await result.innerText()).toContain(EDITED_TITLE);
      expect(await result.innerText()).toContain(ADDED_NOTE);
      await page.getByTestId("edit-state-open-run").click();
      const forkId = ((await saved.json()) as { run: StudioRunView }).run.id;
      await expect.poll(() => runIdOf(page)).toBe(forkId);
      const bar = page.locator('[data-testid="composer-bar"][data-phase="paused"]');
      await bar.waitFor();
      await bar.getByRole("button", { name: "Continue", exact: true }).click();
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      const continued = await read<StudioRunView>(page, `/studio/v1/runs/${encodeURIComponent(forkId)}`);
      expect(continued.output).toMatchObject({ title: EDITED_TITLE, notes: ["Seed note.", ADDED_NOTE] });
      // A person reads the answer on the page, not the JSON in a request.
      const answer = await page.locator(`[data-testid="turn"][data-run-id="${forkId}"]`).getByTestId("answer").innerText();
      expect(answer).toContain(EDITED_TITLE);
      expect(answer).toContain(ADDED_NOTE);
      clean(watched);
    } finally {
      await watched.context.close();
    }
  }, 180_000);
});
