// Lane U1, S1 (STUDIO-10X §6.2, §14.1): Home in Chromium, Firefox and WebKit (Playwright 1.60) against the BUILT
// `omega dev` on a copy of the Studio fixture (function models, deterministic; no provider key reaches the process).
//  1. First open: focus starts in the first ask box; one card per agent that can run, in manifest order; the agent that
//     did not load is only under Needs attention (collapsed) with the server's words and fix; no Recent, nothing waiting;
//     every card "Never run"; a form agent shows its required fields and Run. At most 14 controls at rest, no id shown,
//     one filled button at most, no horizontal scroll at 390 (with at most 14 controls there too), every target 24×24.
//  2. Loading: nothing for 300 ms, then two skeleton cards, then after 2 s one line said from what the page has seen: a
//     slow read while the worker runs says only "Reading this project's agents…" (never a worker starting, the header
//     shows no reload or problem); while the dev stream says a worker is reloading, "Starting the project worker…".
//  3. At 390 (P10), no ask box takes the focus by itself; tapping the first card's, typing a question and pressing Enter
//     starts a conversation named by the whole question and opens it; the header keeps only the conversation's crumb
//     there, with the whole question one hover away; its run succeeds; back on Home, Recent lists it (Done, 1 turn) cut
//     to 60 characters with the whole question as its title, and the card says "Last run just now · Done". Add a model
//     never shows: this omega dev does not advertise `model-keys`.
//  4. Run on a form agent opens its workspace with the input form; a workspace has its main landmark and is axe clean.
//  5. A decision pending elsewhere (an approval started from the API) is listed first under Waiting for you and opens the
//     conversation with its decision in front; "1 waiting for you" in the header is a 24×24 target like every other.
//  6. A conversation with no name of its own (the server names it by its id) and a copy of it are titled by their first
//     input in Recent ("… (copy)" for the copy), in Waiting for you and in the header once opened; no id shows anywhere.
//  7. Keys: ↓ and ↑ move between cards, Enter focuses the card's ask box, `g r` jumps to Recent.
//  8. A project with no agents says so, with the manifest to add and Copy.
// Every non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page error.

