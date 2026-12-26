// Opening a run that asks three things at once, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against
// the BUILT `omega dev` with a temp HOME/XDG (harness.ts); functions only, no model. The page learns of the questions before it
// has read the run. Only one card comes, the first step's, and its key works; also when the run cannot be read.

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  type EngineName,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const PAYS = `import { approvalStep, createOmega, defineWorkflow, inputStep, InMemoryTraceSink, outputStep, workflowEdge } from "@omega/core";
const three = ["one", "two", "three"];
export const pays = defineWorkflow({ id: "pays", name: "pays",
  steps: [inputStep("input"), ...three.map((name) => approvalStep(name, { label: "Pay " + name, approvalId: name, reason: "Pays " + name + ".", input: { euro: 5 } })), outputStep("done")],
  edges: three.flatMap((name) => [workflowEdge("input", name), workflowEdge(name, "done")]) });
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;
type Asked = { interrupts: { id: string; nodeId: string; createdAt: string }[] };

describe.each(e2eEngines())("a run that asks three things at once, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`first-card-${engine}`);
    writeFileSync(path.join(ws.project, "pays.mjs"), PAYS);
    const manifest = path.join(ws.project, "omega.studio.json");
    const project = JSON.parse(readFileSync(manifest, "utf8")) as { entries: unknown[] };
    project.entries.push({
      id: "pays",
      kind: "workflow",
      module: "./pays.mjs",
      export: "pays",
      label: "pays",
    });
    writeFileSync(manifest, JSON.stringify(project));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  /** Opens a new run by its address; the page writes down every question whose card it shows. */
  async function opened(
    before?: (page: Page, runId: string) => Promise<void>,
    {
      chosen,
      more = {},
      late = false,
      from = "address",
    }: {
      chosen?: string | undefined;
      more?: Record<string, string>;
      /** A run whose first step did not ask first: the three ask side by side, in any order. */
      late?: boolean;
      from?: "address" | "runs";
    } = {},
  ) {
    let run!: { id: string };
    let interrupts!: Asked["interrupts"];
    for (let tries = 0; tries < 40; tries += 1) {
      run = await dev.api<{ id: string }>("/studio/v1/runs", { entry: "pays", input: "Order 7" });
      ({ interrupts } = await dev.api<Asked>(`/studio/v1/interrupts?runId=${run.id}`));
      const [first] = [...interrupts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (!late || first?.nodeId !== "one") break;
    }
    const stepOf = new Map(interrupts.map((item) => [item.id, item.nodeId]));
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { cardsSeen: string[] }).cardsSeen = seen;
      const look = () => {
        const id = document
          .querySelector('[data-testid="decision"]')
          ?.getAttribute("data-interrupt-id");
        if (id != null && seen.at(-1) !== id) seen.push(id);
      };
      new MutationObserver(look).observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
      });
    });
    await before?.(page, run.id);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    const ask = interrupts.find((item) => item.nodeId === chosen)?.id;
    if (from === "runs") {
      await page.evaluate(() => {
        window.location.hash = "#/runs";
      });
      await page.locator(`[data-testid="runs-row"][data-run-id="${run.id}"]`).click();
    } else
      await page.evaluate(
        (search) => {
          window.location.hash = `#/e/pays?${search}`;
        },
        new URLSearchParams({
          run: run.id,
          ...(ask === undefined ? {} : { ask }),
          ...more,
        }).toString(),
      );
    const cards = async () => {
      await page.getByTestId("decision").waitFor();
      await page.waitForTimeout(1_200);
      const seen = await page.evaluate(
        () => (window as unknown as { cardsSeen: string[] }).cardsSeen,
      );
      return seen.map((id) => stepOf.get(id));
    };
    const answered = async () =>
      (
        await dev.api<Asked>(`/studio/v1/interrupts?runId=${run.id}&status=resolved`)
      ).interrupts.map((item) => item.nodeId);
    return { page, watched, cards, answered };
  }
  const readsRun = (runId: string) => (url: URL) =>
    url.pathname.endsWith(`/studio/v1/runs/${encodeURIComponent(runId)}`);

  it("shows the first step's card and no other before it, on a slow line too, and a approves it", async () => {
    for (const slow of [false, false, true, true]) {
      const { page, watched, cards, answered } = await opened(async (page, runId) => {
        if (slow)
          await page.route(readsRun(runId), async (route) => {
            await new Promise((done) => setTimeout(done, 700));
            await route.continue();
          });
      });
      expect(await cards()).toEqual(["one"]);
      await page.reload();
      expect(await cards()).toEqual(["one"]);
      await page.keyboard.press("a");
      await expect.poll(answered).toEqual(["one"]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }
  }, 120_000);

  it.each(["address", "runs"] as const)(
    "shows the first step's card when another step asked first, opened by its %s, and its key works at once",
    async (from) => {
      const { page, watched, cards, answered } = await opened(undefined, { late: true, from });
      expect(await cards()).toEqual(["one"]);
      expect(await page.getByTestId("decision").innerText()).not.toContain("This card is new");
      await page.reload();
      expect(await cards()).toEqual(["one"]);
      await page.keyboard.press("a");
      await expect.poll(answered).toEqual(["one"]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    },
    60_000,
  );

  it("takes a key that is pressed before the card is there for no other step", async () => {
    const { page, watched, answered } = await opened(
      async (page, runId) => {
        await page.route(readsRun(runId), async (route) => {
          await new Promise((done) => setTimeout(done, 900));
          await route.continue();
        });
      },
      { late: true },
    );
    while ((await page.getByTestId("decision").count()) === 0) {
      await page.keyboard.press("a");
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(800);
    // The press that came as the card did can be the answer to it.
    expect(["", "one"]).toContain((await answered()).join());
    await watched.context.close();
  }, 60_000);

  it("shows a card after a moment when the run is read after nine seconds, keeps it then, and a approves it", async () => {
    const { page, watched, cards, answered } = await opened(async (page, runId) => {
      await page.route(readsRun(runId), async (route) => {
        await new Promise((done) => setTimeout(done, 9_000));
        await route.continue();
      });
    });
    const early = await cards();
    expect(early).toHaveLength(1);
    const sent = page.getByTestId("turn").getByText("Order 7");
    expect(await sent.count(), "what only the run itself says").toBe(0);
    await sent.first().waitFor();
    expect(await cards()).toEqual(early);
    await page.keyboard.press("a");
    await expect.poll(answered).toEqual(early);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 60_000);

  it("shows a card when the run is never read, and a approves it", async () => {
    const { page, watched, cards, answered } = await opened(async (page, runId) => {
      await page.route(readsRun(runId), () => undefined);
    });
    const [card, ...others] = await cards();
    expect(others).toEqual([]);
    expect(await page.getByTestId("decision-choice").count()).toBe(2);
    await page.keyboard.press("a");
    await expect.poll(answered).toEqual([card]);
    await watched.context.close();
  }, 60_000);

  it("shows a card when the change stream is held back, as by a tunnel, and a approves it", async () => {
    const { page, watched, cards, answered } = await opened(async (page) => {
      await page.route(
        (url) => url.pathname.endsWith("/studio/v1/changes/stream"),
        () => undefined,
      );
    });
    const [card, ...others] = await cards();
    expect(others).toEqual([]);
    expect(await page.getByTestId("decision-choice").count()).toBe(2);
    await page.keyboard.press("a");
    await expect.poll(answered).toEqual([card]);
    await watched.context.close();
  }, 60_000);

  it.each([
    ["the question the address names", "two", {}],
    ["a question where the address asks for the decision", undefined, { tab: "decision" }],
  ])(
    "shows %s at once, before the run is read, and keeps it",
    async (_what, chosen, more) => {
      let read = false;
      const { page, watched, cards } = await opened(
        async (page, runId) => {
          await page.route(readsRun(runId), async (route) => {
            await new Promise((done) => setTimeout(done, 1_700));
            read = true;
            await route.continue();
          });
        },
        { chosen, more },
      );
      await page.getByTestId("decision").waitFor();
      expect(read, "the run was read").toBe(false);
      const first = await page.getByTestId("decision").getAttribute("data-interrupt-id");
      await page.getByTestId("turn").getByText("Order 7").first().waitFor();
      const seen = await cards();
      expect(seen).toHaveLength(1);
      if (chosen !== undefined) expect(seen).toEqual([chosen]);
      expect(await page.getByTestId("decision").getAttribute("data-interrupt-id")).toBe(first);
      await watched.context.close();
    },
    60_000,
  );

  it("shows a card when the run cannot be read", async () => {
    const { page, watched, cards } = await opened(async (page, runId) => {
      await page.route(readsRun(runId), (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: '{"error":{"code":"internal","message":"No."}}',
        }),
      );
    });
    expect(await cards()).toHaveLength(1);
    expect(await page.getByTestId("decision-choice").count()).toBe(2);
    await watched.context.close();
  }, 60_000);
});
