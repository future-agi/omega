// The first tests of an agent, a test run that is stopped, and a turn as code, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES
// picks one per run) against the built `omega dev` and its real worker on the Studio fixture project. The model of `router`
// is scripted and answers after 1.5 s, so a test run goes on long enough to be stopped.

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  openEntry,
  STUDIO_SELECTORS as S,
  turnAction,
  waitForRunStatus,
} from "../src/testing/page-objects.js";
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
const ROWS = ["Which lane?", "Is it busy?", "Any detours?"]
  .map((question) => JSON.stringify({ input: { question } }))
  .join("\n");

describe.each(e2eEngines())(
  "the first tests, Stop and Copy as code in %s",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let watched: WatchedContext;
    let page: Page;

    beforeAll(async () => {
      ws = await workspace(`first-tests-${engine}`);
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine(engine, ws.env);
      watched = await watchedContext(browser);
      page = await watched.context.newPage();
      page.setDefaultTimeout(20_000);
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "router");
      await page.locator(S.field("/question")).fill("Which lane?");
      await page.locator(S.runSubmit).click();
      await waitForRunStatus(page, "succeeded");
    }, 180_000);

    afterAll(async () => {
      dev?.child.kill("SIGKILL");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    }, 60_000);

    // WebKit reports the style element of a screenshot as a violation of the page's policy, so it takes none.
    const shot = async (name: string) => {
      if (engine === "webkit") return;
      mkdirSync(artifactsDir(), { recursive: true });
      await page.screenshot({
        path: path.join(artifactsDir(), `first-tests-${name}-${engine}.png`),
      });
    };
    /** The page's elements that make it wider than the window. */
    const wide = () =>
      page.evaluate(() =>
        document.documentElement.scrollWidth <= window.innerWidth + 1
          ? []
          : [...document.querySelectorAll("body *")]
              .filter((item) => item.getBoundingClientRect().right > window.innerWidth + 1)
              .slice(0, 6)
              .map(
                (item) => `${item.tagName} ${item.className} ${item.getAttribute("data-testid")}`,
              ),
      );

    it("an agent without a test set offers Tests…, and a file of tests can be its first ones", async () => {
      await turnAction(page, "tests");
      await page.locator(at("tests-first")).waitFor();
      expect(await page.locator(at("tests-first-name")).innerText()).toContain("router.jsonl");
      await page.locator(at("dataset-import-open")).click();
      await page.locator(at("dataset-import-text")).fill(ROWS);
      await shot("import");
      await page.setViewportSize({ width: 390, height: 844 });
      // What stands out of the window, by name: nothing.
      await expect.poll(wide, { timeout: 5_000 }).toEqual([]);
      await shot("import-390");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator(at("dataset-import-save")).click();
      await page.locator(at("dataset-row")).nth(2).waitFor();
      expect(await page.locator(at("dataset-row")).count()).toBe(3);
      expect((await dev.api("/studio/v1/datasets/router")).rows).toHaveLength(3);
    }, 90_000);

    it("the first tests of one agent are not another one's, and a file that names no agent asks whose it is", async () => {
      await page.locator(at("experiment-repetitions")).fill("10");
      await expect
        .poll(() => page.locator(at("experiment-about")).innerText())
        .toContain("each of the 3 tests to the agent 10 times: 30 runs");
      await page.locator(at("datasets-sheet-close")).click();
      await dev.api("/studio/v1/datasets/by-hand/rows", { input: { question: "Whose am I?" } });
      const other = await watched.context.newPage();
      await other.goto(dev.link);
      await other.waitForSelector(at("studio"));
      await other.evaluate(() => {
        window.location.hash = "#/e/slow-steps";
      });
      await other.locator(at("story-action-tests")).click();
      await other.locator(at("tests-first")).waitFor();
      await other.locator(at("dataset-choice")).first().waitFor();
      expect(await other.locator(at("dataset-choice")).allInnerTexts()).toEqual([
        expect.stringContaining("by-hand"),
      ]);
      expect(await other.locator(at("tests-first-name")).innerText()).toContain("slow-steps.jsonl");
      expect(await other.locator(at("experiment-start")).count()).toBe(0);
      await other.locator(at("dataset-choice")).click();
      await other.locator(at("dataset-claim")).waitFor();
      // Asked before the tests, where it is seen without scrolling.
      expect((await other.locator(at("dataset-claim")).boundingBox())!.y).toBeLessThan(
        (await other.locator(at("dataset-rows")).boundingBox())!.y,
      );
      expect(await other.locator(at("experiment-start")).count()).toBe(0);
      if (engine !== "webkit")
        await other.screenshot({
          path: path.join(artifactsDir(), `first-tests-nobodys-${engine}.png`),
        });
      await other.locator(at("dataset-claim")).click();
      await other.locator(at("experiment-start")).waitFor();
      await other.locator(at("tests-own")).click();
      await other.locator(at("tests-first")).waitFor();
      await other.close();
      await turnAction(page, "tests");
      await page.locator(at("dataset-row")).nth(2).waitFor();
    }, 90_000);

    it("a test run that goes on can be stopped, and nothing of it runs on", async () => {
      await page.locator(at("experiment-repetitions")).fill("10");
      await page.locator(at("experiment-start")).click();
      await page.locator(`${at("experiment")}[data-status="running"]`).waitFor();
      const id = await page.locator(at("experiment")).getAttribute("data-experiment-id");
      // Nobody has to look for it: the sheet was scrolled to Start.
      await expect
        .poll(() =>
          page.locator(at("experiment-stop")).evaluate((button) => {
            const own = button.getBoundingClientRect();
            return (
              document.elementFromPoint(own.x + own.width / 2, own.y + own.height / 2) === button
            );
          }),
        )
        .toBe(true);
      await shot("running");
      await page.locator(at("experiment-stop")).click();
      await page.locator(`${at("experiment")}[data-status="cancelled"]`).waitFor();
      await page.locator(`${at("experiment-stopping")}:has-text("Stopped.")`).waitFor();
      expect(await page.locator(at("experiment-stop")).count()).toBe(0);
      // Fewer than all: the page counts the tests with a score, and says nothing in the server's own words.
      expect(await page.locator(at("experiment-done")).innerText()).toMatch(/^[0-9] of 30 scored$/);
      expect(await page.locator(at("experiment")).innerText()).not.toMatch(/Experiment|this row/);
      await shot("stopped");
      const stopped = await dev.api(`/studio/v1/experiments/${id}`);
      expect(stopped).toMatchObject({ status: "cancelled", total: 30 });
      expect(
        stopped.results.filter((item: { status: string }) =>
          ["pending", "running"].includes(item.status),
        ),
      ).toEqual([]);
      await page.locator(at("datasets-sheet-close")).click();
    }, 90_000);

    it("a workflow's turn can be copied as code, with the input it had", async () => {
      await turnAction(page, "copy-as-code");
      const sheet = page.getByRole("dialog", { name: "Copy as code" });
      await sheet.waitFor();
      const code = await sheet.locator("pre").first().innerText();
      expect(code).toContain('"entry": "router"');
      expect(code).toContain("Which lane?");
      expect(code).toContain("$OMEGA_TOKEN");
      await shot("code");
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    }, 60_000);
  },
);
