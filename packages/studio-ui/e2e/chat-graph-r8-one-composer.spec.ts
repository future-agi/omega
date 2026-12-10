// One composer and one header shape in Chat and in Graph, at 1440 and 390 px on the built `omega dev` and its real worker
// (the Studio fixture's scripted `support` agent): the same message box (its frame, its placeholder, its Send) at the same
// height in both views; Graph's own choices (Advanced input, Project, Run several, Run settings) behind one Options
// control that is there before and after a run; and the conversations list (or its button) in the same place in both,
// so switching moves nothing.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env.STUDIO_E2E_SHOTS;

interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
interface Read {
  readonly box: Box | null;
  readonly placeholder: string | null;
  readonly parts: string;
  readonly send: boolean;
  readonly rail: Box | null;
  readonly options: boolean;
}

describe.each([[1440, 900], [390, 844]] as const)("one composer and one header at %i px", (width, height) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const phone = width < 600;
  const shot = async (name: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/r8-${name}-${String(width)}.png` }); };

  beforeAll(async () => {
    ws = await workspace(`chat-graph-r8-one-composer-${width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, hasTouch: phone });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => { await browser?.close(); killAllDevServers(); });

  // The composer's frame and what it holds, and the conversations list's place (the list, or its button where it is
  // closed), read once the layout has settled (two frames alike).
  const read = async (): Promise<Read> => {
    const once = () => page.evaluate(() => {
      const shown = (element: Element | null): element is HTMLElement => element instanceof HTMLElement && element.getClientRects().length > 0;
      const boxOf = (element: Element | null) => {
        if (!shown(element)) return null;
        const r = element.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
      };
      const frame = [...document.querySelectorAll('[data-testid="composer-box"]')].find(shown) ?? null;
      const field = frame?.querySelector("textarea") ?? null;
      const parts = frame === null ? "" : [...frame.querySelectorAll("[data-part]")].filter(shown).map((part) => part.getAttribute("data-part")).join(",");
      const rail = [...document.querySelectorAll('[data-testid="threads-rail"][data-open="true"], [data-testid="rail-toggle"], [data-testid="header-conversations"]')].find(shown) ?? null;
      return {
        box: boxOf(frame), placeholder: field?.getAttribute("placeholder") ?? null, parts,
        send: frame?.querySelector('[data-part="send"]') != null, rail: boxOf(rail),
        options: shown(frame?.querySelector('[data-testid="composer-options"]') ?? null)
      };
    });
    let last = await once();
    for (let tries = 0; tries < 20; tries += 1) {
      await page.waitForTimeout(150);
      const next = await once();
      if (JSON.stringify(next) === JSON.stringify(last)) return next;
      last = next;
    }
    return last;
  };
  const near = (a: number, b: number) => Math.abs(a - b) <= 2;

  it("draws the same composer in Chat and Graph, keeps Options before and after a run, and never moves the conversations list", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-input"]');
    const chatEmpty = await read();
    await shot("chat-empty");
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    await page.waitForSelector('[data-testid="composer-message"]');
    const graphEmpty = await read();
    await shot("graph-empty");
    await page.locator('[data-testid="composer-message"]').fill("Where is my order 1042?");
    await page.locator('[data-testid="run-submit"]').click();
    await page.waitForFunction(() => (document.body.textContent ?? "").includes("Order 1042 has shipped.") && document.querySelector('[data-testid="run-submit"]') !== null, undefined, { timeout: 30_000 });
    const graphAfter = await read();
    await shot("graph-after");
    // Every Graph-only choice is in Options after the run too, as before it.
    let afterChoices: readonly string[] = [];
    if (graphAfter.options) {
      await page.locator('[data-testid="composer-options"]').click();
      afterChoices = await page.evaluate(() => ["input-mode", "run-many-open", "run-settings-open"]
        .filter((id) => { const found = document.querySelector(`[data-testid="${id}"]`); return found instanceof HTMLElement && found.getClientRects().length > 0; }));
      await shot("graph-options");
      await page.keyboard.press("Escape");
    }
    await page.locator('[data-testid="mode-chat"]').click();
    await page.waitForSelector('[data-testid="chat-input"]');
    const chatAfter = await read();
    await shot("chat-after");
    await page.locator('[data-testid="mode-graph"]').click();
    await page.waitForSelector('[data-testid="agent-graph"]');
    await page.waitForSelector('[data-testid="composer-message"]');
    const graphBack = await read();
    await shot("graph-back");

    const all = { chatEmpty, graphEmpty, graphAfter, chatAfter, graphBack, afterChoices };
    const said = JSON.stringify(all);
    for (const one of [chatEmpty, graphEmpty, graphAfter, chatAfter, graphBack]) {
      expect(one.box, `a composer frame in every view: ${said}`).not.toBeNull();
      expect(one.placeholder, said).toBe("Message Support");
      expect(one.send, `the frame's own Send: ${said}`).toBe(true);
      expect(one.rail, `the conversations list or its button: ${said}`).not.toBeNull();
    }
    expect(graphEmpty.parts, `the same parts in both views: ${said}`).toBe(chatEmpty.parts);
    expect(near(graphEmpty.box!.height, chatEmpty.box!.height), `the same box height in Chat and Graph: ${said}`).toBe(true);
    expect(near(graphAfter.box!.height, chatAfter.box!.height), `the same box height after a run: ${said}`).toBe(true);
    expect(graphEmpty.options, `Options before a run: ${said}`).toBe(true);
    expect(graphAfter.options, `Options after a run: ${said}`).toBe(true);
    expect(afterChoices, said).toEqual(["input-mode", "run-many-open", "run-settings-open"]);
    for (const [a, b] of [[chatEmpty, graphEmpty], [chatAfter, graphAfter], [chatAfter, graphBack]] as const) {
      expect(near(a.rail!.x, b.rail!.x) && near(a.rail!.y, b.rail!.y), `the conversations list's top left in one place: ${said}`).toBe(true);
    }
    expect(watched.violations).toEqual([]);
  }, 180_000);
});
