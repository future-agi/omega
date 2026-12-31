// A file of the page that does not come, end to end against the BUILT `omega dev`: omega dev was restarted in that second, or
// Studio was updated under the open page. The page stays, says what is missing, and Reload keeps what was typed.
import { rm } from "node:fs/promises";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";
import { emptyWorkspace } from "./l5-support.js";

describe.each(e2eEngines())("parts that do not load in %s (built omega dev)", (engine) => {
  const made: { readonly dir: string }[] = [];
  let shop: DevServer;
  let empty: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    const ws = await workspace(`parts-${engine}`);
    const none = await emptyWorkspace(`parts-empty-${engine}`);
    made.push(ws, none);
    shop = await startDev(ws.project, ws.env);
    empty = await startDev(none.project, none.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    for (const { dir } of made) await rm(dir, { recursive: true, force: true });
  });
  const opened = async () => {
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    return { context, page: await context.newPage() };
  };
  const CHUNKS = "**/assets/chunk-*.js*";
  /** The page that the server gives names another main file, as after an update. */
  const updated = (page: Page, dev: DevServer) =>
    page.route(new URL(dev.link).origin + "/", async (route) => {
      const answer = await route.fetch();
      const body = (await answer.text()).replace(
        /\/assets\/main-\w+\.js/gu,
        "/assets/main-NEWER123.js",
      );
      await route.fulfill({ response: answer, body });
    });

  it.each([
    ["did not load", false, "Start from a sample did not load. Reload"],
    ["was updated", true, "Studio was updated. Reload"],
  ])(
    "leaves one sentence in the part's place, the page around it, and Reload: %s",
    async (_name, newer, words) => {
      const { context, page } = await opened();
      try {
        // The address is read once for the page itself; the part's file is asked for as the empty project is drawn.
        let cut = 0;
        await page.route("**/assets/*.js*", async (route) => {
          const answer = await route.fetch();
          const text = await answer.text();
          if (text.includes('"start-sample"') && !/\/main-/u.test(route.request().url())) {
            cut += 1;
            await route.abort("connectionfailed");
          } else await route.fulfill({ response: answer, body: text });
        });
        await page.goto(empty.link);
        await page.waitForSelector('[data-testid="entries-home"]');
        if (newer) await updated(page, empty);
        const lost = page.locator('[data-testid="part-lost"]');
        await expect.poll(() => lost.textContent(), { timeout: 15_000 }).toBe(words);
        expect(cut).toBeGreaterThan(0);
        expect(await page.locator('[data-testid="entries-home"]').count()).toBe(1);
        await page.unrouteAll();
        await lost.locator("button").click();
        await page.waitForSelector('[data-testid="start-sample"]');
        expect(await lost.count()).toBe(0);
      } finally {
        await context.close();
      }
    },
    90_000,
  );

  it.each([
    ["router", '[data-testid="composer-message"]', "And the slow lane?"],
    ["nested", '[data-testid="run-input"]', '{"topic":"refunds","depth":3}'],
    ["checkout", '[data-field="/customer/name"]', "Nora"],
  ])(
    "has what was typed for %s after the Reload that an update asks for",
    async (entry, where, typed) => {
      const { context, page } = await opened();
      try {
        await page.goto(shop.link);
        await page.waitForSelector('[data-testid="entries-home"]');
        // The files of the sheets are gone from the server, as after an update.
        await page.route(CHUNKS, async (route) => {
          const answer = await route.fetch();
          const text = await answer.text();
          if (text.includes('"help-sheet"') && text.includes("help-entry-shortcuts"))
            await route.fulfill({ status: 404, body: "gone" });
          else await route.fulfill({ response: answer, body: text });
        });
        await page.goto(`${shop.link.split("#")[0]!}#/e/${entry}`);
        await page.locator(where).fill(typed);
        await page.locator('[data-testid="header-help"]').click();
        const reload = page.getByRole("button", { name: "Reload the page" });
        await reload.waitFor({ timeout: 20_000 });
        expect(await page.getByRole("dialog").innerText()).toContain(
          "What you have typed for an agent and not sent stays.",
        );
        await page.unrouteAll();
        await reload.click();
        await expect
          .poll(
            () =>
              page
                .locator(where)
                .inputValue({ timeout: 1_000 })
                .catch(() => ""),
            { timeout: 20_000 },
          )
          .toBe(typed);
      } finally {
        await context.close();
      }
    },
    90_000,
  );
});
