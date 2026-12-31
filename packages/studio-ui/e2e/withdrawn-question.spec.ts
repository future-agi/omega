// An agent waits for a yes and a file is saved, end to end against the BUILT `omega dev`: the start page counts down, then says that
// the question was withdrawn and why, also on a page opened later and after omega dev was stopped and started; the row opens the
// conversation, and goes once the turn was run again.
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const ROW = '[data-testid="home-withdrawn-row"]';

describe.each(e2eEngines())("a question that a save withdrew in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let env: NodeJS.ProcessEnv;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`withdrawn-${engine}`);
    env = { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") };
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });
  /** The agent asks before it writes a file. */
  const ask = async (dev: DevServer, name: string) => {
    const thread = (await dev.api("/studio/v1/threads", {
      entryId: "support-tools",
      name,
    })) as { id: string };
    void dev
      .api(`/studio/v1/threads/${thread.id}/runs`, { input: { file: "a.txt", note: "hello" } })
      .catch(() => undefined);
  };
  const text = async (page: Page, what: string) =>
    ((await page.locator(what).first().textContent()) ?? "").replace(/\s+/gu, " ");

  it("says so with the reason, and where to ask again", async () => {
    let dev = await startDev(ws.project, env);
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="entries-home"]');
      await ask(dev, "Note for the desk");
      await page.locator('[data-testid="home-waiting-row"]').waitFor();
      expect(await page.locator(ROW).count()).toBe(0);
      const router = path.join(ws.project, "entries", "router.ts");
      writeFileSync(router, `${readFileSync(router, "utf8")}\n// saved\n`);
      await page.locator('[data-testid="reload-let-finish"]').waitFor();
      await page.locator(ROW).waitFor();
      expect(await page.locator('[data-testid="home-waiting-row"]').count()).toBe(0);
      expect(await text(page, '[data-testid="home-waiting"]')).toMatch(
        /^Withdrawn questions.*had asked to run write_file.*Note for the desk.*Withdrawn: your code reloaded/u,
      );
      await page.screenshot({ path: path.join(artifactsDir(), `withdrawn-1440-${engine}.png`) });

      // A page that did not see it happen.
      await page.reload();
      await page.locator(ROW).waitFor();
      await page.locator(ROW).click();
      await page.locator('[data-testid="run-action"]').first().click();
      const confirm = page.locator('[data-testid="continue-again-confirm"]');
      await confirm.or(page.locator('[data-testid="decision-card"]')).first().waitFor();
      if ((await confirm.count()) > 0) await confirm.click();
      await page.evaluate(() => {
        window.location.hash = "#/";
      });
      await page.locator('[data-testid="home-waiting-row"]').waitFor();
      expect(await page.locator(ROW).count()).toBe(0);

      // omega dev is stopped while it waits, and started again.
      dev.child.kill("SIGINT");
      await dev.exited;
      dev = await startDev(ws.project, env, dev.port);
      await page.goto("about:blank");
      await page.goto(dev.link);
      await page.locator(ROW).waitFor();
      expect(await text(page, ROW)).toContain("Withdrawn: omega dev stopped");
    } finally {
      await context.close();
    }
  }, 180_000);
});
