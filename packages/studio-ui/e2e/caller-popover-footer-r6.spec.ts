// The caller popover fits the window, and its footer (Use a different key, Sign out, Close) is whole on screen without scrolling,
// however long the lists above it are: at 1440 x 900 and at 390 x 844 (touch). The caller is a viewer (every change refused, so
// "You can't" lists every ability), the longest popover there is. Chromium, the built `omega serve` running the Studio fixture
// project with a policy file that names the caller and refuses every write; deterministic (keyless function models).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const APP_KEY = "sk-sam-0001";
const POLICY = `
const users = { "Bearer ${APP_KEY}": { kind: "user", id: "sam", attributes: { name: "Sam Rivera" } } };
export const auth = {
  authenticate: ({ headers }) => (typeof headers.authorization === "string" ? users[headers.authorization] : undefined),
  auth: {
    "*": (request) => ["read", "search", "stream"].includes(request.action) ? { allow: true } : { allow: false, status: 403, reason: "Viewers can only read." }
  }
};
`;

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("caller-popover-footer");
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
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}`)));
  });
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const SIZES = [
  { name: "1440 x 900", viewport: { width: 1440, height: 900 }, touch: false },
  { name: "390 x 844", viewport: { width: 390, height: 844 }, touch: true }
] as const;

describe("the caller popover's footer is whole on screen without scrolling", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, Use a different key, Sign out and Close sit inside the popover and the window, with nothing scrolled`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await page.goto(`${url}/#t=${APP_KEY}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        await page.locator('[data-testid="caller-chip"]').click();
        await page.waitForSelector('[data-testid="caller-popover-footer"]');
        // The viewer's lists are long: every ability is under "You can't" (behind the popover's disclosure, opened here).
        await page.locator('[data-testid="caller-abilities"] > summary').click();
        await page.waitForSelector('[data-testid="caller-refused"] li');
        const seen = await page.evaluate(() => {
          const box = (element: Element) => { const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right }; };
          const popover = document.querySelector('[data-testid="caller-popover"]')!;
          const body = document.querySelector('[data-testid="caller-popover-body"]')!;
          const buttons = [...document.querySelectorAll('[data-testid="caller-popover-footer"] button')];
          return {
            window: { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth },
            popover: box(popover),
            buttons: buttons.map((button) => ({ words: button.textContent ?? "", box: box(button) })),
            scrolled: { page: window.scrollY, body: body.scrollTop, popover: popover.scrollTop },
            refusedRows: document.querySelectorAll('[data-testid="caller-refused"] li').length
          };
        });
        expect(seen.refusedRows, "a long You can't list").toBeGreaterThan(8);
        expect(seen.scrolled, "nothing scrolled").toEqual({ page: 0, body: 0, popover: 0 });
        expect(seen.buttons.map((button) => button.words)).toEqual(["Use a different key", "Sign out", "Close"]);
        const inside = (inner: { top: number; bottom: number; left: number; right: number }, outer: typeof inner) =>
          inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5 && inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
        expect(inside(seen.popover, seen.window), `the popover ${JSON.stringify(seen.popover)} is inside the window ${JSON.stringify(seen.window)}`).toBe(true);
        for (const button of seen.buttons) {
          expect(inside(button.box, seen.popover), `${button.words} ${JSON.stringify(button.box)} is inside the popover ${JSON.stringify(seen.popover)}`).toBe(true);
          expect(inside(button.box, seen.window), `${button.words} is inside the window`).toBe(true);
          expect(button.box.bottom - button.box.top, `${button.words} has height`).toBeGreaterThan(0);
        }
        // Esc still closes it.
        await page.locator('[data-testid="caller-popover-footer"] button', { hasText: "Close" }).focus();
        await page.keyboard.press("Escape");
        expect(await page.locator('[data-testid="caller-popover"]').count()).toBe(0);
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});
