// U2 (STUDIO-10X S1): how a turn ends and what the composer remembers, end to end, in Chromium, Firefox and WebKit
// (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` with a temp HOME/XDG (harness.ts). Scripted: the
// fixture's keyless function models (deterministic). Every non-loopback request, CSP violation and page error fails.
//
//   cancel   a turn cancelled during step 2 (held by this spec's copy of slow-steps until the cancel is in, so the
//            cancel never races the step's end): the story says step 2 was Cancelled (never Failed), as the map does, and
//            "Cancelled after 2 steps." (the input step and step 1; the server records the aborted attempt as failed; the story reads the run's end);
//            the map's node is cancelled too (there is no step strip, §12.3), and the JSON box shows the input it was given
//   ⌘↑       two turns in one conversation, then ⌘↑ ⌘↑ ⌘↓ ⌘↓ in the composer: the newest input, the older one, back to
//            the newest, then what was being typed (the composer stays on screen between turns)
//            in a form too (checkout): ⌘↑ ⌘↑ ⌘↓ in a field, then Run sends the recalled input exactly
//   kept     what the message box shows is what Send sends: words the page's state has not caught up with (a keystroke
//            as a turn ends) survive a re-render, and Enter sends exactly them
//   ⌘.       a paused turn: the pause bar's Stop says ⌘., and ⌘. stops it (the server says cancelled)
//   pair     two approvals waiting at once: each waiting step says so itself (no anonymous "Waiting for you" rows), and
//            the second is named once ("Also waiting for you: Discount", never "Discount · Discount")

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, typeJson } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { axeSerious, filledButtons, shoot, untilTurn } from "./u2-support.js";

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const rowsOf = (page: Page) => page.locator('[data-testid="step-row"]').evaluateAll((items) =>
  items.map((item) => `${item.getAttribute("data-kind")}:${item.getAttribute("data-step-node")}:${item.getAttribute("data-status")}`));

/**
 * This spec's own copy of the fixture's slow-steps (the fixture is unchanged): step two's model call waits, at most 60 s,
 * until `gate` exists, so a cancel always lands while step two runs. The fixture's step lasts 1.2 s, and under load the
 * test's own steps (seeing step one end, then clicking Cancel) took longer: the run had succeeded when the cancel came.
 */
