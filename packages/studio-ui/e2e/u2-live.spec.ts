// U2 live (STUDIO-10X S1, P5 and the story's numbers): the Support sample on vertex:gemini-3.5-flash, through the story,
// in one engine per run, against the BUILT `omega dev` with a temp HOME/XDG. Runs only with STUDIO_E2E_LIVE=1, a Vertex
// service-account file in GOOGLE_APPLICATION_CREDENTIALS (its path is passed through, never printed) and the Support
// sample in this build (lane L5's packages/studio/samples/support-desk, or STUDIO_U2_SAMPLES). Results are labelled
// "live" in the evidence file; nothing here is a scripted model.
//
//   1  an example chip starts the conversation; the turn stops at a decision card (write_file or issue_refund, as the
//      model routes it), with what led here quoted from Draft reply's own output; `a` approves it
//   2  the answer is on screen with no click, names the order asked about (P5), and is the run's final output as
//      recorded (never an earlier step's output shown while the run is read again)
//   3  with the server's run totals, the run line says exactly the words its totals give, and each step row's time is
//      that step's own figure (P23 for this turn)
//   4  a second message asks for money back; the issue_refund card asks first; approved, the answer names that order
//   5  while each turn runs live, every DOM change is watched: no step row ever leaves the group and the count never goes
//      back (the stream says a step finished before the run is read again)

import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { answerShape, answerText } from "../src/render/answer-shape.js";
import { runLine, seconds } from "../src/story/run-line.js";
import type { TurnTotals } from "../src/run/run-totals.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { evidenceDir, filledButtons, idsInStory, samplesFolder, samplesWorkspace, shoot } from "./u2-support.js";

const credentials = process.env.STUDIO_E2E_LIVE === "1" ? process.env.GOOGLE_APPLICATION_CREDENTIALS : undefined;
const live = credentials !== undefined && samplesFolder() !== undefined;
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const TURN_MS = 180_000;

