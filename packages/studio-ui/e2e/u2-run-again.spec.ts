// "Run this turn again" is a version of that turn (verdict S1-r10 major; STUDIO-10X §4 "a re-run of a turn is a
// version", §6.4.1 branches), end to end, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against
// the BUILT `omega dev` with a temp HOME/XDG (harness.ts). Scripted: the fixture's keyless function models
// (deterministic).
//
//   - three answered turns of the Order router; the last answer's ⋯ > Run this turn again: no "Turn 4" appears; turn 3
//     reads "Branch 2 of 2 Replay from the start"; its run replays turn 3's own stored input and its lineage points at turn 3
//   - the first turn's ⋯ > Run this turn again: turn 1 reads "Branch 2 of 2"; turns 2 and 3 were asked after v1, so
//     the story stops at the branch note and never stacks them under v2 (no history that did not happen)

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const QUESTIONS = ["Where is my order A-1001?", "And A-1002?", "And A-1003?"];

describe.each(e2eEngines())("Run this turn again makes a version in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`run-again-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function threeTurns(): Promise<{ watched: WatchedContext; page: Page; runs: string[] }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(() => { window.location.hash = "#/e/router"; });
    await page.waitForSelector(S.runSubmit);
    const runs: string[] = [];
    for (const [index, question] of QUESTIONS.entries()) {
      await page.locator('[data-testid="composer-message"]').fill(question);
      await page.keyboard.press("Enter");
      await expect.poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), { timeout: 30_000 }).toBe(index + 1);
      runs.push(runIdOf(page));
    }
    return { watched, page, runs };
  }

  /** What the story shows: each turn's number, version and run, and every "Turn N" its words name. */
  const story = (page: Page) => page.evaluate(() => ({
    turns: [...document.querySelectorAll<HTMLElement>('[data-testid="turn"]')].map((turn) => `${turn.dataset.turn}v${turn.dataset.version}`),
    named: [...((document.querySelector('[data-testid="story"]') as HTMLElement | null)?.innerText ?? "").matchAll(/Turn (\d+)/g)].map((match) => match[1]),
    versions: [...document.querySelectorAll<HTMLElement>('[data-testid="turn-versions"]')].map((item) => item.innerText.replace(/\s+/g, " ").trim())
  }));
  const input = async (runId: string) =>
    (await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).steps.find((step: { nodeId: string }) => step.nodeId === "input")?.input;

  function expectClean(watched: WatchedContext): void {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  }

  it("on the last turn: Branch 2 of 2 of turn 3, a replay of its own input; no Turn 4", async () => {
    const { watched, page, runs } = await threeTurns();
    const third = runs[2]!;
    await turnAction(page, "run-again");
    await page.waitForFunction((old) => new URLSearchParams(location.hash.split("?")[1] ?? "").get("run") !== old, third);
    const again = runIdOf(page);
    await page.waitForSelector(`[data-testid="turn"][data-run-id="${again}"][data-status="succeeded"]`, { timeout: 30_000 });
    const shown = await story(page);
    expect(shown.turns, "three turns, the third at its second version").toEqual(["1v1", "2v1", "3v2"]);
    expect(shown.named, "no turn 4 anywhere in the story").not.toContain("4");
    expect(shown.versions).toEqual([expect.stringMatching(/Branch 2 of 2\s*Replay from the start$/)]);
    expect(await page.locator('[data-testid="turn"][data-turn="3"] [data-testid="turn-input"]').innerText()).toContain(QUESTIONS[2]);
    // The version is a replay of turn 3 from its own stored input, and names it.
    const view = await dev.api(`/studio/v1/runs/${encodeURIComponent(again)}`);
    expect(view.lineage).toMatchObject({ relation: "replay", parentRunId: third, parentCheckpointId: null, parentStep: null });
    expect(view.policy).toMatchObject({ rerunOf: third });
    expect(await input(again)).toEqual(await input(third));
    // The versions switcher steps back to v1, the turn as it was first answered.
    await page.locator('[data-testid="turn-versions"] [data-testid="version-previous"]').click();
    await expect.poll(() => runIdOf(page)).toBe(third);
    await expect.poll(async () => (await story(page)).turns).toEqual(["1v1", "2v1", "3v1"]);
    expectClean(watched);
    await watched.context.close();
  }, 180_000);

  it("on the first turn: Branch 2 of 2 of turn 1; turns 2 and 3 stay on v1's branch, behind the branch note", async () => {
    const { watched, page, runs } = await threeTurns();
    const first = runs[0]!;
    const turn = page.locator('[data-testid="turn"][data-turn="1"]');
    await turn.hover();
    await turn.locator(S.turnMenu).click();
    await page.locator(S.turnAction("run-again")).click();
    // The page moves to turn 1 first, then to its new version: wait for a run that is none of the three turns.
    await page.waitForFunction((old) => !old.includes(new URLSearchParams(location.hash.split("?")[1] ?? "").get("run") ?? ""), runs);
    const again = runIdOf(page);
    await page.waitForSelector(`[data-testid="turn"][data-run-id="${again}"][data-status="succeeded"]`, { timeout: 30_000 });
    const shown = await story(page);
    expect(shown.turns, "turn 1 at its second version, nothing stacked under it").toEqual(["1v2"]);
    expect(shown.versions).toEqual([expect.stringMatching(/Branch 2 of 2/)]);
    expect(await page.locator('[data-testid="story"]').innerText()).toMatch(/Turn 2 is on another branch\. It was asked after Branch 1/);
    expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(again)}`)).lineage).toMatchObject({ relation: "replay", parentRunId: first });
    expect(await input(again)).toEqual(await input(first));
    expectClean(watched);
    await watched.context.close();
  }, 180_000);
});
