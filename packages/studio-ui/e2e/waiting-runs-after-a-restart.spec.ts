// Runs that wait when omega dev stops, end to end against the BUILT `omega dev`: the stop and the next start name them, in one
// start they go on and in another they are cancelled, and the page says when a delayed run starts.
import { rm } from "node:fs/promises";
import type { Browser } from "playwright";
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

describe.each(e2eEngines())("runs that wait over a restart in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`waiting-${engine}`);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });
  const stop = async (dev: DevServer) => {
    dev.child.kill("SIGINT");
    await dev.exited;
    return dev.stdout();
  };
  const start = (dev: DevServer, body: object) =>
    dev.api("/studio/v1/runs", {
      entry: "router",
      input: { question: "Which lane?" },
      ...body,
    }) as Promise<{ id: string }>;

  it("are named at the stop and at the start, with their time, on the page too", async () => {
    const first = await startDev(ws.project, ws.env);
    const hour = start(first, { afterSeconds: 3600 }).catch(() => undefined);
    const soon = start(first, { afterSeconds: 3600 }).catch(() => undefined);
    await expect
      .poll(
        async () =>
          ((await first.api("/studio/v1/runs")) as { runs: { status: string }[] }).runs.map(
            (run) => run.status,
          ),
        { timeout: 20_000 },
      )
      .toEqual(["queued", "queued"]);
    const { runs } = (await first.api("/studio/v1/runs")) as { runs: { id: string }[] };
    expect(await stop(first)).toContain("2 runs still wait. The next omega dev here starts them");
    await Promise.all([hour, soon]);

    const second = await startDev(ws.project, ws.env);
    await expect
      .poll(() => second.stdout(), { timeout: 10_000 })
      .toMatch(
        /2 runs of an earlier omega dev were still waiting: the next starts at (?:\w+ \d+, )?\d\d:\d\d\. To cancel such runs at a start: omega dev --queued-runs-on-restart cancel/u,
      );
    const { context } = await watchedContext(browser, { viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      await page.goto(second.link);
      await page.waitForSelector('[data-testid="entries-home"]');
      await page.goto(`${second.link.split("#")[0]!}#/e/router?run=${runs[0]!.id}`);
      await expect
        .poll(() => page.locator('[data-testid="steps-toggle"]').first().textContent(), {
          timeout: 20_000,
        })
        .toMatch(/Router starts at (?:\w+ \d+, )?\d+:\d\d/u);
      // A person stops this one here: no later start may speak of it.
      await page.locator('[data-testid="run-action"]', { hasText: "Stop" }).click();
      await expect
        .poll(async () =>
          ((await second.api("/studio/v1/runs")) as { runs: { status: string }[] }).runs
            .map((run) => run.status)
            .sort(),
        )
        .toEqual(["cancelled", "queued"]);
    } finally {
      await context.close();
    }
    expect(await stop(second)).toContain("1 run still waits.");

    const third = await startDev(ws.project, ws.env);
    await expect
      .poll(() => third.stdout(), { timeout: 10_000 })
      .toMatch(/1 run of an earlier omega dev was still waiting: it starts at /u);
    await stop(third);

    const fourth = await startDev(ws.project, ws.env, 0, ["--queued-runs-on-restart", "cancel"]);
    await expect
      .poll(() => fourth.stdout(), { timeout: 10_000 })
      .toContain("1 run of an earlier omega dev was still waiting and is cancelled");
    expect(await stop(fourth)).not.toMatch(/still waits?\./u);

    // Nothing waits any longer, and every later start is quiet about it, with the flag too.
    for (const flag of [[], ["--queued-runs-on-restart", "cancel"]]) {
      const later = await startDev(ws.project, ws.env, 0, flag);
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      expect(await stop(later)).not.toContain("of an earlier omega dev");
    }
  }, 180_000);
});
