import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { routeHash } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, REPO, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
let browser: Browser;
let chunk: string;
let link: string;

beforeAll(async () => {
  const html = await readFile(path.join(REPO, "packages/studio-ui/dist/app/index.html"), "utf8");
  chunk = /data-auditdrawer="([^"]+)"/.exec(html)?.[1] ?? "";
  expect(chunk).not.toBe("");
  ws = await workspace("run-record-handoff");
  server = await startDev(ws.project, ws.env);
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const run = await client.run({ entry: "router", input: { question: "Show the saved result." } });
  expect(run.status).toBe("succeeded");
  link = `${server.link}&${routeHash({ kind: "entry", entryId: "router", runId: run.id, xray: 0 }).slice(1)}`;
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (server !== undefined) { server.child.kill("SIGKILL"); await server.exited; }
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it("keeps composer focus through the Run record chunk swap and returns to the opener on close", async () => {
  const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
  const page = await watched.context.newPage();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  try {
    await page.route((url) => url.origin === server.url && url.pathname === `/assets/${chunk}`, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(link, { waitUntil: "domcontentloaded" });
    const opener = page.locator(S.turnMenu).last();
    await opener.click();
    await page.getByRole("menuitem", { name: "Run record", exact: true }).click();
    const shellClose = page.getByRole("dialog", { name: "Run record", exact: true }).getByRole("button", { name: "Close run record", exact: true });
    await shellClose.waitFor();
    await expect.poll(() => shellClose.evaluate((button) => button === document.activeElement)).toBe(true);

    const composer = page.getByTestId("composer-message");
    await composer.focus();
    expect(await composer.evaluate((box) => box === document.activeElement)).toBe(true);
    release();

    const loaded = page.getByTestId("audit-drawer");
    await loaded.waitFor();
    expect(await composer.evaluate((box) => box === document.activeElement), "the chunk swap leaves focus in the composer").toBe(true);
    await page.keyboard.type("Draft text");
    expect(await composer.inputValue()).toBe("Draft text");

    await loaded.getByRole("button", { name: "Close the run record", exact: true }).click();
    await loaded.waitFor({ state: "hidden" });
    await expect.poll(() => opener.evaluate((button) => button === document.activeElement)).toBe(true);
    expect(watched.errors).toEqual([]);
    expect(watched.elsewhere).toEqual([]);
    expect(watched.violations).toEqual([]);
  } finally { release(); await watched.context.close(); }
}, 30_000);
