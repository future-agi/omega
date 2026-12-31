// A graph wider than its pane, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT
// `omega dev` with a temp HOME/XDG (harness.ts); function steps only.
//
//   clinic asks a first question and sends the patient on to one of six rooms that stand side by side: the map opens with
//   the first step in view, shows each step while it runs, and stays where a person has put it
//   support-tools: a tool's small card on the map opens the step at that call

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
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

const CLINIC = `import { createOmega, defineWorkflow, inputStep, InMemoryTraceSink, outputStep, tool, toolStep, workflowEdge } from "@omega/core";
const wait = () => new Promise((done) => setTimeout(done, 900));
const look = tool({ name: "look", description: "Picks the room.", inputSchema: { type: "object", additionalProperties: true },
  execute: async ({ room }) => { await wait(); return String(room); } });
const visit = tool({ name: "visit", description: "Sees the patient.", inputSchema: { type: "object", additionalProperties: true },
  execute: async ({ room }) => { await wait(); return "Seen in " + room; } });
const rooms = ["1", "2", "3", "4", "5", "6"];
export const workflow = defineWorkflow({ id: "clinic", name: "Clinic", steps: [inputStep("input"),
  toolStep("look", look, { label: "First look", arguments: { room: "{{input.room}}" } }),
  ...rooms.map((room) => toolStep("room_" + room, visit, { label: "Room " + room, arguments: { room } })), outputStep("done")],
  edges: [workflowEdge("input", "look"),
    ...rooms.flatMap((room) => [workflowEdge("look", "room_" + room, { kind: "branch", condition: { path: "output.content", equals: room } }), workflowEdge("room_" + room, "done")])] });
export const app = createOmega({ tools: [look, visit], trace: new InMemoryTraceSink() });
`;

const CARD = '[data-testid="studio-node"]';

describe.each(e2eEngines())("a map wider than its pane, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`wide-map-${engine}`);
    writeFileSync(path.join(ws.project, "clinic.mjs"), CLINIC);
    const manifest = path.join(ws.project, "omega.studio.json");
    const project = JSON.parse(readFileSync(manifest, "utf8")) as { entries: unknown[] };
    project.entries.push({
      id: "clinic",
      kind: "workflow",
      module: "./clinic.mjs",
      export: "workflow",
      label: "Clinic",
      inputSchema: {
        type: "object",
        properties: { room: { type: "string" } },
        required: ["room"],
      },
    });
    writeFileSync(manifest, JSON.stringify(project));
    dev = await startDev(ws.project, {
      ...ws.env,
      OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox"),
    });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function open(entry: string, width: number, height = 900) {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((id) => {
      location.hash = `#/e/${id}`;
    }, entry);
    await page.locator(CARD).first().waitFor();
    await page.waitForTimeout(400); // the fit follows the cards' own sizes
    return { page, watched };
  }

  /** The cards that lie whole inside the pane, by node id. */
  const whole = (page: Page) =>
    page.evaluate((selector) => {
      const pane = document.querySelector('[data-testid="canvas"]')!.getBoundingClientRect();
      return [...document.querySelectorAll<HTMLElement>(selector)]
        .filter((card) => {
          const box = card.getBoundingClientRect();
          return (
            box.left >= pane.left - 1 &&
            box.right <= pane.right + 1 &&
            box.top >= pane.top - 1 &&
            box.bottom <= pane.bottom + 1
          );
        })
        .map((card) => card.dataset.nodeId!);
    }, CARD);
  const place = (page: Page) =>
    page.evaluate(
      () => document.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform,
    );
  /** Starts a run from the page and returns which steps were seen, whole, while they ran. */
  async function run(page: Page, room: string): Promise<string[]> {
    await page.locator(S.field("/room")).fill(room);
    await page.locator(S.runSubmit).click();
    const seen = new Set<string>();
    const done = Date.now() + 30_000;
    for (;;) {
      const now = await page.evaluate((selector) => {
        const cards = [...document.querySelectorAll<HTMLElement>(selector)];
        return {
          running: cards
            .filter((card) => card.dataset.status === "running")
            .map((card) => card.dataset.nodeId!),
          ended: cards.some(
            (card) => card.dataset.nodeId === "done" && card.dataset.status === "done",
          ),
        };
      }, CARD);
      const inside = await whole(page);
      for (const id of now.running) if (inside.includes(id)) seen.add(id);
      if (now.ended || Date.now() > done) return [...seen];
      await page.waitForTimeout(60);
    }
  }

  it.each([1280, 1440])(
    "opens with its first step in view at %d px",
    async (width) => {
      const { page, watched } = await open("clinic", width);
      expect(await whole(page)).toEqual(expect.arrayContaining(["input", "look"]));
      await page.screenshot({
        path: path.join(artifactsDir(), `map-opens-at-its-start-${engine}-${width}.png`),
      });
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    },
    60_000,
  );

  it("shows the step that runs, at either end of the graph, and stays there", async () => {
    for (const room of ["1", "6"]) {
      const { page, watched } = await open("clinic", 1280);
      expect(await whole(page), "the room is out of view at first").not.toContain(`room_${room}`);
      expect(await run(page, room)).toEqual(expect.arrayContaining(["look", `room_${room}`]));
      await page.waitForTimeout(600);
      const last = await whole(page);
      expect(last.includes(`room_${room}`) || last.includes("done"), "it stays with the run").toBe(
        true,
      );
      await page.screenshot({
        path: path.join(artifactsDir(), `map-follows-the-run-${engine}-${room}.png`),
      });
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }
  }, 120_000);

  it("stays where a person has put it while a run goes on", async () => {
    const { page, watched } = await open("clinic", 1280);
    const box = (await page.locator('[data-testid="canvas"]').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - 60);
    await page.mouse.wheel(40, 60);
    await page.waitForTimeout(500);
    const put = await place(page);
    await run(page, "6");
    await page.waitForTimeout(400);
    expect(await place(page)).toBe(put);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);

  it("opens a step at the call of the tool card that was pressed", async () => {
    const { page, watched } = await open("support-tools", 1440, 700);
    await page.locator(S.field("/note")).fill("Customer asked for a refund of order A-1001.");
    await page.locator(S.field("/file")).fill("refund-note.txt");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision-approve"]').click({ timeout: 30_000 });
    const tool = page.locator('[data-testid="map-tool-call"][data-tool="write_file"]');
    await page.locator('[data-testid="map-tool-call"][data-status="succeeded"]').waitFor();
    await page.waitForTimeout(500);
    await tool.click();
    const call = page.locator('[data-testid="step-view"] [data-asked="true"]');
    await call.waitFor();
    expect(await call.textContent()).toContain("write_file");
    await expect
      .poll(async () => {
        const at = await call.boundingBox();
        return at !== null && at.y >= 0 && at.y + 40 < 700;
      })
      .toBe(true);
    await page.screenshot({
      path: path.join(artifactsDir(), `tool-card-opens-its-call-${engine}.png`),
    });
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);
});
