// A key that is held down, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev`
// with a temp HOME/XDG (harness.ts); functions only, no model. A run asks three things at once. Held for three seconds, `a`
// approves one of them, Enter on Approve one, and ⌘↵ or Ctrl+Enter sends one answer; let go and pressed again, the next one.

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  type EngineName,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const ASKS = `import { approvalStep, createOmega, defineWorkflow, inputStep, InMemoryTraceSink, outputStep, waitStep, workflowEdge } from "@omega/core";
const three = ["one", "two", "three"];
const flow = (id, step) => defineWorkflow({ id, name: id, steps: [inputStep("input"), ...three.map(step), outputStep("done")],
  edges: three.flatMap((name) => [workflowEdge("input", name), workflowEdge(name, "done")]) });
export const approvals = flow("approvals", (name) => approvalStep(name, { label: "Pay " + name, approvalId: name, reason: "Pays " + name + ".", input: { euro: 5 } }));
export const questions = flow("questions", (name) => waitStep(name, { label: "Note " + name, resumeKey: name, reason: "A note?",
  config: { answerSchema: { type: "object", properties: { note: { type: "string" } } } } }));
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;
const HELD_MS = 3_000;

describe.each(e2eEngines())("a key held down, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`held-key-${engine}`);
    writeFileSync(path.join(ws.project, "asks.mjs"), ASKS);
    const manifest = path.join(ws.project, "omega.studio.json");
    const project = JSON.parse(readFileSync(manifest, "utf8")) as { entries: unknown[] };
    for (const id of ["approvals", "questions"])
      project.entries.push({ id, kind: "workflow", module: "./asks.mjs", export: id, label: id });
    writeFileSync(manifest, JSON.stringify(project));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function waiting(entry: string) {
    const run = await dev.api<{ id: string }>("/studio/v1/runs", { entry, input: "Order 7" });
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(
      ([id, runId]) => {
        window.location.hash = `#/e/${id}?run=${encodeURIComponent(runId!)}`;
      },
      [entry, run.id],
    );
    const card = page.getByTestId("decision");
    // The page draws the card a second time while it opens the run: the one that stays is the one to use.
    await card.waitFor();
    await page.evaluate(async () => {
      const shown = () => document.querySelector('[data-testid="decision"]');
      for (let kept = shown(), since = Date.now(); Date.now() - since < 1_000; ) {
        await new Promise((next) => setTimeout(next, 50));
        if (shown() !== kept || kept === null) [kept, since] = [shown(), Date.now()];
      }
    });
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("decision");
    const answered = async () =>
      (
        await dev.api<{ interrupts: unknown[] }>(
          `/studio/v1/interrupts?runId=${run.id}&status=resolved`,
        )
      ).interrupts.length;
    return { page, card, answered, watched, runId: run.id };
  }
  /** Holds a key as a keyboard does: down, again and again after a moment, and up. */
  const hold = async (page: Page, key: string, before?: string) => {
    if (before !== undefined) await page.keyboard.down(before);
    await page.keyboard.down(key);
    await page.waitForTimeout(400);
    const end = Date.now() + HELD_MS - 400;
    while (Date.now() < end) {
      await page.keyboard.down(key); // Playwright marks a key that is down already as a repeat.
      await page.waitForTimeout(33);
    }
    await page.keyboard.up(key);
    if (before !== undefined) await page.keyboard.up(before);
    await page.waitForTimeout(700);
  };
  const runs = async (entry: string) =>
    (await dev.api<{ runs: { workflowId: string }[] }>("/studio/v1/runs?limit=100")).runs.filter(
      (run) => run.workflowId === entry,
    ).length;

  it("approves one question with a, and the next one when it is pressed again", async () => {
    const { page, card, answered, watched } = await waiting("approvals");
    await hold(page, "a");
    expect(await answered()).toBe(1);
    await page.screenshot({ path: path.join(artifactsDir(), `held-key-${engine}.png`) });
    await expect.poll(() => card.count()).toBe(1);
    await page.keyboard.press("a");
    await expect.poll(answered).toBe(2);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);

  it("approves one with Enter on the button, and all of them once with Approve all", async () => {
    const { page, card, answered, watched } = await waiting("approvals");
    await card.getByTestId("decision-approve").focus();
    await hold(page, "Enter");
    expect(await answered()).toBe(1);
    await page.getByTestId("decision-approve-all").focus();
    await hold(page, "Enter");
    expect(await answered()).toBe(3);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);

  it("rejects once with Enter in the reason, and does not run it again", async () => {
    const { page, card, answered, watched } = await waiting("approvals");
    await card.getByTestId("decision-reason").fill("No");
    await card.getByTestId("decision-reason").focus();
    await hold(page, "Enter");
    // Other questions wait, so it asks once more: that is one press of its own, and a rejection ends the run.
    expect(await answered()).toBe(0);
    const before = await runs("approvals");
    await page.getByTestId("decision-reject-confirm").focus();
    await hold(page, "Enter");
    expect(await answered()).toBe(1);
    expect(await runs("approvals")).toBe(before);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);

  it("sends one answer with ⌘↵ or Ctrl+Enter, from the field, and starts no run", async () => {
    const { page, card, answered, watched } = await waiting("questions");
    const before = await runs("questions");
    const note = card.locator('[data-field="/note"]');
    await note.fill("first");
    await note.focus();
    await hold(page, "Enter", process.platform === "darwin" ? "Meta" : "Control");
    expect(await answered()).toBe(1);
    expect(await runs("questions")).toBe(before);
    // Writing goes on as it is: a held letter fills the field of the next one.
    const next = page.getByTestId("decision").locator('[data-field="/note"]');
    await next.focus();
    await hold(page, "x");
    expect((await next.inputValue()).length).toBeGreaterThan(10);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);
});
