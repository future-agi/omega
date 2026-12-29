// Continue after omega dev went away in the middle of a payment, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks
// one per run) against the BUILT `omega dev` with a temp HOME/XDG (harness.ts): the page names the step, says that it can
// happen twice, and pays nothing before the answer. A payment is one line in a file; no model is called.
//
//   kill -9: Continue asks, Not now pays nothing, the keyboard's Continue asks too, the answer pays Ben a second time
//   an ordinary stop (SIGTERM): the step is named as well
//   a loop: the step that had been done in the pass before is asked about; two side by side: the ones that are paid twice are named
//   a page that was open all along: it asks from the first moment
//   omega dev as it is, with its own journal: after a kill Continue asks, and then still pays nobody twice, the card says so, and
//   Retry pays; after an ordinary stop it asks, and pays nothing before the answer; a run that began with no journal is asked about
//   a double click asks once: its second press neither closes the question nor answers it, also where the two lie on each other

import { existsSync, readFileSync, writeFileSync } from "node:fs";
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

const PAYDAY = `import { appendFileSync } from "node:fs";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge, workflowLoopEdge, InMemoryTraceSink } from "@omega/core";
const pay = tool({
  name: "pay", description: "Pays one person.",
  inputSchema: { type: "object", properties: { person: { type: "string" } }, required: ["person"] },
  execute: async ({ person }) => {
    appendFileSync(process.env.PAYDAY_BOOK, person + "\\n");
    await new Promise((resolve) => setTimeout(resolve, person === "Ben" ? 4000 : 50));
    return { paid: person };
  }
});
const to = (id, person) => toolStep(id, pay, { label: "Pay " + person, arguments: { person } });
export const workflow = defineWorkflow({ id: "payday", name: "Payday", steps: [inputStep("input"), to("ana", "Ana"), to("ben", "Ben"), to("cleo", "Cleo"), outputStep("done")] });
const count = tool({ name: "count", description: "Never satisfied.", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true }, execute: async () => ({ done: false }) });
export const rounds = defineWorkflow({ id: "rounds", name: "Rounds", steps: [inputStep("input"), to("ben", "Ben"), toolStep("count", count, { label: "Count" }), outputStep("done")],
  edges: [workflowEdge("input", "ben"), workflowEdge("ben", "count"), workflowEdge("count", "done"), workflowLoopEdge("count", "ben", { until: { path: "output.content.done", equals: true }, maxPasses: 2 })] });
export const pair = defineWorkflow({ id: "pair", name: "Pair", steps: [inputStep("input"), to("ana", "Ana"), to("ben", "Ben"), outputStep("done")],
  edges: [workflowEdge("input", "ana"), workflowEdge("input", "ben"), workflowEdge("ana", "done"), workflowEdge("ben", "done")] });
export const app = createOmega({ tools: [pay, count], trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())("Continue after a stop in a payment, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let book: string;

  beforeAll(async () => {
    ws = await workspace(`continue-again-${engine}`);
    book = path.join(ws.dir, "payments.txt");
    writeFileSync(path.join(ws.project, "payday.mjs"), PAYDAY);
    writeFileSync(
      path.join(ws.project, "omega.studio.json"),
      JSON.stringify({
        name: "payday",
        entries: [
          ["payday", "workflow"],
          ["rounds", "rounds"],
          ["pair", "pair"],
        ].map(([id, name]) => ({
          id,
          kind: "workflow",
          module: "./payday.mjs",
          export: name,
          label: id,
        })),
      }),
    );
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const paid = () => (existsSync(book) ? readFileSync(book, "utf8").trim().split("\n") : []);
  // The question is for a project whose calls are not kept: an empty OMEGA_TOOL_JOURNAL_DIR keeps none.
  const start = async (port?: number, kept: NodeJS.ProcessEnv = { OMEGA_TOOL_JOURNAL_DIR: "" }) => {
    dev = await startDev(ws.project, { ...ws.env, PAYDAY_BOOK: book, ...kept }, port);
  };

  /** Starts a run of `entry` and waits until `book` holds `until`, in any order. */
  async function payUntil(entry: string, until: readonly string[]): Promise<string> {
    writeFileSync(book, "");
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: entry });
    const answer = await fetch(`${dev.url}/studio/v1/threads/${thread.id}/runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${dev.token}`,
        "content-type": "application/json",
        prefer: "respond-async",
      },
      body: JSON.stringify({ input: "December" }),
    });
    const run = (await answer.json()) as { id: string };
    await expect
      .poll(() => [...paid()].sort(), { timeout: 20_000, interval: 50 })
      .toEqual([...until].sort());
    return `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`;
  }

  async function openAt(
    hash: string,
    width: number,
  ): Promise<{ readonly page: Page; readonly close: () => Promise<void> }> {
    const watched = await watchedContext(browser, {
      viewport: { width, height: width < 600 ? 844 : 900 },
    });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((to) => {
      window.location.hash = to;
    }, hash);
    return {
      page,
      close: async () => {
        await watched.context.close();
        dev.child.kill("SIGKILL");
        await dev.exited;
      },
    };
  }

  /** Runs `entry` until those payments are made, stops omega dev with `signal`, starts it again and opens the run at `width`. */
  async function cutOff(
    signal: NodeJS.Signals,
    width: number,
    entry = "payday",
    until: readonly string[] = ["Ana", "Ben"],
    settle = 0,
    kept?: NodeJS.ProcessEnv,
    began = kept,
  ) {
    await start(undefined, began);
    const hash = await payUntil(entry, until);
    await new Promise((resolve) => setTimeout(resolve, settle));
    dev.child.kill(signal);
    await dev.exited;
    await start(undefined, kept);
    const opened = await openAt(hash, width);
    await opened.page.getByTestId("interrupted-line").waitFor();
    return opened;
  }
  const line = (page: Page) => page.getByTestId("interrupted-line").innerText();
  const press = (page: Page) => page.locator('.composer [data-testid="run-action"]').click();
  const finished = (page: Page) =>
    page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });

  it("asks after a kill, whichever way Continue is pressed, and pays again only on the answer", async () => {
    const { page, close } = await cutOff("SIGKILL", 1440);
    await expect.poll(() => line(page)).toContain("during Pay Ben.");
    const sheet = page.getByTestId("continue-again");
    await page.locator('.composer [data-testid="run-action"]').click();
    await sheet.waitFor();
    expect(await sheet.innerText()).toContain("Run Pay Ben again?");
    expect(await sheet.innerText()).toContain(
      "The step Pay Ben starts again from its beginning; what it already did outside the graph can happen a second time.",
    );
    if (engine !== "webkit")
      await page.screenshot({
        path: path.join(artifactsDir(), `continue-again-1440-${engine}.png`),
      });
    await page.getByTestId("continue-again-keep").click();
    await sheet.waitFor({ state: "detached" });
    await page.keyboard.press("ControlOrMeta+Enter");
    await sheet.waitFor();
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    await page.waitForTimeout(1_000);
    expect(paid()).toEqual(["Ana", "Ben"]);
    await page.locator('.composer [data-testid="run-action"]').click();
    await page.getByTestId("continue-again-confirm").click();
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', {
      timeout: 30_000,
    });
    expect(paid()).toEqual(["Ana", "Ben", "Ben", "Cleo"]);
    await close();
  }, 120_000);

  it.each(["SIGINT", "SIGTERM"] as const)(
    "asks after %s where omega dev keeps the calls too, and pays nothing before the answer",
    async (signal) => {
      const { page, close } = await cutOff(signal, 1440, "payday", ["Ana", "Ben"], 0, {});
      await press(page);
      await page.getByTestId("continue-again").waitFor();
      expect(await page.getByTestId("continue-again").innerText()).toContain("Pay Ben");
      await page.getByTestId("continue-again-keep").click();
      expect(paid()).toEqual(["Ana", "Ben"]);
      await press(page);
      await page.getByTestId("continue-again-confirm").click();
      await finished(page);
      expect(paid()).toEqual(["Ana", "Ben", "Ben", "Cleo"]);
      await close();
    },
    120_000,
  );

  it("asks about a run that began with no journal, though omega dev keeps the calls by now", async () => {
    const { page, close } = await cutOff("SIGKILL", 1440, "payday", ["Ana", "Ben"], 0, {}, {
      OMEGA_TOOL_JOURNAL_DIR: "",
    });
    await press(page);
    await page.getByTestId("continue-again").waitFor();
    expect(await page.getByTestId("continue-again").innerText()).toContain("Run Pay Ben again?");
    await page.getByTestId("continue-again-keep").click();
    await page.waitForTimeout(1_000);
    expect(paid()).toEqual(["Ana", "Ben"]);
    await close();
  }, 120_000);

  it(
    "pays nobody twice after a kill where omega dev keeps the calls, and says what is not known",
    async () => {
      const { page, close } = await cutOff("SIGKILL", 1440, "payday", ["Ana", "Ben"], 0, {});
      await press(page);
      await page.getByTestId("continue-again").waitFor();
      expect(paid()).toEqual(["Ana", "Ben"]);
      await page.getByTestId("continue-again-confirm").click();
      const card = page.getByTestId("failure-card");
      await card.waitFor();
      expect(await card.getAttribute("data-cause")).toBe("unknown-outcome");
      expect(await card.innerText()).toContain(
        "This call had begun when the run was cut off, and whether it was done is not known. It was not sent again.",
      );
      expect(await card.innerText()).toContain("Look whether it was done before you run it again.");
      if (engine !== "webkit")
        await page.screenshot({
          path: path.join(artifactsDir(), `continue-kept-${engine}.png`),
        });
      expect(paid()).toEqual(["Ana", "Ben"]);
      await card.getByTestId("retry-step").click();
      await finished(page);
      expect(paid()).toEqual(["Ana", "Ben", "Ben", "Cleo"]);
      await close();
    },
    120_000,
  );

  it.each([1440, 390])(
    "asks once for a double click, however quick, at %i",
    async (width) => {
      const { page, close } = await cutOff("SIGKILL", width);
      await expect.poll(() => line(page)).toContain("during Pay Ben.");
      const sheet = page.getByTestId("continue-again");
      const button = page.locator('.composer [data-testid="run-action"]');
      const double = async (between: number) => {
        const box = (await button.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.up();
        await page.waitForTimeout(between);
        await page.mouse.down({ clickCount: 2 });
        await page.mouse.up({ clickCount: 2 });
        await page.waitForTimeout(700);
        expect(await sheet.count(), `after ${String(between)} ms`).toBe(1);
      };
      for (const between of [60, 120, 220, 350]) {
        await double(between);
        await page.mouse.click(4, 4);
        await sheet.waitFor({ state: "detached" });
      }
      // The Continue of an earlier turn can stand where the answer comes.
      await button.click();
      const answer = (await page.getByTestId("continue-again-confirm").boundingBox())!;
      await page.getByTestId("continue-again-keep").click();
      await sheet.waitFor({ state: "detached" });
      await button.evaluate((element: HTMLElement, { x, y }) => {
        element.style.setProperty("position", "fixed", "important");
        element.style.setProperty("left", `${String(x)}px`);
        element.style.setProperty("top", `${String(y)}px`);
      }, answer);
      const moved = (await button.boundingBox())!;
      const [middleX, middleY] = [moved.x + moved.width / 2, moved.y + moved.height / 2];
      expect(middleX > answer.x && middleX < answer.x + answer.width).toBe(true);
      expect(middleY > answer.y && middleY < answer.y + answer.height).toBe(true);
      for (const between of [60, 120, 220, 350]) {
        await double(between);
        await page.keyboard.press("Escape");
        await sheet.waitFor({ state: "detached" });
      }
      expect(paid()).toEqual(["Ana", "Ben"]);
      // Back in its own place: there it is Stop as soon as the run goes on.
      await button.evaluate((element: HTMLElement) => element.removeAttribute("style"));
      await button.click();
      await page.getByTestId("continue-again-confirm").dblclick();
      await finished(page);
      expect(paid()).toEqual(["Ana", "Ben", "Ben", "Cleo"]);
      await close();
    },
    120_000,
  );

  it("names the step after an ordinary stop too, on a phone", async () => {
    const { page, close } = await cutOff("SIGTERM", 390);
    await expect.poll(() => line(page)).toContain("during Pay Ben.");
    await page.locator('.composer [data-testid="run-action"]').click();
    const sheet = page.getByTestId("continue-again");
    await sheet.waitFor();
    expect(await sheet.innerText()).toContain("Run Pay Ben again?");
    const box = (await sheet.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    for (const button of await sheet.getByRole("button").all()) {
      const edge = (await button.boundingBox())!;
      expect(edge.x + edge.width).toBeLessThanOrEqual(box.x + box.width);
    }
    if (engine !== "webkit")
      await page.screenshot({
        path: path.join(artifactsDir(), `continue-again-390-${engine}.png`),
      });
    await page.getByTestId("continue-again-keep").click();
    expect(paid()).toEqual(["Ana", "Ben"]);
    await close();
  }, 120_000);

  it("asks in a loop too, where the step had been done before", async () => {
    const { page, close } = await cutOff("SIGKILL", 1440, "rounds", ["Ben", "Ben"]);
    await expect.poll(() => line(page)).toContain("during Pay Ben.");
    await press(page);
    await page.getByTestId("continue-again").waitFor();
    expect(await page.getByTestId("continue-again").innerText()).toContain("Run Pay Ben again?");
    expect(paid()).toEqual(["Ben", "Ben"]);
    await page.getByTestId("continue-again-confirm").click();
    await finished(page);
    expect(paid()).toEqual(["Ben", "Ben", "Ben"]);
    await close();
  }, 120_000);

  it("names exactly the steps that happen a second time when two ran side by side and one had finished", async () => {
    const { page, close } = await cutOff("SIGKILL", 1440, "pair", ["Ana", "Ben"], 1_000);
    await press(page);
    const sheet = page.getByTestId("continue-again");
    await sheet.waitFor();
    const asked = await sheet.innerText();
    await page.getByTestId("continue-again-confirm").click();
    await finished(page);
    const twice = ["Ana", "Ben"].filter(
      (name) => paid().filter((line) => line === name).length === 2,
    );
    expect(["Ana", "Ben"].filter((name) => asked.includes(`Pay ${name}`))).toEqual(twice);
    expect(twice).toContain("Ben");
    await close();
  }, 120_000);

  it("asks on a page that was open all along, pressed as soon as Continue is there", async () => {
    await start();
    const { page, close } = await openAt(await payUntil("payday", ["Ana", "Ben"]), 1440);
    await page.waitForSelector('[data-testid="turn"][data-status="running"]');
    const { port } = dev;
    dev.child.kill("SIGKILL");
    await dev.exited;
    await start(port);
    const button = page.locator('.composer [data-testid="run-action"]', { hasText: "Continue" });
    await button.waitFor({ timeout: 30_000 });
    await button.click();
    await page.getByTestId("continue-again").waitFor();
    expect(await page.getByTestId("continue-again").innerText()).toContain("Run Pay Ben again?");
    expect(paid()).toEqual(["Ana", "Ben"]);
    await close();
  }, 120_000);
});
