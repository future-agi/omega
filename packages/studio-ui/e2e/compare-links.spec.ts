// Built omega dev, Chromium: the address of a comparison opens the same comparison after a reload. A chat holds a turn and two
// forks of it (Studio fixture `support`: keyless, deterministic, loopback only). Compare saved points comes back with its sentences and its
// swap button; Compare with the run it came from comes back open under the branch it was opened on, and leaves the address when it is hidden.

import { rm } from "node:fs/promises";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
let threadId: string;
const runs: StudioRunView[] = [];

const view = (id: string) => dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(id)}`);
async function succeeded(id: string): Promise<StudioRunView> {
  const until = Date.now() + 30_000;
  for (;;) {
    const now = await view(id);
    if (now.status === "succeeded") return now;
    if (now.status === "failed" || Date.now() > until)
      throw new Error(`the fork ${id} is ${now.status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
beforeAll(async () => {
  ws = await workspace("compare-links");
  dev = await startDev(ws.project, ws.env);
  threadId = (await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "support" })).id;
  const asked = await dev.api<StudioRunView>(`/studio/v1/threads/${threadId}/runs`, {
    input: "Where is my order 42?",
  });
  runs.push(asked);
  const point = asked.checkpoints.find(
    (item) => item.phase === "after_superstep" && item.completedNodeIds.includes("input"),
  )!.id;
  for (const value of ["Where is my order 77?", "Where is my order 91?"]) {
    const { run } = await dev.api<{ run: StudioRunView }>(
      `/studio/v1/runs/${encodeURIComponent(asked.id)}/fork`,
      {
        checkpointId: point,
        patch: [{ nodeId: "input", op: "replace", path: "", value }],
      },
    );
    runs.push(await succeeded(run.id));
  }
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  await browser?.close();
  if (dev !== undefined) {
    dev.child.kill("SIGKILL");
    await dev.exited;
  }
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const turn = (page: Page, runId: string) =>
  page.locator(`[data-testid="turn"][data-run-id="${runId}"]`).first();
async function openRun(page: Page, runId: string): Promise<void> {
  const url = new URL(dev.link);
  url.hash = `#/t/${encodeURIComponent(threadId)}?run=${encodeURIComponent(runId)}&view=graph&${url.hash.slice(1)}`;
  await page.goto(url.href);
  await turn(page, runId).waitFor({ timeout: 30_000 });
}
async function choose(page: Page, runId: string, name: string): Promise<void> {
  await turn(page, runId).getByTestId("turn-menu").first().click();
  // The turn is drawn from the conversation snapshot before its selected run has loaded. Wait for the
  // menu and its run-dependent actions so a fast click cannot race the selected run read.
  const menu = page.getByRole("menu", { name: "More for this turn" }).first();
  await menu.waitFor();
  await menu.getByRole("menuitem", { name, exact: true }).first().waitFor({ timeout: 30_000 });
  await menu.getByRole("menuitem", { name, exact: true }).first().click();
}

it("opens the same comparison after a reload", async () => {
  const watched = await watchedContext(browser, {
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  try {
    const page = await watched.context.newPage();
    const [asked, first] = runs as [StudioRunView, StudioRunView, StudioRunView];
    await openRun(page, first.id);
    await choose(page, first.id, "Compare saved points");
    const drawer = page.getByRole("dialog", { name: "Compare saved points", exact: true });
    await drawer.getByTestId("compare-from-run").selectOption(asked.id, { timeout: 15_000 });
    await expect.poll(() => page.url()).toContain("cmp=");
    const summary = drawer.locator(".field-diff-summary");
    await expect.poll(() => summary.allInnerTexts(), { timeout: 15_000 }).not.toEqual([]);
    const made = { words: await summary.allInnerTexts(), address: new URL(page.url()).hash };
    const picks = async () =>
      Promise.all(
        ["from-run", "from-checkpoint", "to-run", "to-checkpoint"].map((id) =>
          drawer.getByTestId(`compare-${id}`).inputValue(),
        ),
      );
    const chosen = await picks();
    await page.reload();
    await drawer.waitFor({ timeout: 30_000 });
    await expect.poll(() => summary.allInnerTexts(), { timeout: 15_000 }).toEqual(made.words);
    expect(await picks()).toEqual(chosen);
    await drawer.getByRole("button", { name: /^Swap/ }).waitFor();
    expect(new URL(page.url()).hash).toBe(made.address);
    await drawer.getByTestId("checkpoint-compare-close").click();
    await expect.poll(() => page.url()).not.toContain("cmp");

    // Not the newest branch: the link shows the branch that is compared, whatever run is picked.
    await choose(page, first.id, "Compare with the run it came from");
    const words = turn(page, first.id).getByTestId("run-compare-words");
    await words.waitFor({ timeout: 30_000 });
    const said = await words.innerText();
    await page.reload();
    await words.waitFor({ timeout: 30_000 });
    expect(await words.innerText()).toBe(said);
    await choose(page, first.id, "Hide comparison with the run it came from");
    await expect.poll(() => words.count()).toBe(0);
    expect(page.url()).not.toContain("origin=");
    expect(watched.errors).toEqual([]);
    expect(watched.violations).toEqual([]);
    expect(watched.elsewhere).toEqual([]);
  } finally {
    await watched.context.close();
  }
}, 180_000);
