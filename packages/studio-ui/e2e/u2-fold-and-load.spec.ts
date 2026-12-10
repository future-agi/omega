// U2 (STUDIO-10X S1), fix round 3: the composer's fold, the Map row and "code no longer loads", end to end, in Chromium,
// Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` with a temp HOME/XDG
// (harness.ts). Scripted: the fixture's keyless function models (deterministic). Every non-loopback request, CSP
// violation and page error fails. Each check answers a finding of the independent verification (s1-u2-verify3):
//
//   fold       a form agent's long note (one support email, 1,091 characters) folds to ONE line ending in Edit after the
//              first send, so after Done the answer is on screen with no click (calm rule 1) at 1440 and at 390; Edit
//              shows the note whole (calm rule 15)
//   map row    below two columns, Map sits in a row of its own above the story: the story scrolls under the row, never
//              under the button (§6.3: nothing overlays the story)
//   no load    save a syntax error while a failure card is open: in the composer's place, "support-tools.ts no longer
//              loads" with the error by line, the line follows a second save, and the fix brings the composer and
//              Retry this step back (§6.9 "Code no longer loads"); never the server's "cannot be forked" sentence
//   beside     the threads rail and a node's panel open beside the two columns (fix round 5, on the merged build): the
//              columns give way (the story first, to 360 px), so the map ends where the panel starts, keeps room for a
//              card and never takes a panel button's click, and the page never scrolls sideways, at 1440 and at 1280

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, showOptional, typeJson } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { axeSerious, evidenceDir, filledButtons, openRailOnLoad, shoot, smallTargets } from "./u2-support.js";

// One support email: 6 copies of a 182-character paragraph (1,097 characters with the spaces between), as long as the
// verifier's 1,091.
const PARAGRAPH = "Hello, my order A-1001 never arrived. I paid for express shipping on the 3rd and the tracking page has said held at depot for nine days. Please refund it or send it again. Thank you.";
const EMAIL = Array.from({ length: 6 }, () => PARAGRAPH).join(" ");

type Box = { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number; readonly height: number };

