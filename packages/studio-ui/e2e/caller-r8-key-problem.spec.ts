// A signed-in tab that opens a link whose key the server refuses, at 1440 x 900 and at 390 x 844 (touch): the notice is a titled
// toast ("Link not used") at the page's edge, clear of the header and of every heading on the page, inside the window; Escape
// closes it. Chromium, the built `omega serve` running the Studio fixture project with a policy file that names Ada Lovelace;
// deterministic (keyless function models, nothing is run).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const ADA_KEY = "sk-ada-0002";
const POLICY = `
const users = { "Bearer ${ADA_KEY}": { kind: "user", id: "ada", attributes: { name: "Ada Lovelace", role: "editor" } } };
export const auth = {
  authenticate: ({ headers }) => (typeof headers.authorization === "string" ? users[headers.authorization] : undefined),
  auth: { "*": () => ({ allow: true }) }
};
`;

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("caller-r8-key-problem");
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

describe("a signed-in tab's wrong link key", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, is a titled toast clear of the header and the page's headings, and Escape closes it`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await page.goto(`${url}/#t=${ADA_KEY}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        await page.waitForSelector("main h1, main h2");
        await page.evaluate(() => { window.location.hash = "#t=sk-nobody-9999"; });
        const toast = page.locator('[data-testid="link-offer-refused"]');
        await toast.waitFor();
        expect(await toast.locator("h2").count(), "a title").toBe(1);
        expect(await toast.locator("h2").textContent()).toBe("Link not used");
        expect(await toast.textContent()).toContain("The link's access key was not accepted. This tab stays signed in as Ada Lovelace (user ada).");
        const layout = await toast.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const meets = (other: DOMRect) => box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom;
          const covered = [...document.querySelectorAll<HTMLElement>("header, main h1, main h2, main h3")]
            .filter((other) => { const rect = other.getBoundingClientRect(); return rect.width > 2 && rect.height > 2 && meets(rect); })
            .map((other) => `${other.tagName} ${other.textContent?.slice(0, 40) ?? ""}`);
          return { covered, inside: box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight };
        });
        expect(layout).toEqual({ covered: [], inside: true });
        await page.keyboard.press("Escape");
        await toast.waitFor({ state: "detached" });
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});
