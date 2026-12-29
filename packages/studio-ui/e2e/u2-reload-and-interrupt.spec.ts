// U2 (STUDIO-10X S1), fix round 5: what the independent verification s1-u2-verify5 found, end to end, in Chromium,
// Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` with a temp HOME/XDG
// (harness.ts). Scripted: the fixture's keyless function models (deterministic). Every non-loopback request, CSP
// violation and page error fails.
//
//   reload line   "Code reloaded" comes and goes in the story's last line, held open: the text a reader is reading does
//                 not move, scrolled up into the story or at its end, at 1440 and at 390 (§6.4 "Reloading")
//   reject        on a tool card (the Support sample's write_file), Reject with no reason puts the cursor in Reason
//   stateless     while Run settings' "Send without a conversation" is on, the composer says so (calm rule 11)
//   saved         a save while a tool approval waits restarts the worker and interrupts the turn: the composer's place
//                 says your code reloaded, never that omega dev stopped; after Continue the turn asks again, and the
//                 withdrawn line above the new card reads as history, never "Nothing to decide"
//   restarted     omega dev killed while a tool approval waits, then started again: "omega dev stopped" (true there);
//                 after Continue the same history line, and one filled button in each state

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { setSendWithoutConversation, STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { evidenceDir, filledButtons, openRailOnLoad, pageSeen, screenshotAsIs, shoot } from "./u2-support.js";

describe.each(e2eEngines())("U2 reloads and interruptions say what happened, and move nothing, in %s (built omega dev; function models)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const measured: Record<string, unknown> = {};

  beforeAll(async () => {
    ws = await workspace(`u2-reload-interrupt-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `u2-reload-interrupt-${engine}.json`), `${JSON.stringify(measured, null, 2)}\n`);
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

  const lastTurn = (page: Page) => page.locator('[data-testid="turn"]').last();
  const withdrawn = (page: Page) => page.evaluate(() => [...document.querySelectorAll('[data-testid="decision-withdrawn"]')]
    .map((line) => ({ text: line.textContent ?? "", wentOn: line.getAttribute("data-went-on") })));

  /** Starts a support-tools turn that asks to run write_file, and waits for its card. */
  async function askWriteFile(page: Page, note: string): Promise<string> {
    if (await page.locator('[data-testid="composer-edit"]').count() > 0) await page.locator('[data-testid="composer-edit"]').click();
    await page.locator(S.field("/note")).fill(note);
    await page.locator(S.field("/file")).fill("interrupted.txt");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"][data-kind="tool"]').waitFor({ timeout: 30_000 });
    const runId = new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");
    expect(runId).toBeTruthy();
    return runId!;
  }

  it("the reload line comes and goes in the story's last line: what a reader is reading does not move, scrolled up or at the end", async () => {
    const file = path.join(ws.project, "entries", "router.ts");
    const source = readFileSync(file, "utf8");
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      const { watched, page } = await openPage("#/e/router", { width, height });
      for (let turn = 1; turn <= 4; turn += 1) {
        await page.locator('[data-testid="composer-message"]').fill(`Which lane, ${turn}?`);
        await page.keyboard.press("Enter");
        await page.waitForFunction((count) => document.querySelectorAll('[data-testid="turn"][data-status="succeeded"]').length === count, turn, { timeout: 30_000 })
          .catch(async (error: unknown) => { throw new Error(`turn ${turn} at ${width} px did not end: ${await pageSeen(page, watched)}`, { cause: error }); });
      }
      await page.waitForTimeout(500);
      // Where the reader's text is: turn 2's input, the story's height and its last line's.
      const at = () => page.evaluate(() => {
        const box = document.querySelector(".story-scroll")!;
        const read = document.querySelector('[data-testid="turn"][data-turn="2"] [data-testid="turn-input"]')!;
        return {
          readTop: Math.round(read.getBoundingClientRect().top), scrollTop: Math.round(box.scrollTop), scrollHeight: box.scrollHeight,
          slot: Math.round(document.querySelector('[data-testid="story-end"]')!.getBoundingClientRect().height),
          line: document.querySelector('[data-testid="reload-line"]')?.textContent ?? null
        };
      });
      try {
        for (const reader of ["middle", "end"] as const) {
          await page.evaluate((where) => {
            const box = document.querySelector(".story-scroll")!;
            box.dispatchEvent(new WheelEvent("wheel", { deltaY: where === "end" ? 120 : -120, bubbles: true })); // the reader's own scroll
            box.scrollTop = where === "end" ? box.scrollHeight : Math.round((box.scrollHeight - box.clientHeight) / 2);
          }, reader);
          await page.waitForTimeout(300);
          const before = await at();
          writeFileSync(file, `${source}\n// saved while a reader is at the ${reader}, ${width} px, ${Date.now()}\n`);
          await page.locator('[data-testid="reload-line"]').waitFor({ timeout: 30_000 });
          // It is at full contrast from the frame it appears in: no fade (an axe scan that met a fading line once saw it
          // under 4.5:1), the same opacity as the text around it.
          expect(await page.locator('[data-testid="reload-line"]').evaluate((line) => {
            let opacity = 1;
            for (let at: Element | null = line; at !== null; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
            return { opacity, animations: line.getAnimations().length };
          }), "the reload line as it appears").toEqual({ opacity: 1, animations: 0 });
          await page.waitForTimeout(250);
          const during = await at();
          if (reader === "middle") await screenshotAsIs(page, engine, path.join(evidenceDir(), `${engine}-reload-line-reader-${reader}-${width}.png`), watched);
          await page.locator('[data-testid="reload-line"]').waitFor({ state: "detached", timeout: 10_000 });
          await page.waitForTimeout(250);
          const after = await at();
          measured[`reload-${reader}-${width}`] = { before, during, after };
          expect(during.line).toBe("Code reloaded");
          // Nothing moved: the reader's text, the scroll and the story's height are where they were, with the line and after it.
          expect({ readTop: during.readTop, scrollTop: during.scrollTop, scrollHeight: during.scrollHeight, slot: during.slot })
            .toEqual({ readTop: before.readTop, scrollTop: before.scrollTop, scrollHeight: before.scrollHeight, slot: before.slot });
          expect({ readTop: after.readTop, scrollTop: after.scrollTop, scrollHeight: after.scrollHeight })
            .toEqual({ readTop: before.readTop, scrollTop: before.scrollTop, scrollHeight: before.scrollHeight });
        }
      } finally {
        writeFileSync(file, source);
      }
      await page.locator('[data-testid="reload-line"]').waitFor({ timeout: 30_000 });
      await page.locator('[data-testid="reload-line"]').waitFor({ state: "detached", timeout: 10_000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await finish(watched);
    }
  }, 240_000);

  it("Reject with no reason on a tool card (write_file) puts the cursor in the Reason field under the line that asks for one", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await askWriteFile(page, "Reject me without a reason.");
    await page.locator('[data-testid="decision-reject"]').last().click();
    await page.locator('[data-testid="decision-problem"]').waitFor({ timeout: 5_000 });
    expect(await page.locator('[data-testid="decision-problem"]').innerText()).toBe("Add a reason to reject.");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("decision-reason");
    // From the keyboard too: Tab back to Reject and press it with the field still empty.
    await page.locator('[data-testid="decision-reject"]').last().focus();
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("decision-reason");
    // A reason, then Enter in the field, rejects, as the key hints say.
    await page.keyboard.type("Not this file.");
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="decided"][data-decision="reject"]').waitFor({ timeout: 15_000 });
    await finish(watched);
  }, 120_000);

  it("while Send without a conversation is on (Run settings), the composer says so, and the turn keeps none", async () => {
    const { watched, page } = await openPage("#/e/router", { width: 1440, height: 900 }, true);
    expect(await page.locator('[data-testid="run-note"]').count()).toBe(0);
    // The conversations list keeps no switch of its own here (calm rule 14): Run settings holds it.
    expect(await page.locator('[data-testid="threads-rail"] [data-testid="stateless-toggle"]').count()).toBe(0);
    await setSendWithoutConversation(page, true);
    expect(await page.locator('[data-testid="run-note"]').innerText()).toBe("This turn is sent without a chat.");
    await page.locator('[data-testid="composer-message"]').fill("Which lane, with no conversation?");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    const runId = new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run")!;
    expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).threadId).toBeNull();
    // Still said while it is on, in the composer's flow (never over Send).
    expect(await page.locator('[data-testid="run-note"]').innerText()).toBe("This turn is sent without a chat.");
    const note = await page.locator('[data-testid="run-note"]').boundingBox();
    const frame = await page.locator('[data-testid="composer-box"]').boundingBox();
    expect(note!.y, "the note is in the composer's flow, under the box, not over Send").toBeGreaterThanOrEqual(frame!.y + frame!.height - 0.5);
    await setSendWithoutConversation(page, false);
    expect(await page.locator('[data-testid="run-note"]').count()).toBe(0);
    await finish(watched);
  }, 120_000);

  it("a save while a tool approval waits interrupts the turn: it says your code reloaded, and after Continue the old line is history", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    const runId = await askWriteFile(page, "Save while this waits.");
    const file = path.join(ws.project, "entries", "support-tools.ts");
    const source = readFileSync(file, "utf8");
    try {
      writeFileSync(file, `${source}\n// saved while write_file waits ${Date.now()}\n`);
      // The worker waits out its grace for the running turn, then restarts: the turn is interrupted.
      await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="interrupted"]`, { timeout: 45_000 });
      const line = page.locator('[data-testid="interrupted-line"]');
      await expect.poll(() => line.getAttribute("data-cause"), { timeout: 10_000 }).toBe("reload");
      expect(await line.innerText()).toBe("Interrupted: your code reloaded (entries/support-tools.ts changed) during Assist. Every finished step is kept.");
      expect(await page.locator('[data-testid="story"]').innerText()).not.toContain("omega dev stopped");
      await expect.poll(() => withdrawn(page), { timeout: 10_000 }).toEqual([{ text: expect.stringMatching(/^Nothing to decide: this turn stopped at .+\.$/), wentOn: "false" }]);
      expect(await filledButtons(page)).toEqual(["Continue"]);
      measured.savedInterrupted = { line: await line.innerText(), withdrawn: await withdrawn(page) };
      await shoot(page, engine, "interrupted-by-save", watched);

      // Continue: the same turn asks again; the withdrawn line above the new card is history now.
      await page.locator('.composer [data-testid="run-action"]').click();
      // The step that was at work runs again: Continue asks first (run/ContinueAgain.tsx).
      await page.getByTestId("continue-again-confirm").click();
      await page.locator('[data-testid="decision"][data-kind="tool"]').waitFor({ timeout: 30_000 });
      await expect.poll(() => withdrawn(page), { timeout: 10_000 })
        .toEqual([{ text: expect.stringMatching(/^Withdrawn when the turn stopped at .+, then asked again\.$/), wentOn: "true" }]);
      expect(await lastTurn(page).innerText()).not.toContain("Nothing to decide");
      expect(await filledButtons(page)).toEqual(["Approve"]);
      measured.savedContinued = { withdrawn: await withdrawn(page), card: await page.locator('[data-testid="decision"]').last().locator(".decision-head").innerText() };
      await shoot(page, engine, "interrupted-by-save-continued", watched);
      // Approved, the turn ends; the line stays history.
      // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
      await page.locator('[data-testid="decision"]').last().locator('[data-testid="decision-approve"]').focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="succeeded"]`, { timeout: 30_000 });
      expect((await withdrawn(page))[0]?.wentOn).toBe("true");
    } finally {
      writeFileSync(file, source);
    }
    await page.locator('[data-testid="reload-line"]').waitFor({ timeout: 30_000 });
    await finish(watched);
  }, 180_000);

  // Last: it stops this block's omega dev and starts another on the same project.
  it("omega dev killed while a tool approval waits, then started again: it says omega dev stopped, and after Continue the old line is history", async () => {
    const first = await openPage("#/e/support-tools");
    const runId = await askWriteFile(first.page, "Stop omega dev while this waits.");
    const hash = new URL(first.page.url()).hash;
    await first.watched.context.close();
    dev.child.kill("SIGKILL");
    await dev.exited;
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    const { watched, page } = await openPage(hash);
    await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="interrupted"]`, { timeout: 30_000 });
    const line = page.locator('[data-testid="interrupted-line"]');
    await expect.poll(() => line.getAttribute("data-cause"), { timeout: 10_000 }).toBe("stopped");
    expect(await line.innerText()).toBe("Interrupted: omega dev stopped or reloaded your code during Assist. Every finished step is kept.");
    await expect.poll(() => withdrawn(page), { timeout: 10_000 }).toEqual([{ text: expect.stringMatching(/^Nothing to decide: this turn stopped at .+\.$/), wentOn: "false" }]);
    expect(await filledButtons(page)).toEqual(["Continue"]);
    measured.restartedInterrupted = { line: await line.innerText(), withdrawn: await withdrawn(page) };
    await page.locator('.composer [data-testid="run-action"]').click();
    await page.getByTestId("continue-again-confirm").click();
    await page.locator('[data-testid="decision"][data-kind="tool"]').waitFor({ timeout: 30_000 });
    await expect.poll(() => withdrawn(page), { timeout: 10_000 })
      .toEqual([{ text: expect.stringMatching(/^Withdrawn when the turn stopped at .+, then asked again\.$/), wentOn: "true" }]);
    expect(await filledButtons(page)).toEqual(["Approve"]);
    measured.restartedContinued = { withdrawn: await withdrawn(page) };
    await shoot(page, engine, "interrupted-by-restart-continued", watched);
    await finish(watched);
  }, 180_000);
});