describe.each(e2eEngines())("U2 fold, Map row and code that no longer loads in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const measured: Record<string, unknown> = {};

  beforeAll(async () => {
    ws = await workspace(`u2-fold-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `u2-fold-${engine}.json`), `${JSON.stringify(measured, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hash: string, viewport = { width: 1440, height: 900 }, rail = false): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    if (rail) await openRailOnLoad(page);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  const box = (page: Page, selector: string): Promise<Box> => page.locator(selector).last().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, height: rect.height };
  });

  /** The composer, its folded line and the story at this width: the answer must be on screen with no click (rule 1). */
  async function foldAt(page: Page, width: 1440 | 390): Promise<Record<string, number>> {
    await page.setViewportSize(width === 390 ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    // No scrolling here: the story keeps its end in view when the window changes size, as it does when the turn ends.
    await page.waitForTimeout(250);
    const composer = await box(page, ".composer");
    const summary = await box(page, '[data-testid="composer-summary"]');
    const story = await box(page, ".story-scroll");
    const answer = await box(page, '[data-testid="answer"]');
    const seen = Math.min(answer.bottom, story.bottom) - Math.max(answer.top, story.top);
    const viewport = width === 390 ? 844 : 900;
    // On a phone its Edit is a 44 px target (every story control is), so one line is as tall as that.
    expect(summary.height, `${width}: the folded line is one line`).toBeLessThanOrEqual(width === 390 ? 44 : 36);
    // A phone gives the folded line and each of the foot's two rows (JSON, project and Run, then the model) a 44 px target.
    expect(composer.height, `${width}: the composer stays small`).toBeLessThanOrEqual(width === 390 ? 190 : 140);
    expect(story.height, `${width}: the story keeps most of the screen`).toBeGreaterThanOrEqual(viewport * (width === 390 ? 0.5 : 0.6));
    expect(seen, `${width}: the answer is on screen with no click`).toBeGreaterThanOrEqual(Math.min(answer.height, 40));
    // The value is cut by the line's width (an ellipsis), Edit stays beside it, and the hover title holds all of it.
    const code = page.locator('[data-testid="composer-summary"] code');
    expect(await code.evaluate((element) => getComputedStyle(element).textOverflow)).toBe("ellipsis");
    expect(await code.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    expect(await code.getAttribute("title")).toContain(EMAIL);
    const edit = await box(page, '[data-testid="composer-edit"]');
    expect(Math.abs(edit.top + edit.height / 2 - (summary.top + summary.height / 2)), `${width}: Edit sits on the folded line`).toBeLessThanOrEqual(4);
    return { composer: Math.round(composer.height), summary: Math.round(summary.height), story: Math.round(story.height), answerSeen: Math.round(seen) };
  }

  it("a long note folds to one line ending in Edit; the answer is on screen with no click at 1440 and 390; Map has its own row", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    expect(EMAIL.length).toBeGreaterThanOrEqual(1_085);
    await page.locator(S.field("/note")).fill(EMAIL);
    await page.locator(S.field("/file")).fill("email.txt");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    // A turn that waits has not ended, and says so in the present. The card (from the decisions) can come a moment
    // before the step count (from the run): the line is read once both are in.
    await expect.poll(() => page.locator('[data-testid="steps-toggle"]').innerText(), { timeout: 10_000 })
      .toMatch(/^Support tools is waiting for you · 2 steps so far$/);
    // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
    await page.locator('[data-testid="decision"] [data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await page.locator('[data-testid="answer"]').waitFor();
    measured.fold1440 = await foldAt(page, 1440);
    measured.fold390 = await foldAt(page, 390);
    await shoot(page, engine, "fold-long-note", watched);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    expect(await filledButtons(page)).toEqual(["Run ↵"]);
    expect(await smallTargets(page), "targets under 24×24 at 390").toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "no horizontal scroll at 390").toBeLessThanOrEqual(390);

    // Map at 390: a button in the header (STUDIO-10X §6.3 widths), never over the story; the story's box starts under the
    // header, wherever it is scrolled, and nothing of the story sits under the button.
    const header = await box(page, '[data-testid="header"]');
    const map = await box(page, '[data-testid="map-open"]');
    const story = await box(page, ".story-scroll");
    expect(map.top).toBeGreaterThanOrEqual(header.top);
    expect(map.bottom).toBeLessThanOrEqual(header.bottom);
    expect(story.top, "the story starts under the header").toBeGreaterThanOrEqual(header.bottom - 0.5);
    expect(await page.locator('[data-testid="story-bar"]').count(), "no bar over the story").toBe(0);
    for (const at of [0, 0.5, 1]) {
      await page.locator(".story-scroll").evaluate((element, share) => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true })); // the reader's own scroll
        element.scrollTop = (element.scrollHeight - element.clientHeight) * share;
      }, at);
      // What is under the button's middle is the button: no story row sits under it at any scroll position.
      expect(await page.locator('[data-testid="map-open"]').evaluate((button) => {
        const rect = button.getBoundingClientRect();
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === button;
      }), `the Map button is clear at scroll ${at}`).toBe(true);
    }
    measured.mapRow390 = { header: Math.round(header.height), storyTop: Math.round(story.top), headerBottom: Math.round(header.bottom) };
    await page.locator('[data-testid="map-open"]').click();
    await page.waitForSelector('[data-testid="map-pane"]');
    await page.locator('[data-testid="view-story"]').click();
    await page.waitForSelector('[data-testid="map-open"]');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Edit shows the note whole (calm rule 15: nothing a person can edit is cut).
    await page.locator('[data-testid="composer-edit"]').click();
    expect(await page.locator(S.field("/note")).inputValue()).toBe(EMAIL);
    expect(await axeSerious(page), "axe on the folded composer").toEqual([]);
    await page.keyboard.press("Escape");
    await finish(watched);
  }, 180_000);

  it("a cancelled turn says the steps it started and how many finished, as its note does", async () => {
    const { watched, page } = await openPage("#/e/slow-steps");
    await typeJson(page, JSON.stringify({ question: "go" }));
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="step-row"][data-step-node="step1"]').waitFor({ timeout: 20_000 });
    await page.locator(S.runAction).click();
    await page.waitForSelector('[data-testid="turn"][data-status="cancelled"]', { timeout: 20_000 });
    const note = await page.locator('[data-testid="turn-cancelled"]').innerText();
    const line = await page.locator('[data-testid="steps-toggle"]').innerText();
    measured.cancelled = { line, note };
    // "started 2 steps · 1 finished" beside "Cancelled after 1 step.", or "started 3 steps · 2 finished" beside
    // "Cancelled after 2 steps.": the two agree.
    const started = Number(/started (\d+) steps?/.exec(line)?.[1] ?? "-1");
    const finished = /· none finished/.test(line) ? 0 : Number(/· (\d+) finished/.exec(line)?.[1] ?? "-1");
    expect(started).toBeGreaterThanOrEqual(1);
    expect(note).toBe(finished === 0 ? "Cancelled before a step finished." : `Cancelled after ${finished} step${finished === 1 ? "" : "s"}.`);
    expect(line).not.toMatch(/worked on it/);
    await finish(watched);
  }, 120_000);

  it("two approvals waiting at once: the card is the first waiting step's, the other is the Also-waiting line", async () => {
    const { watched, page } = await openPage("#/e/approval-pair");
    await page.locator(S.runSubmit).click();
    await page.locator(".decision-also", { hasText: "Also waiting for you" }).waitFor({ timeout: 30_000 });
    // The rows, the card and the Also-waiting line are read together, until they agree: each can render a frame apart on
    // a busy machine (rows read once, then the line polled against them, failed a Firefox full suite with no word of
    // what it showed). A page that never agrees fails with what it showed last.
    const seenNow = async () => ({
      waiting: await page.locator('[data-testid="step-row"][data-kind="step"][data-status="waiting"] .step-title').allInnerTexts(),
      card: (await page.locator('[data-testid="decision"] .decision-head strong').first().innerText()).trim(),
      also: (await page.locator(".decision-also", { hasText: "Also waiting for you" }).innerText()).replace(/\s+/g, " ").trim()
    });
    const agrees = (seen: Awaited<ReturnType<typeof seenNow>>) => seen.waiting.length === 2 && seen.card.startsWith(seen.waiting[0]!)
      && seen.also.startsWith(`Also waiting for you: ${seen.waiting[1]}`);
    let seen = await seenNow();
    for (const until = Date.now() + 10_000; !agrees(seen) && Date.now() < until;) {
      await page.waitForTimeout(100);
      seen = await seenNow();
    }
    measured.approvalPair = seen;
    const { waiting, card, also } = seen;
    expect(waiting, `two steps wait: ${JSON.stringify(seen)}`).toHaveLength(2);
    expect(card.startsWith(waiting[0]!), `the card is the first waiting row's: ${JSON.stringify(seen)}`).toBe(true);
    expect(also.startsWith(`Also waiting for you: ${waiting[1]}`), `the Also-waiting line names the other: ${JSON.stringify(seen)}`).toBe(true);
    await finish(watched);
  }, 120_000);

  // Last: it edits the project's code (support-tools.ts), restored after.
  it("code that no longer loads: the cause card in the composer's place names the file and line, follows a save, and a fix brings Retry back", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await page.locator(S.field("/note")).fill("Customer asked for a refund.");
    await page.locator(S.field("/file")).fill("k5-broken.txt");
    await showOptional(page); // Fail sync is optional: behind "+ 1 optional" (§6.4).
    await page.locator(S.field("/failSync")).check();
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
    await page.locator('[data-testid="decision"] [data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="failure-card"] [data-testid="retry-plan"]').waitFor({ timeout: 30_000 });
    expect(await filledButtons(page)).toEqual(["Retry this step"]);

    const file = path.join(ws.project, "entries", "support-tools.ts");
    const source = readFileSync(file, "utf8");
    const lines = source.split("\n");
    const anchor = lines.findIndex((line) => line.includes("if (args.fail === true) throw new Error(SYNC_FAILURE);"));
    expect(anchor).toBeGreaterThan(0);
    /** The source with a syntax error on a line of its own after `at` (0-based); returns the file and the error's 1-based line. */
    const broken = (at: number) => [[...lines.slice(0, at + 1), "const = ;", ...lines.slice(at + 1)].join("\n"), at + 2] as const;
    const lineSaid = async () => Number(/^Syntax error at line (\d+)\b/.exec(await page.locator('[data-testid="code-not-loading-detail"]').innerText())?.[1] ?? "0");
    // Every DOM change from the save on: the server's refusal to fork ("cannot run here") never shows, not even for a frame.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __refused: string[] }).__refused = seen;
      new MutationObserver(() => {
        const refused = document.querySelector('[data-testid="retry-refused"]');
        if (refused !== null) seen.push(refused.textContent ?? "");
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    try {
      const [first, firstLine] = broken(anchor);
      writeFileSync(file, first);
      const cause = page.locator('[data-testid="cannot-run"][data-cause="code"]');
      await cause.waitFor({ timeout: 30_000 });
      expect(await page.locator('[data-testid="code-not-loading-head"]').innerText()).toBe("support-tools.ts no longer loads");
      // The reload notice never says the code is fine when it is not.
      await expect.poll(() => page.locator('[data-testid="reload-line"]').textContent(), { timeout: 10_000 }).toBe("Code reloaded, but support-tools didn't load");
      await expect.poll(lineSaid, { timeout: 10_000 }).toBe(firstLine);
      expect(await page.locator('[data-testid="code-not-loading-next"]').innerText()).toMatch(/^Send and Retry this step come back as soon as it loads/);
      // Nothing that cannot work is shown: no composer, no Retry, and never the server's refusal to fork.
      expect(await page.locator('[data-testid="input-editor"]').count()).toBe(0);
      await expect.poll(() => page.locator('[data-testid="retry-step"], [data-testid="retry-refused"], [data-testid="retry-plan"]').count(), { timeout: 10_000 }).toBe(0);
      expect(await page.locator('[data-testid="story"]').innerText()).not.toMatch(/cannot be forked|cannot run here/);
      expect(await page.evaluate(() => (window as unknown as { __refused: string[] }).__refused), "the refusal flashed").toEqual([]);
      expect(await filledButtons(page)).toEqual([]);
      expect(await smallTargets(page)).toEqual([]);
      expect(await axeSerious(page), "axe on code that no longer loads").toEqual([]);
      measured.codeNotLoading = { head: await page.locator('[data-testid="code-not-loading-head"]').innerText(), detail: await page.locator('[data-testid="code-not-loading-detail"]').innerText() };
      await shoot(page, engine, "code-not-loading", watched);

      // A second save moves the error: the card says the new line (it updates itself).
      const [second, secondLine] = broken(anchor + 3);
      writeFileSync(file, second);
      await expect.poll(lineSaid, { timeout: 30_000 }).toBe(secondLine);

      // The fix: the composer and Retry this step come back, and the retry says it runs the reloaded code.
      writeFileSync(file, source);
      await cause.waitFor({ state: "detached", timeout: 30_000 });
      await page.locator('[data-testid="input-editor"]').waitFor({ timeout: 10_000 });
      await page.locator('[data-testid="retry-step"]').waitFor({ timeout: 20_000 });
      await expect.poll(() => page.locator('[data-testid="retry-reloaded"]').count(), { timeout: 15_000 }).toBe(1);
      await expect.poll(() => filledButtons(page), { timeout: 10_000 }).toEqual(["Retry this step"]);
    } finally {
      writeFileSync(file, source);
    }
    await finish(watched);
  }, 180_000);
  // A node now opens its step view in the story's column (STUDIO-10X §6.6); what still opens beside the map is a step's
  // State (and the fork editor), so the columns are measured with that panel open.
  it("beside the rail and a step's State panel the columns give way: the map ends where the panel starts, keeps room for a card, takes no panel click, and the page never scrolls sideways", async () => {
    const run = await dev.api("/studio/v1/runs", { entry: "router", input: { question: "Which lane?" } });
    expect(run.status).toBe("succeeded");
    const { watched, page } = await openPage(`#/e/router?run=${encodeURIComponent(run.id)}&step=2&tab=state`, { width: 1440, height: 900 }, true);
    for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
      await page.setViewportSize(viewport);
      await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]');
      await page.waitForSelector('.workspace-story > .panel');
      await page.waitForSelector('[data-testid="map-pane"] .react-flow__node');
      const seen = await page.evaluate(() => {
        const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const panel = rect(".workspace-story > .panel");
        const map = rect('[data-testid="map-pane"]');
        const story = rect(".story-pane");
        const rail = rect(".workspace-story > .rail");
        // What a click on each of the panel's buttons lands on.
        const route = document.querySelector('[data-testid="map-pane"] [data-testid="studio-node"][data-node-id="route"]')!.getBoundingClientRect();
        const routeHit = document.elementFromPoint(route.left + route.width / 2, route.top + route.height / 2);
        const stolen = [...document.querySelectorAll<HTMLElement>(".workspace-story > .panel button")].filter((button) => {
          const box = button.getBoundingClientRect();
          if (box.width === 0 || box.bottom < 0 || box.top > window.innerHeight) return false;
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return hit !== null && !button.contains(hit) && !hit.contains(button);
        }).map((button) => button.textContent?.trim() ?? "");
        return {
          railOpen: rail.width > 100, mapEndsAtPanel: map.right <= panel.left + 0.5, storyWidth: Math.round(story.width),
          mapWidth: Math.round(map.width), scrollWidth: document.documentElement.scrollWidth, stolen,
          routeTakesItsClick: routeHit !== null && routeHit.closest('[data-node-id="route"]') !== null
        };
      });
      measured[`beside-${viewport.width}`] = seen;
      expect(seen.railOpen, `${viewport.width}: the rail is open`).toBe(true);
      expect(seen.mapEndsAtPanel, `${viewport.width}: the map ends where the panel starts (${seen.mapWidth} px wide)`).toBe(true);
      // With a node's panel open the story gives way first (to 360 px), so the map keeps room for a card at the floor.
      expect(seen.storyWidth, `${viewport.width}: the story keeps 360 px`).toBeGreaterThanOrEqual(360);
      expect(seen.mapWidth, `${viewport.width}: the map keeps room for a card`).toBeGreaterThanOrEqual(300);
      expect(seen.routeTakesItsClick, `${viewport.width}: the selected node's card takes its own click`).toBe(true);
      expect(seen.stolen, `${viewport.width}: panel buttons whose click lands elsewhere`).toEqual([]);
      expect(seen.scrollWidth, `${viewport.width}: no sideways scroll`).toBeLessThanOrEqual(viewport.width);
    }
    await finish(watched);
  }, 90_000);
});
