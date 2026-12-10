import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser, Page } from "playwright";
import { afterAll, assert, beforeAll, describe, expect, it } from "vitest";
import { routeHash, type CheckpointPair } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, loopbackProxy, REPO, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const output = process.env.STUDIO_COMPARE_EVIDENCE ?? path.join(REPO, ".omega", "compare-drawer");
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const drawerName = "Compare checkpoints across runs";
const studio = (page: Page, gate: string) => page.locator(`[data-testid="studio"][data-gate="${gate}"]`);
const runPath = (id: string) => `/studio/v1/runs/${encodeURIComponent(id)}`;

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
let initialRun: string, emptyRun: string, pair: CheckpointPair;

beforeAll(async () => {
  await mkdir(output, { recursive: true });
  ws = await workspace("compare-drawer");
  dev = await startDev(ws.project, ws.env);
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const left = await client.run({ entry: "router", input: { question: "Compare the first route" } });
  const right = await client.run({ entry: "router", input: { question: "Compare the second route" } });
  expect(left.status).toBe("succeeded");
  expect(right.status).toBe("succeeded");
  expect(left.checkpoints.length).toBeGreaterThan(1);
  expect(right.checkpoints.length).toBeGreaterThan(1);
  initialRun = left.id;
  pair = { left: { runId: right.id, checkpointId: right.checkpoints.at(-1)!.id }, right: { runId: left.id, checkpointId: left.checkpoints.at(-1)!.id } };

  // Interrupt a background run configured to save at exit, so the restarted server has a real empty history.
  emptyRun = (await client.run({ entry: "slow-steps", input: "Compare a run without saved steps", durability: "exit" }, { background: true })).id;
  dev.child.kill("SIGKILL");
  await dev.exited;
  dev = await startDev(ws.project, ws.env);
  expect((await dev.api(`${runPath(emptyRun)}/checkpoints`)).items).toEqual([]);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (dev !== undefined) { dev.child.kill("SIGKILL"); await dev.exited; }
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each(viewports)("comparison drawer in Chromium at $width × $height", (viewport) => {
  it("follows a new pair, refreshes on recovery, and describes an empty run", async () => {
    const proxy = await loopbackProxy(dev.port);
    const watched = await watchedContext(browser, { viewport });
    try {
      const page = await watched.context.newPage();
      const goto = new URL(dev.link);
      goto.port = String(proxy.port);
      const route = { kind: "entry", entryId: "router", runId: initialRun, xray: 0 } as const;
      goto.hash += `&${routeHash(route).slice(1)}`;
      await page.goto(goto.href);
      await page.locator(S.turnMenu).last().click();
      await page.getByRole("menuitem", { name: "Compare checkpoints across runs", exact: true }).click();
      const drawer = page.getByRole("dialog", { name: drawerName, exact: true });
      await drawer.getByTestId("compare-left-writer").waitFor();
      await drawer.getByTestId("compare-right-writer").waitFor();
      const original = await drawer.elementHandle();
      assert(original !== null, "comparison drawer opened");
      const pickerValue = (side: "left" | "right", item: "run" | "checkpoint") => drawer.getByTestId(`compare-${side}-${item}`).inputValue();
      expect(await pickerValue("left", "run")).toBe(initialRun);
      expect(await pickerValue("right", "checkpoint")).not.toBe(pair.right.checkpointId);
      const screenshot = (label: string) => page.screenshot({ path: path.join(output, `drawer-${label}-${viewport.width}.png`), caret: "initial" });

      await page.evaluate((hash) => { window.location.hash = hash; }, routeHash({ ...route, compare: pair }));
      await expect.poll(async () => [await pickerValue("left", "run"), await pickerValue("left", "checkpoint"),
        await pickerValue("right", "run"), await pickerValue("right", "checkpoint")]).toEqual([
        pair.left.runId, pair.left.checkpointId, pair.right.runId, pair.right.checkpointId
      ]);
      await drawer.getByTestId("compare-newer").waitFor();
      expect(await original.evaluate((element) => element.isConnected)).toBe(true);
      await original.dispose();
      await screenshot("selection");

      proxy.refuse(true);
      proxy.cut();
      await page.evaluate(() => window.dispatchEvent(new Event("offline")));
      await studio(page, "unreachable").waitFor();
      const reads = ["/studio/v1/runs?limit=100", ...[pair.left, pair.right].flatMap(({ runId, checkpointId }) => {
        const run = runPath(runId);
        return [run, `${run}/checkpoints?limit=100`, `${run}/checkpoints/${encodeURIComponent(checkpointId)}`];
      })];
      const reread = Promise.all(reads.map((read) => page.waitForResponse((response) => response.request().method() === "GET" && response.ok() &&
        `${new URL(response.url()).pathname}${new URL(response.url()).search}` === read)));
      proxy.refuse(false);
      await Promise.all([reread, page.evaluate(() => window.dispatchEvent(new Event("online")))]);
      await studio(page, "ready").waitFor();
      await drawer.getByTestId("compare-newer").waitFor();
      expect(await pickerValue("left", "checkpoint")).toBe(pair.left.checkpointId);
      expect(await pickerValue("right", "checkpoint")).toBe(pair.right.checkpointId);
      await screenshot("reconnect");

      await drawer.getByTestId("compare-left-run").selectOption(emptyRun);
      const empty = drawer.getByTestId("compare-left-empty");
      await empty.waitFor();
      expect(await empty.innerText()).toMatch(/^Left: No saved checkpoints for this run\./);
      expect(await drawer.getByText("Reading the left checkpoint…", { exact: true }).count()).toBe(0);
      expect(await drawer.getByTestId("compare-right-writer").isVisible()).toBe(true);
      await screenshot("empty");
      expect(watched.errors).toEqual([]);
      expect(watched.elsewhere).toEqual([]);
      expect(watched.violations).toEqual([]);
    } finally {
      await watched.context.close();
      await proxy.close();
    }
  }, 90_000);
});
