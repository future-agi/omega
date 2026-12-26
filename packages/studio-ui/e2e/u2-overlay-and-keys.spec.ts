// U2 (STUDIO-10X S1), fix round 4: what the independent verification s1-u2-verify4 found, end to end, in Chromium,
// Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` with a temp HOME/XDG
// (harness.ts). Scripted: the fixture's keyless function models (deterministic). Every non-loopback request, CSP
// violation and page error fails.
//
//   reload line   K5: save a fix while the failure card is open. "Code reloaded" is a quiet line in the story's flow,
//                 in its last line (a slot held open after the newest turn), never over the composer: what sits under
//                 the Run button's centre, the composer's centre and Retry this step's centre is each itself, at 1440
//                 and at 390, and the story's height does not change when it comes; after a save that breaks the
//                 file, the code-not-loading card's last line is not covered either (§6.3: nothing overlays the composer)
//   cancelled     a turn cancelled while an approval step waits: its row says Cancelled, never "Waiting for you",
//                 live and after a reload (the turn, the run line and the map say the same)
//   ⌘↵ answers    on a wait-for-an-answer card, ⌘↵ (Ctrl+Enter) sends: empty, it says what is missing and puts the
//                 cursor there; filled, from a field and from the card, it answers ("⌘↵ send" is a promise kept)
//   reject        Reject with no reason puts the cursor in the Reason field, under "Add a reason to reject."
//   targets       the schema form's checkbox is a 24×24 target (calm rule 10)
//   new steps     scrolled up while a turn runs, the story stops following and "↓ N new steps" counts what arrived below,
//                 in the flow above the composer, still there once the turn ends; a click follows again (§6.4 "Running")
//   server gone   omega dev stops with a conversation open: the composer's place never says the agent can't run here;
//                 the composer keeps its place and the text typed while the gate says omega dev is not answering

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, showOptional, typeJson } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, settledLook, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { evidenceDir, filledButtons, shoot, smallTargets } from "./u2-support.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

type Cover = { readonly found: boolean; readonly self: boolean; readonly under: string; readonly scrolled?: string };

