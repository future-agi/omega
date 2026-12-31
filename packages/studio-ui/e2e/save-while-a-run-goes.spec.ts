// A file is saved while a run goes on, end to end against the BUILT `omega dev`: the page says when the run is stopped, in Graph
// and in Chat, and with `--reload defer` that the change and new messages wait for it.
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

describe.each(e2eEngines())("a save while a run goes on in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`save-run-${engine}`);
    const slow = path.join(ws.project, "entries", "slow-steps.ts");
    writeFileSync(
      slow,
      readFileSync(slow, "utf8").replace("STEP_DELAY_MS = 1_200", "STEP_DELAY_MS = 15_000"),
    );
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const save = () => {
    const file = path.join(ws.project, "entries", "router.ts");
    writeFileSync(file, `${readFileSync(file, "utf8")}\n// saved\n`);
  };
  /** One page in Graph and one in Chat, while a run of two slow steps goes on. */
  const during = async (
    dev: DevServer,
    look: (pages: { readonly graph: Page; readonly chat: Page }) => Promise<void>,
  ) => {
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const open = async (hash: string, ready: string) => {
        const page = await context.newPage();
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="entries-home"]');
        await page.evaluate((next) => {
          window.location.hash = next;
        }, hash);
        await page.waitForSelector(ready);
        return page;
      };
      const chat = await open("#/e/support", '[data-testid="chat-input"]');
      void dev
        .api("/studio/v1/runs", { entry: "slow-steps", input: { question: "Go" } })
        .catch(() => undefined);
      const going = async () =>
        (
          (await dev.api("/studio/v1/runs?status=running")) as { runs: readonly { id: string }[] }
        ).runs.map((run) => run.id);
      await expect.poll(going, { timeout: 15_000 }).toHaveLength(1);
      const graph = await open(
        `#/e/slow-steps?run=${(await going())[0]!}`,
        '[data-testid="story"]',
      );
      save();
      await look({ graph, chat });
    } finally {
      await context.close();
    }
  };
  /** What the eye sees: the sentence for a screen reader keeps the seconds it was first said with. */
  const said = (page: Page) =>
    page.evaluate(() => {
      const line = document.querySelector('[data-testid="reload-wait"]');
      return (line?.querySelector('[aria-hidden="true"]') ?? line)?.textContent ?? "";
    });

  it("says in how many seconds the run is stopped", async () => {
    await during(await startDev(ws.project, ws.env), async ({ graph, chat }) => {
      const words =
        /Your code changed\. The run that is going will be stopped in (\d+) s; finished steps are kept\./u;
      for (const page of [graph, chat])
        await expect.poll(() => said(page), { timeout: 10_000, interval: 200 }).toMatch(words);
      const left = async () => Number(words.exec(await said(graph))?.[1]);
      const first = await left();
      expect(first).toBeLessThanOrEqual(10);
      await expect.poll(left, { timeout: 5_000 }).toBeLessThan(first);
      await expect.poll(() => said(graph), { timeout: 20_000 }).toBe("");
      await expect
        .poll(() => graph.locator("body").innerText(), { timeout: 30_000 })
        .toContain("Interrupted: your code reloaded");
      expect(await said(chat)).toBe("");
    });
  }, 120_000);

  it("lets the run finish on a press, and loads the change after it", async () => {
    const dev = await startDev(ws.project, ws.env);
    const generation = async () =>
      ((await dev.api("/studio/v1/info")) as { worker: { generation: number } }).worker.generation;
    const before = await generation();
    await during(dev, async ({ graph, chat }) => {
      await expect.poll(() => said(chat), { timeout: 10_000 }).toContain("will be stopped in");
      await chat.locator('[data-testid="reload-let-finish"]').click();
      const waits = "Your change is loaded when 1 run has ended. New messages wait until then too.";
      for (const page of [chat, graph])
        await expect.poll(() => said(page), { timeout: 10_000 }).toBe(waits);
      // Longer than the ten seconds that it had.
      await graph.waitForTimeout(12_000);
      expect(await said(graph)).toBe(waits);
      expect(await generation()).toBe(before);
      await expect.poll(generation, { timeout: 60_000 }).toBeGreaterThan(before);
      const { runs } = (await dev.api("/studio/v1/runs")) as { runs: { status: string }[] };
      expect(runs.map((run) => run.status)).toContain("succeeded");
      expect(await graph.locator('[data-testid="story"]').innerText()).not.toContain("Interrupted");
    });
    // No run is going: there is nothing to let finish.
    const answer = await fetch(`${dev.url}/studio/v1/dev/reload/wait`, {
      method: "POST",
      headers: { authorization: `Bearer ${dev.token}` },
    });
    expect(answer.status).toBe(409);
  }, 150_000);

  it("starts a message that was sent meanwhile on the new code of its agent, also after one more save", async () => {
    const dev = await startDev(ws.project, ws.env);
    const support = path.join(ws.project, "entries", "support.ts");
    const code = readFileSync(support, "utf8");
    const cutOff = async () =>
      ((await dev.api("/studio/v1/runs?status=interrupted")) as { runs: unknown[] }).runs.length;
    const stopped = await cutOff();
    const generation = async () =>
      ((await dev.api("/studio/v1/info")) as { worker: { generation: number } }).worker.generation;
    const before = await generation();
    await during(dev, async ({ chat }) => {
      await chat.locator('[data-testid="reload-let-finish"]').click();
      await expect.poll(() => said(chat), { timeout: 10_000 }).toContain("New messages wait");
      expect(code).toContain("`Reply ${said.length} to: ${question}`");
      writeFileSync(
        support,
        code.replace("`Reply ${said.length} to: ${question}`", "`New code read: ${question}`"),
      );
      await chat.locator('[data-testid="chat-input"]').fill("Is anybody there?");
      await chat.locator('[data-testid="chat-send"]').click();
      const reply = chat.locator('[data-testid="chat-message"][data-role="agent"]');
      await expect
        .poll(() => reply.getAttribute("data-status"), { timeout: 15_000 })
        .toBe("queued");
      save();
      await chat.waitForTimeout(3_000);
      expect(await reply.getAttribute("data-status")).toBe("queued");
      expect(await said(chat)).toContain("New messages wait");
      await expect
        .poll(() => reply.locator('[data-testid="chat-text"]').innerText(), { timeout: 60_000 })
        .toBe("New code read: Is anybody there?");
      expect(await reply.count()).toBe(1);
      // Both saves were loaded by one new worker: no second one comes and stops what has just begun.
      await chat.waitForTimeout(2_000);
      expect(await generation()).toBe(before + 1);
      expect(await cutOff(), "runs that a save has stopped").toBe(stopped);
    }).finally(() => writeFileSync(support, code));
  }, 150_000);

  it("says with --reload defer that the change and new messages wait", async () => {
    const dev = await startDev(ws.project, ws.env, 0, ["--reload", "defer"]);
    await during(dev, async ({ graph, chat }) => {
      for (const page of [graph, chat]) {
        await expect
          .poll(() => said(page), { timeout: 10_000 })
          .toBe("Your change is loaded when 1 run has ended. New messages wait until then too.");
        expect(await page.locator('[data-testid="dev-reloading"]').innerText()).toBe(
          "Change waits for 1 run",
        );
      }
      await expect.poll(() => said(chat), { timeout: 60_000 }).toBe("");
      expect(await graph.locator('[data-testid="story"]').innerText()).not.toContain("Interrupted");
    });
  }, 150_000);
});
