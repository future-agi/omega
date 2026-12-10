// Browser Back with an overlay open closes the overlay and keeps the app where it was: the caller chip's popover at 1440 x 900 and
// the header's ☰ menu at 390 x 844 (touch). Each keeps one history entry while it is open (use-back-closes.ts); Back takes it off and
// the page stays on its own address, and Escape takes it back off too, so opening and closing again and again leaves history as it was.
// Chromium, the built `omega serve` running the Studio fixture project with a policy file that names the viewer; deterministic
// (keyless function models, nothing is run or deployed).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const VIEWER_KEY = "sk-vera-0005";
const POLICY = `
const users = {
  "Bearer ${VIEWER_KEY}": { kind: "user", id: "u_vera", attributes: { name: "Vera Viewer", role: "viewer" } }
};
export const auth = {
  authenticate: ({ headers }) => (typeof headers.authorization === "string" ? users[headers.authorization] : undefined),
  auth: {
    "*": (request) => {
      if (["read", "search", "stream"].includes(request.action)) return { allow: true };
      return { allow: false, status: 403, reason: "Viewers can look but not change anything. Ask a project editor." };
    }
  }
};
`;

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("caller-back-closes");
  const manifestFile = path.join(ws.project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  writeFileSync(path.join(ws.project, "auth.mjs"), POLICY);
  const tokenFile = path.join(ws.dir, "serve-token");
  serve = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") }), stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  serve.stderr!.on("data", (chunk) => { out += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    serve!.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) { url = found[1]!; resolve(); } });
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
  });
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

/** Signs the viewer in through the link's fragment and waits for Home with its header settled. */
async function signIn(page: Page): Promise<void> {
  await page.goto(`${url}/#t=${VIEWER_KEY}`);
  await page.waitForSelector('[data-testid="caller-chip"]');
  await page.waitForSelector('[data-testid="header"] .header-schedules', { state: "attached" });
}

/** Whether the current history entry is the one an open overlay added. */
const overlayEntry = (page: Page) => page.evaluate(() => {
  const state: unknown = window.history.state;
  return typeof state === "object" && state !== null && Object.hasOwn(state, "omegaPanel");
});
const waitForEntry = (page: Page, present: boolean) => page.waitForFunction((want) => {
  const state: unknown = window.history.state;
  return (typeof state === "object" && state !== null && Object.hasOwn(state, "omegaPanel")) === want;
}, present);
const where = (page: Page) => page.evaluate(() => ({ origin: window.location.origin, hash: window.location.hash, length: window.history.length }));

describe("browser Back with an overlay open", () => {
  it("at 1440 x 900, Back closes the caller popover and the page stays in the app where it was; Escape leaves history as it was", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await signIn(page);
      const before = await where(page);
      await page.locator('[data-testid="caller-chip"]').click();
      await page.waitForSelector('[data-testid="caller-popover"]');
      await waitForEntry(page, true);
      await page.goBack();
      await page.waitForSelector('[data-testid="caller-popover"]', { state: "detached" });
      const after = await where(page);
      expect(after.origin, "Back stayed in the app").toBe(before.origin);
      expect(after.hash, "Back left the page where it was").toBe(before.hash);
      expect(await page.locator('[data-testid="caller-chip"]').isVisible()).toBe(true);
      for (let time = 0; time < 3; time += 1) {
        await page.locator('[data-testid="caller-chip"]').click();
        await page.waitForSelector('[data-testid="caller-popover"]');
        await waitForEntry(page, true);
        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="caller-popover"]', { state: "detached" });
        await waitForEntry(page, false);
      }
      await page.waitForTimeout(300);
      const settled = await where(page);
      expect(settled.hash).toBe(before.hash);
      expect(settled.length, "opening and closing added no history").toBeLessThanOrEqual(before.length + 1);
      expect(await overlayEntry(page)).toBe(false);
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 90_000);

  it("at 390 x 844, Back closes the ☰ menu and the page stays in the app where it was; Escape leaves history as it was", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await signIn(page);
      const before = await where(page);
      const menu = page.locator('[data-testid="header-menu"]');
      await menu.click();
      await page.waitForSelector('[data-testid="header-menu"][aria-expanded="true"]');
      await waitForEntry(page, true);
      await page.goBack();
      await page.waitForSelector('[data-testid="header-menu"][aria-expanded="false"]');
      const after = await where(page);
      expect(after.origin, "Back stayed in the app").toBe(before.origin);
      expect(after.hash, "Back left the page where it was").toBe(before.hash);
      expect(await page.locator('[data-testid="projects-link"]').isVisible(), "the menu's list is closed").toBe(false);
      for (let time = 0; time < 3; time += 1) {
        await menu.click();
        await page.waitForSelector('[data-testid="header-menu"][aria-expanded="true"]');
        await waitForEntry(page, true);
        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="header-menu"][aria-expanded="false"]');
        await waitForEntry(page, false);
      }
      await page.waitForTimeout(300);
      const settled = await where(page);
      expect(settled.hash).toBe(before.hash);
      expect(settled.length, "opening and closing added no history").toBeLessThanOrEqual(before.length + 1);
      // A choice in the menu keeps its own navigation: Runs opens and the menu is closed.
      await menu.click();
      await waitForEntry(page, true);
      await page.locator('[data-testid="runs-open"]').click();
      await page.waitForFunction(() => window.location.hash.startsWith("#/runs"));
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => window.location.hash)).toMatch(/^#\/runs/);
      expect(await menu.getAttribute("aria-expanded")).toBe("false");
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 90_000);
});
