// A key link opened in a tab already signed in behind omega serve never switches the tab's key on its own: the key leaves the
// address bar at once, the tab stays signed in as before (chip and stored key unchanged), and the page asks "Sign in as <caller>
// on <host>?" with both identities; only Switch changes the key. A link whose key the server refuses switches nothing and says so.
// Chromium, the built `omega serve` running the Studio fixture project with a policy file that maps two app keys to two users;
// deterministic (keyless function models).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const ADA = "sk-ada-0001";
const EVE = "sk-eve-0666";
const POLICY = `
const users = {
  "Bearer ${ADA}": { kind: "user", id: "ada", attributes: { name: "Ada Lovelace" } },
  "Bearer ${EVE}": { kind: "user", id: "eve", attributes: { name: "Eve Mallory" } }
};
export const auth = {
  authenticate: ({ headers }) => (typeof headers.authorization === "string" ? users[headers.authorization] : undefined),
  auth: {}
};
`;

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("key-link-confirm");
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

/** Which key this tab's storage holds and whether a key is in the address bar (booleans only: no key is read back out). */
const held = (page: Page) => page.evaluate(([ada, eve]) => {
  const values = Object.keys(sessionStorage).map((name) => sessionStorage.getItem(name));
  return { ada: values.includes(ada!), eve: values.includes(eve!), address: location.href.includes(ada!) || location.href.includes(eve!) };
}, [ADA, EVE]);
/** The text of the element with test id `id` (compared inside an assertion labelled with the test id, so no page text is printed). */
const text = async (page: Page, id: string) => (await page.locator(`[data-testid="${id}"]`).textContent()) ?? "";
const chipSays = async (page: Page, name: string) => (await text(page, "caller-chip")).includes(name);

describe("a key link in a tab already signed in behind omega serve", () => {
  it("asks before switching: Cancel keeps the sign-in, Switch changes it, and a refused link's key switches nothing", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 800 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await page.goto(`${url}/#t=${ADA}`);
      await page.waitForSelector('[data-testid="caller-chip"]');
      expect(await chipSays(page, "Ada Lovelace"), "caller-chip").toBe(true);

      // Pasted into the address bar of this tab (a fragment-only navigation): out of the address bar at once, not used, asked about.
      await page.evaluate((key) => { location.hash = `#t=${key}&/`; }, EVE);
      await page.waitForSelector('[data-testid="link-offer"]');
      expect(await held(page)).toEqual({ ada: true, eve: false, address: false });
      expect(await chipSays(page, "Ada Lovelace"), "caller-chip").toBe(true);
      const host = new URL(url).host;
      expect((await page.locator("#link-offer-title").textContent()) === `Sign in as Eve Mallory on ${host}?`, "link-offer-title").toBe(true);
      expect(await text(page, "link-offer-current") === "Ada Lovelace (user ada)", "link-offer-current").toBe(true);
      expect(await text(page, "link-offer-next") === "Eve Mallory (user eve)", "link-offer-next").toBe(true);
      // Keyboard reachable 44 px targets; focus starts on Cancel.
      for (const id of ["link-offer-switch", "link-offer-cancel"]) {
        const box = (await page.locator(`[data-testid="${id}"]`).boundingBox())!;
        expect(box.height, `${id} height`).toBeGreaterThanOrEqual(44);
        expect(box.width, `${id} width`).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("link-offer-cancel");
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="link-offer"]', { state: "detached" });
      expect(await chipSays(page, "Ada Lovelace"), "caller-chip").toBe(true);
      expect(await held(page)).toEqual({ ada: true, eve: false, address: false });

      // A page load with the other key: the same question, the stored key untouched until Switch.
      await page.goto(`${url}/index.html#t=${EVE}`);
      await page.waitForSelector('[data-testid="link-offer"]');
      expect(await held(page)).toEqual({ ada: true, eve: false, address: false });
      await page.waitForSelector('[data-testid="caller-chip"]');
      expect(await chipSays(page, "Ada Lovelace"), "caller-chip").toBe(true);
      await page.keyboard.press("Shift+Tab");
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("link-offer-switch");
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="link-offer"]', { state: "detached" });
      await page.waitForFunction(() => document.querySelector('[data-testid="caller-chip"]')?.textContent?.includes("Eve Mallory") === true);
      expect(await held(page)).toEqual({ ada: false, eve: true, address: false });

      // A link's key the server refuses: nothing switches, nothing asks to switch, and the page says so.
      await page.evaluate(() => { location.hash = "#t=sk-nobody-9999&/"; });
      await page.waitForSelector('[data-testid="link-offer-refused"]');
      expect((await text(page, "link-offer-refused")).includes("The link's access key was not accepted."), "link-offer-refused").toBe(true);
      expect(await page.locator('[data-testid="link-offer"]').count()).toBe(0);
      expect(await chipSays(page, "Eve Mallory"), "caller-chip").toBe(true);
      expect(await held(page)).toEqual({ ada: false, eve: true, address: false });
      expect(page.url().includes("sk-nobody-9999")).toBe(false);
    } finally { await watched.context.close(); }
  }, 120_000);
});