describe.each(e2eEngines())("U2 nothing over the composer, honest rows and keys in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const measured: Record<string, unknown> = {};

  beforeAll(async () => {
    ws = await workspace(`u2-overlay-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `u2-overlay-${engine}.json`), `${JSON.stringify(measured, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hash: string, viewport = { width: 1440, height: 900 }): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  async function finish(watched: WatchedContext, errors = true): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    if (errors) expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  /**
   * What sits under the centre of each selector's last match: the element itself (or inside it), or what covers it. An
   * element in the story's scroll is brought into its view first (being scrolled out of view is not being covered).
   */
  const covers = (page: Page, selectors: readonly string[]): Promise<Record<string, Cover>> => page.evaluate((list) => {
    const out: Record<string, { found: boolean; self: boolean; under: string; scrolled?: string }> = {};
    const name = (hit: Element | null) => (hit === null ? "nothing" : `${hit.tagName.toLowerCase()}.${hit.className}`);
    for (const selector of list) {
      const element = [...document.querySelectorAll(selector)].at(-1);
      if (element === undefined) { out[selector] = { found: false, self: false, under: "" }; continue; }
      const at = () => { const rect = element.getBoundingClientRect(); return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2); };
      // What was there before it was brought into view (out of the story's view, the hit is whatever is at that point).
      const before = at();
      if (element.closest(".story-scroll") !== null) element.scrollIntoView({ block: "nearest" });
      const hit = at();
      out[selector] = { found: true, self: hit !== null && (hit === element || element.contains(hit)), under: name(hit),
        ...(before === hit ? {} : { scrolled: name(before) }) };
    }
    return out;
  }, selectors);

  /**
   * The reload line: in the story's last line (its end slot, the scroll's last child after the newest turn), in the page's
   * flow (never fixed, never over anything), and the slot as high with it as without it.
   */
  const reloadLinePlace = (page: Page) => page.evaluate(() => {
    const line = document.querySelector('[data-testid="reload-line"]');
    const slot = document.querySelector('[data-testid="story-end"]');
    const scroll = document.querySelector(".story-scroll");
    if (line === null || slot === null || scroll === null) return { found: false };
    const position = getComputedStyle(line).position;
    return {
      found: true, text: line.textContent, position, inStory: line.closest('[data-testid="story"]') !== null,
      inEndSlot: slot.contains(line) && slot.parentElement === scroll && scroll.lastElementChild === slot,
      slotHeight: Math.round(slot.getBoundingClientRect().height),
      scrollWidth: document.documentElement.scrollWidth, width: window.innerWidth
    };
  });
  const storyHeight = (page: Page) => page.evaluate(() => ({
    slotHeight: Math.round(document.querySelector('[data-testid="story-end"]')!.getBoundingClientRect().height)
  }));

  it("K5: the reload line sits in the story's flow and never covers the Run button, the composer, Retry or the code card", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    // The new form's checkbox is a full target (calm rule 10).
    expect(await smallTargets(page)).toEqual([]);
    await page.locator(S.field("/note")).fill("Customer asked for a refund.");
    await page.locator(S.field("/file")).fill("k5-reload.txt");
    await showOptional(page); // Fail sync is optional: behind "+ 1 optional" (§6.4).
    await page.locator(S.field("/failSync")).check();
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
    await page.locator('[data-testid="decision"] [data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="failure-card"] [data-testid="retry-step"]').waitFor({ timeout: 30_000 });

    const file = path.join(ws.project, "entries", "support-tools.ts");
    const source = readFileSync(file, "utf8");
    // Each save is told once; wait for this save's line (the one before may still be showing).
    let heightBefore: { slotHeight: number } | undefined;
    const saveAndRead = async (text: string, expected: string) => {
      await page.locator('[data-testid="reload-line"]').waitFor({ state: "detached", timeout: 10_000 });
      heightBefore = await storyHeight(page);
      writeFileSync(file, text);
      await page.locator('[data-testid="reload-line"]').waitFor({ timeout: 30_000 });
      await expect.poll(() => page.locator('[data-testid="reload-line"]').textContent(), { timeout: 10_000 }).toBe(expected);
    };
    try {
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await saveAndRead(`${source}\n// saved at ${width} while the failure card was open\n`, "Code reloaded");
        const place = await reloadLinePlace(page);
        const hit = await covers(page, [S.runSubmit, ".composer", '[data-testid="retry-step"]']);
        measured[`reload-${width}`] = { place, hit };
        // The slot is as high with the line as without it (that nothing under the reader's eye moves is u2-reload-and-interrupt's).
        expect(place).toMatchObject({ found: true, inStory: true, inEndSlot: true, slotHeight: heightBefore!.slotHeight });
        expect((place as { position: string }).position).not.toMatch(/fixed|absolute|sticky/);
        expect((place as { scrollWidth: number }).scrollWidth).toBeLessThanOrEqual(width);
        for (const [selector, cover] of Object.entries(hit)) expect(cover, `${selector} at ${width}: under ${cover.under}`).toMatchObject({ found: true, self: true });
        // Retry this step stays the one filled button and keeps the keyboard's place.
        expect(await filledButtons(page)).toEqual(["Retry this step"]);
        await shoot(page, engine, `reload-line-${width}`, watched);
      }

      // A save that breaks the file, at 390: the code card's sentence about what comes back is not covered.
      const lines = source.split("\n");
      const anchor = lines.findIndex((line) => line.includes("if (args.fail === true) throw new Error(SYNC_FAILURE);"));
      expect(anchor).toBeGreaterThan(0);
      await saveAndRead([...lines.slice(0, anchor + 1), "const = ;", ...lines.slice(anchor + 1)].join("\n"), "Code reloaded, but support-tools didn't load");
      await page.locator('[data-testid="cannot-run"][data-cause="code"]').waitFor({ timeout: 30_000 });
      const broken = await covers(page, ['[data-testid="code-not-loading-next"]', '[data-testid="code-not-loading-head"]']);
      const place = await reloadLinePlace(page);
      measured["reload-broken-390"] = { place, broken };
      for (const [selector, cover] of Object.entries(broken)) expect(cover, `${selector} at 390: under ${cover.under}`).toMatchObject({ found: true, self: true });
      expect(place).toMatchObject({ found: true, inEndSlot: true, slotHeight: heightBefore!.slotHeight });
      expect((place as { scrollWidth: number }).scrollWidth).toBeLessThanOrEqual(390);
      await shoot(page, engine, "reload-line-broken-390", watched);

      // The fix brings the composer and Retry back; the line says so and still covers nothing.
      await saveAndRead(source, "Code reloaded");
      await page.locator('[data-testid="retry-step"]').waitFor({ timeout: 20_000 });
      const fixed = await covers(page, [S.runSubmit, '[data-testid="retry-step"]']);
      measured["reload-fixed-390"] = fixed;
      for (const [selector, cover] of Object.entries(fixed)) expect(cover, `${selector} after the fix: under ${cover.under}`).toMatchObject({ found: true, self: true });
      // The line goes after its four seconds; nothing else replaces it.
      await page.locator('[data-testid="reload-line"]').waitFor({ state: "detached", timeout: 10_000 });
    } finally {
      writeFileSync(file, source);
    }
    await finish(watched);
  }, 240_000);

  it("a turn cancelled while an approval step waits: the row says Cancelled, never Waiting for you, live and after a reload", async () => {
    const { watched, page } = await openPage("#/e/review-gate");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    const runId = new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");
    expect(runId).toBeTruthy();
    expect(await page.locator('[data-testid="turn"]').last().locator('[data-testid="step-row"][data-status="waiting"]').count()).toBeGreaterThan(0);
    const cancelled = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId!)}/cancel`, {});
    expect(cancelled.status).toBe("cancelled");
    const rows = () => page.evaluate(() => {
      const turn = [...document.querySelectorAll('[data-testid="turn"]')].at(-1);
      return {
        turn: turn?.getAttribute("data-status"),
        rows: [...(turn?.querySelectorAll('[data-testid="step-row"]') ?? [])].map((row) => ({
          kind: row.getAttribute("data-kind"), node: row.getAttribute("data-step-node"), status: row.getAttribute("data-status"),
          text: (row.textContent ?? "").replace(/\s+/g, " ").trim()
        }))
      };
    });
    for (const when of ["live", "reloaded"] as const) {
      if (when === "reloaded") {
        await page.reload();
        await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
      }
      await page.waitForSelector('[data-testid="turn"][data-status="cancelled"]', { timeout: 15_000 });
      // The step's own row: it keeps its name and says the question it asked was withdrawn when you stopped, in its meta;
      // that question is no row of its own (no row reads like a step called Withdrawn).
      await expect.poll(async () => (await rows()).rows.find((row) => row.kind === "step" && row.node === "review")?.status, { timeout: 10_000 }).toBe("cancelled");
      await expect.poll(async () => (await rows()).rows.find((row) => row.kind === "step" && row.node === "review")?.text, { timeout: 10_000 })
        .toMatch(/withdrawn when you stopped/);
      const seen = await rows();
      measured[`cancel-while-waiting-${when}`] = seen;
      expect(seen.rows.filter((row) => row.status === "waiting")).toEqual([]);
      expect(seen.rows.filter((row) => row.kind === "wait" && row.node === "review")).toEqual([]);
      // The map says what the row says.
      await expect.poll(() => page.locator('[data-testid="studio-node"][data-node-id="review"]').getAttribute("data-status"), { timeout: 10_000 }).toBe("cancelled");
      expect(seen.rows.map((row) => row.text).join(" | ")).not.toMatch(/Waiting for you/);
      expect(await page.locator('[data-testid="decision-approve"], [data-testid="decision-reject"]').count()).toBe(0);
    }
    await finish(watched);
  }, 120_000);

  it("⌘↵ on a wait-for-an-answer card: empty, it names what is missing and goes there; filled, it answers from a field and from the card", async () => {
    const { watched, page } = await openPage("#/e/wait-answer");
    const start = async () => {
      if (await page.locator('[data-testid="composer-edit"]').count() > 0) await page.locator('[data-testid="composer-edit"]').click();
      await page.locator(S.runSubmit).click();
      await page.locator('[data-testid="decision"][data-kind="wait"]').last().waitFor({ timeout: 30_000 });
      // The card takes focus when it appears.
      await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")), { timeout: 5_000 }).toBe("decision");
    };
    const answered = () => page.locator('[data-testid="decided"][data-decision="answer"]').count();
    await start();
    // Empty: nothing is sent; the form says what is missing and the cursor goes to it.
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-invalid")), { timeout: 5_000 }).toBe("true");
    expect(await page.locator('[data-testid="decision"] .form-problem').count()).toBeGreaterThan(0);
    expect(await answered()).toBe(0);
    // Filled, from the number field.
    await page.locator(S.field("/plan")).selectOption("pro");
    await page.locator(S.field("/seats")).fill("3");
    await page.locator(S.field("/seats")).focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(answered, { timeout: 15_000 }).toBe(1);
    expect(await page.locator('[data-testid="decided"]').last().innerText()).toMatch(/^Answered by you/);
    measured.cmdEnterField = await page.locator('[data-testid="decided"]').last().innerText();

    // A second turn: filled, then Esc back to the card, then ⌘↵ from the card itself.
    await page.locator('[data-testid="turn"][data-status="succeeded"]').last().waitFor({ timeout: 30_000 });
    await start();
    await page.locator(S.field("/plan")).last().selectOption("team");
    await page.locator(S.field("/seats")).last().fill("5");
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("decision");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(answered, { timeout: 15_000 }).toBe(2);
    measured.cmdEnterCard = await page.locator('[data-testid="decided"]').last().innerText();
    // The key the card shows is the key that works.
    await finish(watched);
  }, 120_000);

  it("scrolled up while a turn runs, the story stops following and \"↓ N new steps\" counts what arrived below, after the end too; a click follows", async () => {
    const { watched, page } = await openPage("#/e/slow-steps", { width: 1440, height: 600 });
    const send = async (count: number) => {
      if (await page.locator('[data-testid="composer-edit"]').count() > 0) await page.locator('[data-testid="composer-edit"]').click();
      await typeJson(page, JSON.stringify({ question: `turn ${count}` }));
      await page.locator(S.runSubmit).click();
    };
    for (const count of [1, 2]) {
      await send(count);
      await page.waitForFunction((want) => document.querySelectorAll('[data-testid="turn"][data-status="succeeded"]').length === want, count, { timeout: 30_000 });
    }
    await send(3);
    await page.waitForSelector('[data-testid="turn"][data-turn="3"] [data-testid="step-row"]', { timeout: 20_000 });
    // A new turn brought the story to its end; the reader scrolls up to read turn 1.
    expect(await page.evaluate(() => { const box = document.querySelector(".story-scroll")!; return box.scrollHeight - box.scrollTop - box.clientHeight < 48; })).toBe(true);
    // (A reader's scroll comes with their wheel: the story stops following only for a scroll the reader made.)
    await page.evaluate(() => { const box = document.querySelector(".story-scroll")!; box.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true })); box.scrollTop = 0; });
    const pill = page.locator('[data-testid="new-steps"]');
    // What the story shows while the turn runs (said whole if the pill never comes).
    const story = () => page.evaluate(() => {
      const box = document.querySelector(".story-scroll")!;
      return {
        pill: document.querySelector('[data-testid="new-steps"]') !== null, top: box.scrollTop, height: box.scrollHeight, view: box.clientHeight,
        rows: document.querySelectorAll('[data-testid="turn"][data-turn="3"] [data-testid="step-row"][data-kind="step"]').length,
        turn: document.querySelector('[data-testid="turn"][data-turn="3"]')?.getAttribute("data-status") ?? null
      };
    });
    await expect.poll(story, { timeout: 10_000 }).toMatchObject({ pill: true });
    expect(await pill.innerText()).toMatch(/^↓ \d+ new steps?$/);
    // The story did not follow: the reader is still at the top. The pill sits in the flow, covering nothing.
    expect(await page.evaluate(() => document.querySelector(".story-scroll")!.scrollTop)).toBe(0);
    const hit = await covers(page, ['[data-testid="new-steps"]', ".composer"]);
    for (const [selector, cover] of Object.entries(hit)) expect(cover, selector).toMatchObject({ found: true, self: true });
    measured.newSteps = { pill: await pill.innerText(), hit };
    // Its words read in both themes (axe's own contrast check on the pill; a pill that is only there sometimes must not
    // be what fails a whole-page check by chance).
    for (const theme of ["light", "dark"] as const) {
      for (let attempt = 0; attempt < 3 && await page.evaluate(() => document.documentElement.dataset.theme) !== theme; attempt += 1) {
        await page.locator(S.themeToggle).click();
      }
      await settledLook(page);
      await page.evaluate(AXE);
      const low = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run(node: Element, options: object): Promise<{ violations: { id: string }[] }> } }).axe;
        return (await axe.run(document.querySelector('[data-testid="new-steps"]')!, { runOnly: ["color-contrast"] })).violations.map((item) => item.id);
      });
      expect(low, `the new-steps pill's contrast (${theme})`).toEqual([]);
    }
    // The turn ends below while the reader is still up: the pill stays (its answer arrived too) until it is clicked.
    await page.waitForSelector('[data-testid="turn"][data-turn="3"][data-status="succeeded"]', { timeout: 30_000 });
    expect(await pill.count()).toBe(1);
    await pill.click();
    await pill.waitFor({ state: "detached", timeout: 5_000 });
    expect(await page.evaluate(() => { const box = document.querySelector(".story-scroll")!; return box.scrollHeight - box.scrollTop - box.clientHeight < 48; })).toBe(true);
    await finish(watched);
  }, 120_000);

  it("Reject with no reason puts the cursor in the Reason field under the line that asks for one", async () => {
    const { watched, page } = await openPage("#/e/review-gate");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').last().waitFor({ timeout: 30_000 });
    await page.locator('[data-testid="decision-reject"]').last().click();
    await page.locator('[data-testid="decision-problem"]').waitFor({ timeout: 5_000 });
    expect(await page.locator('[data-testid="decision-problem"]').innerText()).toBe("Add a reason to reject.");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("decision-reason");
    // Typing the reason and Enter rejects, as the key hints say.
    await page.keyboard.type("Wrong tone for this customer.");
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="decided"][data-decision="reject"]').waitFor({ timeout: 15_000 });
    await finish(watched);
  }, 120_000);

  // Last: it stops this block's omega dev.
  it("omega dev stops with a conversation open: the composer's place never says the agent can't run here", async () => {
    const { watched, page } = await openPage("#/e/router");
    await page.locator('[data-testid="composer-message"]').fill("Which lane?");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    // A next question half typed when omega dev stops.
    await page.locator('[data-testid="composer-message"]').fill("And the slow lane?");
    dev.child.kill("SIGKILL");
    await dev.exited;
    await page.waitForSelector('[data-testid="studio"]:not([data-gate="ready"])', { timeout: 30_000 });
    // Give every read time to fail, then read what the dimmed page says in the composer's place.
    await page.waitForTimeout(2_000);
    const said = await page.locator('[data-testid="story"]').innerText();
    measured.serverGone = { gate: await page.locator('[data-testid="studio"]').getAttribute("data-gate"), said: said.slice(-200) };
    expect(said).not.toMatch(/can't run here/);
    // The gate says why (omega dev is not answering); under it the composer keeps its place and the text typed.
    expect(await page.locator('[data-testid="cannot-run"]').count()).toBe(0);
    expect(await page.locator('[data-testid="composer-message"]').inputValue()).toBe("And the slow lane?");
    await finish(watched, false);
  }, 120_000);
});
