// The Tests sheet at phone width and opened from the header's link, and test runs followed while the sheet stays open, in Chromium,
// Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the built `omega dev` and its real worker on the Studio
// fixture project (`router`: a scripted model; `review-gate`: no model, it asks a person every time).

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  type EngineName,
  launchEngine,
  startDev,
  type WatchedContext,
  watchedContext,
  workspace,
} from "./harness.js";

const at = (id: string) => `[data-testid="${id}"]`;
const LONG =
  "Which lane is the right one for a parcel that has to be there before noon, weighs more than thirty kilograms and goes to an island with one ferry a day?";

describe.each(e2eEngines())("the Tests sheet in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;

  beforeAll(async () => {
    ws = await workspace(`tests-sheet-${engine}`);
    dev = await startDev(ws.project, ws.env);
    for (const question of [LONG, "Is it busy?"])
      await dev.api("/studio/v1/datasets/router/rows", { input: { question }, split: "smoke" });
    for (const question of ["One?", "Two?"])
      await dev.api("/studio/v1/datasets/review-gate/rows", { input: { question } });
    browser = await launchEngine(engine, ws.env);
    watched = await watchedContext(browser);
    page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
  }, 180_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const shot = async (name: string) => {
    if (engine === "webkit") return;
    mkdirSync(artifactsDir(), { recursive: true });
    await page.screenshot({ path: path.join(artifactsDir(), `tests-sheet-${name}-${engine}.png`) });
  };
  const openTests = async (entry: string) => {
    await page.evaluate((id) => {
      window.location.hash = `#/e/${id}`;
    }, entry);
    await page.locator(at("story-action-tests")).click();
    await page.locator(at("dataset-row")).first().waitFor();
  };
  const width = async (selector: string) =>
    (await page.locator(selector).first().boundingBox())!.width;

  it("a test with a split is read and edited at 390 px", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openTests("router");
    expect(await page.locator(at("dataset-row-split-label")).first().innerText()).toBe(
      "Split smoke",
    );
    await shot("390");
    expect(await width(at("dataset-row-input"))).toBeGreaterThan(200);
    await page.locator(at("dataset-row-edit")).first().click();
    await page.locator(at("dataset-row-editor")).waitFor();
    await shot("390-edit");
    expect(await width(at("dataset-row-editor"))).toBeGreaterThan(200);
    await page.locator(at("dataset-row-edit-cancel")).click();
    await page.setViewportSize({ width: 1440, height: 900 });
  }, 90_000);

  it("the open list follows a test run to its end, with the time it started", async () => {
    await page.locator(at("experiment-start")).click();
    await page.locator(at("experiment-back")).click();
    const row = page.locator(at("experiment-row")).first();
    await row.waitFor();
    expect(await row.innerText()).toContain("running");
    expect(await row.locator(at("experiment-row-started")).innerText()).toMatch(
      /^\d{1,2}:\d{2}\s[AP]M$/,
    );
    await expect.poll(() => row.innerText(), { timeout: 30_000 }).toContain("2 of 2 · mean 1.00");
    await shot("list");
    await page.locator(at("datasets-sheet-close")).click();
  }, 90_000);

  it("opened from the header's link, a long test wraps and is not cut", async () => {
    await page.locator(at("experiment-progress-open")).click();
    await page.locator(at("experiment-back")).click();
    const input = page.locator(at("dataset-row-input")).first();
    await input.waitFor();
    await shot("from-link");
    expect(await input.innerText()).toContain("one ferry a day?");
    expect(
      await input.evaluate((item) => {
        const words = document.createRange();
        words.selectNodeContents(item);
        const text = words.getBoundingClientRect();
        const row = item.closest("li")!.getBoundingClientRect();
        return text.right <= row.right && text.height > 30;
      }),
    ).toBe(true);
    await page.locator(at("datasets-sheet-close")).click();
  }, 60_000);

  it("tests that ask a person all start, and the test run says that it waits", async () => {
    await openTests("review-gate");
    await page.locator(at("experiment-start")).click();
    await expect
      .poll(() => page.locator(at("experiment-status")).innerText(), { timeout: 20_000 })
      .toBe("Waiting for you");
    expect(await page.locator(at("experiment-waiting")).innerText()).toBe("2 wait for you");
    await shot("waiting");
    await page.locator(at("experiment-stop")).click();
    await page.locator(`${at("experiment")}[data-status="cancelled"]`).waitFor();
    expect(await page.locator(at("experiment-done")).innerText()).toBe("0 of 2 scored");
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  }, 60_000);
});
