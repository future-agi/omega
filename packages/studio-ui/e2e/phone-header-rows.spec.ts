// The header and the page's sub-header on a phone (390 x 844) behind omega serve with a signed-in caller: Projects, Runs and
// Review sit in the header's menu (not a jammed row of links), the theme control is in view (opacity 1, a 44 px target) on
// every page, the global header is one row and the page's own bar (the agent's name, its assistant, model and "Ran with",
// Chat / Graph) is at most two rows, on Home, an agent and a conversation; the conversations ⋯ menu opens inside the window.
// At 1440 px no header control rests see-through: Home shows Deploy, Schedules and the theme; an agent's page does not draw
// them. Chromium, the built `omega serve` running the Studio fixture project with a policy file that names the caller;
// deterministic (keyless function models).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const POLICY = `
export const auth = {
  authenticate: () => ({ kind: 'user', id: 'operator' }),
  auth: {}
};
`;

interface Box { readonly name: string; readonly top: number; readonly bottom: number; readonly left: number; readonly right: number; readonly height: number; readonly width: number }

/** The visible controls and words inside `selector`, each with its box (an element hidden, inert, closed or see-through is left out). */
const visibleBoxes = (page: Page, selector: string) => page.evaluate((within) => {
  const root = document.querySelector<HTMLElement>(within);
  if (root === null) return { found: false, height: 0, boxes: [] as Box[] };
  const shown = (item: HTMLElement) => {
    if (item.closest("[hidden], [inert]") !== null) return false;
    const box = item.getBoundingClientRect();
    // Words for a screen reader only (a 1 px clipped box) take no room.
    if (box.width <= 1 || box.height <= 1) return false;
    for (let at: HTMLElement | null = item; at !== null; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const leaves = [...root.querySelectorAll<HTMLElement>("button, a[href], select, input, [role='button'], h1, span, p")].filter((item) => {
    if (!shown(item)) return false;
    // A control counts as itself; words count only outside a control and only where they hold text of their own.
    if (item.matches("button, a[href], select, input, [role='button']")) return item.parentElement?.closest("button, a[href], [role='button']") == null;
    if (item.closest("button, a[href], select, [role='button']") !== null) return false;
    return [...item.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "");
  });
  return {
    found: true,
    height: root.getBoundingClientRect().height,
    boxes: leaves.map((item) => {
      // What shows of a box: words cut with an ellipsis show only inside the ancestor that clips them.
      const seen = item.getBoundingClientRect();
      let { left, right } = seen;
      for (let at = item.parentElement; at !== null && at !== root; at = at.parentElement) {
        if (getComputedStyle(at).overflowX === "visible") continue;
        const clip = at.getBoundingClientRect();
        left = Math.max(left, clip.left); right = Math.min(right, clip.right);
      }
      const box = { top: seen.top, bottom: seen.bottom, height: seen.height, left, right, width: Math.max(0, right - left) };
      return { name: item.getAttribute("data-testid") ?? (item.className.toString() || item.tagName), top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height, width: box.width };
    }).filter((box) => box.width > 0)
  };
}, selector);

/** Rows the boxes fall in: a box starts a new row when it begins below the middle of every box of the row before. */
function rows(boxes: readonly Box[]): Box[][] {
  const lines: Box[][] = [];
  for (const box of [...boxes].sort((a, b) => a.top - b.top)) {
    const last = lines[lines.length - 1];
    if (last !== undefined && box.top < Math.max(...last.map((item) => (item.top + item.bottom) / 2))) last.push(box);
    else lines.push([box]);
  }
  return lines;
}

let serve: ChildProcess | undefined;
let url = "";
let token = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;
let threadHash = "";

beforeAll(async () => {
  ws = await workspace("phone-header-rows");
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
  token = readFileSync(tokenFile, "utf8").trim();
  browser = await launchEngine("chromium", ws.env);
  // One conversation with the support agent, so a conversation page (and the conversations ⋯) has something to show.
  const { watched, page } = await open(1440, 900, "support");
  try {
    await page.waitForSelector('[data-testid="chat-input"]');
    await page.locator('[data-testid="chat-input"]').fill("Hello there");
    await page.locator('[data-testid="chat-input"]').press("Enter");
    await page.waitForFunction(() => (document.querySelector('[data-testid="chat-view"]')?.getAttribute("data-thread-id") ?? "") !== ""
      && document.querySelector('[data-testid="chat-view"]')?.getAttribute("data-answering") === "false", undefined, { timeout: 30_000 });
    const threadId = await page.locator('[data-testid="chat-view"]').getAttribute("data-thread-id");
    threadHash = `#/t/${encodeURIComponent(threadId!)}`;
  } finally { await watched.context.close(); }
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

