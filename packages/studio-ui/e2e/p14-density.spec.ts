// P14 (STUDIO-10X calm rule 14, ruling 2026-10-21: cut controls, never raise the budget), end to end, in Chromium,
// Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` with a temp HOME/XDG
// (harness.ts). Scripted: the fixture's keyless function models (deterministic). Counted as the spec counts (density.ts:
// only the spec's exclusions, never the product's own content mark), at 1440, 1024 and 390, in every state of the
// agent workspace and on Home:
//
//   at rest (at most 14)   Home; a new conversation before its first answer; waiting at a decision; a failure card;
//                          an answer after a decision; three answered turns; paused at a pause point; the step view a
//                          Why? opens, then with every call shown, then with its raw record shown (verdict S1-r9 #1);
//                          a turn read raw (its event stream under it)
//   while a turn runs      at most 10
//   and, behind an answer's ⋯ (verdict S1-r10), at most 14 with each open: a turn run again (Version 2 of 2), its
//   Timing in the map's place, its run record, and the conversations list; at 390 no state at rest says Compare (it is
//   one ⋯ away, in Tests…, read-only there: s2-polish.spec.ts test 3)
//
// The map's header holds no control at rest (its picker, settings, ⋯ and Handoffs are cut; Fit shows after a pan or
// zoom), and the conversations rail has no toggle of its own (⋯ > Show conversations, or `\`). Evidence:
// `p14-<engine>.json` (every count and what was counted) and a screenshot per state and width.

import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, showOptional, takenEdgeIds, toggleStepRaw, turnAction } from "../src/testing/page-objects.js";
import { AT_REST_BUDGET, CHATS_LIST_BUDGET, density, RUNNING_BUDGET, type Density } from "./density.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { axeSerious, evidenceDir } from "./u2-support.js";

const SIZES = [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }] as const;
type Width = (typeof SIZES)[number]["width"];
const NOTE = "Customer asked for a refund of order A-1001.";

