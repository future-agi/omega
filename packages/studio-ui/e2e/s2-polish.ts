// The STUDIO-S2-POLISH specs' shared harness (s2-polish.spec.ts, s2-polish-narrow.spec.ts): one concern. For each engine
// block, the BUILT `omega dev` on a copy of the Studio fixture, or of another workspace the block names (harness.ts;
// scripted, keyless function models), and one browser, started before the block and stopped after it; pages with their non-loopback and page-error checks; the
// router asked a question; shots and the block's findings (counts, rects) written to .omega/program/STUDIO-S2-POLISH/e2e
// (STUDIO_S2_POLISH_EVIDENCE) before any assertion of the next test.

import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";

export const OUT = process.env.STUDIO_S2_POLISH_EVIDENCE
  ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".omega", "program", "STUDIO-S2-POLISH", "e2e");
export type Size = { readonly width: number; readonly height: number };
export const WIDE: Size = { width: 1440, height: 900 };
export const PHONE: Size = { width: 390, height: 844 };
export const TABLET: Size = { width: 1024, height: 768 };

export interface PolishBlock {
  /** What the block found (written to `<engine>-<name>-found.json` after it). */
  readonly found: Record<string, unknown>;
  /** The block's omega dev (started in its beforeAll). */
  readonly dev: () => DevServer;
  readonly openPage: (hash: string | undefined, size?: Size) => Promise<{ watched: WatchedContext; page: Page }>;
  readonly finish: (watched: WatchedContext) => Promise<void>;
  readonly shot: (page: Page, name: string, clip?: { x: number; y: number; width: number; height: number }) => Promise<Buffer>;
  /** Asks the router `question` and waits for its answer (turn `count` succeeded). */
  readonly ask: (page: Page, question: string, count: number) => Promise<void>;
}

type Workspace = { readonly dir: string; readonly project: string; readonly env: NodeJS.ProcessEnv };

/**
 * Registers the engine block's omega dev and browser (call it in the describe body); `name` names its findings file and
 * `make` the project it serves (the Studio fixture unless named).
 */
export function polishBlock(engine: EngineName, name: string, make: (name: string) => Promise<Workspace> = workspace): PolishBlock {
  let ws: Workspace | undefined;
  let dev: DevServer;
  let browser: Browser;
  const found: Record<string, unknown> = {};

  beforeAll(async () => {
    mkdirSync(OUT, { recursive: true });
    ws = await make(`${name}-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    writeFileSync(path.join(OUT, `${engine}-${name}-found.json`), `${JSON.stringify(found, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  return {
    found,
    dev: () => dev,
    openPage: async (hash, size = WIDE) => {
      const watched = await watchedContext(browser, { viewport: { ...size } });
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
      if (hash !== undefined) {
        await page.evaluate((target) => { window.location.hash = target; }, hash);
        await page.waitForSelector('[data-testid="story"]');
      }
      return { watched, page };
    },
    finish: async (watched) => {
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    },
    shot: (page, shotName, clip) => page.screenshot({ path: path.join(OUT, `${engine}-${shotName}.png`), ...(clip === undefined ? {} : { clip }) }),
    ask: async (page, question, count) => {
      await page.locator('[data-testid="composer-message"]').fill(question);
      await page.keyboard.press("Enter");
      await expect.poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), { timeout: 30_000 }).toBe(count);
    }
  };
}

/** How far the page runs past `width` sideways (P10: never). */
export const sideways = (page: Page, width: number) => page.evaluate((limit) => document.documentElement.scrollWidth - limit, width);

/**
 * The words of Timing's rows (each name and its times) that a line break cuts in two, read from the text's own boxes (a
 * Range per run of non-space characters, getClientRects): "Mo / del", or an argument's opening quote left at a line's end
 * (`review: "` over `{\"verdict…`). The integration line's definition (r12-union.spec.ts, STUDIO-R12 fix round 2).
 */
export const cutWords = (page: Page) => page.evaluate(() => {
  const cut: string[] = [];
  for (const part of document.querySelectorAll<HTMLElement>('[data-testid="timing-view"] :is(.trace-label, .trace-meta)')) {
    if (part.getBoundingClientRect().width === 0) continue;
    const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      for (const match of (node.textContent ?? "").matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index ?? 0);
        range.setEnd(node, (match.index ?? 0) + match[0].length);
        const tops = new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top)));
        if (tops.size > 1) cut.push(match[0]);
      }
    }
  }
  return cut;
});
