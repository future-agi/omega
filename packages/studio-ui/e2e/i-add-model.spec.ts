// Lane I (integrator), S1: Add a model on the merged build (STUDIO-10X §6.16, §7 at 0:15), against an omega dev that
// advertises `model-keys` (lane L3) and the Home sheet that asks for a key (lane U1). Until this merge no e2e had driven
// the sheet against a server that serves the keys routes.
//  Scripted (every engine, no credentials, no model call): the samples project with no Google credentials; a click on
//    Support's third example opens "Support needs a model" naming vertex:gemini-3.5-flash and asking for the key file's
//    path in a text field; a path that is not a file is answered in the server's own words (never "Couldn't reach"), the
//    sheet stays usable, nothing reaches browser storage and no conversation starts; Cancel stops the send.
//  Live (STUDIO_E2E_LIVE=1 with GOOGLE_APPLICATION_CREDENTIALS; first engine only, one short Gemini Flash call): omega
//    dev starts with NO credentials; the path to the key file given in the sheet is checked and kept for this session,
//    the send goes on, and Support's answer names the order asked about (P5 through the front door). The path is passed
//    to the browser only as typed text; it is never printed, and never found in browser storage after.

import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { liveCredentials, samplesWorkspace, type L5Workspace } from "./l5-support.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const SHEET = '[data-testid="add-model"]';
const CHIP_3 = '[data-testid="agent-card"][data-entry-id="support"] [data-testid="example-chip"][data-key="3"]';
const QUESTION = "Where is my order A-1003?";
const live = liveCredentials();
const engines = e2eEngines();

/** Everything the page keeps in this tab's and this origin's storage, as one string. */
const storageText = (page: Page) => page.evaluate(() => {
  const dump = (storage: Storage) => Array.from({ length: storage.length }, (_, index) => {
    const key = storage.key(index) ?? "";
    return `${key}=${storage.getItem(key) ?? ""}`;
  }).join("\n");
  return `${dump(window.sessionStorage)}\n${dump(window.localStorage)}`;
});

describe.each(engines)("I: Add a model on the merged S1 build, in %s (built omega dev; samples with no credentials)", (engine: EngineName) => {
  let browser: Browser;
  const spaces: L5Workspace[] = [];
  const contexts: WatchedContext[] = [];

  beforeAll(async () => { browser = await launchEngine(engine, {}); }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts) await watched.context.close().catch(() => undefined);
    await browser?.close();
    for (const space of spaces) await rm(space.dir, { recursive: true, force: true });
  });

  async function openHome(dev: DevServer): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    contexts.push(watched);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(HOME_READY);
    return { watched, page };
  }
  function clean(watched: WatchedContext): void {
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
  }

  it("with no key, Support's example opens the sheet; a path that is not a file is said in the server's words; Cancel starts nothing", async () => {
    const ws = await samplesWorkspace(`i-add-model-${engine}`);
    spaces.push(ws);
    const dev = await startDev(ws.project, ws.env);
    expect((await dev.api("/studio/v1/info")).capabilities).toContain("model-keys");
    expect(await dev.api("/studio/v1/entries/support/model-need")).toMatchObject({
      model: "vertex:gemini-3.5-flash", ready: false, provider: { id: "vertex", credential: "service-account-file" }
    });
    const { watched, page } = await openHome(dev);
    await page.locator(CHIP_3).click();
    await page.waitForSelector(SHEET);
    expect(await page.locator("#add-model-title").textContent()).toBe("Support needs a model");
    expect(await page.locator(".add-model-need").textContent()).toContain("vertex:gemini-3.5-flash");
    const field = page.locator('[data-testid="add-model-key"]');
    expect(await field.getAttribute("type")).toBe("text");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("add-model-key");
    const missing = path.join(ws.dir, "no-such-key.json");
    await field.fill(missing);
    await page.locator('[data-testid="add-model-continue"]').click();
    const line = page.locator('[data-testid="add-model-line"][role="alert"]');
    await line.waitFor();
    const said = (await line.textContent()) ?? "";
    expect(said).toBe("There is no readable file at that path. Change it, then press Continue.");
    expect(said).not.toContain("Couldn't reach");
    // The field the path was typed in keeps focus (§6.16), so it can be fixed and sent with Enter.
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("add-model-key");
    expect(await page.locator(SHEET).count()).toBe(1);
    expect(await page.locator('[data-testid="add-model-continue"]').isEnabled()).toBe(true);
    expect(await storageText(page)).not.toContain(missing);
    expect((await dev.api("/studio/v1/model-keys")).providers.find((item: { id: string }) => item.id === "vertex")).toMatchObject({ source: null });
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.waitForSelector(SHEET, { state: "detached" });
    expect(new URL(page.url()).hash.startsWith("#/t/")).toBe(false);
    expect((await dev.api("/studio/v1/threads")).threads).toEqual([]);
    clean(watched);
  }, 120_000);

  it.runIf(live !== undefined && engine === engines[0])(
    "live: the key file's path given in the sheet is kept for this session, the send goes on, and Support's answer names the order", async () => {
      const ws = await samplesWorkspace(`i-add-model-live-${engine}`);
      spaces.push(ws);
      const dev = await startDev(ws.project, ws.env);
      const { watched, page } = await openHome(dev);
      await page.locator(CHIP_3).click();
      await page.waitForSelector(SHEET);
      await page.locator('[data-testid="add-model-key"]').fill(live!);
      await page.locator('[data-testid="add-model-continue"]').click();
      await page.waitForSelector(SHEET, { state: "detached", timeout: 30_000 });
      await page.waitForFunction(() => /^#\/t\/thread_/.test(window.location.hash), undefined, { timeout: 15_000 });
      const threadId = decodeURIComponent(new URL(page.url()).hash.match(/^#\/t\/([^?]+)/)![1]!);
      const thread = await dev.api(`/studio/v1/threads/${encodeURIComponent(threadId)}`);
      expect(thread).toMatchObject({ entryId: "support", name: QUESTION });
      const runId = thread.lastRunId as string;
      await expect.poll(async () => (await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status, { timeout: 120_000, interval: 1_000 })
        .toMatch(/^(succeeded|failed|waiting|paused|interrupted|cancelled)$/);
      const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      expect(run.status, `live run ended ${run.status}: ${JSON.stringify(run.error ?? null)}`).toBe("succeeded");
      expect(JSON.stringify(run.output)).toContain("A-1003");
      const keys = await dev.api("/studio/v1/model-keys");
      expect(JSON.stringify(keys)).not.toContain(live!);
      expect(keys.providers.find((item: { id: string }) => item.id === "vertex")).toMatchObject({ source: "session" });
      const totals = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}/totals`);
      expect(totals.models).toContain("vertex:gemini-3.5-flash");
      expect(await storageText(page)).not.toContain(live!);
      await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: 15_000 });
      clean(watched);
    }, 240_000);
});
