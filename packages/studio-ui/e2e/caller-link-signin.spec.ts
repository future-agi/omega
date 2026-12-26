// A link that carries a project app key signs in behind omega serve, and a reload of that tab stays signed in. Chromium, the
// built `omega serve` running the Studio fixture project with a policy file that maps `Authorization: Bearer <app key>` to a
// user with a display name; deterministic (keyless function models). The key is kept in this tab's sessionStorage only.

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const APP_KEY = "sk-ada-0001";
const POLICY = `
const users = { "Bearer ${APP_KEY}": { kind: "user", id: "ada", attributes: { name: "Ada Lovelace" } } };
export const auth = {
  authenticate: ({ headers }) => (typeof headers.authorization === "string" ? users[headers.authorization] : undefined),
  auth: {}
};
`;

let serve: ChildProcess | undefined;
let url = "";
/** Everything omega serve printed. */
let out = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("caller-link-signin");
  const manifestFile = path.join(ws.project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  writeFileSync(path.join(ws.project, "auth.mjs"), POLICY);
  const tokenFile = path.join(ws.dir, "serve-token");
  serve = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") }), stdio: ["ignore", "pipe", "pipe"]
  });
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

describe("a #t= link with a project app key behind omega serve", () => {
  it("signs in (the caller chip names the user), takes the key out of the address bar, and a reload of the tab stays signed in", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 800 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await page.goto(`${url}/#t=${APP_KEY}`);
      await page.waitForSelector('[data-testid="caller-chip"]');
      expect(await page.locator('[data-testid="caller-chip"]').textContent()).toContain("Ada Lovelace");
      expect(page.url().includes(APP_KEY), "the key is out of the address bar").toBe(false);
      expect(await page.locator('[data-testid="gate"]').count()).toBe(0);

      await page.reload();
      await page.waitForSelector('[data-testid="caller-chip"]');
      expect(await page.locator('[data-testid="caller-chip"]').textContent()).toContain("Ada Lovelace");
      expect(await page.locator('[data-testid="gate"]').count(), "no sign-in card after the reload").toBe(0);
      // Kept in this tab's sessionStorage, and nowhere else the page can write (booleans only: the key is not read back out).
      const kept = await page.evaluate((key) => ({
        session: Object.keys(sessionStorage).some((name) => sessionStorage.getItem(name) === key),
        local: Object.keys(localStorage).some((name) => (localStorage.getItem(name) ?? "").includes(key)),
        address: location.href.includes(key)
      }), APP_KEY);
      expect(kept).toEqual({ session: true, local: false, address: false });
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 90_000);

  it("with a key the server refuses, shows the not-accepted card (an error alert at the card's text size), and a typed wrong key stays in its field", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 800 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    const said: string[] = [];
    page.on("console", (message) => said.push(message.text()));
    try {
      const refusedKey = "sk-nobody-9999";
      await page.goto(`${url}/#t=${refusedKey}`);
      await page.waitForSelector('[data-testid="gate-problem"]');
      // The words name no key, and the key is left nowhere: page, title, address, this tab's or this browser's storage, the
      // address a step back and forward returns to, the console, a request's URL, or what omega serve prints (booleans only).
      const left = () => page.evaluate((key) => ({
        page: document.documentElement.outerHTML.includes(key), title: document.title.includes(key), address: location.href.includes(key),
        stored: [sessionStorage, localStorage].some((storage) => Object.keys(storage).some((name) => (storage.getItem(name) ?? "").includes(key)))
      }), refusedKey);
      const nowhere = { page: false, title: false, address: false, stored: false };
      expect(await left()).toEqual(nowhere);
      await page.goto("about:blank");
      await page.goBack();
      await page.waitForSelector('[data-testid="gate"]');
      expect(await left()).toEqual(nowhere);
      expect({ console: said.some((line) => line.includes(refusedKey)), requests: watched.requests.some((request) => request.url.includes(refusedKey)), server: out.includes(refusedKey) })
        .toEqual({ console: false, requests: false, server: false });
      await page.goto("about:blank");
      await page.goto(`${url}/#t=${refusedKey}`);
      await page.waitForSelector('[data-testid="gate-problem"]');
      const look = async () => page.evaluate(() => {
        const problem = document.querySelector<HTMLElement>('[data-testid="gate-problem"]')!;
        const body = document.getElementById("gate-body")!;
        return { role: problem.getAttribute("role"), words: problem.textContent, size: getComputedStyle(problem).fontSize, bodySize: getComputedStyle(body).fontSize,
          errorColour: getComputedStyle(problem).color !== getComputedStyle(body).color };
      });
      const fromLink = await look();
      expect(fromLink).toEqual({ role: "alert", words: "That access key was not accepted. Check it and paste it again. If it still fails, ask your operator for a new access key.", size: fromLink.bodySize, bodySize: fromLink.bodySize, errorColour: true });
      await page.locator('[data-testid="gate-key"]').fill("sk-wrong-0002");
      await page.locator('[data-testid="gate-primary"]').click();
      await page.waitForTimeout(500);
      expect(await look()).toEqual(fromLink);
      expect(await page.locator('[data-testid="gate-key"]').inputValue() === "sk-wrong-0002", "the typed key is kept").toBe(true);
      expect(await page.locator('[data-testid="gate-key"]').getAttribute("type")).toBe("password");
    } finally { await watched.context.close(); }
  }, 90_000);
});