async function open(width: number, height: number, entry?: string, hash?: string) {
  const watched = await watchedContext(browser, { viewport: { width, height } });
  const page = await watched.context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(`${url}/#t=${token}`);
  await page.waitForSelector(S.entriesHome);
  if (entry !== undefined) await page.locator(S.entryRow(entry)).click();
  if (hash !== undefined) await page.evaluate((to) => { window.location.hash = to; }, hash);
  await page.waitForSelector('[data-testid="caller-chip"]');
  if (entry !== undefined || hash !== undefined) await page.waitForSelector('[data-testid="chat-bar"]');
  await page.waitForTimeout(600);
  return { watched, page };
}

const PAGES = [["Home", undefined, false], ["an agent", "support", false], ["a conversation", undefined, true]] as const;

describe("the header and the page's bar on a phone (390 x 844)", () => {
  for (const [where, entry, conversation] of PAGES) {
    it(`${where}: Projects, Runs and Review are in the header's menu, not a row of links`, async () => {
      const { watched, page } = await open(390, 844, entry, conversation ? threadHash : undefined);
      try {
        const { boxes } = await visibleBoxes(page, S.header);
        const names = boxes.map((box) => box.name);
        for (const id of ["projects-link", "runs-open", "review-open"]) expect(names, `${id} is not in the header's row: ${JSON.stringify(boxes)}`).not.toContain(id);
        await page.locator('[data-testid="header-menu"]').click();
        const items = await Promise.all(["projects-link", "runs-open", "review-open"].map(async (id) => page.locator(`[data-testid="${id}"]`).boundingBox()));
        for (const box of items) { expect(box).not.toBeNull(); expect(box!.height).toBeGreaterThanOrEqual(44); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(390); }
        // A menu: one item under another, not side by side.
        expect(items[1]!.y).toBeGreaterThanOrEqual(items[0]!.y + items[0]!.height - 0.5);
        expect(items[2]!.y).toBeGreaterThanOrEqual(items[1]!.y + items[1]!.height - 0.5);
        // Inside an agent the Studio mark gives its place to the theme: Home is the menu's first item there.
        const home = page.locator('[data-testid="header-menu-home"]');
        expect(await home.isVisible(), "Home in the menu").toBe(entry !== undefined || conversation);
        expect(await page.locator('[data-testid="brand"]').isVisible(), "the Studio mark").toBe(entry === undefined && !conversation);
        await page.locator('[data-testid="runs-open"]').click();
        // Runs is a page now (#/runs), not a sheet over the page.
        await page.waitForSelector('[data-testid="runs-page"]');
      } finally { await watched.context.close(); }
    }, 60_000);

    it(`${where}: the theme control is in view (opacity 1, a 44 px target), the header is one row and the page's bar at most two`, async () => {
      const { watched, page } = await open(390, 844, entry, conversation ? threadHash : undefined);
      try {
        const theme = await page.evaluate(() => {
          const button = document.querySelector<HTMLElement>('[data-testid="theme-toggle"]')!;
          let opacity = 1;
          for (let at: HTMLElement | null = button; at !== null; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
          const box = button.getBoundingClientRect();
          return { opacity, width: box.width, height: box.height, left: box.left, right: box.right };
        });
        expect(theme.opacity, "the theme control is seen").toBe(1);
        expect(theme.width).toBeGreaterThanOrEqual(44);
        expect(theme.height).toBeGreaterThanOrEqual(44);
        expect(theme.right).toBeLessThanOrEqual(390);
        const header = await visibleBoxes(page, S.header);
        expect(rows(header.boxes).length, `header rows ${JSON.stringify(header.boxes)}`).toBe(1);
        if (entry !== undefined || conversation) {
          const bar = await visibleBoxes(page, '[data-testid="chat-bar"]');
          expect(bar.found).toBe(true);
          const lines = rows(bar.boxes);
          expect(lines.length, `bar rows ${JSON.stringify(lines.map((line) => line.map((box) => box.name)))}`).toBeLessThanOrEqual(2);
          expect(bar.height, "the bar is two rows tall at most").toBeLessThanOrEqual(2 * 44 + 24);
          for (const box of bar.boxes) { expect(box.left, `${box.name} left`).toBeGreaterThanOrEqual(0); expect(box.right, `${box.name} right`).toBeLessThanOrEqual(390); }
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      } finally { await watched.context.close(); }
    }, 60_000);
  }

  it("a conversation: the conversations ⋯ menu opens inside the window", async () => {
    const { watched, page } = await open(390, 844, undefined, threadHash);
    try {
      const closed = page.locator('[data-testid="threads-rail"][data-open="false"] [data-testid="rail-toggle"]');
      if (await closed.count() > 0) await closed.click();
      await page.locator('[data-testid="rail-menu"]').click();
      const menu = await page.locator('.rail-menu-wrap [role="menu"]').boundingBox();
      expect(menu).not.toBeNull();
      expect(menu!.x, "the menu's left edge is in the window").toBeGreaterThanOrEqual(0);
      expect(menu!.x + menu!.width).toBeLessThanOrEqual(390);
    } finally { await watched.context.close(); }
  }, 60_000);
});

describe("the header at 1440 px", () => {
  for (const [where, entry] of [["Home", undefined], ["an agent", "support"]] as const) {
    it(`${where}: no header control is see-through without a hover, the theme included (Home keeps Deploy, Schedules and the theme in view)`, async () => {
      const { watched, page } = await open(1440, 900, entry);
      try {
        await page.mouse.move(700, 600);
        // Every header control that takes room is seen: a refused Deploy is greyed (0.6, its reason in its title), never opacity 0.
        const seen = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="header"] :is(button, a[href], select)')]
          .filter((item) => item.getClientRects().length > 0)
          .map((item) => {
            let opacity = 1;
            for (let at: HTMLElement | null = item; at !== null; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
            return { id: item.getAttribute("data-testid") ?? item.className, opacity };
          }));
        // Inside an agent the theme stays in view too (its resting rule was taken away in 56278333): nothing rests.
        for (const { id, opacity } of seen) expect(opacity, `${id} opacity`).toBeGreaterThanOrEqual(0.6);
        if (entry !== undefined) expect(seen.find((item) => item.id === "theme-toggle")?.opacity, "the theme in an agent").toBe(1);
        const ids = seen.map((item) => item.id);
        // Home holds the theme, Deploy and Schedules; inside an agent they are not drawn (calm rule 14), never drawn see-through.
        if (entry === undefined) {
          for (const id of ["theme-toggle", "header-deploy", "header-schedules"]) expect(ids.some((name) => name.includes(id)), `${id} on Home`).toBe(true);
          expect(seen.find((item) => item.id === "theme-toggle")!.opacity).toBe(1);
        }
        expect(await page.locator('[data-testid="header-menu"]').isVisible()).toBe(false);
      } finally { await watched.context.close(); }
    }, 60_000);
  }
});
