import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Browser } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, REPO, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const appDir = path.join(REPO, "packages/studio-ui/dist/app");
let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
let browser: Browser;
let runsChunk: string;

beforeAll(async () => {
  const manifest = JSON.parse(await readFile(path.join(appDir, "asset-manifest.json"), "utf8")) as { files: { name: string; initial: boolean }[] };
  const later = manifest.files.filter(({ initial, name }) => !initial && name.endsWith(".js"));
  const matching = await Promise.all(later.map(async ({ name }) =>
    (await readFile(path.join(appDir, "assets", name), "utf8")).includes("Delete this run?") ? name : null));
  const candidates = matching.filter((name) => name !== null);
  expect(candidates).toHaveLength(1);
  runsChunk = `/assets/${candidates[0]}`;
  ws = await workspace("chunk-retry");
  server = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  server?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each(["Try again", "Close and reopen"])("recovers from a failed module request with %s", async (action) => {
  const watched = await watchedContext(browser);
  const page = await watched.context.newPage();
  const attempts: string[] = [];
  let failing = true;
  const open = async () => {
    await page.locator(S.runMenu).click();
    await page.getByRole("menuitem", { name: "Runs…", exact: true }).click();
  };
  try {
    await page.route((url) => url.origin === server.url && url.pathname === runsChunk, async (route) => {
      attempts.push(route.request().url());
      if (failing) await route.abort(); else await route.continue();
    });
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await page.locator(S.entriesHome).waitFor();
    await page.locator(S.entryRow("tree")).click();
    await page.getByTestId("input-panel").getByRole("button", { name: "Close panel", exact: true }).click();
    await open();

    const dialog = page.getByRole("dialog", { name: "Runs", exact: true });
    // The chunk tries again by itself every 2 s, with no Try again, until its third attempt fails.
    await dialog.getByText("Runs did not load.", { exact: true }).waitFor();
    expect(await dialog.getByTestId("chunk-retry").count()).toBe(0);
    await dialog.getByText("Runs did not load. Try again.", { exact: true }).waitFor({ timeout: 15_000 });
    const failed = attempts.length;
    expect(failed).toBeGreaterThan(0);
    failing = false;
    if (action === "Try again") await dialog.getByTestId("chunk-retry").click();
    else { await dialog.getByRole("button", { name: "Close", exact: true }).click(); await dialog.waitFor({ state: "hidden" }); await open(); }
    await expect.poll(() => attempts.length).toBe(failed + 1);
    expect(attempts.slice(0, failed)).not.toContain(attempts[failed]);
    await expect.poll(() => dialog.getByTestId("runs-status").isEnabled()).toBe(true);
    expect(watched.errors).toEqual([]);
    expect(watched.violations).toEqual([]);
    expect(watched.elsewhere).toEqual([]);
  } finally { await watched.context.close(); }
}, 45_000);
