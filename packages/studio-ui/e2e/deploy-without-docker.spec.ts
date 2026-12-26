// Deploy on a computer without Docker, end to end against the BUILT `omega dev`: the window says it before the press, the
// press gives the same reason, and once a docker program is there the window is ready again. A stand-in program is used, so
// nothing is built.
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const MISSING =
  "Cannot deploy: Docker is not installed or not on PATH. Install Docker, then deploy again. Without Docker, omega serve runs the project.";

describe.each(e2eEngines())("Deploy without Docker in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`no-docker-${engine}`);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("says it before the press and after it, and a double click stays in the window", async () => {
    const docker = join(ws.dir, "stand-in-docker");
    const dev = await startDev(ws.project, { ...ws.env, OMEGA_DOCKER_BIN: docker });
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="entries-home"]');
      const sheet = page.locator('[aria-labelledby="deploy-title"]');
      const status = sheet.locator('[role="status"]').first();
      const press = sheet.locator('.deploy-actions [data-variant="primary"]');
      const open = () => page.locator('[data-testid="header-deploy"]').click();

      await open();
      await expect.poll(() => status.textContent(), { timeout: 20_000 }).toBe(MISSING);
      expect(await sheet.textContent()).not.toContain("Ready to deploy.");
      await press.click();
      await expect
        .poll(() => dev.stderr(), { timeout: 20_000 })
        .toContain("Studio Deploy: Docker is not installed");
      await expect.poll(() => status.textContent(), { timeout: 20_000 }).toBe(MISSING);

      // Docker is there now, but does not work: the failed step is named, and where the reason stands.
      await writeFile(docker, "#!/bin/sh\necho stand-in says no >&2\nexit 1\n");
      await chmod(docker, 0o755);
      await press.dblclick();
      await expect
        .poll(() => status.textContent(), { timeout: 60_000 })
        .toMatch(/^The deployment did not finish.*The terminal that runs omega dev says why\.$/u);
      expect(dev.stderr()).toContain("stand-in says no");
      expect(await page.locator('[role="dialog"]').count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 180_000);
});
