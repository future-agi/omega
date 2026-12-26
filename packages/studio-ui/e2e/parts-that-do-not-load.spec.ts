// A file of the page that does not come, end to end against the BUILT `omega dev`: omega dev was restarted in that second, or
// Studio was updated under the open page. The page stays with what was typed, says what is missing, and Reload keeps the words.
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

describe.each(e2eEngines())("parts that do not load in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`parts-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const box = (page: Page) => page.locator('[data-testid="composer-message"]');
  /** A turn whose parts that load after it are cut off, and `open`, the button that asks for one of them. */
  const cutOff = async (open: string, updated = false) => {
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    await page.goto(`${dev.link.split("#")[0]!}#/e/router`);
    await box(page).fill("Which lane?");
    let cut = 0;
    await page.route("**/assets/chunk-*.js*", async (route) => {
      cut += 1;
      await route.abort("connectionfailed");
    });
    if (updated)
      await page.route(new URL(dev.link).origin + "/", async (route) => {
        const answer = await route.fetch();
        await route.fulfill({
          response: answer,
          body: (await answer.text()).replace(
            /\/assets\/main-\w+\.js/gu,
            "/assets/main-NEWER123.js",
          ),
        });
      });
    await box(page).press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', {
      timeout: 30_000,
    });
    await box(page).fill("And the slow lane?");
    await page.locator(open).first().click();
    await page.waitForSelector('[data-testid="part-lost"]');
    expect(cut).toBeGreaterThan(0);
    return { context, page };
  };

  it("keeps the page and what was typed, says what is missing, and has the words after Reload", async () => {
    const { context, page } = await cutOff('[data-testid="header-help"]');
    try {
      const lost = page.locator('[data-testid="part-lost"]', { hasText: "Help" });
      expect(await lost.textContent()).toBe("Help did not load. Reload");
      expect(await page.locator('[data-testid="studio"]').count()).toBe(1);
      expect(await page.locator('[data-testid="turn"]').last().textContent()).toContain(
        "Which lane?",
      );
      expect(await box(page).inputValue()).toBe("And the slow lane?");
      await page.unroute("**/assets/chunk-*.js*");
      await lost.locator("button").click();
      await expect
        .poll(
          () =>
            box(page)
              .inputValue()
              .catch(() => ""),
          { timeout: 20_000 },
        )
        .toBe("And the slow lane?");
      await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]');
      expect(await page.locator('[data-testid="part-lost"]').count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 90_000);

  it.each([
    ["nested", '[data-testid="run-input"]', '{"topic":"refunds","depth":3}'],
    ["checkout", '[data-field="/customer/name"]', "Nora"],
  ])(
    "has what was typed for %s after Reload: JSON, and a form's field",
    async (entry, where, typed) => {
      const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="entries-home"]');
        await page.goto(`${dev.link.split("#")[0]!}#/e/${entry}`);
        await page.locator(where).fill(typed);
        await page.route("**/assets/chunk-*.js*", (route) => route.abort("connectionfailed"));
        await page.locator('[data-testid="header-help"]').click();
        await page.waitForSelector('[data-testid="part-lost"]');
        await page.unroute("**/assets/chunk-*.js*");
        await page.locator('[data-testid="part-reload"]').first().click();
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

  it("says that Studio was updated when it was", async () => {
    const { context, page } = await cutOff('a[href="#/projects"]', true);
    try {
      await expect
        .poll(() => page.locator('[data-testid="part-lost"]').first().textContent())
        .toBe("Studio was updated. Reload");
      expect(await page.locator('[data-testid="header-help"]').count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 90_000);
});
