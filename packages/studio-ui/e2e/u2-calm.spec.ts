// U2 (STUDIO-10X S1): the conversation's calm across turns, end to end, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES
// picks one per run) against the BUILT `omega dev` with a temp HOME/XDG (harness.ts). Scripted: the fixture's keyless
// function models (deterministic). Every non-loopback request, CSP violation and page error fails. Each check answers a
// finding of the independent verification (s1-u2-verify2):
//
//   one primary  two turns, one filled button in every state: turn 1 failed and turn 2 waits (Approve only), turn 2
//                done (Run only), turn 1 retried while turn 2 exists (the branch note's button is quiet beside Retry)
//   no strip     the step strip is gone (§12.3): one step count per turn, the story's; ] and [ move along its rows
//   live rows    while a turn runs, no step row ever vanishes and the count never goes back (every DOM change watched)
//   approval     an approval step shows its own reason, and once approved it is one step after the person's row
//   given        a failed tool step's "what it was given" is the value it was given, never the tool result's id
//   K5           save a fix to the failing tool while its card is open: the card asks for its plan again and says the
//                retry runs the reloaded code; Enter makes version 2, which succeeds on it
//   turn click   a click on an earlier turn moves the map to it
//   no schema    an agent with no input schema starts a conversation's box from the last input it was given there, with
//                a line saying so (a new conversation opens empty), in a box that fits it (3 to 8 lines), so a short
//                input is a short box at 390
//   JSON         the JSON the composer sends is the run's input, byte for byte; malformed JSON sends nothing

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, showOptional, typeJson } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { axeSerious, evidenceDir, filledButtons, idsInStory, shoot, smallTargets } from "./u2-support.js";

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const nodeOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("node");
const rowsOf = (page: Page, turn = '[data-testid="turn"]') => page.locator(`${turn} [data-testid="step-row"]`).evaluateAll((items) =>
  items.map((item) => `${item.getAttribute("data-kind")}:${item.getAttribute("data-step-node")}:${item.getAttribute("data-status")}`));
const NOTE = "Customer asked for a refund.";
/** The count a turn's line says ("· 4 steps"), NaN when it says none. */
const countIn = (line: string) => Number(/· (\d+) steps?\b/.exec(line)?.[1] ?? Number.NaN);
/**
 * The run's input and answer steps that ran: the map counts them as steps ("step 4 of 4"), so the turn's line counts them
 * with its step rows (step-rows.ts endSteps), though they have no row of their own.
 */
const endStepsOf = (run: { steps: readonly { kind: string; status: string }[] }) =>
  run.steps.filter((step) => (step.kind === "input" || step.kind === "output") && step.status === "succeeded").length;
/** The map's count of a run's steps: its saved points other than the finished one (the map's "step N of M"). */
const mapStepsOf = (run: { checkpoints: readonly { phase: string }[] }) => run.checkpoints.filter((checkpoint) => checkpoint.phase !== "finished").length;

