// Two questions of one run, and a changed argument, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run)
// against the BUILT `omega dev` with a temp HOME/XDG (harness.ts); function models only.
//
//   approval-pair asks Refund and Discount at once: each row of the waiting list opens its own card, and `a` approves that one
//   an approval step that declares its own input shows that, and not the text of the step before, as what is approved
//   support-tools wants to write a file: changed content and the reason are still there after a look at the Runs page, and
//   Approve writes the changed content
//   payout asks for three payments at once: a changed amount goes along when the run asks again after another answer, the row
//   that is opened is the one that is approved, a card that is replaced while a person types gives the field back and holds its
//   keys, and Approve all asks before it drops a change. What was paid is in a file.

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

const PAYOUT = `import { appendFileSync } from "node:fs";
import { approvalStep, createOmega, defineWorkflow, inputStep, InMemoryTraceSink, tool, toolStep, workflowEdge } from "@omega/core";
const pay = tool({ name: "pay", description: "Pays an amount.", inputSchema: { type: "object", additionalProperties: true },
  execute: async ({ what, amount }) => { appendFileSync(process.env.OMEGA_STUDIO_FIXTURE_PAID, what + " " + amount + "\\n"); return { what, amount }; } });
const inputSchema = { type: "object", required: ["amount"], properties: { amount: { type: "number", title: "Amount (EUR)" } }, additionalProperties: false };
const asks = [["refund", "Refund", 300], ["discount", "Discount", 50], ["shipping", "Shipping", 10]];
export const workflow = defineWorkflow({ id: "payout", name: "Payout", steps: [inputStep("input"), ...asks.flatMap(([id, label, amount]) => [
  approvalStep(id, { label, approvalId: id, reason: "Pays " + label + ".", input: { amount }, inputSchema }),
  toolStep("pay_" + id, pay, { label: "Pay " + label, arguments: { what: label, amount: "{{nodes." + id + ".input.amount}}" } })])],
  edges: asks.flatMap(([id]) => [workflowEdge("input", id), workflowEdge(id, "pay_" + id)]) });
export const app = createOmega({ tools: [pay], trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())("a waiting question, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let outbox: string;
  let paidFile: string;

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
    paidFile = path.join(ws.dir, "paid.txt");
    writeFileSync(path.join(ws.project, "payout.mjs"), PAYOUT);
    project.entries.push({
      id: "payout",
      kind: "workflow",
      module: "./payout.mjs",
      export: "workflow",
      label: "Payout",
    });
    writeFileSync(manifest, JSON.stringify(project));
    dev = await startDev(ws.project, {
      ...ws.env,
      OMEGA_STUDIO_FIXTURE_OUT: outbox,
      OMEGA_STUDIO_FIXTURE_PAID: paidFile,
    });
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

  const paid = () =>
    existsSync(paidFile) ? readFileSync(paidFile, "utf8").trim().split("\n") : [];
  const amount = (page: Page) => card(page).locator('[data-field="/amount"]');
  const head = (page: Page) => card(page).locator(".decision-head strong");
  /** Opens the row of this run's own question: the runs of the other cases may still wait. */
  const rowOf = async (page: Page, runId: string, nodeId: string) => {
    const { interrupts } = await dev.api<{ interrupts: { id: string; nodeId: string }[] }>(
      `/studio/v1/interrupts?runId=${runId}`,
    );
    const { id } = interrupts.find((item) => item.nodeId === nodeId)!;
    await page.getByTestId("waiting-badge").click();
    await page.locator(`[data-testid="waiting-row"][data-interrupt-id="${id}"]`).click();
  };
  const decide = async (page: Page, words: string) => {
    await page
      .locator("p.decision-also")
      .filter({ hasText: words })
      .getByTestId("decision-choice")
      .click();
    await expect.poll(() => head(page).allInnerTexts()).toEqual([expect.stringContaining(words)]);
  };

  /** The run's questions with this status, by step. */
  const asked = async (runId: string, status: "pending" | "resolved") =>
    Object.fromEntries(
      (
        await dev.api<{ interrupts: { id: string; nodeId: string }[] }>(
          `/studio/v1/interrupts?runId=${runId}&status=${status}`,
        )
      ).interrupts.map((item) => [item.nodeId, item.id]),
    );

  it("pays the changed amount, also when the run asked again after another answer", async () => {
    writeFileSync(paidFile, "");
    const { page, runId, close } = await waitingRun("payout", "Order R-2002");
    /** Waits until the run asks this one anew, as another question: that happens each time another one is answered. */
    const askedAnew = (step: string, before: string | undefined) =>
      expect
        .poll(async () => (await asked(runId, "pending"))[step] ?? before, { timeout: 20_000 })
        .not.toBe(before);
    const first = await asked(runId, "pending");
    await rowOf(page, runId, "refund");
    await amount(page).fill("100");
    await decide(page, "Discount");
    const approve = card(page).getByTestId("decision-approve");
    await approve.click();
    await askedAnew("refund", first.refund);
    expect(Object.keys(await asked(runId, "resolved"))).toEqual(["discount"]);
    await rowOf(page, runId, "refund");
    await expect
      .poll(() => head(page).allInnerTexts())
      .toEqual([expect.stringContaining("Refund")]);
    // The change is there, the button says it, and it is what is paid.
    await expect.poll(() => amount(page).inputValue()).toBe("100");
    expect(await approve.innerText()).toMatch(/Approve .*100.*was .*300/);
    if (engine !== "webkit")
      await page.screenshot({
        path: path.join(artifactsDir(), `payout-asked-again-${engine}.png`),
      });
    const { shipping } = await asked(runId, "pending");
    await approve.click();
    await askedAnew("shipping", shipping);
    await rowOf(page, runId, "shipping");
    await expect
      .poll(() => head(page).allInnerTexts())
      .toEqual([expect.stringContaining("Shipping")]);
    await approve.click();
    await expect
      .poll(() => [...paid()].sort(), { timeout: 20_000 })
      .toEqual(["Discount 50", "Refund 100", "Shipping 10"]);
    await close();
  }, 120_000);

  it("approves the question whose row was opened last, after another one was chosen in the turn", async () => {
    const { page, runId, close } = await waitingRun("payout", "Order R-2003");
    await rowOf(page, runId, "refund");
    await decide(page, "Discount");
    await rowOf(page, runId, "refund");
    await expect
      .poll(() => head(page).allInnerTexts())
      .toEqual([expect.stringContaining("Refund")]);
    await card(page).getByTestId("decision-approve").click();
    await expect
      .poll(async () => Object.keys(await asked(runId, "resolved")), { timeout: 20_000 })
      .toEqual(["refund"]);
    await close();
  }, 120_000);

  /** Somebody else answers a question; then the run has asked `step` anew, and its card is the one that is open. */
  const answeredElsewhere = async (page: Page, runId: string, answered: string, step: string) => {
    const before = await asked(runId, "pending");
    await dev.api(`/studio/v1/interrupts/${encodeURIComponent(before[answered]!)}/resolve`, {
      decision: "approve",
    });
    await expect
      .poll(async () => (await asked(runId, "pending"))[step] ?? before[step], { timeout: 20_000 })
      .not.toBe(before[step]);
    const { [step]: now } = await asked(runId, "pending");
    await page.locator(`[data-testid="decision"][data-interrupt-id="${now}"]`).waitFor();
  };
  const focused = (page: Page) =>
    page.evaluate(() => {
      const field = document.activeElement;
      return (
        field?.getAttribute("data-field") ?? field?.getAttribute("data-testid") ?? field?.tagName
      );
    });

  it("lets a person type on when the card is replaced under their hands: no letter approves", async () => {
    writeFileSync(paidFile, "");
    const { page, runId, close } = await waitingRun("payout", "Order R-2005");
    await rowOf(page, runId, "refund");
    await amount(page).fill("");
    await amount(page).pressSequentially("1");
    await answeredElsewhere(page, runId, "discount", "refund");
    await expect.poll(() => focused(page)).toBe("/amount");
    await page.keyboard.type("00");
    expect(await amount(page).inputValue()).toBe("100");
    const reason = card(page).getByTestId("decision-reason");
    await reason.click();
    await page.keyboard.type("Only ");
    await answeredElsewhere(page, runId, "shipping", "refund");
    await expect.poll(() => focused(page)).toBe("decision-reason");
    await page.keyboard.type("a chair and a table");
    expect(await reason.inputValue()).toBe("Only a chair and a table");
    expect(await amount(page).inputValue()).toBe("100");
    expect(Object.keys(await asked(runId, "pending"))).toEqual(["refund"]);
    // Esc leaves the field for the card: then the key is meant for it.
    await page.keyboard.press("Escape");
    await page.keyboard.press("a");
    await expect
      .poll(() => [...paid()].sort(), { timeout: 20_000 })
      .toEqual(["Discount 50", "Refund 100", "Shipping 10"]);
    await close();
  }, 120_000);

  it("holds the keys of a card that came by itself, until the person clicks it", async () => {
    writeFileSync(paidFile, "");
    const { page, runId, close } = await waitingRun("payout", "Order R-2006");
    await rowOf(page, runId, "refund");
    // Nothing typed yet, only the field chosen: the first letter goes into it.
    const reason = card(page).getByTestId("decision-reason");
    await reason.click();
    await answeredElsewhere(page, runId, "discount", "refund");
    await expect.poll(() => focused(page)).toBe("decision-reason");
    await page.keyboard.type("a");
    expect(await reason.inputValue()).toBe("a");
    // The question itself is answered elsewhere, and they type on: the next one is another, nothing has the focus, and no
    // letter decides it.
    const { refund } = await asked(runId, "pending");
    const typing = page.keyboard.type(" chair and a table, as agreed a year ago", { delay: 60 });
    await dev.api(`/studio/v1/interrupts/${encodeURIComponent(refund!)}/resolve`, {
      decision: "approve",
    });
    await expect
      .poll(() => head(page).allInnerTexts(), { timeout: 20_000 })
      .toEqual([expect.stringContaining("Shipping")]);
    await card(page).getByTestId("decision-keys-held").waitFor();
    await typing;
    await page.keyboard.type("a chair");
    expect(Object.keys(await asked(runId, "pending"))).toEqual(["shipping"]);
    await card(page).locator(".decision-head").click();
    await card(page).getByTestId("decision-keys-held").waitFor({ state: "detached" });
    await card(page).focus();
    await page.keyboard.press("a");
    await expect.poll(() => paid().length, { timeout: 20_000 }).toBe(3);
    await close();
  }, 120_000);

  it("asks before Approve all drops a change, and pays nothing until it is answered", async () => {
    writeFileSync(paidFile, "");
    const { page, runId, close } = await waitingRun("payout", "Order R-2004");
    await rowOf(page, runId, "refund");
    await amount(page).fill("100");
    await page.getByTestId("decision-approve-all").click();
    const question = page.getByTestId("approve-all-unsent");
    expect(await question.locator("p").innerText()).toBe(
      "What you changed or typed for Refund is not sent. Approve all approves it as first asked, without that.",
    );
    if (engine !== "webkit")
      await page.screenshot({
        path: path.join(artifactsDir(), `payout-approve-all-${engine}.png`),
      });
    await page.getByTestId("approve-all-keep").click();
    await question.waitFor({ state: "detached" });
    expect(paid()).toEqual([""]);
    expect(await amount(page).inputValue()).toBe("100");
    await page.getByTestId("decision-approve-all").click();
    await page.getByTestId("approve-all-as-asked").click();
    await expect
      .poll(() => [...paid()].sort(), { timeout: 20_000 })
      .toEqual(["Discount 50", "Refund 300", "Shipping 10"]);
    await close();
  }, 120_000);
});
