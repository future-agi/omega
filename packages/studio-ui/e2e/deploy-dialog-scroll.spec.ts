// Under omega serve for a project, Studio's Deploy dialog lists local deployments and scrolls inside the viewport at every size,
// keeping the action row ("Deployments…") reachable. Chromium at 390x844 and 1440x900 against the built `omega serve` on the Studio
// fixture project with 12 local deployments written through writeLocalRecord. Deterministic fixture evidence over the real read
// routes, with no Docker or live deploy.

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, REPO, artifactsDir, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";
import { fakeDocker } from "./fake-docker.js";

const VIEWPORTS = [{ width: 390, height: 844 }, { width: 1440, height: 900 }] as const;
const DEPLOYMENT_COUNT = 12;

type Revision = { revision: number; image: string; container: string; createdAt: string; status: "live" | "replaced" | "failed"; bundleSha256: string; contentSha256: string };
type RecordModule = {
  writeLocalRecord(root: string, record: Record<string, unknown>, generation: number): void;
  readLocalRecord(root: string, name: string): { generation?: number } | undefined;
};

/** Writes `count` local deployment records through the deploy code's record writer. */
async function seedDeployments(root: string, count: number): Promise<void> {
  const records = await import(path.join(REPO, "packages", "agent-server", "dist", "deploy", "local-record.js")) as RecordModule;
  for (let index = 1; index <= count; index += 1) {
    const label = String(index).padStart(2, "0");
    const name = `deploy-${label}`;
    const revision: Revision = {
      revision: 1,
      image: `omega-deploy-${name}:r1`,
      container: `omega-deploy-${name}-r1`,
      createdAt: `2026-11-29T09:${label}:00.000Z`,
      status: "live",
      bundleSha256: "1".repeat(64),
      contentSha256: "c".repeat(64)
    };
    const generation = records.readLocalRecord(root, name)?.generation ?? 0;
    records.writeLocalRecord(root, {
      schema: "omega-local-deployment/1",
      name,
      prefix: "omega-deploy",
      port: 18800 + index,
      volume: `omega-deploy-${name}-data`,
      studio: true,
      current: 1,
      revisions: [revision]
    }, generation);
  }
}

/** Opens the Deploy dialog (the header's button, or the ☰ menu's item on a phone). */
async function openDeploy(page: Page, phone: boolean): Promise<void> {
  if (phone) {
    await page.locator('[data-testid="header-menu"]').click();
    await page.locator('[data-testid="header-menu-deploy"]').click();
  } else {
    await page.locator('[data-testid="header-deploy"]').click();
  }
  await page.locator('[role="dialog"][aria-labelledby="deploy-title"]').waitFor();
}

describe("Deploy dialog scrolling under omega serve", () => {
  let serve: ChildProcess | undefined;
  let url = "";
  let token = "";
  let ws: Awaited<ReturnType<typeof workspace>>;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("deploy-dialog-scroll");
    await seedDeployments(ws.project, DEPLOYMENT_COUNT);
    const tokenFile = path.join(ws.dir, "serve-token");
    serve = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
      // omega serve asks Docker whether a live record's container runs: a fake answers running, so the live rows read live.
      cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox"), OMEGA_DOCKER_BIN: fakeDocker(ws.dir).binary }), stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    serve.stderr!.on("data", (chunk) => { out += String(chunk); });
    await new Promise<void>((resolve, reject) => {
      serve!.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) { url = found[1]!; resolve(); } });
      serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
    });
    token = readFileSync(tokenFile, "utf8").trim();
    browser = await launchEngine("chromium", ws.env);
  }, 180_000);

  afterAll(async () => {
    if (serve?.pid !== undefined) serve.kill("SIGTERM");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("lists all 12 seeded local deployments from the read route", async () => {
    const response = await fetch(`${url}/studio/v1/deployments`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const list = await response.json() as Array<{ name: string }>;
    expect(list).toHaveLength(DEPLOYMENT_COUNT);
  });

  for (const viewport of VIEWPORTS) {
    const phone = viewport.width < 600;
    it(`scrolls the Deploy dialog to Deployments… and opens the Deployments sheet at ${viewport.width}x${viewport.height}`, async () => {
      const watched = await watchedContext(browser, { viewport, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
      try {
        const page = await watched.context.newPage();
        await page.goto(`${url}/#t=${token}`);
        await page.waitForSelector('[data-testid="header"]');
        await openDeploy(page, phone);
        const dialog = page.locator('[role="dialog"][aria-labelledby="deploy-title"]');
        const rows = dialog.locator('[data-testid="deploy-local-deployment-row"]');
        await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(DEPLOYMENT_COUNT);

        const dialogBox = await dialog.boundingBox();
        expect(dialogBox).not.toBeNull();
        expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
        expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(viewport.width + 0.5);
        expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
        expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(viewport.height + 0.5);

        const close = dialog.getByRole("button", { name: "Close", exact: true });
        await expect.poll(() => close.evaluate((node) => node === document.activeElement), { timeout: 5_000 }).toBe(true);

        const entry = dialog.locator('[data-testid="deploy-deployments"]');
        expect(await entry.textContent()).toBe("Deployments…");
        // The 12 rows overflow the dialog's body, so reaching the entry takes a scroll inside it.
        const scroller = dialog.locator(".deploy-content");
        expect(await scroller.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
        const before = await entry.boundingBox();
        const scrollerBox = await scroller.boundingBox();
        expect(before).not.toBeNull();
        expect(scrollerBox).not.toBeNull();
        expect(before!.y + before!.height).toBeGreaterThan(scrollerBox!.y + scrollerBox!.height);
        await entry.scrollIntoViewIfNeeded();
        expect(await scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);

        const entryBox = await entry.boundingBox();
        expect(entryBox).not.toBeNull();
        expect(entryBox!.y).toBeGreaterThanOrEqual(0);
        expect(entryBox!.y + entryBox!.height).toBeLessThanOrEqual(viewport.height + 0.5);

        const closeBox = await close.boundingBox();
        expect(closeBox).not.toBeNull();
        expect(closeBox!.y).toBeGreaterThanOrEqual(0);
        expect(closeBox!.y + closeBox!.height).toBeLessThanOrEqual(viewport.height + 0.5);

        await entry.click();
        const sheet = page.locator('[data-testid="deployments-sheet"]');
        await sheet.waitFor();
        expect(await page.locator("#deployments-title").textContent()).toBe("Deployments");
        await expect.poll(() => sheet.locator('[data-testid="deployment-row"]').count(), { timeout: 15_000 }).toBe(DEPLOYMENT_COUNT);

        await page.screenshot({ path: path.join(artifactsDir(), `deploy-dialog-scroll-${viewport.width}x${viewport.height}.png`) });
        expect(watched.errors).toEqual([]);
        expect(watched.violations).toEqual([]);
        expect(watched.elsewhere).toEqual([]);
      } finally { await watched.context.close(); }
    }, 120_000);
  }
});