describe.each(e2eEngines())("U2 calm across turns in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const calm: Record<string, unknown> = {};

  beforeAll(async () => {
    ws = await workspace(`u2-calm-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `u2-calm-${engine}.json`), `${JSON.stringify(calm, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hash: string): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  /** One filled button, exactly the one named; no ids, no small targets, axe clean; shots at 1440 and 390. */
  async function oneFilled(page: Page, watched: WatchedContext, name: string, expected: string): Promise<void> {
    await expect.poll(() => filledButtons(page), { timeout: 10_000 }).toEqual([expected]);
    expect(await idsInStory(page), `${name}: ids in the story`).toEqual([]);
    expect(await smallTargets(page), `${name}: targets under 24×24`).toEqual([]);
    expect(await axeSerious(page), `${name}: axe (serious or critical)`).toEqual([]);
    const narrow = await shoot(page, engine, name, watched);
    expect(narrow, `${name}: scrollWidth at 390`).toBeLessThanOrEqual(390);
    // The shots change the viewport and back: the one filled button is still the one.
    expect(await filledButtons(page), `${name}: after the shots`).toEqual([expected]);
    calm[name] = { filled: [expected], narrowScrollWidth: narrow };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  /** support-tools with sync failing: run it, approve write_file, and wait for the failure card. */
  async function failedTurn(page: Page, file: string): Promise<void> {
    await page.locator(S.field("/note")).fill(NOTE);
    await page.locator(S.field("/file")).fill(file);
    await showOptional(page); // Fail sync is optional: behind "+ 1 optional" (§6.4).
    await page.locator(S.field("/failSync")).check();
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    // The card takes focus when it appears (K2, §6.8); a pressed before that would type into the composer instead.
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")), { timeout: 10_000 }).toBe("decision");
    // Item 445: right after the send, typing never approves the destructive card and never lands on Approve. ("anote"
    // starts with a and has no page shortcut letter (j, k, f, m, d, w, /, \\, ?) and no Space, which would scroll the
    // story; the unit test covers more words.)
    await page.keyboard.type("anote");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("decision");
    expect(await page.locator('[data-testid="decided"]').count()).toBe(0);
    // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
    await page.locator('[data-testid="decision"] [data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="failure-card"] [data-testid="retry-plan"]').waitFor({ timeout: 30_000 });
  }

  it("one filled button in every two-turn state: a failed turn 1 beside turn 2's decision, its answer, and a retried turn 1", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await failedTurn(page, "calm-1.txt");
    await oneFilled(page, watched, "turn1-failed", "Retry this step");
    // Given: the arguments Sync to CRM was called with (never the tool result's id, name or timing; never cut).
    await page.locator('[data-testid="failure-given-toggle"]').click();
    await page.locator('[data-testid="failure-card"] .value-text').waitFor({ timeout: 10_000 });
    const given = await page.locator('[data-testid="failure-card"] .value-text').innerText();
    expect(given).toContain('"fail": true');
    expect(given).not.toMatch(/tool_call_|durationMs|"ok"|export_report/);
    expect(await page.locator('[data-testid="story"]').innerText()).not.toMatch(/tool_call_[0-9a-f-]+/);
    expect(await page.locator('[data-testid="failure-card"] .value-text').evaluate((pre) => getComputedStyle(pre).textOverflow)).not.toBe("ellipsis");

    // Turn 2 (sync no longer failing) waits for write_file: Approve is the one filled button; turn 1's Retry is quiet.
    await page.locator('[data-testid="composer-edit"]').click();
    await page.locator(S.field("/file")).fill("calm-2.txt");
    await page.locator(S.field("/failSync")).uncheck();
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="turn"][data-turn="2"] [data-testid="decision"]').waitFor({ timeout: 30_000 });
    expect(await page.locator('[data-testid="turn"][data-turn="1"] [data-testid="retry-step"]').getAttribute("data-variant")).toBe("secondary");
    await oneFilled(page, watched, "turn1-failed-turn2-waiting", "Approve");
    // A turn that waits has not ended: its steps are "so far" (read once the run's count is in beside the card).
    await expect.poll(() => page.locator('[data-testid="turn"][data-turn="2"] [data-testid="steps-toggle"]').innerText(), { timeout: 10_000 })
      .toMatch(/· \d+ steps? so far$/);
    // Counted as the map counts: the turn's one step row (waiting on write_file's approval) and its input step, which ran.
    const waitingRun = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    const waitingRows = (await rowsOf(page, '[data-testid="turn"][data-turn="2"]')).filter((row) => row.startsWith("step:"));
    expect(waitingRows, "turn 2's one step so far").toHaveLength(1);
    expect(endStepsOf(waitingRun), "turn 2's input step, the one end step that ran").toBe(1);
    expect(countIn(await page.locator('[data-testid="turn"][data-turn="2"] [data-testid="steps-toggle"]').innerText()), "turn 2's count so far")
      .toBe(waitingRows.length + endStepsOf(waitingRun));
    // The card has the keys (an earlier turn's failure card never takes focus).
    // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
    await page.locator('[data-testid="turn"][data-turn="2"] [data-testid="decision"] [data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-turn="2"][data-status="succeeded"]', { timeout: 30_000 });
    await oneFilled(page, watched, "turn1-failed-turn2-done", "Run ↵");
    expect(await page.locator('[data-testid="turn"][data-turn="1"] [data-testid="retry-step"]').getAttribute("data-variant")).toBe("secondary");

    // Retry turn 1 while turn 2 exists: version 2 of turn 1 fails again (its input still sets failSync), and the story
    // stops at the branch note. Retry is the one filled button; Open that branch is quiet beside it.
    const before = runIdOf(page);
    await page.locator('[data-testid="turn"][data-turn="1"] [data-testid="retry-step"]').click();
    await expect.poll(() => runIdOf(page), { timeout: 20_000 }).not.toBe(before);
    await page.waitForSelector('[data-testid="branch-note"]', { timeout: 30_000 });
    await page.waitForSelector('[data-testid="turn"][data-turn="1"][data-version="2"][data-status="failed"]', { timeout: 30_000 });
    await page.locator('[data-testid="turn"][data-version="2"] [data-testid="retry-plan"]').waitFor({ timeout: 20_000 });
    expect(await page.locator('[data-testid="open-branch"]').getAttribute("data-variant")).toBe("secondary");
    await oneFilled(page, watched, "retried-turn1-branch-note", "Retry this step");
    // Open that branch: back on version 1, turn 2 shows again and the composer holds the one filled button.
    await page.locator('[data-testid="open-branch"]').click();
    await page.waitForSelector('[data-testid="turn"][data-turn="2"]', { timeout: 20_000 });
    await expect.poll(() => filledButtons(page)).toEqual(["Run ↵"]);
    await finish(watched);
  }, 180_000);

  it("no step strip: each turn says one step count, the story's; ] and [ move along the turn's step rows", async () => {
    const { watched, page } = await openPage("#/e/router");
    await page.locator('[data-testid="composer-message"]').fill("Where is my order A-1001?");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await page.waitForSelector('[data-testid="answer"]');
    expect(await page.locator('[data-testid="step-strip"], [data-testid="step-dot"], [data-testid="strip-meta"]').count()).toBe(0);
    await page.locator('[data-testid="steps-toggle"]').click();
    const rows = (await rowsOf(page)).filter((row) => row.startsWith("step:"));
    const line = await page.locator('[data-testid="steps-toggle"]').innerText();
    // One count, the story's, as the map counts it: the step rows with the input and answer steps that ran, which is the
    // map's number of steps for the turn ("step 4 of 4").
    const routed = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(rows.length, "the router's step rows (route, fast)").toBe(2);
    expect(countIn(line), `the turn's count: ${line}`).toBe(rows.length + endStepsOf(routed));
    expect(countIn(line), `the turn's count is the map's: ${line}`).toBe(mapStepsOf(routed));
    expect(line).toContain(`${countIn(line)} steps`);
    expect(await page.locator('[data-testid="map-pane"]').innerText()).not.toMatch(/Step \d+ of \d+/);
    // The keys: from the page (not a field), ] goes to the last step row, [ to the one before, each selecting its node.
    await page.locator('[data-testid="story-scroll"], [data-testid="story"]').first().click({ position: { x: 4, y: 4 } });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const nodes = rows.map((row) => row.split(":")[1]);
    await page.keyboard.press("]");
    await expect.poll(() => nodeOf(page)).toBe(nodes.at(-1));
    await expect.poll(() => page.locator('[data-testid="step-row"][data-selected="true"]').getAttribute("data-step-node")).toBe(nodes.at(-1));
    await page.keyboard.press("[");
    await expect.poll(() => nodeOf(page)).toBe(nodes.at(-2));
    await page.keyboard.press("Escape");
    // The resting controls outside the map's nodes and its screen-reader outline, for the density budget (P14 is lane
    // Q's; recorded in the evidence file, not claimed here).
    calm["router-at-rest-controls"] = await page.evaluate(() => [...document.querySelectorAll('[data-testid="entry-view"] button, [data-testid="entry-view"] textarea, [data-testid="entry-view"] input, header button')]
      .filter((element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && element.closest(".react-flow__node, [data-testid=\"step-row\"], [data-testid=\"outline\"]") === null; })
      .map((element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 24)));
    await finish(watched);
  }, 120_000);

  it("a click on an earlier turn moves the map to it", async () => {
    const { watched, page } = await openPage("#/e/router");
    for (const question of ["Where is my order A-1001?", "And A-1002?"]) {
      await page.locator('[data-testid="composer-message"]').fill(question);
      await page.keyboard.press("Enter");
      await expect.poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), { timeout: 30_000 }).toBe(question === "And A-1002?" ? 2 : 1);
    }
    await expect.poll(() => page.locator('[data-testid="map-where"]').innerText()).toBe("Turn 2 of 2 (latest)");
    await page.locator('[data-testid="turn"][data-turn="1"] [data-testid="turn-input"]').click();
    await expect.poll(() => page.locator('[data-testid="map-where"]').innerText()).toBe("Turn 1 of 2 (older)");
    expect(await page.locator('[data-testid="turn"][data-turn="1"]').getAttribute("data-selected")).toBe("true");
    await finish(watched);
  }, 120_000);

  it("while a turn runs no step row vanishes and the count never goes back (every DOM change watched, not sampled)", async () => {
    const { watched, page } = await openPage("#/e/slow-steps");
    await page.waitForSelector(S.runSubmit);
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __rows: string[] }).__rows = seen;
      const read = () => {
        const turn = [...document.querySelectorAll('[data-testid="turn"]')].at(-1);
        if (turn === undefined) return;
        const rows = [...turn.querySelectorAll('[data-testid="step-row"][data-kind="step"]')].map((row) => `${row.getAttribute("data-step-node")}:${row.getAttribute("data-status")}`);
        const line = turn.querySelector('[data-testid="steps-toggle"]')?.textContent ?? "";
        const snapshot = `${turn.getAttribute("data-status")}|${line}|${rows.join(",")}`;
        if (seen.at(-1) !== snapshot) seen.push(snapshot);
      };
      new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.locator(S.runSubmit).click();
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await page.waitForTimeout(500);
    const seen = await page.evaluate(() => (window as unknown as { __rows: string[] }).__rows);
    calm["slow-steps-live-rows"] = seen;
    const rowsAt = (snapshot: string) => (snapshot.split("|")[2] ?? "").split(",").filter(Boolean).map((row) => row.split(":")[0]!);
    const countAt = (snapshot: string) => Number(/· (\d+) steps?/.exec(snapshot.split("|")[1] ?? "")?.[1] ?? "0");
    const running = seen.filter((snapshot) => snapshot.startsWith("running|"));
    expect(running.length, "the turn was watched while it ran").toBeGreaterThan(2);
    // While it runs the group is open: no row ever leaves it (once Done it folds to its one line).
    for (let index = 1; index < running.length; index += 1) {
      const before = rowsAt(running[index - 1]!);
      expect(rowsAt(running[index]!).slice(0, before.length), `a row vanished: ${running[index - 1]} → ${running[index]}`).toEqual(before);
    }
    // The count the group line says never goes back, from the first step to Done.
    for (let index = 1; index < seen.length; index += 1) {
      expect(countAt(seen[index]!), `the count went back: ${seen[index - 1]} → ${seen[index]}`).toBeGreaterThanOrEqual(countAt(seen[index - 1]!));
    }
    expect(rowsAt(running.at(-1)!)).toEqual(["step1", "step2"]);
    // Done: the two step rows with the input and answer steps that ran (the map's count), said once.
    const slow = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(endStepsOf(slow), "the input and answer steps ran").toBe(2);
    expect(seen.at(-1)).toMatch(new RegExp(`^succeeded\\|Slow steps worked on it · ${2 + endStepsOf(slow)} steps\\b`));
    // The agent is named by its label from the first frame, never by its id.
    expect(seen.filter((snapshot) => snapshot.includes("slow-steps"))).toEqual([]);
    await finish(watched);
  }, 120_000);

  it("an approval step says its own reason, and once approved is one step after the person's row", async () => {
    const { watched, page } = await openPage("#/e/review-gate");
    await page.waitForSelector(S.runSubmit);
    // Every DOM change of the turn: the step is never shown twice (a "Waiting for you" beside its own Done).
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __rows: string[] }).__rows = seen;
      new MutationObserver(() => {
        const turn = [...document.querySelectorAll('[data-testid="turn"]')].at(-1);
        const rows = [...(turn?.querySelectorAll('[data-testid="step-row"][data-kind="step"][data-step-node="review"]') ?? [])].map((row) => row.getAttribute("data-status"));
        const line = turn?.querySelector('[data-testid="steps-toggle"]')?.textContent ?? "";
        const snapshot = `${line}|${rows.join(",")}`;
        if (seen.at(-1) !== snapshot) seen.push(snapshot);
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.locator(S.runSubmit).click();
    const card = page.locator('[data-testid="decision"][data-kind="approval"]');
    await card.waitFor({ timeout: 30_000 });
    expect(await card.locator('[data-testid="decision-why"]').innerText()).toBe("Check the answer before it goes out.");
    await card.focus();
    await page.keyboard.press("a");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    // Done, the group folds to its line; open, the person's row comes before the one step.
    await page.waitForSelector('[data-testid="steps-group"][data-open="false"]', { timeout: 10_000 });
    // One step for the approval, counted with the input and answer steps that ran, as the map counts them.
    const reviewed = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(endStepsOf(reviewed), "the input and answer steps ran").toBe(2);
    const ends = endStepsOf(reviewed);
    expect(countIn(await page.locator('[data-testid="steps-toggle"]').innerText())).toBe(1 + ends);
    await page.locator('[data-testid="steps-toggle"]').click();
    await expect.poll(() => rowsOf(page)).toEqual(["wait:review:done", "step:review:done"]);
    const seen = await page.evaluate(() => (window as unknown as { __rows: string[] }).__rows);
    calm["review-gate-rows"] = seen;
    expect(seen.filter((snapshot) => (snapshot.split("|")[1] ?? "").split(",").filter(Boolean).length > 1), "the step shown twice").toEqual([]);
    // Two steps counted for one: never more than the one approval step with the input and answer, and while the approval
    // step is not done (running, waiting) never more than it and the input (the answer has not run).
    expect(seen.filter((snapshot) => countIn(snapshot.split("|")[0] ?? "") > 1 + ends), "two steps counted for one").toEqual([]);
    expect(seen.filter((snapshot) => /(^|,)(running|waiting)(,|$)/.test(snapshot.split("|")[1] ?? "") && countIn(snapshot.split("|")[0] ?? "") > 2),
      "two steps counted for one before the answer").toEqual([]);
    await finish(watched);
  }, 120_000);

  it("an agent with no input schema starts from the last input it was given, and sends exactly the JSON typed; malformed JSON sends nothing", async () => {
    const { watched, page } = await openPage("#/e/slow-steps");
    await page.waitForSelector(S.runInput);
    // The JSON typed is the run's input, byte for byte.
    const typed = { question: "exactly this", n: 2, nested: { ok: true } };
    await typeJson(page, JSON.stringify(typed));
    await page.locator(S.runSubmit).click();
    await expect.poll(() => runIdOf(page), { timeout: 20_000 }).not.toBe("");
    const runId = runIdOf(page);
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    expect(run.steps.find((step: { kind: string }) => step.kind === "input").input).toEqual(typed);
    // A new conversation opens empty: never from another conversation's input (useAgentLastInput: this conversation only).
    const conversation = `#/t/${encodeURIComponent(run.threadId)}`;
    expect(run.threadId, "the run is a turn of a conversation").toMatch(/^thread_/);
    await page.evaluate(() => { window.location.hash = "#/"; });
    await page.waitForSelector(S.entriesHome);
    await page.evaluate(() => { window.location.hash = "#/e/slow-steps"; });
    await page.waitForSelector('[data-testid="input-note"]');
    await page.waitForTimeout(500);
    expect(JSON.parse(await page.locator(S.runInput).inputValue()), "a new conversation's box").toEqual({});
    expect(await page.locator('[data-testid="input-note"]').innerText()).toMatch(/^Slow steps doesn't list what it takes\./);
    // Back in that conversation, the box starts from the last input it was given, and says so.
    await page.evaluate(() => { window.location.hash = "#/"; });
    await page.waitForSelector(S.entriesHome);
    await page.evaluate((hash) => { window.location.hash = hash; }, conversation);
    await expect.poll(async () => JSON.parse(await page.locator(S.runInput).inputValue()), { timeout: 10_000 }).toEqual(typed);
    expect(await page.locator('[data-testid="input-note"]').innerText()).toBe("This is the last input Slow steps ran with. Change it, then Run.");
    // The box fits what it holds, 3 to 8 lines: the last input is 7 lines as shown.
    expect(await page.locator(S.runInput).getAttribute("rows")).toBe("7");
    // Malformed JSON: the problem is said in place and nothing is sent.
    const posts: string[] = [];
    page.on("request", (request) => { if (request.method() === "POST" && /\/studio\/v1\/(runs|threads)/.test(request.url())) posts.push(request.url()); });
    await typeJson(page, '{"question": ');
    await page.locator(S.runSubmit).click();
    await page.waitForSelector(S.inputProblem);
    expect(await page.locator(S.inputProblem).innerText()).toMatch(/^Unfinished, line 1: /);
    await page.waitForTimeout(500);
    expect(posts).toEqual([]);
    // A short input is a short box: at 390 a one-key input takes three lines, not half the phone's screen. The box only
    // grows while it is edited (so a line said under it, or a fix that removes a line, moves nothing), so the short input is
    // sent, and the conversation's box, opened again, starts from it.
    const short = { question: "go" };
    await typeJson(page, JSON.stringify(short, null, 2));
    const done = await page.locator('[data-testid="turn"][data-status="succeeded"]').count();
    await page.locator(S.runSubmit).click();
    await expect.poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), { timeout: 30_000 }).toBe(done + 1);
    await page.evaluate(() => { window.location.hash = "#/"; });
    await page.waitForSelector(S.entriesHome);
    await page.evaluate((hash) => { window.location.hash = hash; }, conversation);
    await expect.poll(async () => JSON.parse(await page.locator(S.runInput).inputValue()), { timeout: 10_000 }).toEqual(short);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.locator(S.runInput).getAttribute("rows")).toBe("3");
    const box = await page.locator(S.runInput).boundingBox();
    expect(box!.height, "the JSON box's height at 390").toBeLessThanOrEqual(100);
    calm["no-schema-json-box-390"] = { height: box!.height };
    await finish(watched);
  }, 120_000);

  // Last: it edits the project's code (support-tools.ts), restored after.
  it("K5: save a fix while the failure card is open; it says the retry runs the reloaded code, and Enter's version 2 succeeds", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await failedTurn(page, "calm-k5.txt");
    expect(await page.locator('[data-testid="retry-step"]').innerText()).toBe("Retry this step");
    const file = path.join(ws.project, "entries", "support-tools.ts");
    const source = readFileSync(file, "utf8");
    const fixed = source.replace("if (args.fail === true) throw new Error(SYNC_FAILURE);", "if (args.fail === \"never\") throw new Error(SYNC_FAILURE);");
    expect(fixed).not.toBe(source);
    try {
      writeFileSync(file, fixed);
      await page.waitForFunction(() => document.querySelector('[data-testid="reload-line"]')?.textContent === "Code reloaded", null, { timeout: 30_000 });
      // The dry run is asked again and the plan says the code reloaded (the dry run's drift is about the graph's shape,
      // which a fix inside a tool does not change, so the button names no changed step).
      await expect.poll(() => page.locator('[data-testid="retry-reloaded"]').count(), { timeout: 15_000 }).toBe(1);
      expect(await page.locator('[data-testid="retry-plan"]').innerText()).toContain("Code reloaded after this step failed: the retry runs the new code.");
      expect(await filledButtons(page)).toEqual(["Retry this step"]);
      await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("retry-step");
      const first = runIdOf(page);
      await page.keyboard.press("Enter");
      await expect.poll(() => runIdOf(page), { timeout: 20_000 }).not.toBe(first);
      await page.waitForSelector('[data-testid="turn"][data-version="2"][data-status="succeeded"]', { timeout: 30_000 });
      expect(await page.locator('[data-testid="turn-versions"]').innerText()).toMatch(/Branch 2 of 2/);
      expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`)).status).toBe("succeeded");
    } finally {
      writeFileSync(file, source);
    }
    await finish(watched);
  }, 180_000);
});