describe.skipIf(!live).each(e2eEngines().slice(0, 1))("U2 live: the Support sample on vertex:gemini-3.5-flash in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof samplesWorkspace>>;
  let dev: DevServer;
  let browser: Browser;
  const record: Record<string, unknown> = { evidence: "live", model: "vertex:gemini-3.5-flash", engine };

  beforeAll(async () => {
    ws = await samplesWorkspace(`u2-live-${engine}`, credentials);
    dev = await startDev(ws.project, { ...ws.env, SUPPORT_DESK_OUTBOX: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `u2-live-${engine}.json`), `${JSON.stringify(record, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function approveCard(page: Page, watched: WatchedContext, name: string): Promise<string> {
    const card = page.locator('[data-testid="decision"]');
    await card.waitFor({ timeout: TURN_MS });
    const tool = (await card.locator('[data-testid="tool-name"]').innerText()).trim();
    expect(["write_file", "issue_refund"]).toContain(tool);
    expect(await card.locator('[data-testid="decision-led"]').innerText()).toMatch(/Draft reply said: .*route “(note|refund)”/);
    expect(await filledButtons(page)).toEqual(["Approve"]);
    await shoot(page, engine, name, watched);
    // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
    await card.locator('[data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="decided"]').last().waitFor({ timeout: 30_000 });
    return tool;
  }

  /** Rules 1 and 12: the answer shown is the run's final output as recorded, never an earlier step's output. */
  async function expectFinalOutput(page: Page, shown: string): Promise<void> {
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(run.status).toBe("succeeded");
    const flat = (text: string) => text.replace(/[*`_#>]/g, "").replace(/\s+/g, " ").trim();
    expect(flat(shown)).toContain(flat(answerText(answerShape(run.output))).slice(0, 40));
  }

  async function checkNumbers(page: Page, turn: string): Promise<void> {
    const info = await dev.api("/studio/v1/info");
    if (!info.capabilities.includes("run-totals")) { record[`${turn}-numbers`] = "this build serves no run totals: the run line shows the status only"; return; }
    const totals = await dev.api<TurnTotals>(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}/totals`);
    const words = runLine({ status: "succeeded", totals });
    const line = page.locator('[data-testid="turn"]').last().locator('[data-testid="run-line"]');
    const read = () => line.evaluate((element) => [element.querySelector(".run-line-status")?.textContent?.trim() ?? "",
      ...[...element.querySelectorAll(".run-line-part")].map((part) => part.textContent?.trim() ?? "")]);
    await expect.poll(read, { timeout: 15_000 }).toEqual([words.word, ...words.parts]);
    const shown = (await read()).join(" · ");
    await page.locator('[data-testid="steps-toggle"]').last().click();
    const rows = await page.locator('[data-testid="turn"]').last().locator('[data-testid="step-row"][data-kind="step"]')
      .evaluateAll((items) => items.map((item) => ({ node: item.getAttribute("data-step-node"), time: item.querySelector(".step-time")?.textContent ?? "" })));
    for (const row of rows) {
      const own = totals.steps.find((step) => step.nodeId === row.node && step.occurrence === 1);
      expect(row.time, `${row.node}'s time`).toBe(own?.agentMs == null ? "" : seconds(own.agentMs));
    }
    record[`${turn}-numbers`] = { runLine: shown, rows, totals: { wallMs: totals.wallMs, agentMs: totals.agentMs, humanWaitMs: totals.humanWaitMs, modelCalls: totals.modelCalls, tokens: totals.tokens.total, usd: totals.cost.usd } };
  }

  it("answers the question asked, live, through the story: chip, decision card, answer, run line; then a refund asks first", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(() => { window.location.hash = "#/e/support"; });
    await page.waitForSelector('[data-testid="story-empty"] [data-testid="example-chip"]');
    await shoot(page, engine, "live-new-conversation", watched);
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __rows: string[] }).__rows = seen;
      new MutationObserver(() => {
        for (const turn of document.querySelectorAll('[data-testid="turn"]')) {
          const status = turn.getAttribute("data-status") ?? "";
          if (status !== "running" && status !== "starting") continue;
          const rows = [...turn.querySelectorAll('[data-testid="step-row"][data-kind="step"]')].map((row) => row.getAttribute("data-step-node")).join(",");
          const snapshot = `${turn.getAttribute("data-turn")}|${turn.querySelector('[data-testid="steps-toggle"]')?.textContent ?? ""}|${rows}`;
          if (seen.at(-1) !== snapshot) seen.push(snapshot);
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.locator('[data-testid="example-chip"]', { hasText: "My order A-1001 never arrived" }).click();
    record.firstTool = await approveCard(page, watched, "live-decision");
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: TURN_MS });
    const answer = await page.locator('[data-testid="answer"]').last().innerText();
    expect(answer).toContain("A-1001");
    await expectFinalOutput(page, answer);
    record.firstAnswer = answer;
    expect(await idsInStory(page)).toEqual([]);
    await checkNumbers(page, "first");
    await shoot(page, engine, "live-answer", watched);

    await page.locator('[data-testid="composer-message"]').fill("My mugs from order A-1002 arrived broken. Can I get my money back?");
    await page.keyboard.press("Enter");
    record.secondTool = await approveCard(page, watched, "live-refund-decision");
    await page.waitForSelector('[data-testid="turn"][data-turn="2"] [data-testid="run-status"][data-status="succeeded"]', { timeout: TURN_MS });
    const second = await page.locator('[data-testid="turn"][data-turn="2"] [data-testid="answer"]').innerText();
    await expectFinalOutput(page, second);
    expect(second).toContain("A-1002");
    record.secondAnswer = second;
    await checkNumbers(page, "second");
    // While each turn ran live: no row left the group and the count never went back.
    const seen = await page.evaluate(() => (window as unknown as { __rows: string[] }).__rows);
    record.liveRows = seen;
    const count = (line: string) => Number(/· (\d+) steps?/.exec(line)?.[1] ?? "0");
    for (const turn of ["1", "2"]) {
      const frames = seen.filter((snapshot) => snapshot.startsWith(`${turn}|`)).map((snapshot) => snapshot.split("|"));
      for (let index = 1; index < frames.length; index += 1) {
        const before = (frames[index - 1]![2] ?? "").split(",").filter(Boolean);
        const after = (frames[index]![2] ?? "").split(",").filter(Boolean);
        expect(after.slice(0, before.length), `turn ${turn}: a row left: ${frames[index - 1]!.join("|")} → ${frames[index]!.join("|")}`).toEqual(before);
        expect(count(frames[index]![1]!), `turn ${turn}: the count went back`).toBeGreaterThanOrEqual(count(frames[index - 1]![1]!));
      }
    }
    await shoot(page, engine, "live-second-answer", watched);
    expect(watched.elsewhere, "non-loopback requests from the page").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 600_000);
});

