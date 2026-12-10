// On a phone (390x844, touch), the key card's field and Open are 44 px targets with 16 px text (no zoom on focus), and a
// Show control reveals and hides what was pasted: behind omega serve (its server token) and on omega dev (its Studio key).
// Chromium, the built omega serve and omega dev on the Studio fixture project; deterministic.

import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, launchEngine, omegaDevEnv, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let serve: ChildProcess | undefined;
let serveUrl = "";
let dev: DevServer;
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("tt6-key-field-phone");
  serve = spawn(process.execPath, [CLI, "serve", "--port", "0", "--token-file", ".omega/serve/token", "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv(ws.env), stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  serve.stderr!.on("data", (chunk) => { out += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    serve!.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) { serveUrl = found[1]!; resolve(); } });
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
  });
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  dev?.child.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const box = (page: Page, selector: string) => page.locator(selector).evaluate((element) => {
  const rect = element.getBoundingClientRect();
  return { height: rect.height, font: parseFloat(getComputedStyle(element).fontSize) };
});

describe.each([{ name: "omega serve", url: () => serveUrl }, { name: "omega dev", url: () => dev.url }])("the key card on a phone, $name", ({ url }) => {
  it("field and Open are 44 px with 16 px text, and Show reveals and hides the paste", async () => {
    const { context } = await watchedContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    await page.goto(`${url()}/`);
    const gate = page.locator('[data-testid="gate"]');
    await expect.poll(() => gate.getAttribute("data-gate"), { timeout: 30_000 }).toBe("no-token");
    const field = await box(page, '[data-testid="gate-key"]');
    expect(field.height, "field height").toBeGreaterThanOrEqual(44);
    expect(field.font, "field text size").toBeGreaterThanOrEqual(16);
    expect((await box(page, '[data-testid="gate-primary"]')).height, "Open height").toBeGreaterThanOrEqual(44);
    const show = page.locator('[data-testid="gate-key-show"]');
    expect(await show.count(), "a show/hide control").toBe(1);
    expect((await box(page, '[data-testid="gate-key-show"]')).height, "show/hide height").toBeGreaterThanOrEqual(44);
    const input = page.locator('[data-testid="gate-key"]');
    await input.fill("pasted-value");
    expect(await input.getAttribute("type")).toBe("password");
    await show.tap();
    expect(await input.getAttribute("type")).toBe("text");
    expect(await show.getAttribute("aria-pressed")).toBe("true");
    await show.tap();
    expect(await input.getAttribute("type")).toBe("password");
    const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scroll, "no sideways scroll").toBeLessThanOrEqual(390);
    await context.close();
  }, 120_000);
});
