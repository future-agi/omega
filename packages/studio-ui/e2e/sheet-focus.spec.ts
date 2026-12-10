import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator } from "playwright";
import { StudioClient } from "@omega/studio-protocol/client";
import { routeHash } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, REPO, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const views = [
  { name: "Run record", menu: "Run record", chunk: "auditdrawer", close: /^Close (the )?run record$/i, content: "audit-drawer" },
  { name: "Keyed store", menu: "Keyed store…", chunk: "keyedstoresheet", close: "Close keyed store", content: "keyed-store-search" }
];
let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
let browser: Browser;
let html: string;
let link: string;

beforeAll(async () => {
  html = await readFile(path.join(REPO, "packages/studio-ui/dist/app/index.html"), "utf8");
  ws = await workspace("sheet-focus");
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

async function focusInView(dialog: Locator): Promise<void> {
  await expect.poll(() => dialog.evaluate((frame) => {
    const active = document.activeElement;
    if (active === null || active === frame || !frame.contains(active)) return false;
    const rect = active.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.left >= 0 &&
      rect.bottom <= window.innerHeight && rect.right <= window.innerWidth;
  })).toBe(true);
}

for (const viewport of viewports) {
  describe.each(views)(`$name focus at ${viewport.width} × ${viewport.height}`, (view) => {
    it.each(["success", "failure"])("keeps focus inside the frame on %s and restores the opener", async (outcome) => {
      const watched = await watchedContext(browser, { viewport, reducedMotion: "reduce" });
      const page = await watched.context.newPage();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const chunk = new RegExp(`data-${view.chunk}="([^"]+)"`).exec(html)?.[1];
      expect(chunk).toBeTruthy();
      try {
        await page.route((url) => url.origin === server.url && url.pathname === `/assets/${chunk}`, async (route) => {
          await held;
          if (outcome === "failure") await route.abort(); else await route.continue();
        });
        await page.goto(link, { waitUntil: "domcontentloaded" });
        const opener = page.locator(S.turnMenu).last();
        await opener.click();
        await page.getByRole("menuitem", { name: view.menu, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: view.name, exact: true });
        await dialog.waitFor();
        await focusInView(dialog);
        release();
        if (outcome === "failure") {
          const retry = dialog.getByRole("button", { name: "Try again", exact: true });
          await retry.waitFor();
          await expect.poll(() => retry.evaluate((element) => element === document.activeElement)).toBe(true);
        } else {
          await page.getByTestId(view.content).waitFor();
        }
        await focusInView(dialog);
        for (const key of ["Shift+Tab", "Tab", "Tab"]) {
          await page.keyboard.press(key);
          await focusInView(dialog);
        }
        await dialog.getByRole("button", { name: view.close, exact: true }).click();
        await dialog.waitFor({ state: "hidden" });
        await expect.poll(() => opener.evaluate((element) => element === document.activeElement)).toBe(true);
        expect(watched.errors).toEqual([]);
        expect(watched.violations).toEqual([]);
        expect(watched.elsewhere).toEqual([]);
      } finally { release(); await watched.context.close(); }
    }, 30_000);
  });
}