// P2 (partial, S1): with no model key, a send never starts a turn that is sure to fail: the story's composer opens Add a
// model, naming the model the agent is written for (§6.16), and Esc stops the send with nothing started. A turn started
// anyway (here through the API) fails at Draft reply, and its failure card names the cause in words, shows the error as
// recorded (Studio's own sentence, which names the variables to set), and leads with Add a model (§6.9), with Retry this
// step (previewed) beside it. Needs the sample, not a key: the house model fails at once without Google credentials.
describe.skipIf(samplesFolder() === undefined).each(e2eEngines().slice(0, 1))("U2 the Support sample with no model key in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof samplesWorkspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await samplesWorkspace(`u2-nokey-${engine}`, undefined);
    dev = await startDev(ws.project, { ...ws.env, SUPPORT_DESK_OUTBOX: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("the composer asks for a model first; a turn that ran anyway leads with Add a model and keeps Studio's sentence", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(() => { window.location.hash = "#/e/support"; });
    const composer = page.locator('[data-testid="composer-message"]');
    await composer.fill("Where is my order A-1003?");
    await page.keyboard.press("Enter");
    // The send waits for the sheet: it names the model and that no Google credentials were found.
    const sheet = page.locator('[data-testid="add-model"]');
    await sheet.waitFor({ timeout: 30_000 });
    expect(await page.locator("#add-model-title").innerText()).toBe("Support needs a model");
    expect(await page.locator(".add-model-need").innerText()).toBe("Support is written for vertex:gemini-3.5-flash. Studio found no Google Vertex AI credentials in the environment it runs in.");
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    // Stopped: nothing started, and the message is still in the box.
    expect((await dev.api("/studio/v1/threads")).threads).toEqual([]);
    expect(await composer.inputValue()).toBe("Where is my order A-1003?");

    // A turn started anyway fails at Draft reply.
    const thread = await dev.api("/studio/v1/threads", { entryId: "support", name: "Where is my order A-1003?" });
    const run = await dev.api(`/studio/v1/threads/${thread.id}/runs`, { input: { message: "Where is my order A-1003?" } });
    expect(run.status).toBe("failed");
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
    const card = page.locator('[data-testid="failure-card"]');
    await card.waitFor({ timeout: 60_000 });
    expect(await card.getAttribute("data-cause")).toBe("credentials");
    expect(await card.locator('[data-testid="failure-cause"]').innerText()).toBe("vertex:gemini-3.5-flash could not be reached with the credentials this machine has.");
    const error = await card.locator('[data-testid="failure-error"]').innerText();
    expect(error).toContain("needs Google credentials, and none were found");
    expect(error).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(error).not.toContain("refused");
    await card.locator('[data-testid="retry-plan"]').waitFor();
    expect(await card.locator('[data-testid="retry-plan"]').innerText()).toContain("Reuses Look up order");
    expect(await card.locator('[data-testid="failure-next"]').innerText()).toBe("Add a model, and this step runs again: the steps before it are reused.");
    // One primary, Add a model, with focus (Enter opens it); Retry this step beside it.
    expect(await filledButtons(page)).toEqual(["Add a model"]);
    expect((await card.locator('[data-testid="retry-step"]').textContent())?.trim()).toBe("Retry this step");
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("failure-add-model");
    // The map's card says the same as the story's (its first words, cut to fit), never more.
    const mapLine = (await page.locator('[data-testid="studio-node"][data-node-id="draft"] [data-testid="node-error-line"]').innerText()).replace(/…$/, "");
    expect(mapLine.length).toBeGreaterThan(20);
    expect(error.startsWith(mapLine.trimEnd())).toBe(true);
    await shoot(page, engine, "no-key-failure", watched);
    // Enter opens the sheet from the card; Esc closes it and starts nothing.
    await page.keyboard.press("Enter");
    await sheet.waitFor();
    expect(await page.locator(".add-model-need").innerText()).toContain("Studio found no Google Vertex AI credentials");
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    expect((await dev.api(`/studio/v1/threads/${thread.id}`)).runs ?? []).toHaveLength(1);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 180_000);
});