describe.each(e2eEngines())("P14 the density budget in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const counts: Record<string, Partial<Record<Width, Density>>> = {};

  beforeAll(async () => {
    ws = await workspace(`p14-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `p14-${engine}.json`), `${JSON.stringify(counts, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hash: string | undefined, size: { readonly width: number; readonly height: number } = SIZES[0]): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { ...size } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    if (hash !== undefined) {
      await page.evaluate((target) => { window.location.hash = target; }, hash);
      await page.waitForSelector('[data-testid="story"]');
    }
    return { watched, page };
  }

  /** Counts the state at each width (the page goes back to 1440 after); each count within `budget`, with a shot. */
  async function measure(page: Page, state: string, budget: number, sizes: ReadonlyArray<(typeof SIZES)[number]> = SIZES): Promise<void> {
    counts[state] ??= {};
    for (const size of sizes) {
      await page.setViewportSize({ ...size });
      // The layout follows the width (the map beside the story at 1440, Story / Map in the header narrower).
      await page.waitForFunction(({ width, workspace }) => {
        if (window.innerWidth !== width) return false;
        const phoneMenu = document.querySelector<HTMLElement>('[data-testid="header-menu"]');
        const phoneShown = phoneMenu !== null && getComputedStyle(phoneMenu).display !== "none";
        if (phoneShown !== (width < 600)) return false;
        if (workspace) {
          const toggle = document.querySelector('[data-testid="view-toggle"]') !== null;
          if (toggle !== (width < 1280)) return false;
        }
        return true;
      }, { width: size.width, workspace: state !== "home" });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const found = await density(page, { chatsOpened: state === "conversations" });
      counts[state]![size.width] = found;
      // Compare lives in the Tests sheet (⋯ > Tests…, read-only at 390): no state at rest says it on the page itself.
      if (size.width === 390) expect(await page.locator("body").innerText(), `${state} at 390 says nothing of Compare at rest`).not.toMatch(/\bCompare\b/);
      await page.screenshot({ path: path.join(evidenceDir(), `p14-${engine}-${state}-${size.width}.png`) });
      expect(found.count, `${state} at ${size.width}: ${found.counted.join(", ")}`).toBeLessThanOrEqual(budget);
      // The chats list the person opened (the state "conversations") is an area of its own, counted apart from the work.
      expect(found.chats.length, `${state} at ${size.width}, the chats list: ${found.chats.join(", ")}`).toBeLessThanOrEqual(CHATS_LIST_BUDGET);
    }
    if (sizes.length > 1) {
      await page.setViewportSize({ ...SIZES[0] });
      await page.waitForFunction(({ width, workspace }) => {
        if (window.innerWidth !== width) return false;
        if (workspace && document.querySelector('[data-testid="view-toggle"]') !== null) return false;
        return true;
      }, { width: SIZES[0].width, workspace: state !== "home" });
    }
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  /** support-tools: a write_file decision, then (with `failSync`) a failure card at Sync. */
  async function startSupportTools(page: Page, file: string, failSync: boolean): Promise<void> {
    await page.locator(S.field("/note")).fill(NOTE);
    await page.locator(S.field("/file")).fill(file);
    if (failSync) {
      await showOptional(page);
      await page.locator(S.field("/failSync")).check();
    }
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
  }

  it("Home at rest", async () => {
    const { watched, page } = await openPage(undefined);
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
    await page.waitForSelector('[data-testid="agent-card"], [data-testid="entry-row"]');
    await measure(page, "home", AT_REST_BUDGET);
    await finish(watched);
  }, 120_000);

  it("a new conversation before its first answer", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await page.waitForSelector(S.runSubmit);
    await measure(page, "new-conversation", AT_REST_BUDGET);
    await finish(watched);
  }, 120_000);

  it("while a turn runs: at most 10 at each width", async () => {
    for (const size of SIZES) {
      const { watched, page } = await openPage("#/e/slow-steps", size);
      await page.waitForSelector(S.runSubmit);
      await page.locator(S.runSubmit).click();
      await page.waitForSelector('[data-testid="turn"][data-status="running"]', { timeout: 20_000 });
      await measure(page, "running", RUNNING_BUDGET, [size]);
      await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
      await finish(watched);
    }
  }, 180_000);

  it("waiting at a decision, then a failure card", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await startSupportTools(page, "p14-a.txt", true);
    await measure(page, "waiting", AT_REST_BUDGET);
    await page.locator('[data-testid="decision-approve"]').click();
    await page.locator('[data-testid="failure-card"]').waitFor({ timeout: 30_000 });
    await measure(page, "failure", AT_REST_BUDGET);
    await finish(watched);
  }, 120_000);

  it("an answer after a decision; the step view Why? opens; the turn read raw", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await startSupportTools(page, "p14-b.txt", false);
    await page.locator('[data-testid="decision-approve"]').click();
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await page.waitForSelector('[data-testid="answer"]');
    await measure(page, "answer", AT_REST_BUDGET);
    await page.locator('[data-testid="turn-why"]').last().click();
    await page.waitForSelector('[data-testid="step-view"]');
    await page.waitForSelector('[data-testid="step-did"]');
    // Verdict S1-r9 #1: the step view within budget in each of its states, not only as it opens. As it opens: what it was
    // told and what it did are whole (no Show all of their own, rule 15), raw events and settings are in its ⋯.
    expect(await page.locator('[data-testid="step-told"] button, [data-testid="step-did"] button').count(), "nothing folded behind a button").toBe(0);
    expect(await page.locator('[data-testid="step-view-raw-toggle"]').count(), "Show raw events is in the ⋯").toBe(0);
    await measure(page, "step-view", AT_REST_BUDGET);
    // Show what changed in this step opens under all the rest of the step: the reader is taken to it, and Hide gives the ⋯ its focus back.
    for (const size of [SIZES[2], SIZES[0]]) {
      await page.setViewportSize({ ...size });
      const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
      const fromMenu = async () => {
        await page.locator('[data-testid="step-menu"]').click();
        await page.locator('[data-testid="step-view-changes"]').click();
      };
      await fromMenu();
      await expect.poll(focused, { message: `${size.width}: the opened part has the focus` }).toBe("state-diff-title");
      expect(await page.locator('[data-testid="state-diff-row"]').first().evaluate((row) => {
        const { top } = row.getBoundingClientRect();
        return top >= 0 && top < window.innerHeight;
      }), `${size.width}: its first change is in the window`).toBe(true);
      await fromMenu();
      await expect.poll(focused, { message: `${size.width}: closed, the focus is on the ⋯` }).toBe("step-menu");
      expect(await page.locator('[data-testid="step-state-diff"]').count()).toBe(0);
    }
    // Every call shown, under "LLM calls (N)" with no toggle (S2-TRACE: it took Show every call's place): each opens as a
    // page with no toggle of its own (rule 14), and none says an id (rule 9).
    await page.waitForSelector('[data-testid="step-view-calls"]');
    expect(await page.locator('[data-testid="step-view-calls"]').count(), "Why? opens an agent step, which made calls").toBe(1);
    await page.waitForSelector('[data-testid="node-calls"] [data-testid="call-body"]');
    expect(await page.locator('[data-testid="node-calls"] button').count(), "every call open, no toggle of its own").toBe(0);
    // Rule 12 and rule 9 (finding S1-r8 #2): the step view Why? opens is plain words, never the runtime record or an id;
    // those are only behind Show raw events. Every call is open, so what they say is read as well.
    const RUNTIME = /agentId|sessionId|traceId|learningItems|memoriesWritten|\b(run|thread|trace|workflow_run|workflow_checkpoint|tool_call)_[0-9a-f-]{6,}/;
    expect(await page.locator('[data-testid="step-view"]').innerText(), "the step view's words").not.toMatch(RUNTIME);
    await measure(page, "step-view-calls", AT_REST_BUDGET);
    // Its raw record, from the ⋯: whole, laid out in full (no box that scrolls, so no Tab stop of its own).
    expect(await page.locator('[data-testid="step-view-raw"]').count(), "the raw record is closed").toBe(0);
    await toggleStepRaw(page);
    await page.waitForSelector('[data-testid="step-view-raw"]');
    expect(await page.locator('[data-testid="step-view-raw"]').innerText(), "behind Show raw events, the record whole").toMatch(/"nodeId"/);
    expect(await page.locator('[data-testid="step-view-raw"]').evaluate((element) => element.scrollHeight <= element.clientHeight + 1), "it does not scroll").toBe(true);
    await measure(page, "step-view-raw", AT_REST_BUDGET);
    expect(await axeSerious(page), "axe: the step view with every call and its raw record").toEqual([]);
    await toggleStepRaw(page);
    await page.waitForSelector('[data-testid="step-view-raw"]', { state: "detached" });
    await page.locator('[data-testid="step-view-back"]').click();
    await page.waitForSelector('[data-testid="answer"]');
    await page.locator('[data-testid="turn-menu"]').last().click();
    await page.locator('[data-testid="turn-level-raw"]').click();
    await page.waitForSelector('[data-testid="event-stream"]');
    await page.waitForSelector('[data-testid="raw-list"]');
    await measure(page, "raw", AT_REST_BUDGET);
    // Verdict S1-r9 #5: the event stream is laid out in full (the story scrolls it), never a scrolling box a keyboard cannot
    // reach; axe finds nothing serious, and nothing runs past the edge at 390 (P10).
    const list = page.locator('[data-testid="raw-list"]');
    expect(await list.evaluate((element) => element.scrollHeight <= element.clientHeight + 1 && element.scrollWidth <= element.clientWidth + 1),
      "the event list does not scroll").toBe(true);
    expect(await axeSerious(page), "axe: a turn read raw").toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => window.innerWidth === 390);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "scrollWidth at 390, read raw").toBeLessThanOrEqual(390);
    expect(await axeSerious(page), "axe: a turn read raw at 390").toEqual([]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForFunction(() => window.innerWidth === 1440);
    await finish(watched);
  }, 120_000);

  it("three answered turns at rest", async () => {
    const { watched, page } = await openPage("#/e/router");
    for (const [index, question] of ["Where is my order A-1001?", "And A-1002?", "And A-1003?"].entries()) {
      await page.locator('[data-testid="composer-message"]').fill(question);
      await page.keyboard.press("Enter");
      await expect.poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), { timeout: 30_000 }).toBe(index + 1);
    }
    await page.locator('[data-testid="composer-message"]').blur();
    await page.mouse.move(2, 2);
    await measure(page, "three-turns", AT_REST_BUDGET);
    // Verdict S1-r10: what the last answer's ⋯ opens, each within the budget (no slack: a control added is one removed).
    // Run this turn again: version 2 of turn 3, its versions switcher in place, no fourth turn.
    await turnAction(page, "run-again");
    await page.waitForSelector('[data-testid="turn"][data-turn="3"][data-version="2"][data-status="succeeded"]', { timeout: 30_000 });
    expect(await page.locator('[data-testid="turn"]').count(), "still three turns").toBe(3);
    await page.mouse.move(2, 2);
    await measure(page, "run-again", AT_REST_BUDGET);
    // Timing swaps the map pane (§6.14): the canvas out of sight, nothing over it, steps by their names, no id or path.
    // Attached, not visible: a straight edge's box has no width, and Playwright calls such an element hidden.
    await page.waitForSelector('[data-edge-id][data-taken="true"]', { state: "attached" });
    const edgesBefore = await takenEdgeIds(page);
    expect(edgesBefore.length, "the map draws the turn's path").toBeGreaterThan(0);
    await turnAction(page, "timing");
    await page.waitForSelector('[data-testid="timing-view"] [data-testid="trace-span"]');
    const pane = await page.evaluate(() => ({
      canvas: (document.querySelector('[data-testid="map-pane"] .react-flow') as HTMLElement | null)?.getBoundingClientRect().width ?? 0,
      drawers: document.querySelectorAll('.drawer').length,
      inPane: document.querySelector('[data-testid="map-pane"] [data-testid="timing-view"]') !== null,
      text: (document.querySelector('[data-testid="timing-view"]') as HTMLElement).innerText
    }));
    expect(pane, "Timing in the map's place, nothing over the canvas").toMatchObject({ canvas: 0, drawers: 0, inPane: true });
    expect(pane.text, "the header line: wall-clock, agent time, calls (S2-TRACE)").toMatch(/^[\d.]+ s wall-clock · agent /);
    expect(pane.text, "no run id, node id or file path (rule 9)").not.toMatch(/workflow_run_|\.omega|traces\/|\.json|^(input|route|fast|slow|final)$/m);
    await page.mouse.move(2, 2);
    await measure(page, "timing", AT_REST_BUDGET);
    await page.locator('[data-testid="map-timing-toggle"]').click(); // [Map | Timing] back to the map (S2-TRACE)
    await page.waitForSelector('[data-testid="timing-view"]', { state: "detached" });
    await expect.poll(() => page.evaluate(() =>
      (document.querySelector('[data-testid="map-pane"] .react-flow') as HTMLElement | null)?.getBoundingClientRect().width ?? 0)).toBeGreaterThan(0);
    // ← Map brings back the same map, drawn (P4): the same taken path, every card and edge on screen.
    await expect.poll(() => takenEdgeIds(page), { message: "the map as it was before Timing" }).toEqual(edgesBefore);
    expect(await page.locator('[data-testid="timing-view"]').count()).toBe(0);
    // The run record (§4 words: run record and conversation; never audit trail, receipts or thread).
    await turnAction(page, "record");
    await page.waitForSelector('[data-testid="chain-status"]');
    const record = await page.locator('[data-testid="audit-drawer"]').innerText();
    expect(record).toMatch(/^Run record/);
    expect(record).toContain("Whole conversation");
    expect(record, "§4 words").not.toMatch(/[Aa]udit|[Rr]eceipt|[Tt]hread/);
    await page.mouse.move(2, 2);
    await measure(page, "run-record", AT_REST_BUDGET);
    // Its rows are the record, not controls: the whole conversation's entries, every hash shown, still within the budget.
    await page.locator('[data-testid="audit-thread"]').check();
    await page.locator('[data-testid="audit-help"] summary').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="receipt"]').length > 3);
    await expect.poll(() => page.locator('[data-testid="receipt"]').count()).toBeGreaterThan(3);
    const rows = await page.locator('[data-testid="receipt"]').count();
    await expect.poll(() => page.locator('[data-testid="receipt"] .receipt-chain').count(), { message: "every row's hashes, opened" }).toBe(rows);
    expect(await page.locator('[data-testid="audit-drawer"]').innerText(), "no id when every hash shows (rule 9)").not.toMatch(/workflow_run_|receipt_|thread_/);
    await page.mouse.move(2, 2);
    await measure(page, "run-record-whole", AT_REST_BUDGET, [SIZES[0]]);
    await page.locator('[data-testid="audit-drawer"] [data-testid="drawer-close"]').click();
    await page.waitForSelector('[data-testid="audit-drawer"]', { state: "detached" });
    // A version in the middle (v2 of 3): both arrows of the versions switcher are live, the most it ever costs.
    await turnAction(page, "run-again");
    await page.waitForSelector('[data-testid="turn"][data-turn="3"][data-version="3"][data-status="succeeded"]', { timeout: 30_000 });
    await page.locator('[data-testid="turn-versions"] [data-testid="version-previous"]').click();
    await page.waitForSelector('[data-testid="turn"][data-turn="3"][data-version="2"]');
    expect(await page.locator('[data-testid="turn-versions"] .version-step:visible').count(), "both arrows live").toBe(2);
    await page.mouse.move(2, 2);
    await measure(page, "mid-version", AT_REST_BUDGET);
    // The same version read raw (its event stream under it), and then its run record: still within the budget.
    await page.locator('[data-testid="turn-menu"]').last().click();
    await page.locator('[data-testid="turn-level-raw"]').click();
    await page.waitForSelector('[data-testid="event-stream"]');
    await page.mouse.move(2, 2);
    await measure(page, "mid-version-raw", AT_REST_BUDGET);
    await page.locator('[data-testid="turn-menu"]').last().click();
    await page.locator('[data-testid="turn-level-answers"]').click();
    await page.waitForSelector('[data-testid="event-stream"]', { state: "detached" });
    await turnAction(page, "record");
    await page.waitForSelector('[data-testid="chain-status"]');
    await page.mouse.move(2, 2);
    await measure(page, "mid-version-run-record", AT_REST_BUDGET, [SIZES[0]]);
    await page.locator('[data-testid="audit-drawer"] [data-testid="drawer-close"]').click();
    await page.waitForSelector('[data-testid="audit-drawer"]', { state: "detached" });
    // The conversations list (§4 words: conversation and turn): Turn 1..3, turn 3's versions under it, plain words; with
    // both arrows live it still fits (no footer here: New conversation is in the ⋯, the switch in Run settings).
    await turnAction(page, "conversations");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="thread-run"]').length === 5);
    const rail = await page.locator('[data-testid="threads-rail"]').innerText();
    expect(await page.locator('[data-testid="thread-search"]').getAttribute("placeholder")).toBe("Search chats");
    // Its placeholder fits the field: nothing cut off mid-word (the list is 240 px).
    const search = await page.locator('[data-testid="thread-search"]').evaluate((field) => {
      const input = field as HTMLInputElement;
      const style = getComputedStyle(input);
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const room = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return { needs: context.measureText(input.placeholder).width, room };
    });
    expect(search.needs, "the search field's placeholder fits").toBeLessThanOrEqual(search.room);
    expect(await page.locator('[data-testid="thread-run"] .thread-run-name').evaluateAll((rows) =>
      // The name alone: the marks before it (the open run's, a fork's) are elements of their own.
      rows.map((row) => [...row.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("").trim())))
      .toEqual(["Turn 1", "Turn 2", "Turn 3 · Branch 1 · Original", "Turn 3 · Branch 2", "Turn 3 · Branch 3"]);
    expect(await page.locator('[data-testid="threads-rail"] [data-testid="stateless-toggle"], [data-testid="thread-new"]').count(), "no footer").toBe(0);
    expect(rail, `§4 words: ${JSON.stringify(rail)}`).not.toMatch(/[Ss]tateless|\brun \d|[Tt]hread/);
    await page.mouse.move(2, 2);
    await measure(page, "conversations", AT_REST_BUDGET);
    // Run settings holds "Send without a conversation", in plain words.
    await page.locator('[data-testid="run-settings-open"]').click();
    await page.waitForSelector('[data-testid="run-options-sheet"]');
    expect(await page.locator('[data-testid="run-options-sheet"]').innerText()).toContain("Send without a chat");
    await page.locator('[data-testid="run-options-sheet"] button', { hasText: "Cancel" }).click();
    await page.waitForSelector('[data-testid="run-options-sheet"]', { state: "detached" });
    await finish(watched);
  }, 180_000);

  it("at 1024 the Story / Map toggle sits in the header, one Tab stop; m and the arrows flip it", async () => {
    const { watched, page } = await openPage("#/e/router", SIZES[1]);
    const toggle = page.locator('[data-testid="header"] [data-testid="view-toggle"]');
    await toggle.waitFor();
    expect(await page.locator('[data-testid="story-bar"]').count(), "no bar under the header").toBe(0);
    const shown = () => page.evaluate(() => ({
      map: document.querySelector<HTMLElement>('[data-testid="map-pane"]')?.hidden === false,
      checked: document.querySelector('[data-testid="view-toggle"] [aria-checked="true"]')?.getAttribute("data-testid")
    }));
    expect(await shown()).toEqual({ map: false, checked: "view-story" });
    // `m` from the story (focus on the page, not a field) shows the map; again, the story.
    await page.locator('[data-testid="composer-message"]').blur();
    await page.keyboard.press("m");
    await expect.poll(shown).toEqual({ map: true, checked: "map-open" });
    await page.keyboard.press("m");
    await expect.poll(shown).toEqual({ map: false, checked: "view-story" });
    // One Tab stop: the checked choice; → moves the choice and the focus with it.
    expect(await toggle.locator('[tabindex="0"]').count()).toBe(1);
    await toggle.locator('[data-testid="view-story"]').focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(shown).toEqual({ map: true, checked: "map-open" });
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("map-open");
    await page.keyboard.press("ArrowLeft");
    await expect.poll(shown).toEqual({ map: false, checked: "view-story" });
    await page.locator('[data-testid="view-toggle"] [data-testid="map-open"]').click();
    await expect.poll(shown).toEqual({ map: true, checked: "map-open" });
    await finish(watched);
  }, 120_000);

  it("paused at a pause point set from the keyboard", async () => {
    const { watched, page } = await openPage("#/e/router");
    // Pause points are on the map at rest (finding S1-r8 #4, §6.10: no hover-only affordance): every ring is drawn at
    // full opacity before any hover, and a hover changes nothing about whether it shows; reached with the keyboard.
    const dot = page.locator(`${S.breakpointDot}[data-bp-node="final"][data-side="before"]`);
    await page.mouse.move(2, 2);
    await dot.waitFor({ state: "attached", timeout: 30_000 }); // the map draws after the story: the rings are counted once they are there
    const rings = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="breakpoint-dot"]')].map((element) => {
      const ring = getComputedStyle(element, "::before");
      let opacity = 1;
      for (let node: Element | null = element; node !== null; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
      return { opacity, ring: Number(ring.opacity), drawn: ring.content !== "none" && ring.width !== "0px" };
    }));
    const atRest = await rings();
    expect(atRest.length, "rings on the map").toBeGreaterThan(0);
    expect(atRest.filter((ring) => ring.opacity < 1 || ring.ring < 1 || !ring.drawn), "rings hidden at rest").toEqual([]);
    // Verdict S1-r10: a ring's edge is at least 3:1 against the map and its card, in light and in dark (WCAG 1.4.11).
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((choice) => { document.documentElement.dataset.theme = choice; }, theme);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const contrast = await page.evaluate(() => {
        const channels = (color: string): number[] => {
          const srgb = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/.exec(color);
          return srgb !== null ? srgb.slice(1, 4).map(Number) : (color.match(/[\d.]+/g) ?? []).slice(0, 3).map((value) => Number(value) / 255);
        };
        const luminance = (color: string) => {
          const [r, g, b] = channels(color).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const ratio = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05); };
        const dots = [...document.querySelectorAll('[data-testid="breakpoint-dot"][data-on="false"]')];
        const canvas = getComputedStyle(document.querySelector(".map-canvas")!).backgroundColor;
        return dots.map((dot) => {
          const ring = getComputedStyle(dot, "::before").borderTopColor;
          return { canvas: ratio(ring, canvas), card: ratio(ring, getComputedStyle(dot.closest(".map-card")!).backgroundColor) };
        });
      });
      expect(contrast.length).toBeGreaterThan(0);
      expect(contrast.filter((item) => item.canvas < 3 || item.card < 3), `rings under 3:1 in ${theme}`).toEqual([]);
    }
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
    await expect.poll(() => dot.isVisible()).toBe(true);
    await page.locator(S.node("final")).hover();
    expect(await rings(), "a hover changes nothing about what shows").toEqual(atRest);
    await page.mouse.move(2, 2);
    expect(await dot.evaluate((element) => element.tabIndex)).toBe(0);
    await dot.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => dot.getAttribute("data-on")).toBe("true");
    // A set pause point says so in words on its card's edge (§6.10), not only by its filled ring.
    const word = page.locator('[data-testid="pause-word"][data-bp-node="final"][data-side="before"]');
    await expect.poll(() => word.isVisible()).toBe(true);
    expect(await word.innerText()).toBe("⏸ before");
    expect(await page.locator('[data-testid="pause-word"]').count(), "only the one set").toBe(1);
    // It sits on the card's top edge, inside the card's width, clear of its ring and of the card's title.
    const place = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const card = box('[data-testid="studio-node"][data-node-id="final"]');
      const word = box('[data-testid="pause-word"][data-bp-node="final"]');
      const ring = box('[data-testid="breakpoint-dot"][data-bp-node="final"][data-side="before"]');
      const text = box('[data-testid="studio-node"][data-node-id="final"] .map-line1');
      return { inside: word.left >= card.left && word.right <= card.right, onTop: word.top < card.top && word.bottom > card.top,
        clearOfRing: word.right <= ring.left + ring.width / 2 - 4, clearOfText: word.bottom <= text.top };
    });
    expect(place).toEqual({ inside: true, onTop: true, clearOfRing: true, clearOfText: true });
    // Nothing is drawn over it. The word lets clicks through to the card (pointer-events: none), and hit testing skips
    // such an element, so it is hit-tested with pointer events on for this one reading: at its centre and inside each
    // corner, the topmost element is the word.
    const covered = await page.evaluate(() => {
      const element = document.querySelector<HTMLElement>('[data-testid="pause-word"][data-bp-node="final"]')!;
      const before = element.style.pointerEvents;
      element.style.pointerEvents = "auto";
      try {
        const r = element.getBoundingClientRect();
        const points = [[r.left + r.width / 2, r.top + r.height / 2], [r.left + 2, r.top + 2], [r.right - 2, r.top + 2], [r.left + 2, r.bottom - 2], [r.right - 2, r.bottom - 2]];
        return points.filter(([x, y]) => { const top = document.elementFromPoint(x!, y!); return top === null || (top !== element && !element.contains(top)); }).length;
      } finally { element.style.pointerEvents = before; }
    });
    expect(covered, "points of the pause word another element covers").toBe(0);
    expect(await word.evaluate((element) => getComputedStyle(element).pointerEvents), "clicks pass through to the card").toBe("none");
    const card = (await page.locator(S.node("final")).boundingBox())!;
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((choice) => { document.documentElement.dataset.theme = choice; }, theme);
      await page.screenshot({ path: path.join(evidenceDir(), `p14-${engine}-pause-word-${theme}.png`),
        clip: { x: card.x - 24, y: card.y - 24, width: card.width + 48, height: card.height + 48 } });
    }
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
    await page.locator('[data-testid="composer-message"]').fill("Where is my order A-1001?");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="composer-bar"][data-phase="paused"]', { timeout: 30_000 });
    await measure(page, "paused", AT_REST_BUDGET);
    await page.locator(S.runAction).click();
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await finish(watched);
  }, 120_000);
});
