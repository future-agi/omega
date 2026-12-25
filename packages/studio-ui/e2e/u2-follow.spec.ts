// U2 (STUDIO-10X S1 §6.4 "Running"): the story follows what arrives while the reader is at its end, and only the
// reader's own scroll stops it. End to end in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run)
// against the BUILT `omega dev` with a temp HOME/XDG (harness.ts); scripted function models (deterministic). Every
// non-loopback request, CSP violation and page error fails.
//
// Found in a full Firefox run (calls.spec, a test that never scrolls): "↓ 1 new step" was on screen. The decision card's
// focus scrolled the story to the card while the composer was still tall, and that scroll of the page's own was read as
// the reader scrolling up (3 of 4 probe rounds); then the story's own follow scroll, sent while the composer folded,
// was read the same way (1 in 8). Probes: ~/.futureagi-local/studio-10x/s1-u2-fix6-evidence/probes/pill*.txt. Still
// seen in WebKit at verify6 (3 of 6 runs of this spec under load) while a scroll was judged by how far it moved against
// how much the story changed size. Since fix 7 a scroll is the reader's only when they just did something that scrolls
// (a wheel, a touch, a scroll key, their scrollbar: story/reader-input.ts), so this spec's reader scrolls with a wheel
// event first, as a reader does.
//
//   nobody scrolls   support-tools waits on write_file, its Calls tab opens, write_file is approved: in 8 turns (three
//                    new conversations and a second turn, at 1280 × 800 and 1280 × 720), the pill never shows (sampled every frame), the card takes focus with its
//                    question in view (at 720 the card is taller than what the end leaves: the story shows its top),
//                    and once the turn ends the story is at its end
//   scrolled away    a reader scrolled up when a decision arrives stays where they were and keeps their focus; the pill
//                    says it waits for them; its click brings the card's question into view and gives the card focus, so
//                    `a` approves what is seen. The same for an approval asked inside a step that runs already
//   never on its own a followed story has the browser's scroll anchoring off: in one frame a block above the view folds
//                    by 107 px while one at the end grows by 59 px (how a turn ends: its steps fold above the line
//                    anchoring holds, its answer grows below), and the story is still at its end and follows on. With
//                    anchoring on, the scroll moved -107 for a -48 change, which read as the reader scrolling up: a
//                    Chromium failure (3 of 3, probes foldgrow-follow-engines.txt). Nor does a clamp at a height the
//                    story never saw (the fold, a layout, then the growth, one scroll event after both): the full WebKit
//                    run's failure (fromEnd 95; 2 of 32 and 2 of 96 probe rounds, follow-wk-1.txt, r2-follow-wk-fixed.txt,
//                    s1-u2-fix6-evidence). A reader's scroll is theirs even when a row arrives before its event.
//                    Scrolled away, anchoring is on, so the reader's text stays still as what is above it folds

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, typeJson } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { pageSeen } from "./u2-support.js";

const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };

/** Adds `support-slow`: support-tools whose model takes 2 s before it asks for the tool, so its step runs while the reader scrolls. */
function addSlowEntry(project: string): void {
  const manifest = path.join(project, "omega.studio.json"), doc = JSON.parse(readFileSync(manifest, "utf8")) as { entries: { id: string }[] };
  const source = readFileSync(path.join(project, "entries/support-tools.ts"), "utf8");
  const slow = source.replace('id: "support-tools",', 'id: "support-slow",')
    .replace("    for await (const event of scripted.stream!(request)) {", '    if (!request.messages.some((message) => message.role === "tool")) await sleep(2_000);\n$&');
  expect(slow.length, "both places were found").toBe(source.length - 1 + '    if (!request.messages.some((message) => message.role === "tool")) await sleep(2_000);\n'.length);
  writeFileSync(path.join(project, "entries/support-slow.ts"), slow);
  doc.entries.push({ ...doc.entries.find((entry) => entry.id === "support-tools")!, id: "support-slow", ...{ module: "./entries/support-slow.ts", label: "Support slow" } });
  writeFileSync(manifest, JSON.stringify(doc, null, 2));
}

