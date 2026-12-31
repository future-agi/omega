import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Browser } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, REPO, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const appDir = path.join(REPO, "packages/studio-ui/dist/app");
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const staticDeps = (text: string) => [...text.matchAll(/(?:from|import)"\.\/(chunk-[A-Z0-9]{8}\.js)"/g)].map(([, file]) => file!);
let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
let browser: Browser;
let sharedChunk: string;
let helperChunk: string;

beforeAll(async () => {
  const manifest = JSON.parse(await readFile(path.join(appDir, "asset-manifest.json"), "utf8")) as { files: { name: string; initial: boolean }[] };
  const later = await Promise.all(manifest.files.filter(({ initial, name }) => !initial && name.endsWith(".js"))
    .map(async ({ name }) => ({ name, text: await readFile(path.join(appDir, "assets", name), "utf8") })));
  const entries = later.filter(({ text }) => text.includes("Keep for must be a whole number"));
  expect(entries).toHaveLength(1);
  const byName = new Map(later.map((item) => [item.name, item.text]));
  const entryReach = new Set<string>();
  const queue = later.filter(({ text }) => text.includes("input-panel")).map(({ name }) => name);
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (entryReach.has(current)) continue;
    entryReach.add(current);
    const text = byName.get(current);
    if (text !== undefined) for (const dep of staticDeps(text)) if (!entryReach.has(dep)) queue.push(dep);
  }
  const candidates = staticDeps(entries[0]!.text).filter((dep) => later.some(({ name }) => name === dep)
    && !entryReach.has(dep)
    && later.some(({ name, text }) => name !== entries[0]!.name && staticDeps(text).includes(dep)));
  expect(candidates.length).toBeGreaterThan(0);
  sharedChunk = `/assets/${candidates[0]}`;
  const helper = /data-chunk-reimport="([^"]+)"/.exec(await readFile(path.join(appDir, "index.html"), "utf8"))?.[1];
  expect(helper).toBeDefined();
  helperChunk = `/assets/${helper}`;
  ws = await workspace("chunk-retry-shared");
  server = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  server?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each(viewports)("recovers from a failed shared module request at $width × $height", (viewport) => recover(viewport, false), 45_000);

it("recovers when the retry helper request also fails once", () => recover(viewports[0]!, true), 45_000);

async function recover(viewport: { width: number; height: number }, failHelper: boolean): Promise<void> {
  const watched = await watchedContext(browser, { viewport });
  const page = await watched.context.newPage();
  const attempts: string[] = [];
  let failing = true;
  let abort!: () => void;
  const held = new Promise<void>((resolve) => { abort = resolve; });
  try {
    await page.route((url) => url.origin === server.url && url.pathname === sharedChunk, async (route) => {
      attempts.push(route.request().url());
      // The first attempt and the two the chunk makes by itself fail, so Try again comes.
      if (attempts.length === 1) { await held; await route.abort(); } else if (failing) await route.abort(); else await route.continue();
    });
    const helperRequests: string[] = [];
    if (failHelper) {
      await page.route((url) => url.origin === server.url && url.pathname === helperChunk, async (route) => {
        helperRequests.push(route.request().url());
        if (helperRequests.length === 1) await route.abort(); else await route.continue();
      });
    }
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await page.locator(S.entriesHome).waitFor();
    await page.locator(S.entryRow("tree")).click();
    await page.getByTestId("input-panel").getByRole("button", { name: "Close panel", exact: true }).click();
    await page.locator(S.runMenu).click();
    await page.getByRole("menuitem", { name: "Keyed store…", exact: true }).click();

    const dialog = page.getByTestId("keyed-store-sheet");
    // Let the shell mount before the failure so this exercises Try again, not the retry on mount.
    await dialog.getByText("Reading the keyed store…", { exact: true }).waitFor();
    abort();
    await dialog.getByText("Keyed store did not load. Try again.", { exact: true }).waitFor({ timeout: 15_000 });
    expect(attempts.length).toBeGreaterThanOrEqual(3);
    // The helper's first request fails; the next attempt loads it again at a fresh URL.
    if (failHelper) { expect(helperRequests.length).toBeGreaterThanOrEqual(2); expect(helperRequests[1]).toContain("?retry="); }
    failing = false;
    await dialog.getByTestId("chunk-retry").click();
    await expect.poll(() => dialog.getByTestId("keyed-store-search").count(), { timeout: 8_000 }).toBe(1);
    expect(attempts.slice(1).some((url) => url !== attempts[0])).toBe(true);
    expect(watched.errors).toEqual([]);
    expect(watched.violations).toEqual([]);
    expect(watched.elsewhere).toEqual([]);
  } finally { abort(); await watched.context.close(); }
}