import { rm, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { titleOf } from "../src/home/title-words.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { axeFindings, countControls, idsShown, shoot, sleep, smallTargets } from "./u1-support.js";

/**
 * Home with work waiting has its own limit. This count has no list of navigation to leave out, so it holds the whole header:
 * its places, Deploy, Schedules, Monitor, the waiting count, the theme and Help, which stays in view for a person who is new.
 * Home at a first open, a phone, and every state inside an agent keep 14.
 */
const HOME_BUDGET = 17;

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const QUESTION = "Where is my order A-1001?";
/** Longer than a row shows (60 characters): Recent cuts it on screen, and every title holds it whole. */
const LONG_QUESTION = "Where is my order A-1001? It was due on Monday and the tracking page has not moved since the weekend.";

describe.each(e2eEngines())("U1 Home in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await workspace(`u1-home-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts) await watched.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function open(link = dev.link, width = 1440): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width, height: 900 } });
    contexts.push(watched);
    const page = await watched.context.newPage();
    await page.goto(link);
    return { watched, page };
  }
  const clean = (watched: WatchedContext) => {
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  };

  it("first open: focus in the first ask box, a card per agent that runs, the broken one under Needs attention, calm", async () => {
    const { watched, page } = await open();
    await page.waitForSelector(HOME_READY);
    const entries = (await dev.api("/studio/v1/entries")).entries as Array<{ id: string; runnable: boolean; loadError: unknown }>;
    const runnable = entries.filter((entry) => entry.loadError === null && entry.runnable).map((entry) => entry.id);
    expect(await page.locator('[data-testid="agent-card"]').evaluateAll((cards) => cards.map((card) => card.getAttribute("data-entry-id")))).toEqual(runnable);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe(`ask-${runnable[0]}`);
    expect(await page.locator('[data-testid="agent-card"][data-entry-id="broken"]').count()).toBe(0);
    expect((await page.locator('[data-testid="attention-summary"]').textContent())?.trim()).toBe("Needs attention (1)");
    expect(await page.locator("details.attention").evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
    await page.locator('[data-testid="attention-summary"]').click();
    const problem = await page.locator('[data-testid="attention-item"][data-entry-id="broken"]').textContent();
    expect(problem).toContain("@omega-fixture/not-installed");
    expect(problem).toContain("then save the file again or restart omega dev");
    await page.locator('[data-testid="attention-summary"]').click();
    expect(await page.locator('[data-testid="home-recent"]').count()).toBe(0);
    expect(await page.locator('[data-testid="home-waiting"]').count()).toBe(0);
    expect(new Set(await page.locator('[data-testid="agent-foot"]').allTextContents())).toEqual(new Set(["Never run"]));
    const checkout = page.locator('[data-testid="agent-card"][data-entry-id="checkout"]');
    expect((await checkout.locator(".agent-input-words").textContent())?.replace(/\s+/g, " ").trim()).toBe("Input: customer, items, priority");
    expect(await checkout.locator('[data-testid="card-run"]').count()).toBe(1);
    expect((await page.locator('[data-testid="header-project"]').textContent())?.trim()).toBe("studio-fixture · Omega");
    // The Future AGI look: Inter, served by omega dev itself (the page loads nothing from any other host).
    expect(await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].filter((face) => face.family.replace(/"/g, "") === "Inter" && face.status === "loaded").map((face) => face.weight).sort();
    }), "Inter faces loaded from omega dev").toEqual(expect.arrayContaining(["400", "600"]));
    expect(watched.requests.filter((item) => item.url.endsWith(".woff2")).length).toBeGreaterThan(0);
    const controls = await countControls(page);
    expect(controls.count, `controls at rest: ${controls.names.join(" | ")}`).toBeLessThanOrEqual(14);
    expect(await idsShown(page)).toEqual([]);
    expect(await calmViolations(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
    expect(await axeFindings(page), "axe on Home, first open").toEqual([]);
    const shot = await shoot(page, engine, "home-first-run", watched);
    expect(shot.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
    expect(shot.narrowControls, "controls at rest at 390").toBeLessThanOrEqual(14);
    clean(watched);
  }, 90_000);

  it("loading: nothing for 300 ms, then two skeleton cards, then after 2 s the read it waits for, never a worker it has not seen", async () => {
    const watched = await watchedContext(browser);
    contexts.push(watched);
    const page = await watched.context.newPage();
    await page.route("**/studio/v1/entries", async (route) => { await sleep(3_000); await route.continue(); });
    const opened = Date.now();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"][data-state="loading"]');
    const at = Date.now() - opened;
    if (at < 250) expect(await page.locator('[data-testid="home-skeleton"]').count(), `skeleton at ${at} ms`).toBe(0);
    await page.waitForSelector('[data-testid="home-skeleton"]', { timeout: 2_000 });
    expect(await page.locator('[data-testid="home-wait"]').count()).toBe(0);
    await page.waitForSelector('[data-testid="home-wait"]', { timeout: 3_000 });
    // The worker runs (the header shows no reload and no problem), so the slow read is all Home says it waits for.
    expect(await page.locator('[data-testid="home-wait"]').getAttribute("data-reason")).toBe("reading");
    expect((await page.locator('[data-testid="home-wait"]').textContent())?.trim()).toBe("Reading this project's agents…");
    expect(await page.locator('[data-testid="dev-reloading"], [data-testid="dev-problem"]').count()).toBe(0);
    expect(await page.evaluate(() => document.body.innerText)).not.toContain("Starting the project worker");
    await page.waitForSelector(HOME_READY, { timeout: 10_000 });
    clean(watched);
  }, 60_000);

  it("loading while the dev stream says a worker is reloading: after 2 s, \"Starting the project worker…\" with the header's Reloading…", async () => {
    const watched = await watchedContext(browser);
    contexts.push(watched);
    const page = await watched.context.newPage();
    await page.route("**/studio/v1/entries", async (route) => { await sleep(3_500); await route.continue(); });
    // A worker reloading that never ends while this page looks: the stream's one event, sent again on each reconnect.
    const reloading = { kind: "studio.worker.reloading", at: new Date().toISOString(), files: ["src/router.ts"], inFlight: 0, graceMs: 0 };
    await page.route("**/studio/v1/dev/stream", (route) => route.fulfill({
      status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      body: `event: studio.replayed\ndata: {}\n\nevent: studio.worker.reloading\ndata: ${JSON.stringify(reloading)}\n\n`
    }));
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="home-wait"]', { timeout: 4_000 });
    expect(await page.locator('[data-testid="home-wait"]').getAttribute("data-reason")).toBe("worker-starting");
    expect((await page.locator('[data-testid="home-wait"]').textContent())?.trim()).toBe("Starting the project worker…");
    expect(await page.locator('[data-testid="dev-reloading"]').count()).toBe(1);
    await page.waitForSelector(HOME_READY, { timeout: 10_000 });
    await page.unrouteAll({ behavior: "ignoreErrors" });
    clean(watched);
  }, 60_000);

  it("at 390, Enter in the first ask box starts a conversation named by the whole question; Home then lists it in Recent", async () => {
    const { watched, page } = await open(dev.link, 390);
    await page.waitForSelector(HOME_READY);
    // At a phone's width no ask box takes the focus by itself (it would open the on-screen keyboard over the cards):
    // a tap on the first one does.
    expect(await page.evaluate(() => document.activeElement?.id ?? ""), "no ask box focused by itself at 390").not.toMatch(/^ask-/);
    await page.locator('[data-testid="agent-card"]').first().getByTestId("ask-box").click();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("ask-router");
    await page.keyboard.type(LONG_QUESTION);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /^#\/t\/thread_/.test(window.location.hash));
    await waitForRunStatus(page, "succeeded");
    const threadId = decodeURIComponent(new URL(page.url()).hash.match(/^#\/t\/([^?]+)/)![1]!);
    const thread = await dev.api(`/studio/v1/threads/${encodeURIComponent(threadId)}`);
    expect(thread).toMatchObject({ entryId: "router", name: LONG_QUESTION, runCount: 1 });
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(thread.lastRunId)}`);
    expect(run.steps[0].input).toEqual({ question: LONG_QUESTION });
    expect(await page.locator('[data-testid="add-model"]').count()).toBe(0);
    // At 390 the header is one row and a conversation keeps only its own crumb (the project's and the agent's give way), never
    // two crumbs cut to stubs. Cut to fit, it keeps the whole question one hover away (calm rule 15).
    await page.locator('nav[aria-label="Breadcrumb"] .crumb-thread').waitFor();
    const crumbs = await page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Breadcrumb"] > :not([aria-hidden="true"])')]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => ({ className: element.className, width: Math.round(element.getBoundingClientRect().width), title: element.getAttribute("title") })));
    expect(crumbs.map((crumb) => [crumb.className, crumb.title])).toEqual([["crumb-thread", LONG_QUESTION]]);
    expect(crumbs.find((crumb) => crumb.className === "crumb-thread")!.width, "the conversation's crumb is not a stub").toBeGreaterThanOrEqual(120);
    // On a phone inside an agent, Home is the header menu's first item (the Studio mark gives its place to the theme).
    await page.locator('[data-testid="header-menu"]').click();
    await page.locator('[data-testid="header-menu-home"]').click();
    await page.waitForSelector('[data-testid="recent-row"]');
    const row = page.locator(`[data-testid="recent-row"][data-thread-id="${threadId}"]`);
    const shown = titleOf(LONG_QUESTION);
    expect(shown.length).toBeLessThanOrEqual(60);
    const escaped = shown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect((await row.textContent())?.replace(/\s+/g, " ")).toMatch(new RegExp(`Done\\s*Router\\s*${escaped}\\s*just now\\s*1 turn`));
    expect((await row.locator('[data-testid="recent-title"]').textContent())?.trim()).toBe(shown);
    expect(await row.locator('[data-testid="recent-title"]').getAttribute("title")).toBe(LONG_QUESTION);
    expect((await page.locator('[data-testid="agent-card"][data-entry-id="router"] [data-testid="agent-foot"]').textContent())?.replace(/\s+/g, " ").trim())
      .toBe("Last run just now · Done");
    await row.click();
    await page.waitForFunction((id) => window.location.hash.startsWith(`#/t/${encodeURIComponent(id)}`), threadId);
    // At 390 the conversation page is its story (lane U2, STUDIO-10X §6.3): the turn shows, the map is behind its button.
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]');
    // The conversation's workspace has its main landmark around the story and the map, and one heading.
    expect(await page.locator("main").count()).toBe(1);
    expect(await page.locator("h1").count()).toBe(1);
    expect(await axeFindings(page), "axe on a conversation's workspace at 390").toEqual([]);
    clean(watched);
  }, 90_000);

  it("Run on a form agent opens its workspace with the input form", async () => {
    const { watched, page } = await open();
    await page.waitForSelector(HOME_READY);
    await page.locator('[data-testid="agent-card"][data-entry-id="checkout"] [data-testid="card-run"]').click();
    await page.waitForFunction(() => window.location.hash.startsWith("#/e/checkout"));
    await page.waitForSelector(S.inputEditor);
    // On an agent's workspace its crumbs are words (the Studio mark goes Home; ruling 2026-10-21, calm rule 14), and the
    // header's targets are 24 px (the rest of the screen is lanes U2 and U3's).
    expect(await page.locator('nav[aria-label="Breadcrumb"] a[href]').count()).toBe(0);
    expect(await page.locator('[data-testid="header"] a.brand[href="#/"]').count()).toBe(1);
    expect(await smallTargets(page, "header"), "header targets on an agent's workspace").toEqual([]);
    expect(await axeFindings(page), "axe on an agent's workspace").toEqual([]);
    clean(watched);
  }, 60_000);

  it("a decision pending elsewhere is listed first under Waiting for you and opens with the decision in front", async () => {
    const { watched, page } = await open();
    await page.waitForSelector(HOME_READY);
    const thread = await dev.api("/studio/v1/threads", { entryId: "review-gate", name: "Refund for order A-1001" });
    await dev.api(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { order: "A-1001" } });
    const row = page.locator('[data-testid="home-waiting-row"]');
    await row.first().waitFor({ timeout: 15_000 });
    const sections = await page.locator(".home-section-title").allTextContents();
    expect(sections[0]).toBe("Waiting for you");
    expect((await row.first().textContent())?.replace(/\s+/g, " ")).toMatch(/^Review gate needs your approval\s*“Refund for order A-1001”\s*just now\s*Review/);
    expect(await idsShown(page)).toEqual([]);
    // The header's count is a target like any other: at least 24×24 (calm rule 10).
    await page.locator(S.waitingBadge).waitFor();
    expect(await smallTargets(page)).toEqual([]);
    const controls = await countControls(page);
    expect(controls.count, `controls at rest: ${controls.names.join(" | ")}`).toBeLessThanOrEqual(HOME_BUDGET);
    const shot = await shoot(page, engine, "home-lived-in", watched);
    expect(shot.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
    expect(shot.narrowControls, "controls at rest at 390").toBeLessThanOrEqual(14);
    await row.first().click();
    await page.waitForFunction(() => window.location.hash.includes("tab=decision"));
    // The decision is a card in the conversation (lane U2, STUDIO-10X §6.8), on screen as the page opens.
    const card = page.locator('[data-testid="decision"]');
    await card.waitFor();
    expect(await card.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.top >= 0 && box.top < window.innerHeight;
    }), "the decision card is in view").toBe(true);
    clean(watched);
  }, 90_000);

  it("a long title under Waiting for you is cut inside its quotes, so the closing quote shows at 1440 and at 390", async () => {
    const { watched, page } = await open();
    await page.waitForSelector(HOME_READY);
    const name = "Refund for order A-1001 please, the parcel arrived broken and the box was open";
    const thread = await dev.api("/studio/v1/threads", { entryId: "review-gate", name });
    await dev.api(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { order: "A-1001" } });
    const row = page.locator('[data-testid="home-waiting-row"]', { has: page.locator(`.wait-row-title[title="${name}"]`) });
    await row.waitFor({ timeout: 15_000 });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(100);
      const seen = await row.evaluate((element) => {
        const title = element.querySelector(".wait-row-title")!;
        const words = element.querySelector(".wait-row-words")!;
        const last = title.lastChild!;
        const range = document.createRange();
        range.setStart(last, (last.textContent ?? "").length - 1);
        range.setEnd(last, (last.textContent ?? "").length);
        const quote = range.getBoundingClientRect();
        const box = title.getBoundingClientRect();
        const outer = element.getBoundingClientRect();
        return {
          closes: (title.textContent ?? "").endsWith("”"), opens: (title.textContent ?? "").startsWith("“"), cut: words.scrollWidth > words.clientWidth + 1,
          quoteShown: quote.width > 0 && quote.right <= box.right + 0.5 && box.right <= outer.right + 0.5, scroll: document.documentElement.scrollWidth
        };
      });
      expect(seen, `at ${width}`).toMatchObject({ closes: true, opens: true, quoteShown: true });
      if (width === 390) expect(seen.cut, "at 390 the words are cut to fit").toBe(true);
      expect(seen.scroll, `scrollWidth at ${width}`).toBeLessThanOrEqual(width);
    }
    clean(watched);
  }, 60_000);

  it("a conversation with no name of its own (an API thread, and a copy of one) is titled by its first input on Home and in the header, never by an id",
    async () => {
      const { watched, page } = await open();
      await page.waitForSelector(HOME_READY);
      // The server names a thread made with no name by its id.
      const asked = await dev.api("/studio/v1/threads", { entryId: "router" });
      expect(asked.name).toBe(asked.id);
      const run = await dev.api(`/studio/v1/threads/${encodeURIComponent(asked.id)}/runs`, { input: { question: "Where is parcel B-77?" } });
      await expect.poll(async () => (await dev.api(`/studio/v1/runs/${encodeURIComponent(run.id)}`)).status, { timeout: 30_000 }).toBe("succeeded");
      const copy = await dev.api(`/studio/v1/threads/${encodeURIComponent(asked.id)}/copy`, {});
      expect(copy.name).toBe(`${asked.id} (copy)`);
      const gated = await dev.api("/studio/v1/threads", { entryId: "review-gate" });
      await dev.api(`/studio/v1/threads/${encodeURIComponent(gated.id)}/runs`, { input: { note: "Refund for order A-2002" } });
      const title = (threadId: string) => page.locator(`[data-testid="recent-row"][data-thread-id="${threadId}"] [data-testid="recent-title"]`);
      await expect.poll(async () => (await title(copy.id).textContent().catch(() => ""))?.trim(), { timeout: 15_000 }).toBe("Where is parcel B-77? (copy)");
      expect((await title(asked.id).textContent())?.trim()).toBe("Where is parcel B-77?");
      const waiting = page.locator('[data-testid="home-waiting-row"]', { hasText: "Refund for order A-2002" });
      await waiting.waitFor({ timeout: 15_000 });
      expect((await waiting.textContent())?.replace(/\s+/g, " ")).toMatch(/^Review gate needs your approval\s*“Refund for order A-2002”\s*just now\s*Review/);
      expect(await idsShown(page)).toEqual([]);
      expect(await page.evaluate(() => document.body.innerText)).not.toContain(asked.id);
      expect(await axeFindings(page), "axe on Home, lived in").toEqual([]);
      const shot = await shoot(page, engine, "home-unnamed", watched);
      expect(shot.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
      // Opened, the header says the same title; it is never the id.
      await waiting.click();
      await page.waitForFunction(() => window.location.hash.includes("tab=decision"));
      const crumb = page.locator('nav[aria-label="Breadcrumb"] .crumb-thread');
      await crumb.waitFor({ timeout: 10_000 });
      expect((await crumb.textContent())?.trim()).toBe("Refund for order A-2002");
      expect(await page.locator('nav[aria-label="Breadcrumb"]').evaluate((nav) => (nav as HTMLElement).innerText)).not.toMatch(/thread_/);
      // One crumb link: the agent's, back to its workspace (the project's is words; the Studio mark goes Home).
      expect(await page.locator('nav[aria-label="Breadcrumb"] a[href]').evaluateAll((links) => links.map((link) => link.getAttribute("data-testid")))).toEqual(["header-entry"]);
      expect(await smallTargets(page, "header"), "header targets on a conversation").toEqual([]);
      clean(watched);
    }, 90_000);

  it("keys: ↓ and ↑ move between cards, Enter focuses the card's ask box, g r jumps to Recent", async () => {
    const { watched, page } = await open();
    await page.waitForSelector(HOME_READY);
    const cards = await page.locator('[data-testid="agent-card"]').evaluateAll((items) => items.map((item) => item.getAttribute("data-entry-id")));
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.entryId)).toBe(cards[1]);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.entryId)).toBe(cards[1]);
    await page.keyboard.press("ArrowUp");
    // A digit on a card with no examples (the fixture declares none) sends nothing.
    await page.keyboard.press("1");
    expect(await page.evaluate(() => window.location.hash)).not.toMatch(/^#\/t\//);
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe(`ask-${cards[0]}`);
    // A letter typed in the ask box stays text: no jump.
    await page.keyboard.type("g r");
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement).value)).toBe("g r");
    await page.locator('[data-testid="home-recent"] h2').click();
    await page.keyboard.press("g");
    await page.keyboard.press("r");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid)).toBe("recent-row");
    clean(watched);
  }, 60_000);

  it("a project with no agents says so, with the manifest to add and Copy", async () => {
    const empty = path.join(ws.dir, "empty-project");
    await mkdir(empty, { recursive: true });
    await writeFile(path.join(empty, "omega.studio.json"), JSON.stringify({ name: "support-desk", entries: [] }));
    const second = await startDev(empty, ws.env);
    try {
      const { watched, page } = await open(second.link);
      await page.waitForSelector('[data-testid="entries-home"][data-state="empty"]');
      expect((await page.locator('[data-testid="home-empty"] h1').textContent())?.trim()).toBe("No agents found in support-desk.");
      const snippet = JSON.parse((await page.locator('[data-testid="manifest-snippet"]').textContent())!);
      expect(snippet.entries[0]).toMatchObject({ kind: "workflow", export: "workflow" });
      expect(await page.locator('[data-testid="copy-manifest"]').count()).toBe(1);
      expect(await page.locator("body").textContent()).not.toMatch(/LangGraph (projects )?(open|work)s? here(?! yet)/);
      expect(await calmViolations(page)).toEqual([]);
      const shot = await shoot(page, engine, "home-empty", watched);
      expect(shot.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
      expect(shot.narrowControls, "controls at rest at 390").toBeLessThanOrEqual(14);
      clean(watched);
    } finally {
      second.child.kill("SIGKILL");
    }
  }, 90_000);
});
