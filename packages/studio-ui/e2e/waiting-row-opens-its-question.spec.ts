// Two questions of one run, and a changed argument, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run)
// against the BUILT `omega dev` with a temp HOME/XDG (harness.ts); function models only.
//
//   approval-pair asks Refund and Discount at once: each row of the waiting list opens its own card, and `a` approves that one
//   an approval step that declares its own input shows that, and not the text of the step before, as what is approved
//   support-tools wants to write a file: changed content and the reason are still there after a look at the Runs page, and
//   Approve writes the changed content

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

const FAIR = `import { approvalStep, createOmega, defineWorkflow, inputStep, InMemoryTraceSink, outputStep, tool, toolStep } from "@omega/core";
const letter = tool({ name: "write_letter", description: "Writes to the stall.", inputSchema: { type: "object", properties: {} },
  execute: async () => "Thanks for getting in touch, we are looking into your request." });
export const workflow = defineWorkflow({ id: "fair", name: "Fair", steps: [inputStep("input"), toolStep("letter", letter, { label: "Write to the stall" }),
  approvalStep("rent", { label: "Rent agreed", reason: "Is this rent right?", input: { stall: "Waffles", days: 3, rent: 2268 } }), outputStep("done")] });
export const app = createOmega({ tools: [letter], trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())("a waiting question, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let outbox: string;

  beforeAll(async () => {
    ws = await workspace(`waiting-row-${engine}`);
    outbox = path.join(ws.dir, "outbox");
    writeFileSync(path.join(ws.project, "fair.mjs"), FAIR);
    const manifest = path.join(ws.project, "omega.studio.json");
    const project = JSON.parse(readFileSync(manifest, "utf8")) as { entries: unknown[] };
    project.entries.push({
      id: "fair",
      kind: "workflow",
      module: "./fair.mjs",
      export: "workflow",
      label: "Fair",
    });
    writeFileSync(manifest, JSON.stringify(project));
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: outbox });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function waitingRun(
    entryId: string,
    input: unknown,
  ): Promise<{ readonly page: Page; readonly runId: string; readonly close: () => Promise<void> }> {
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId });
    const answer = await fetch(`${dev.url}/studio/v1/threads/${thread.id}/runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${dev.token}`,
        "content-type": "application/json",
        prefer: "respond-async",
      },
      body: JSON.stringify({ input }),
    });
    const run = (await answer.json()) as { id: string };
    await expect
      .poll(
        async () =>
          (await dev.api<{ interrupts: unknown[] }>(`/studio/v1/interrupts?runId=${run.id}`))
            .interrupts.length,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0);
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    return { page, runId: run.id, close: () => watched.context.close() };
  }
  const row = async (page: Page, words: string | RegExp) => {
    await page.getByTestId("waiting-badge").click();
    await page.getByTestId("waiting-row").filter({ hasText: words }).click();
  };
  const card = (page: Page) => page.locator('[data-testid="decision"]');

  it("opens from its own row, and the key approves that one", async () => {
    const { page, runId, close } = await waitingRun("approval-pair", "Order A-1001");
    for (const words of ["Discount", "Refund", "Discount"]) {
      await row(page, words);
      await expect
        .poll(() => card(page).locator(".decision-head strong").allInnerTexts())
        .toEqual([expect.stringContaining(words)]);
    }
    await expect
      .poll(() => card(page).evaluate((element) => element === document.activeElement))
      .toBe(true);
    if (engine !== "webkit")
      await page.screenshot({ path: path.join(artifactsDir(), `waiting-row-${engine}.png`) });
    await page.keyboard.press("a");
    const decided = async () =>
      (
        await dev.api<{ interrupts: { nodeId: string }[] }>(
          `/studio/v1/interrupts?runId=${runId}&status=resolved`,
        )
      ).interrupts.map((item) => item.nodeId);
    await expect.poll(decided, { timeout: 15_000 }).toEqual(["discount"]);
    await close();
  }, 120_000);

  it("shows an approval step's own input as what is approved, on a phone too", async () => {
    const { page, close } = await waitingRun("fair", "Waffles, three days");
    await row(page, "Rent agreed");
    const approving = card(page).getByTestId("decision-approving");
    for (const value of ["Waffles", "3", "2268"])
      expect(await approving.innerText()).toContain(value);
    expect(await approving.innerText()).not.toContain("looking into your request");
    expect(await card(page).getByTestId("decision-led").innerText()).toContain(
      "looking into your request",
    );
    if (engine !== "webkit")
      await page.screenshot({
        path: path.join(artifactsDir(), `approval-own-input-${engine}.png`),
      });
    await page.setViewportSize({ width: 390, height: 844 });
    await approving.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    if (engine !== "webkit")
      await page.screenshot({
        path: path.join(artifactsDir(), `approval-own-input-390-${engine}.png`),
      });
    await close();
  }, 120_000);

  it("keeps a changed argument and its reason while the person looks at another page, and approves the changed one", async () => {
    const { page, close } = await waitingRun("support-tools", {
      note: "Pay back 300",
      file: "refund.txt",
    });
    await row(page, /wants to run/);
    await page.getByTestId("tool-edit").click();
    const content = card(page).locator('[data-field="/content"]');
    await content.fill("Pay back 100");
    await card(page).getByTestId("decision-reason").fill("Only the chair was broken");
    await page.evaluate(() => {
      window.location.hash = "#/runs";
    });
    await card(page).waitFor({ state: "detached" });
    await row(page, /wants to run/);
    await expect.poll(() => content.inputValue()).toBe("Pay back 100");
    expect(await card(page).getByTestId("decision-reason").inputValue()).toBe(
      "Only the chair was broken",
    );
    expect(await card(page).getByTestId("decision-approve").innerText()).toBe("Approve with edits");
    await card(page).getByTestId("decision-approve").click();
    const written = () =>
      existsSync(outbox)
        ? readdirSync(outbox)
            .filter((name) => name.endsWith("refund.txt"))
            .map((name) => readFileSync(path.join(outbox, name), "utf8"))
        : [];
    await expect
      .poll(written, { timeout: 20_000 })
      .toEqual([expect.stringContaining("Pay back 100")]);
    await close();
  }, 120_000);
});
