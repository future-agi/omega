// Lane U3, slice S1: what the map's words and targets promise (STUDIO-10X §6.5, calm rules 9, 10, 12 and 15) in
// Chromium, Firefox and WebKit against the BUILT `omega dev` on a copy of the Studio fixture project, scripted and
// keyless: a wait or approval that waits says what it asks and never its runtime record, and an answer reads as the
// answer on every card it reaches; every target on the map is at least 24 x 24 px measured at the 0.85 scale floor;
// a cut label has its whole text one hover away. The rest of the map is u3-map.spec.ts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { answerWait, go, mapCards, matches, mapSettled, mapZoom, panIntoView, shootState, smallMapTargets, startRun, waitCard, waitForRun } from "./u3-map.js";

const QUESTION = { question: "Which lane?" };
const FLOOR = 0.85;
/** What a card must never show (calm rules 9 and 12): a runtime record or one of its ids. */
const RUNTIME = /[{}]|nodeId|resumeKey|approvalId|"kind"|waiting:/;

describe.each(e2eEngines())("U3 the map's words and targets in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`u3-map-words-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  async function openPage(width = 1440, height = 900): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    return { watched, page };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.errors, "page errors").toEqual([]);
    expect(watched.elsewhere, "requests that left the machine").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    await watched.context.close();
  }

  const routerRun = (extra: Record<string, unknown> = {}) => startRun(dev, "/studio/v1/runs", { entry: "router", input: QUESTION, ...extra });

  it("a wait or approval that waits says what it asks, never its runtime record; answered, the wait and the answer card read the answer", async () => {
    const { watched, page } = await openPage();
    const pair = await startRun(dev, "/studio/v1/runs", { entry: "approval-pair", input: { order: "A-9" } });
    await waitForRun(dev, pair, "waiting");
    await go(page, `#/e/approval-pair?run=${encodeURIComponent(pair)}`);
    await waitCard(page, "refund", "waiting");
    await waitCard(page, "discount", "waiting");
    const asking = await mapCards(page);
    expect(matches(asking.refund, { word: "Waiting for you", line2: "Refund over $100 needs a person." }), "the refund card's word, line2").toBe(true);
    expect(matches(asking.discount, { word: "Waiting for you", line2: "Discount over 20% needs a person." }), "the discount card's word, line2").toBe(true);
    for (const card of Object.values(asking)) {
      expect(RUNTIME.test(card.text), `${card.id}: no runtime words on the card`).toBe(false);
      expect(RUNTIME.test(card.line2Title ?? ""), `${card.id}: no runtime words in its title`).toBe(false);
    }
    await shootState(page, engine, "07-approvals-asking", () => waitCard(page, "discount", "waiting"), watched.violations);

    const wait = await startRun(dev, "/studio/v1/runs", { entry: "wait-answer", input: { customer: "C-7" } });
    await waitForRun(dev, wait, "waiting");
    await go(page, `#/e/wait-answer?run=${encodeURIComponent(wait)}`);
    await waitCard(page, "plan", "waiting");
    const question = (await mapCards(page)).plan!;
    expect(matches(question, { word: "Waiting for you", line2: "Which plan should the customer move to?" }), "the question card's word, line2").toBe(true);
    expect(RUNTIME.test(question.text + (question.line2Title ?? "")), "no runtime words on the question card").toBe(false);
    await answerWait(dev, wait, "plan", { plan: "pro", seats: 3, note: "Customer wants the pro plan from Monday" });
    await waitCard(page, "final", "done");
    const answered = await mapCards(page);
    expect(matches(answered.plan, { word: "Done", line2: 'plan: "pro" · seats: 3 · note: "Customer wants…' }), "the plan card's word, line2").toBe(true);
    expect(matches(answered.final, { word: "Done", line2: 'plan: "pro" · seats: 3 · note: "Customer wants…' }), "the final card's word, line2").toBe(true);
    for (const card of Object.values(answered)) expect(RUNTIME.test(card.text), `${card.id}: no runtime words on the card`).toBe(false);
    await shootState(page, engine, "08-wait-answered", () => waitCard(page, "final", "done"), watched.violations);
    await finish(watched);
  }, 120_000);

  it("every target on the map is at least 24 × 24 px on screen, measured at the 0.85 floor (nested graph opened; 1280 × 720 with the panel open)", async () => {
    // At 1280 × 720 the opened nested graph is drawn close to the floor. (At 1440 × 900 the conversation page's map column
    // is tall enough to fit it at 0.90.)
    const { watched, page } = await openPage(1280, 720);
    // Open navigates into the child graph (breadcrumbs Root → child) instead of expanding it in place.
    const crumbs = page.locator('nav[aria-label="Graph location"]');
    const cardIds = () => page.locator('[data-testid="studio-node"]').evaluateAll((cards) =>
      cards.map((card) => card.getAttribute("data-node-id") ?? "").sort());
    const checkTargets = async (): Promise<void> => {
      for (const card of await page.locator('[data-testid="studio-node"]').all()) {
        await panIntoView(page, card);
        await card.hover();
        expect(await smallMapTargets(page)).toEqual([]);
      }
      expect(await smallMapTargets(page)).toEqual([]);
    };
    await go(page, "#/e/nested");
    await page.waitForSelector('[data-testid="node-expand"]');
    await mapSettled(page);
    expect(await smallMapTargets(page)).toEqual([]);
    const rootIds = await cardIds();
    expect(rootIds.length).toBeGreaterThan(0);
    await page.locator('[data-testid="node-expand"]').first().click();
    await crumbs.getByRole("link", { name: "Whole graph", exact: true }).waitFor();
    await crumbs.locator('[aria-current="page"]').waitFor();
    await expect.poll(async () => { const ids = await cardIds(); return ids.length > 0 && JSON.stringify(ids) !== JSON.stringify(rootIds); },
      { timeout: 30_000 }).toBe(true);
    await mapSettled(page);
    // The child view is fitted on its own (about 0.855 at 1280 × 720 in Chromium), so it is drawn at or above the floor,
    // not pinned to it: the targets below are measured at that zoom.
    expect(await mapZoom(page), "the opened nested graph is drawn no smaller than the floor").toBeGreaterThanOrEqual(FLOOR);
    await page.waitForTimeout(400);
    expect(await page.locator('[data-testid="map-fit"][data-moved="true"]').count(), "opening a nested node is not a pan or zoom: no Fit").toBe(0);
    await checkTargets();
    await crumbs.getByRole("link", { name: "Whole graph", exact: true }).click();
    await expect.poll(() => crumbs.getByRole("link", { name: "Whole graph", exact: true }).count()).toBe(0);
    await page.waitForSelector('[data-testid="node-expand"]');
    await expect.poll(cardIds).toEqual(rootIds);
    await mapSettled(page);
    await page.waitForTimeout(400);
    expect(await page.locator('[data-testid="map-fit"][data-moved="true"]').count(), "returning to Root is not a move either").toBe(0);
    await checkTargets();
    await watched.context.close();

    const runId = await routerRun();
    await waitForRun(dev, runId, "succeeded");
    const small = await openPage(1280, 720);
    await go(small.page, `#/e/router?run=${encodeURIComponent(runId)}&node=route`);
    await waitCard(small.page, "final", "done");
    await mapSettled(small.page);
    expect(await mapZoom(small.page)).toBeGreaterThanOrEqual(FLOOR);
    for (const id of ["route", "fast"]) {
      await small.page.locator(`[data-testid="studio-node"][data-node-id="${id}"]`).hover();
      expect(await smallMapTargets(small.page), id).toEqual([]);
    }
    await finish(small.watched);
  }, 90_000);

  it("a name or line 2 that is cut, by the text or by CSS, has its whole text one hover away", async () => {
    // The Input card reads a one-field input as its words (as Chat does), so the question is long enough to be cut without the field name.
    const long = "Which lane should this order take, the fast one or the slow one?";
    const runId = await routerRun({ input: { question: long } });
    await waitForRun(dev, runId, "succeeded");
    const { watched, page } = await openPage();
    await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
    await waitCard(page, "final", "done");
    await expect.poll(async () => ((await mapCards(page)).input?.line2Title ?? null) === long, { message: "the cut input line keeps the whole question in its title" }).toBe(true);
    const cards = await mapCards(page);
    // Cut by CSS (the whole words in the line) or by the text (its start and an ellipsis); either way the title has all of it.
    const line2 = cards.input?.line2 ?? "";
    expect((line2 === long && cards.input?.line2Cut === true) || (line2.endsWith("…") && long.startsWith(line2.slice(0, -1).trimEnd())), "the input card's line2 is the question, cut").toBe(true);
    for (const card of Object.values(cards)) {
      if (card.line2Cut) expect(card.line2Title, card.id).not.toBeNull();
      if (card.nameCut) expect(card.nameTitle === card.name, `${card.id}: a cut name has its whole text in a title`).toBe(true);
      if (!card.line2Cut && card.line2 !== null && !card.line2.endsWith("…")) expect(card.line2Title === null, `${card.id}: uncut text has no title`).toBe(true);
    }
    await finish(watched);
  }, 90_000);
});