describe.each(e2eEngines())("U2 the story follows, and only the reader stops it, in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`u2-follow-${engine}`);
    addSlowEntry(ws.project);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function send(route: string, body?: unknown): Promise<any> {
    const response = await fetch(dev.url + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${dev.token}`, prefer: "respond-async", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return response.json();
  }
  const pending = async (runId: string, kind: string) => ((await send(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).interrupts as
    { id: string; kind: string }[]).find((item) => item.kind === kind);
  const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";

  async function openPage(hash: string, viewport: { width: number; height: number }): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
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

  /** Records, every frame from now on, each time "↓ N new steps" shows (its words), whatever screen the page moves to. */
  const watchPill = (page: Page) => page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { pillSeen: string[] }).pillSeen = seen;
    let shown = false;
    const tick = () => {
      const pill = document.querySelector('[data-testid="new-steps"]');
      if ((pill !== null) !== shown) { shown = pill !== null; if (pill !== null) seen.push(pill.textContent ?? ""); }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const pillSeen = (page: Page) => page.evaluate(() => (window as unknown as { pillSeen: string[] }).pillSeen);

  /** Where the story is and what of the waiting card shows: its head within the story's box, the end in view. */
  const place = (page: Page) => page.evaluate(() => {
    const box = document.querySelector<HTMLElement>(".story-scroll")!;
    const view = box.getBoundingClientRect();
    const head = [...document.querySelectorAll('[data-testid="decision"] .decision-head')].at(-1)?.getBoundingClientRect();
    return {
      top: Math.round(box.scrollTop), fromEnd: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight), height: box.scrollHeight, view: box.clientHeight,
      head: head === undefined ? null : Math.round(head.top - view.top), panel: document.querySelector('[data-testid="step-view"]') !== null,
      headInView: head === undefined ? null : head.top >= view.top - 1 && head.bottom <= view.bottom + 1,
      focus: document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName.toLowerCase() ?? null
    };
  });

  it("nobody scrolls: a card that waits takes focus with its question in view, \"↓ N new steps\" never shows, and the ended turn is at the story's end (8 turns, 1280 × 800 and 720)", async () => {
    for (const height of [800, 720]) {
      const { watched, page } = await openPage("#/e/support-tools", { width: 1280, height });
      await watchPill(page);
      // Three new conversations (the first Send moves the page to the conversation's address and draws the story again,
      // while the composer folds: where the race was), then a second turn on the last one.
      for (const [round, turn] of [[1, 1], [2, 1], [3, 1], [3, 2]] as const) {
        if (turn === 1 && round > 1) {
          await page.evaluate(() => { window.location.hash = "#/e/support-tools"; });
          await page.waitForFunction(() => window.location.hash.startsWith("#/e/support-tools") && document.querySelector('[data-testid="turn"]') === null);
        }
        const editor = page.locator(S.inputEditor);
        if (await page.locator('[data-testid="composer-edit"]').count() > 0) await page.locator('[data-testid="composer-edit"]').click();
        await editor.waitFor();
        if (await editor.getAttribute("data-mode") !== "raw") await page.locator(S.inputMode).click();
        await typeJson(page, JSON.stringify({ ...NOTE, file: `follow-${height}-${round}-${turn}.txt` }));
        await page.locator(S.runSubmit).click();
        await page.locator('[data-testid="decision"][data-kind="tool"]').waitFor({ timeout: 30_000 });
        // The card has focus, and its question (its head) is in the story's view: at 720 the card is taller than what the
        // end leaves, and following shows its top.
        await expect.poll(() => place(page), { timeout: 5_000, message: `conversation ${round}, turn ${turn} at 1280 × ${height}` }).toMatchObject({ headInView: true, focus: "decision" });
        // assist's step view opens in the story's place, with every call (listed whole, S2-TRACE): still no pill.
        await page.locator('[data-testid="studio-node"][data-node-id="assist"]').click();
        await page.waitForSelector(`${S.stepView}[data-node-id="assist"]`);
        await page.waitForSelector(S.nodeCalls);
        const runId = runIdOf(page);
        const tool = await pending(runId, "tool");
        expect(tool, "write_file waits").toBeDefined();
        await send(`/studio/v1/interrupts/${encodeURIComponent(tool!.id)}/resolve`, { decision: "approve" });
        // The story is out of sight behind the step view, so the turn is waited for in the page, not on screen.
        await page.waitForSelector(`[data-testid="turn"][data-turn="${turn}"][data-status="succeeded"]`, { state: "attached", timeout: 30_000 })
          .catch(async (error: unknown) => { throw new Error(`conversation ${round}, turn ${turn} at ${height} did not end: ${await pageSeen(page, watched)}`, { cause: error }); });
        // Back to the story (Esc): it followed while it was out of sight, so the ended turn is at its end.
        await page.locator(S.stepViewBack).click();
        await page.waitForSelector(S.stepView, { state: "detached" });
        await expect.poll(() => place(page), { timeout: 5_000, message: `the end of conversation ${round}, turn ${turn} at 1280 × ${height}` })
          .toSatisfy((now: { fromEnd: number; view: number }) => now.view > 0 && now.fromEnd < 48);
      }
      expect(await pillSeen(page), `"↓ N new steps" with nobody scrolling (1280 × ${height})`).toEqual([]);
      await finish(watched);
    }
  }, 180_000);

  it("scrolled away when a decision arrives: the reader keeps their place and focus, the pill says it waits, and its click shows the card's question with focus on it", async () => {
    const { watched, page } = await openPage("#/e/review-gate", { width: 1280, height: 560 });
    for (const turn of [1, 2]) {
      if (await page.locator('[data-testid="composer-edit"]').count() > 0) await page.locator('[data-testid="composer-edit"]').click();
      await page.locator(S.runSubmit).click();
      await page.locator('[data-testid="decision"]').last().waitFor({ timeout: 30_000 });
      await page.locator('[data-testid="decision-approve"]').last().click();
      await page.waitForSelector(`[data-testid="turn"][data-turn="${turn}"][data-status="succeeded"]`, { timeout: 30_000 });
    }
    const threadId = /#\/t\/([^?]+)/.exec(page.url())?.[1];
    expect(threadId, "the conversation's address").toBeDefined();
    // Turn 3 starts from the API and pauses before the review, so the decision comes only when the test lets it.
    const run = await send(`/studio/v1/threads/${encodeURIComponent(threadId!)}/runs`, { input: { question: "Third look" }, breakpoints: { before: ["review"] } });
    // The step it is paused before is drawn by then: the reader has seen it, and it still counts once it runs.
    await page.waitForSelector('[data-testid="turn"][data-turn="3"][data-status="paused"] [data-testid="step-row"][data-status="paused"]', { timeout: 30_000 });
    // The reader scrolls up to turn 1 and is reading there.
    // (A reader's scroll comes with their wheel: the story stops following only for a scroll the reader made.)
    await page.evaluate(() => { const box = document.querySelector<HTMLElement>(".story-scroll")!; box.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true })); box.scrollTop = 0; });
    await expect.poll(() => place(page).then((now) => now.top), { timeout: 5_000 }).toBe(0);
    const before = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName.toLowerCase());
    const pill = page.locator('[data-testid="new-steps"]');
    expect(await pill.count(), "nothing is new to a reader who saw the pause").toBe(0);
    const pause = await pending(run.id, "breakpoint");
    expect(pause, "the pause before review").toBeDefined();
    await send(`/studio/v1/interrupts/${encodeURIComponent(pause!.id)}/resolve`, { decision: "continue" });
    await page.locator('[data-testid="turn"][data-turn="3"] [data-testid="decision"]').waitFor({ timeout: 30_000 });
    await expect.poll(() => pill.count(), { timeout: 10_000 }).toBe(1);
    // The reader is where they were, and the card did not take their focus (keys act only on a card that is seen).
    const away = await place(page);
    expect(away.top).toBe(0);
    expect(away.focus).toBe(before);
    expect(await pill.innerText()).toBe("↓ Waiting for you");
    await pill.click();
    await pill.waitFor({ state: "detached", timeout: 5_000 });
    await expect.poll(() => place(page), { timeout: 5_000 }).toMatchObject({ headInView: true, focus: "decision" });
    await page.keyboard.press("a");
    await page.waitForSelector('[data-testid="turn"][data-turn="3"][data-status="succeeded"]', { timeout: 30_000 });
    await expect.poll(() => place(page), { timeout: 5_000, message: "the story's end once turn 3 ended" }).toSatisfy((now: { fromEnd: number }) => now.fromEnd < 48);
    await finish(watched);
  }, 180_000);

  it("an approval asked inside a step that runs already: the pill says it waits, its click goes to the card with focus on it, and it says so again to a reader who scrolls up from the card", async () => {
    const threadId = (await send("/studio/v1/threads", { entryId: "support-slow" })).id as string;
    const turn = async () => (await send(`/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, { input: NOTE })).id as string;
    let runId = "";
    for (const count of [1, 2]) {
      runId = await turn();
      await expect.poll(() => pending(runId, "tool"), { timeout: 30_000, message: `turn ${count} asks` }).toBeDefined();
      await send(`/studio/v1/interrupts/${encodeURIComponent((await pending(runId, "tool"))!.id)}/resolve`, { decision: "approve" });
      await expect.poll(async () => (await send(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status, { timeout: 30_000 }).toBe("succeeded");
    }
    const { watched, page } = await openPage(`#/t/${encodeURIComponent(threadId)}?run=${encodeURIComponent(runId)}`, { width: 1280, height: 560 });
    await page.waitForSelector('[data-testid="turn"][data-turn="2"][data-status="succeeded"]', { timeout: 30_000 });
    await turn();
    await page.waitForSelector('[data-testid="turn"][data-turn="3"] [data-testid="step-row"][data-step-node="assist"][data-status="running"]', { timeout: 30_000 });
    const scrollUp = () => page.evaluate(() => { const box = document.querySelector<HTMLElement>(".story-scroll")!; box.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true })); box.scrollTop = 0; });
    await scrollUp();
    const pill = page.locator('[data-testid="new-steps"]');
    await page.locator('[data-testid="turn"][data-turn="3"] [data-testid="decision"]').waitFor({ timeout: 30_000 });
    await expect.poll(() => pill.allInnerTexts(), { timeout: 10_000 }).toEqual(["↓ Waiting for you"]);
    expect((await place(page)).top, "the reader is where they were").toBe(0);
    for (const again of [false, true]) {
      if (again) {
        await scrollUp();
        await expect.poll(() => pill.allInnerTexts(), { timeout: 10_000 }).toEqual(["↓ Waiting for you"]);
      }
      await pill.click();
      await pill.waitFor({ state: "detached", timeout: 5_000 });
      await expect.poll(() => place(page), { timeout: 5_000 }).toMatchObject({ headInView: true, focus: "decision" });
    }
    // A tool that can destroy is approved by its button only.
    await page.locator('[data-testid="turn"][data-turn="3"] [data-testid="decision-approve"]').click();
    await page.waitForSelector('[data-testid="turn"][data-turn="3"][data-status="succeeded"]', { timeout: 30_000 });
    expect(await pill.count()).toBe(0);
    await finish(watched);
  }, 180_000);

  it("the browser never moves a followed story on its own: a fold above and growth below in one frame leave it at its end, and scrolled away the reader's text stays still", async () => {
    const { watched, page } = await openPage("#/e/review-gate", { width: 1280, height: 560 });
    for (const turn of [1, 2]) {
      if (await page.locator('[data-testid="composer-edit"]').count() > 0) await page.locator('[data-testid="composer-edit"]').click();
      await page.locator(S.runSubmit).click();
      await page.locator('[data-testid="decision"]').last().waitFor({ timeout: 30_000 });
      await page.locator('[data-testid="decision-approve"]').last().click();
      await page.waitForSelector(`[data-testid="turn"][data-turn="${turn}"][data-status="succeeded"]`, { timeout: 30_000 });
    }
    /** Whether the story says it follows, and the scroll anchoring its box has. */
    const anchoring = (at: Page) => at.evaluate(() => {
      const box = document.querySelector<HTMLElement>(".story-scroll")!;
      return { following: box.dataset.following ?? null, anchor: getComputedStyle(box).getPropertyValue("overflow-anchor") };
    });
    const atEnd = (message: string) => expect.poll(() => place(page).then((now) => now.fromEnd), { timeout: 5_000, message }).toBeLessThan(2);
    await atEnd("the story's end once turn 2 ended");
    expect(await anchoring(page)).toEqual({ following: "true", anchor: "none" });
    // Two blocks of the test's own, drawn first (the story follows them to its end): one at the top of turn 1, above the
    // view, and one at the end of turn 2, in view.
    await page.evaluate(() => {
      const turns = document.querySelectorAll<HTMLElement>('.story-scroll [data-testid="turn"]');
      const above = Object.assign(document.createElement("div"), { id: "follow-above" });
      above.style.height = "400px";
      turns[0]!.prepend(above);
      const below = Object.assign(document.createElement("div"), { id: "follow-below" });
      below.style.height = "1px";
      turns[turns.length - 1]!.append(below);
    });
    await atEnd("the story's end with the test's blocks drawn");
    // In one frame the block above folds by 107 px and the one below grows by 59 px: the story is still at its end.
    await page.evaluate(async () => {
      document.getElementById("follow-above")!.style.height = "293px";
      document.getElementById("follow-below")!.style.height = "60px";
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100))));
    });
    await atEnd("the story's end after a fold above and growth below in one frame");
    expect(await anchoring(page)).toEqual({ following: "true", anchor: "none" });
    // It follows on: what grows below next is followed too.
    await page.evaluate(() => { document.getElementById("follow-below")!.style.height = "260px"; });
    await atEnd("the story's end as the block below grows again");
    // A clamp at a height the story never saw: the block above folds by 107 px, the page is laid out right then (the
    // browser clamps the scroll to the shorter story's end), and only after that the block below grows by 59 px; the
    // scroll event comes once, after both. How a turn ended in WebKit: its steps folded, something read the layout, then
    // its answer came, 4 ms later; the story saw a -107 px move for a -48 px change and stopped following (fromEnd 95).
    await page.evaluate(async () => {
      const box = document.querySelector<HTMLElement>(".story-scroll")!;
      document.getElementById("follow-above")!.style.height = "186px";
      void box.scrollHeight;
      await Promise.resolve();
      document.getElementById("follow-below")!.style.height = "319px";
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100))));
    });
    await atEnd("the story's end after a fold, a layout, then growth below");
    expect(await anchoring(page)).toEqual({ following: "true", anchor: "none" });
    // The reader scrolls up 300 px (the block above, now 900 px, is above their view): anchoring is on, so as it folds by
    // 200 px the text they read stays where it was, and nothing says new steps. (A fold larger than the reader's distance
    // from the end would also clamp the scroll; WebKit then only clamps, where Chromium and Firefox still anchor: probes
    // anchor-css-engines.txt in s1-u2-fix6-evidence.)
    await page.evaluate(() => { document.getElementById("follow-above")!.style.height = "900px"; });
    await atEnd("the story's end with the block above taller");
    // The scroll is the reader's even though a row arrives below in the same moment, before its scroll event comes: the
    // story looks at each change, and judges the move first (it never follows over a scroll it has not judged).
    await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>(".story-scroll")!;
      box.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      box.scrollTop = box.scrollHeight - box.clientHeight - 300;
      document.getElementById("follow-below")!.style.height = "345px";
    });
    await expect.poll(() => anchoring(page), { timeout: 5_000 }).toEqual({ following: "false", anchor: "auto" });
    const kept = await place(page);
    expect(Math.abs(kept.fromEnd - 326), `the reader's place, 300 px above the end and a 26 px row below it (fromEnd ${kept.fromEnd})`).toBeLessThanOrEqual(1);
    const reading = await page.evaluate(async () => {
      const box = document.querySelector<HTMLElement>(".story-scroll")!;
      const view = box.getBoundingClientRect();
      const above = document.getElementById("follow-above")!.getBoundingClientRect();
      const line = document.elementFromPoint(view.left + view.width / 2, view.top + view.height / 2) as HTMLElement;
      const before = line.getBoundingClientRect().top;
      document.getElementById("follow-above")!.style.height = "700px";
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100))));
      return { aboveView: above.bottom < view.top, moved: Math.round(line.getBoundingClientRect().top - before) };
    });
    expect(reading.aboveView, "the block above is above the reader's view").toBe(true);
    expect(Math.abs(reading.moved), "how far the reader's text moved as the block above folded by 200 px").toBeLessThanOrEqual(1);
    expect(await page.locator('[data-testid="new-steps"]').count()).toBe(0);
    // Back at the end, the story follows again, with anchoring off.
    await page.evaluate(() => { const box = document.querySelector<HTMLElement>(".story-scroll")!; box.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true })); box.scrollTop = box.scrollHeight; });
    await expect.poll(() => anchoring(page), { timeout: 5_000 }).toEqual({ following: "true", anchor: "none" });
    await page.evaluate(() => { document.getElementById("follow-above")?.remove(); document.getElementById("follow-below")?.remove(); });
    await finish(watched);
  }, 180_000);
});
