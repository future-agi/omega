import { rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const STUDIO_READY = '[data-testid="studio"][data-gate="ready"]';
const FAST = JSON.stringify({ route: "fast" });
const EDITED = "The saved state reached the final step.";
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");
const turnOf = (page: Page, runId: string) => page.locator(`[data-testid="turn"][data-run-id="${runId}"]`);

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object of state values");
  return value as Record<string, unknown>;
}

function clean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

describe("Thread links and state editing in Chromium", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("thread-state-clicks");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function openRouter(watched: WatchedContext): Promise<Page> {
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.locator(HOME_READY).waitFor();
    await page.locator('[data-testid="entry-row"][data-entry-id="router"]').click();
    await page.locator('[data-testid="entry-view"][data-entry-id="router"]').waitFor();
    await page.getByTestId("composer-message").waitFor();
    return page;
  }

  async function sendTurn(page: Page, question: string, number: number): Promise<string> {
    await page.getByTestId("composer-message").fill(question);
    await page.keyboard.press("Enter");
    const turn = page.locator(`[data-testid="turn"][data-turn="${number}"][data-status="succeeded"]`);
    await turn.waitFor({ timeout: 30_000 });
    expect((await turn.getByTestId("turn-input").innerText()).includes(question), "the turn shows the question").toBe(true);
    const runId = await turn.getAttribute("data-run-id");
    if (runId === null || runId === "") throw new Error("The completed turn has no run id");
    await expect.poll(() => runIdOf(page)).toBe(runId);
    return runId;
  }

  async function threadIdOf(page: Page): Promise<string> {
    const threadId = await page.getByTestId("entry-view").getAttribute("data-thread-id");
    if (threadId === null || threadId === "") throw new Error("The conversation has no thread id");
    expect(new URL(page.url()).hash.split("?")[0]).toBe(`#/t/${encodeURIComponent(threadId)}`);
    return threadId;
  }

  // These reads cross-check the result; every write is made through the visible controls.
  async function read<T = unknown>(page: Page, route: string): Promise<T> {
    return page.evaluate(async ({ route, token }) => {
      const response = await fetch(route, { headers: { authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`GET ${route}: ${response.status}`);
      return response.json();
    }, { route, token: dev.token });
  }

  it("copies the thread link from its conversation menu and opens the same answered turn in a new tab", async () => {
    const watched = await watchedContext(browser, {
      viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"]
    });
    try {
      const page = await openRouter(watched);
      const question = "Where is my order A-1001?";
      const runId = await sendTurn(page, question, 1);
      const threadId = await threadIdOf(page);
      await turnOf(page, runId).getByTestId("turn-menu").click();
      await page.getByTestId("turn-action-conversations").click();
      await page.locator('[data-testid="threads-rail"][data-open="true"]').waitFor();
      const row = page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
      await row.getByTestId("thread-menu").click();
      const copy = row.getByTestId("thread-copy-link");
      expect(await copy.innerText() === "Copy link to this chat", "the copy button names what it copies").toBe(true);
      await copy.click();
      const feedback = row.getByRole("status");
      await expect.poll(async () => /Link copied|Copy link by hand/.test(await feedback.innerText()), { message: "the row says the link was copied or how to copy it" }).toBe(true);
      const fallback = row.getByTestId("thread-link-fallback");
      const link = await fallback.count() > 0
        ? await fallback.inputValue()
        : await page.evaluate(() => navigator.clipboard.readText());
      const url = new URL(link);
      expect(url.origin).toBe(new URL(dev.url).origin);
      expect(url.pathname).toBe("/");
      expect(url.search).toBe("");
      expect(url.hash).toBe(`#/t/${encodeURIComponent(threadId)}`);
      expect(link).not.toContain(dev.token);

      const opened = await watched.context.newPage();
      await opened.goto(link);
      // A thread link selects a conversation, not access: a new tab authenticates using the paste form.
      await opened.locator('[data-testid="gate"][data-gate="no-token"]').waitFor();
      await opened.getByTestId("gate-key").fill(dev.link);
      await opened.getByTestId("gate-primary").click();
      await opened.locator(STUDIO_READY).waitFor();
      await expect.poll(() => opened.getByTestId("entry-view").getAttribute("data-thread-id")).toBe(threadId);
      const turn = opened.locator(`[data-testid="turn"][data-run-id="${runId}"][data-status="succeeded"]`);
      await turn.waitFor({ timeout: 30_000 });
      expect((await turn.getByTestId("turn-input").innerText()).includes(question), "the opened link shows the turn's question").toBe(true);
      expect((await turn.getByTestId("answer").innerText()).includes("fast"), "the opened link shows the turn's answer").toBe(true);
      expect(new URL(opened.url()).hash.split("?")[0]).toBe(url.hash);
      expect(await read(opened, `/studio/v1/threads/${encodeURIComponent(threadId)}`))
        .toMatchObject({ id: threadId, entryId: "router", lastRunId: runId, runCount: 1 });
      clean(watched);
    } finally {
      await watched.context.close();
    }
  }, 120_000);

  it("offers Edit state only on the newest stopped turn, saves a paused run, and continues with its edited value", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await openRouter(watched);
      const olderId = await sendTurn(page, "Where is my order A-2001?", 1);
      const newestId = await sendTurn(page, "And my order A-2002?", 2);
      const threadId = await threadIdOf(page);
      const statePath = `/studio/v1/threads/${encodeURIComponent(threadId)}/state`;
      const parent = await read<StudioRunView>(page, `/studio/v1/runs/${encodeURIComponent(newestId)}`);
      expect(parent).toMatchObject({ entryId: "router", threadId, status: "succeeded" });
      const checkpoint = parent.checkpoints.filter((item) => item.phase === "after_superstep" && item.nextNodeIds.length > 0).at(-1);
      if (checkpoint === undefined) throw new Error("The completed router has no writable checkpoint");
      expect(checkpoint.nextNodeIds).toEqual(["final"]);

      // Select the older turn itself, so absence is not just the menu belonging to an unselected turn.
      const older = turnOf(page, olderId);
      await older.getByTestId("turn-input").click();
      await expect.poll(() => runIdOf(page)).toBe(olderId);
      await older.getByTestId("turn-menu").click();
      await older.getByRole("menuitem", { name: "Compare saved points", exact: true }).waitFor();
      expect(await older.getByRole("menuitem", { name: "Edit state", exact: true }).count()).toBe(0);
      await page.keyboard.press("Escape");

      const newest = turnOf(page, newestId);
      await newest.getByTestId("turn-input").click();
      await expect.poll(() => runIdOf(page)).toBe(newestId);
      await newest.getByTestId("turn-menu").click();
      await newest.getByRole("menuitem", { name: "Edit state", exact: true }).click();
      const drawer = page.getByRole("dialog", { name: "Edit state", exact: true });
      await drawer.waitFor();
      const node = drawer.getByTestId("edit-state-node");
      await node.waitFor();
      expect(await node.inputValue() === "fast", "the node field holds the step's node").toBe(true);
      expect((await drawer.innerText()).includes("Fork from here makes a new branch that stops before the next step. Continue runs the next steps."), "the drawer says what Fork and Continue do").toBe(true);
      // The step's keys are a form; the JSON is behind Edit as JSON (the same values).
      await drawer.getByTestId("state-form").waitFor();
      await drawer.getByTestId("edit-state-as-json").click();
      await drawer.locator('[data-testid="fork-editor"][data-state="ready"], [data-testid="fork-editor"][data-state="fallback"]').waitFor();
      const editor = drawer.getByTestId("fork-editor-input");
      const editorText = async () => await editor.getAttribute("contenteditable") === "true" ? editor.innerText() : editor.inputValue();
      const original = object(JSON.parse(await editorText()));
      expect(original).toEqual(object(checkpoint.state.nodes).fast);
      expect(original.content).toBe(FAST);
      const edited = { ...original, content: EDITED };
      await editor.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Backspace");
      await page.keyboard.insertText(JSON.stringify(edited, null, 2));
      expect(isDeepStrictEqual(JSON.parse(await editorText()), edited), "the editor holds the edited values").toBe(true);
      const [saved] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === statePath),
        drawer.getByRole("button", { name: "Fork from here", exact: true }).click()
      ]);
      expect(saved.status()).toBe(201);
      expect(saved.request().postDataJSON()).toEqual({ checkpointId: checkpoint.id, asNode: "fast", values: edited });
      const written: { run: StudioRunView } = await saved.json();
      const paused = written.run;
      expect(paused.id).not.toBe(newestId);
      expect(paused).toMatchObject({ threadId, status: "paused", lineage: { relation: "fork", parentRunId: newestId } });
      expect(paused.steps.filter((step) => step.superstep > checkpoint.superstep)).toEqual([]);
      const executions = (run: StudioRunView) => run.steps.filter((step) => step.superstep <= checkpoint.superstep)
        .map((step) => ({ nodeId: step.nodeId, superstep: step.superstep, startedAt: step.startedAt, endedAt: step.endedAt }));
      expect(executions(paused), "saving reuses finished executions without running them again").toEqual(executions(parent));
      // Every save shows the edited fields and the server's state; Open run goes to the paused fork.
      await drawer.getByTestId("edit-state-result").waitFor();
      expect((await drawer.getByTestId("edit-state-edited").innerText()).includes(EDITED), "the drawer shows the edited value").toBe(true);
      await drawer.getByTestId("edit-state-open-run").click();
      await drawer.waitFor({ state: "detached" });
      await expect.poll(() => runIdOf(page)).toBe(paused.id);
      await page.locator(`[data-testid="turn"][data-run-id="${paused.id}"][data-status="paused"]`).waitFor();
      const pauseBar = page.locator('[data-testid="composer-bar"][data-phase="paused"]');
      await pauseBar.waitFor();
      expect((await pauseBar.innerText()).includes("Paused"), "the bar says the run is paused").toBe(true);
      const resume = pauseBar.getByRole("button", { name: "Continue", exact: true });
      await resume.waitFor();
      expect(await read(page, statePath)).toMatchObject({
        threadId, runId: paused.id,
        state: { runId: paused.id, status: "paused", next: ["final"], values: { nodes: { fast: edited } } }
      });
      expect((await read<StudioRunView>(page, `/studio/v1/runs/${encodeURIComponent(paused.id)}`)).status).toBe("paused");
      expect(await read(page, `/studio/v1/runs/${encodeURIComponent(newestId)}`)).toEqual(parent);

      await resume.click();
      await page.locator(`[data-testid="turn"][data-run-id="${paused.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      expect(runIdOf(page)).toBe(paused.id);
      const continued = await read<StudioRunView>(page, `/studio/v1/runs/${encodeURIComponent(paused.id)}`);
      expect(continued.steps.filter((step) => step.superstep > checkpoint.superstep).map((step) => step.nodeId)).toEqual(["final"]);
      expect(continued.output).toMatchObject({ content: EDITED });
      expect((await turnOf(page, paused.id).getByTestId("answer").innerText()).includes(EDITED), "the continued turn's answer carries the edited value").toBe(true);
      expect(await read(page, statePath)).toMatchObject({
        threadId, runId: paused.id,
        state: { status: "succeeded", next: [], values: { nodes: { fast: edited } } }
      });
      clean(watched);
    } finally {
      await watched.context.close();
    }
  }, 180_000);
});
