import { rm } from "node:fs/promises";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRoute, routeHash, type CheckpointPair, type ThreadRoute } from "../src/router/routes.js";
import { TREE_SELECTORS } from "../src/tree/tree-page.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
let route: ThreadRoute;
let pair: CheckpointPair;

beforeAll(async () => {
  ws = await workspace("compare-tree-link-reload");
  dev = await startDev(ws.project, ws.env);
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const { id: threadId } = await client.createThread({ entryId: "tree" });
  const first = await client.runOnThread(threadId, { entry: "tree", input: { version: "2.4.0" } });
  const second = await client.runOnThread(threadId, { entry: "tree", input: { version: "2.5.0" } });
  for (const run of [first, second]) {
    expect(run.status).toBe("succeeded");
    expect(run.checkpoints.length).toBeGreaterThan(1);
  }
  route = { kind: "thread", threadId, runId: first.id, xray: 0 };
  pair = {
    left: { runId: second.id, checkpointId: second.checkpoints.at(-1)!.id },
    right: { runId: first.id, checkpointId: first.checkpoints.at(-1)!.id }
  };
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (dev !== undefined) { dev.child.kill("SIGKILL"); await dev.exited; }
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each([{ width: 1440, height: 900 }, { width: 390, height: 844 }])("task-tree comparison at $width × $height", (viewport) => {
  it("reopens the drawer with the chosen pair after reload", async () => {
    const watched = await watchedContext(browser, { viewport });
    try {
      const page = await watched.context.newPage();
      const url = new URL(dev.link);
      url.hash = `${routeHash(route)}&${url.hash.slice(1)}`;
      await page.goto(url.href);
      const tree = page.locator(TREE_SELECTORS.view);
      await tree.getByRole("button", { name: "More", exact: true }).click({ timeout: 15_000 });
      await tree.getByRole("menuitem", { name: "Compare checkpoints across runs", exact: true }).click();
      const drawer = page.getByRole("dialog", { name: "Compare checkpoints across runs", exact: true });
      const picker = (side: "left" | "right", item: "run" | "checkpoint") => drawer.getByTestId(`compare-${side}-${item}`);
      await picker("left", "run").selectOption(pair.left.runId, { timeout: 15_000 });
      await picker("left", "checkpoint").selectOption(pair.left.checkpointId, { timeout: 15_000 });
      await picker("right", "checkpoint").selectOption(pair.right.checkpointId, { timeout: 15_000 });
      const linked = () => parseRoute(new URL(page.url()).hash);
      await expect.poll(linked).toMatchObject({ compare: pair });

      await page.reload();
      await tree.waitFor({ timeout: 15_000 });
      expect(linked()).toMatchObject({ compare: pair });
      await drawer.waitFor({ timeout: 10_000 });
      for (const side of ["left", "right"] as const) {
        await drawer.getByTestId(`compare-${side}-writer`).waitFor({ timeout: 15_000 });
        expect(await picker(side, "run").inputValue()).toBe(pair[side].runId);
        expect(await picker(side, "checkpoint").inputValue()).toBe(pair[side].checkpointId);
      }
      expect(watched.errors).toEqual([]);
      expect(watched.elsewhere).toEqual([]);
      expect(watched.violations).toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 90_000);
});
