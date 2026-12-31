// The map read with the mouse, the keyboard and a screen reader's list, end to end against the BUILT `omega dev`. A crew plans
// a festival: the planner, two checks side by side, the booker; the planner and the booker may also hand work to each other
// directly, and the booker to a lawyer who is not in the graph.
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const FESTIVAL = `import { agent, agentStep, createOmega, defineWorkflow, inputStep, InMemoryTraceSink, outputStep, tool, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const model = functionModel({ id: "festival-scripted", respond: async () => ({ content: "Agreed." }) });
const field = tool({ name: "find_field", description: "Finds a field.", inputSchema: { type: "object", additionalProperties: true }, execute: async () => "North field" });
const make = (id, name, more = {}) => agent({ id, name, model: "festival-scripted", memory: false, instructions: "Help with the festival.", tools: [], ...more });
const planner = make("planner", "Planner", { handoffPolicies: [{ toAgentId: "booker", requireApproval: true, purpose: "Book at once" }] });
const fire = make("fire", "Fire check");
const power = make("power", "Power check");
const booker = make("booker", "Booker", { tools: ["find_field"], handoffPolicies: [{ toAgentId: "planner", requireApproval: true, purpose: "Plan again" }, { toAgentId: "lawyer" }] });
export const workflow = defineWorkflow({ id: "festival", name: "Festival", steps: [inputStep("input"),
  agentStep("plan_day", planner, { label: "Plan the day" }), agentStep("ask_fire", fire, { label: "Does the fire service agree to the plan?" }),
  agentStep("ask_power", power, { label: "Is there enough power for the stage?" }), agentStep("book_day", booker, { label: "Book the day" }), outputStep("final")],
  edges: [workflowEdge("input", "plan_day"), workflowEdge("plan_day", "ask_fire"), workflowEdge("plan_day", "ask_power"),
    workflowEdge("ask_fire", "book_day"), workflowEdge("ask_power", "book_day"), workflowEdge("book_day", "final")] });
export const app = createOmega({ providers: [model], tools: [field], agents: [planner, fire, power, booker, make("lawyer", "Lawyer")], trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())("the map by hand in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`map-by-hand-${engine}`);
    writeFileSync(path.join(ws.project, "festival.mjs"), FESTIVAL);
    const file = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { entries: object[] };
    manifest.entries.push({
      id: "festival",
      kind: "workflow",
      module: "./festival.mjs",
      export: "workflow",
      label: "Festival",
    });
    writeFileSync(file, JSON.stringify(manifest));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function open(hash = "#/e/festival") {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((to) => {
      location.hash = to;
    }, hash);
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="handoff-route"]').length === 2,
    );
    await page.waitForTimeout(400); // the fit follows the cards' own sizes
    return { page, watched };
  }
  const node = (id: string) => `.react-flow__node[data-id="${id}"]`;

  it("shows the zoom buttons while the mouse is on the map", async () => {
    const { page, watched } = await open();
    const seen = () =>
      page.locator(".map-controls").evaluate((panel) => Number(getComputedStyle(panel).opacity));
    await page.mouse.move(300, 300);
    await expect.poll(seen).toBe(0);
    const box = (await page.locator('[data-testid="canvas"]').boundingBox())!;
    for (const [x, y] of [
      [0.5, 0.5],
      [0.05, 0.5],
      [0.5, 0.95],
    ] as const) {
      await page.mouse.move(box.x + box.width * x, box.y + box.height * y);
      await expect.poll(seen, { timeout: 2_000 }).toBe(1);
    }
    await page.mouse.wheel(0, 40);
    await page.waitForTimeout(300);
    expect(await seen()).toBe(1);
    await page.mouse.move(300, 300);
    await expect.poll(seen).toBe(0);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 60_000);

  it("opens the step whose card has the focus with Enter and with Space", async () => {
    const { page, watched } = await open();
    for (const [key, id] of [
      ["Enter", "plan_day"],
      ["Space", "ask_fire"],
    ] as const) {
      await page.locator(node(id)).focus();
      await page.keyboard.press(key);
      await page.locator(`[data-testid="step-view"][data-node-id="${id}"]`).waitFor();
    }
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 60_000);

  it("names the steps for a screen reader as the cards do, in a list of one Tab stop before the map", async () => {
    const { page, watched } = await open();
    const list = page.locator('[data-testid="outline"] button');
    expect((await list.allTextContents()).map((words) => words.split(",")[0])).toEqual([
      "Input",
      "Plan the day",
      "Does the fire service agree to the plan?",
      "Is there enough power for the stage?",
      "Book the day",
      "Final",
    ]);
    expect(
      await list.evaluateAll(
        (all) => all.filter((item) => (item as HTMLElement).tabIndex === 0).length,
      ),
    ).toBe(1);
    await list.first().focus();
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toContain(
      "Plan the day",
    );
    // One Tab leaves the list, for the map's own "Stop at a step"; the next is on the first card.
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Stop at a step");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-id"))).toBe(
      "input",
    );
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toContain(
      "Plan the day",
    );
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 60_000);

  /** How many of 201 points of each handoff line, and which locks, lie on a card the route does not belong to. */
  const covered = (page: Page) =>
    page.evaluate(() => {
      const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')].map(
        (card) => ({ id: card.dataset.nodeId!, box: card.getBoundingClientRect() }),
      );
      return [...document.querySelectorAll<SVGGElement>('[data-testid="handoff-route"]')].map(
        (route) => {
          const others = cards.filter(
            ({ id }) => id !== route.dataset.fromNode && id !== route.dataset.toNode,
          );
          const line = route.querySelector<SVGPathElement>(".handoff-line")!;
          const toScreen = line.getScreenCTM()!;
          let points = 0;
          for (let step = 0; step <= 200; step += 1) {
            const at = line
              .getPointAtLength((line.getTotalLength() * step) / 200)
              .matrixTransform(toScreen);
            if (
              others.some(
                ({ box }) =>
                  at.x > box.left && at.x < box.right && at.y > box.top && at.y < box.bottom,
              )
            )
              points += 1;
          }
          const lock = route.querySelector('[data-testid="handoff-lock"]')!.getBoundingClientRect();
          const lockOn = others
            .filter(
              ({ box }) =>
                lock.right > box.left &&
                lock.left < box.right &&
                lock.bottom > box.top &&
                lock.top < box.bottom,
            )
            .map(({ id }) => id);
          return { from: route.dataset.fromNode, points, lockOn };
        },
      );
    });

  it("leads each handoff line past the cards between its two steps", async () => {
    const { page, watched } = await open();
    await page.screenshot({
      path: path.join(artifactsDir(), `handoff-lines-${engine}.png`),
      caret: "initial",
    });
    expect(await covered(page)).toEqual([
      { from: "plan_day", points: 0, lockOn: [] },
      { from: "book_day", points: 0, lockOn: [] },
    ]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 60_000);

  it("says of a finished agent's step which tools it has and whom it may hand work to", async () => {
    const thread = (await dev.api("/studio/v1/threads", { entryId: "festival" })) as { id: string };
    const run = (await dev.api(`/studio/v1/threads/${thread.id}/runs`, {
      input: { day: "Saturday" },
    })) as { id: string };
    await expect
      .poll(
        async () => ((await dev.api(`/studio/v1/runs/${run.id}`)) as { status: string }).status,
        { timeout: 30_000 },
      )
      .toBe("succeeded");
    const { page, watched } = await open(`#/t/${thread.id}?run=${run.id}`);
    await page.locator(node("book_day")).click();
    const has = page.locator('[data-testid="step-agent-may"]');
    await has.waitFor();
    const words = await has.innerText();
    expect(words).toContain("find_field");
    expect(words).toContain("Planner (needs approval)");
    expect(words).toContain("lawyer (not in this graph)");
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);
});
