// Continue after omega dev went away in the middle of a payment, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks
// one per run) against the BUILT `omega dev` with a temp HOME/XDG (harness.ts): the page names the step, says that it can
// happen twice, and pays nothing before the answer. A payment is one line in a file; no model is called.
//
//   kill -9: Continue asks, Not now pays nothing, the keyboard's Continue asks too, the answer pays Ben a second time
//   an ordinary stop (SIGTERM): the step is named as well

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
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, InMemoryTraceSink } from "@omega/core";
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
export const app = createOmega({ tools: [pay], trace: new InMemoryTraceSink() });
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
          {
            id: "payday",
            kind: "workflow",
            module: "./payday.mjs",
            export: "workflow",
            label: "Payday",
          },
        ],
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
  const start = async () => {
    dev = await startDev(ws.project, { ...ws.env, PAYDAY_BOOK: book });
  };

  /** Runs Payday until Ben is being paid, stops omega dev with `signal`, starts it again and opens the run at `width`. */
  async function cutOff(
    signal: NodeJS.Signals,
    width: number,
  ): Promise<{ readonly page: Page; readonly close: () => Promise<void> }> {
    writeFileSync(book, "");
    await start();
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "payday" });
    const body = JSON.stringify({ input: "December" });
    const answer = await fetch(`${dev.url}/studio/v1/threads/${thread.id}/runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${dev.token}`,
        "content-type": "application/json",
        prefer: "respond-async",
      },
      body,
    });
    const run = (await answer.json()) as { id: string };
    await expect.poll(paid, { timeout: 20_000, interval: 50 }).toEqual(["Ana", "Ben"]);
    dev.child.kill(signal);
    await dev.exited;
    await start();
    const watched = await watchedContext(browser, {
      viewport: { width, height: width < 600 ? 844 : 900 },
    });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(
      (hash) => {
        window.location.hash = hash;
      },
      `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`,
    );
    await page.getByTestId("interrupted-line").waitFor();
    return {
      page,
      close: async () => {
        await watched.context.close();
        dev.child.kill("SIGKILL");
        await dev.exited;
      },
    };
  }

  it("asks after a kill, whichever way Continue is pressed, and pays again only on the answer", async () => {
    const { page, close } = await cutOff("SIGKILL", 1440);
    expect(await page.getByTestId("interrupted-line").innerText()).toContain("during Pay Ben.");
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

  it("names the step after an ordinary stop too, on a phone", async () => {
    const { page, close } = await cutOff("SIGTERM", 390);
    expect(await page.getByTestId("interrupted-line").innerText()).toContain("during Pay Ben.");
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
});