function holdStepTwo(file: string, gate: string): void {
  const source = readFileSync(file, "utf8");
  const anchor = "respond: async () => {\n    await sleep(STEP_DELAY_MS);\n";
  if (!source.includes(anchor)) throw new Error(`${file} changed shape: holdStepTwo must follow it`);
  writeFileSync(file, `import { existsSync } from "node:fs";\n${source.replace(anchor, `respond: async (request) => {\n    await sleep(STEP_DELAY_MS);\n`
    + `    for (const until = Date.now() + 60_000; request.agent.id === "step-two-agent" && !existsSync(${JSON.stringify(gate)}) && Date.now() < until;) await sleep(25);\n`)}`);
}

describe.each(e2eEngines())("U2 how a turn ends in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let stepTwoGate = "";

  beforeAll(async () => {
    ws = await workspace(`u2-ends-${engine}`);
    stepTwoGate = path.join(ws.dir, "step-two-may-end");
    holdStepTwo(path.join(ws.project, "entries", "slow-steps.ts"), stepTwoGate);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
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

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  it("a turn cancelled during step 2 says step 2 was Cancelled, not Failed, and that 2 steps finished (the input step and step 1)", async () => {
    const { watched, page } = await openPage("#/e/slow-steps");
    await typeJson(page, JSON.stringify({ question: "go" }));
    await page.locator(S.runSubmit).click();
    // Cancel while step 2 runs (held until the test lets it end, holdStepTwo): once the server says step 1 finished.
    await expect.poll(() => runIdOf(page), { timeout: 20_000 }).not.toBe("");
    await expect.poll(async () => (await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`)).steps
      .some((step: { nodeId: string; status: string }) => step.nodeId === "step1" && step.status === "succeeded"), { timeout: 20_000, interval: 50 }).toBe(true);
    expect(await page.locator(S.runAction).innerText()).toBe("Stop");
    try {
      await page.locator(S.runAction).click();
      // The server says cancelled first; then the story does.
      await expect.poll(async () => (await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`)).status, { timeout: 20_000 }).toBe("cancelled");
    } finally {
      writeFileSync(stepTwoGate, ""); // the held model call ends; the run it belonged to is already over
    }
    await page.waitForSelector('[data-testid="turn"][data-status="cancelled"]', { timeout: 20_000 });
    // The server records the aborted attempt as failed; the story reads the run's end, as the map does.
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(run.steps.find((step: { nodeId: string }) => step.nodeId === "step2")).toMatchObject({ status: "failed" });
    await expect.poll(() => rowsOf(page)).toEqual(["step:step1:done", "step:step2:cancelled"]);
    expect(await page.locator('[data-testid="steps-group"]').innerText()).not.toContain("Failed");
    expect(await page.locator('[data-testid="turn-cancelled"]').innerText()).toBe("Cancelled after 2 steps.");
    await page.waitForSelector(`${S.node("step2")}[data-status="cancelled"]`);
    expect(await page.locator('[data-testid="run-status"]').innerText()).toContain("Cancelled");
    expect(await page.locator('[data-testid="story"]').innerText()).not.toMatch(/Failed|aborted/);
    // There is no step strip (STUDIO-10X §12.3): the story's rows are the steps.
    expect(await page.locator('[data-testid="step-strip"], [data-testid="step-dot"]').count()).toBe(0);
    // The JSON box holds the input the turn was given (the note under it says so), even after the page moved to the thread.
    await expect.poll(async () => JSON.parse(await page.locator(S.runInput).inputValue())).toEqual({ question: "go" });
    expect(await axeSerious(page), "axe on the cancelled turn").toEqual([]);
    // Why? opens the step that answered (step 1), never the one the cancel aborted.
    await page.locator('[data-testid="turn-why"]').click();
    await expect.poll(() => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("node")).toBe("step1");
    await page.keyboard.press("Escape");
    await shoot(page, engine, "cancelled", watched);
    await finish(watched);
  }, 120_000);

  it("⌘↑ brings back the newest input after each turn, then the older one; ⌘↓ goes back to what was being typed", async () => {
    const { watched, page } = await openPage("#/e/router");
    const box = page.locator('[data-testid="composer-message"]');
    for (const [turn, question] of [[1, "first question A-1001"], [2, "second question A-1002"]] as const) {
      await box.fill(question);
      await box.press("Enter");
      await page.waitForSelector(`[data-testid="turn"][data-turn="${turn}"][data-status="succeeded"]`, { timeout: 30_000 });
    }
    await expect.poll(() => page.locator('[data-testid="turn"]').count()).toBe(2);
    await box.click();
    const recalled: string[] = [];
    for (const key of ["ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown"]) {
      await page.keyboard.press(`ControlOrMeta+${key}`);
      recalled.push(await box.inputValue());
    }
    expect(recalled).toEqual(["second question A-1002", "first question A-1001", "second question A-1002", ""]);
    // Recalling sends nothing: the conversation still has two turns.
    expect(await page.locator('[data-testid="turn"]').count()).toBe(2);
    await finish(watched);
  }, 120_000);

  it("what the message box shows is what Send sends: no re-render takes back a message the page's state has not caught up with", async () => {
    const { watched, page } = await openPage("#/e/router");
    const box = page.locator('[data-testid="composer-message"]');
    await box.fill("Which lane, first?");
    await box.press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-turn="1"][data-status="succeeded"]', { timeout: 30_000 });
    // The box holds words the page's state has not seen, as when a keystroke lands while a turn ends (fix round 5: in
    // WebKit, a render with the older, empty, message was committed during the keystroke's own input event and wrote it
    // back over what was typed, 3 times in about 12 runs). They are written with the element's own value setter, which
    // neither React's value tracker nor an input event sees.
    const typed = "Which lane, typed as the turn ended?";
    await box.evaluate((element, text) => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(element, text); }, typed);
    // A re-render of the composer (the colour scheme changes) keeps them.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    expect(await box.inputValue(), "the box after a re-render").toBe(typed);
    // Enter sends exactly them, and the box is empty for the next message.
    await box.press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-turn="2"][data-status="succeeded"]', { timeout: 30_000 });
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(run.steps.find((step: { kind: string }) => step.kind === "input").input).toEqual({ question: typed });
    expect(await box.inputValue()).toBe("");
    await page.emulateMedia({ colorScheme: "light" });
    await finish(watched);
  }, 120_000);

  it("⌘↑ in a form brings back the newest turn's fields, then the older one's; Run sends the recalled one", async () => {
    const { watched, page } = await openPage("#/e/checkout");
    const field = (pointer: string) => page.locator(S.field(pointer));
    const fill = async (name: string, items: ReadonlyArray<readonly [string, string]>, priority: string) => {
      await field("/customer/name").fill(name);
      while (await field(`/items/${items.length - 1}/sku`).count() === 0) await page.locator('[data-testid="list-add"][data-field="/items"]').click();
      for (const [index, [sku, qty]] of items.entries()) { await field(`/items/${index}/sku`).fill(sku); await field(`/items/${index}/qty`).fill(qty); }
      await field("/priority").selectOption({ label: priority });
    };
    // An empty form says what to fix, in place, and sends nothing.
    await page.locator(S.runSubmit).click();
    await page.waitForSelector('[data-testid="input-problem"]');
    expect(await page.locator('[data-testid="turn"]').count()).toBe(0);
    expect(await axeSerious(page), "axe on the form's problems").toEqual([]);
    await fill("First", [["A1", "1"]], "low");
    await page.locator(S.runSubmit).click();
    await untilTurn(page, 1, "succeeded", watched);
    // The conversation is named by the first text the form sent, never by JSON.
    const threadId = decodeURIComponent(new URL(page.url()).hash.match(/^#\/t\/([^?]+)/)![1]!);
    expect((await dev.api(`/studio/v1/threads/${encodeURIComponent(threadId)}`)).name).toBe("First");
    // The form folds to what was sent; Edit opens it with those fields.
    await page.locator('[data-testid="composer-edit"]').click();
    expect(await field("/customer/name").inputValue()).toBe("First");
    await fill("Second", [["B2", "2"], ["C3", "3"]], "normal");
    await page.locator(S.runSubmit).click();
    await untilTurn(page, 2, "succeeded", watched);
    await page.locator('[data-testid="composer-edit"]').click();
    await field("/customer/name").fill("Typed");
    const seen: string[] = [];
    for (const key of ["ArrowUp", "ArrowUp", "ArrowDown"]) {
      await field("/customer/name").focus();
      await page.keyboard.press(`ControlOrMeta+${key}`);
      seen.push(`${await field("/customer/name").inputValue()}:${await field("/items/1/sku").count()}`);
    }
    expect(seen).toEqual(["Second:1", "First:0", "Second:1"]);
    expect(await page.locator('[data-testid="input-recall"]').innerText()).toBe("Earlier input 1 of 2");
    expect(await page.locator('[data-testid="turn"]').count()).toBe(2);
    await page.locator(S.runSubmit).click();
    await untilTurn(page, 3, "succeeded", watched);
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(run.steps.find((step: { kind: string }) => step.kind === "input").input).toEqual({
      customer: { name: "Second" }, items: [{ sku: "B2", qty: 2 }, { sku: "C3", qty: 3 }], priority: "normal"
    });
    await finish(watched);
  }, 120_000);

  it("⌘. stops a paused turn, as the pause bar's Stop says", async () => {
    const thread = await dev.api("/studio/v1/threads", { entryId: "router" });
    const started = await dev.api(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, {
      input: { question: "Pause before the answer, A-1003" }, breakpoints: { before: ["final"] }
    });
    const runId = (started.run?.id ?? started.id) as string;
    await expect.poll(async () => (await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status, { timeout: 20_000 }).toBe("paused");
    const { watched, page } = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    const bar = page.locator('[data-testid="composer-bar"][data-phase="paused"]');
    await bar.waitFor({ timeout: 20_000 });
    expect(await bar.locator('[data-testid="run-stop"]').getAttribute("title")).toBe("Stop this turn (⌘.)");
    expect(await filledButtons(page)).toEqual(["Continue"]);
    expect(await axeSerious(page), "axe on the pause bar").toEqual([]);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("ControlOrMeta+Period");
    await expect.poll(async () => (await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status, { timeout: 20_000 }).toBe("cancelled");
    await page.waitForSelector('[data-testid="turn"][data-status="cancelled"]', { timeout: 20_000 });
    expect(await page.locator('[data-testid="turn-cancelled"]').innerText()).toMatch(/^Cancelled after \d+ steps?\.$/);
    expect(await rowsOf(page)).not.toContainEqual(expect.stringMatching(/:failed$/));
    await finish(watched);
  }, 120_000);

  it("two approvals waiting at once: each waiting step says so itself, and the second is named once", async () => {
    const { watched, page } = await openPage("#/e/approval-pair");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').first().waitFor({ timeout: 30_000 });
    await page.locator(".decision-also", { hasText: "Also waiting for you" }).waitFor({ timeout: 20_000 });
    await expect.poll(() => rowsOf(page), { timeout: 10_000 }).toEqual(expect.arrayContaining(["step:refund:waiting", "step:discount:waiting"]));
    // No anonymous "Waiting for you" rows beside the steps that wait: a wait row is a decision made (a person's time).
    expect((await rowsOf(page)).filter((row) => row.startsWith("wait:"))).toEqual([]);
    const also = (await page.locator(".decision-also", { hasText: "Also waiting for you" }).innerText()).replace(/\s+/g, " ").trim();
    expect(also).toMatch(/^Also waiting for you: (Refund|Discount) Decide$/);
    expect(await page.locator('[data-testid="decision"] .decision-wait').first().innerText()).toMatch(/^Waiting for you · /);
    expect(await filledButtons(page)).toHaveLength(1);
    expect(await axeSerious(page), "axe on two waiting approvals").toEqual([]);
    await shoot(page, engine, "approval-pair", watched);
    await finish(watched);
  }, 120_000);
});
