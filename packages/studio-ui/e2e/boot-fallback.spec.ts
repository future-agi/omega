// The boot guard (build/boot-fallback.mjs) in each engine (STUDIO_E2E_ENGINES) against the BUILT `omega dev`: a chunk the entry imports
// statically is aborted on every request, so the first route's module graph does not load. The page reloads once
// by itself, then shows "Studio could not finish loading." with its Reload button focused instead of an empty page;
// once the chunk is served again, Reload opens Studio.
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, launchEngine, REPO, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const appDir = path.join(REPO, "packages/studio-ui/dist/app");
let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
let firstChunk: string;

beforeAll(async () => {
  const manifest = JSON.parse(await readFile(path.join(appDir, "asset-manifest.json"), "utf8")) as
    { files: { name: string; initial: boolean; bytes: number }[] };
  // The largest shared chunk of the first load (not the entry: the guard refetches the entry itself).
  const [chunk] = manifest.files.filter(({ initial, name }) => initial && name.startsWith("chunk-") && name.endsWith(".js"))
    .sort((a, b) => b.bytes - a.bytes);
  expect(chunk).toBeDefined();
  firstChunk = `/assets/${chunk!.name}`;
  ws = await workspace("boot-fallback");
  server = await startDev(ws.project, ws.env);
}, 120_000);

afterAll(async () => {
  server?.child.kill("SIGKILL");
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each(e2eEngines())("in %s", (engine) => {
  let browser: Browser;
  beforeAll(async () => { browser = await launchEngine(engine, ws.env); }, 60_000);
  afterAll(async () => { await browser?.close(); });

  it("reloads once, then shows a focused Reload in place of an empty page, and Reload opens Studio once the chunk loads", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    let attempts = 0;
    let failing = true;
    try {
      await page.route((url) => url.origin === server.url && url.pathname === firstChunk, async (route) => {
        attempts += 1;
        if (failing) await route.abort(); else await route.continue();
      });
      await page.goto(server.link, { waitUntil: "domcontentloaded" });

      const heading = page.getByRole("heading", { name: "Studio could not finish loading.", exact: true });
      await heading.waitFor();
      expect(attempts).toBe(2);
      const reload = page.getByRole("button", { name: "Reload", exact: true });
      await expect.poll(() => reload.evaluate((button) => button === document.activeElement)).toBe(true);
      expect(await page.locator("#root").evaluate((root) => root.childElementCount)).toBeGreaterThan(0);
      expect(await page.evaluate(() => sessionStorage.getItem("omega-studio-boot"))).not.toBeNull();
      await page.waitForTimeout(500);
      expect(attempts).toBe(2);

      failing = false;
      await reload.click();
      await page.locator(S.entriesHome).waitFor();
      expect(attempts).toBe(3);
      await expect.poll(() => heading.count()).toBe(0);
      expect(watched.errors).toEqual([]);
      expect(watched.violations).toEqual([]);
      expect(watched.elsewhere).toEqual([]);
    } finally { await watched.context.close(); }
  }, 60_000);
});
