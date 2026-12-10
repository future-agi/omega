// W7: the threads rail says what the run's header says, on Omega Studio's page, end to end, in Chromium, Firefox and
// WebKit (Playwright 1.60.0) against the BUILT `omega dev` (its worker runs the fixture project's code). Function model
// (deterministic): `support-tools`'s model calls the destructive write_file, which waits for a person; the server's run
// index says running meanwhile. The reported symptoms, each read off the page: the rail's "Waiting for you" filter
// lists the thread whose header and mark say Waiting for you, and "Running" does not; a thread whose only live run
// waits says Waiting for you, not Running, above "Turn 1 · Waiting for you" and "Turn 2 · Done", also after a Continue
// of an older run; a paused thread says Paused (the count does not count it). Every non-loopback request is aborted
// and recorded (there must be none), and so is every CSP violation and page error. Fake detector: writes.log holds
// exactly the writes the approvals allowed.

import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName,
  type WatchedContext
} from "./harness.js";

const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const NOTE2 = { note: "Second note.", file: "ticket-43.txt" };

interface RailRow { status: string | null; mark: string | null; deciding: string | null; runs: Array<[string | null, string | null, string]> }

describe.each(e2eEngines())("W7 the threads rail in %s (built omega dev; function model, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let outbox: string;

  beforeAll(async () => {
    ws = await workspace(`rail-${engine}`);
    outbox = path.join(ws.dir, "outbox");
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: outbox });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const writesIn = (dir: string) => existsSync(path.join(dir, "writes.log"))
    ? readFileSync(path.join(dir, "writes.log"), "utf8").split("\n").filter(Boolean) : [];

  async function send(server: DevServer, route: string, body?: unknown, async = false): Promise<any> {
    const response = await fetch(server.url + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${server.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(async ? { prefer: "respond-async" } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return response.json();
  }
  const newThread = async (server: DevServer) => (await send(server, "/studio/v1/threads", { entryId: "support-tools" })).id as string;
  const runOn = async (server: DevServer, threadId: string, input: unknown) =>
    (await send(server, `/studio/v1/threads/${threadId}/runs`, { input }, true)).id as string;
  async function toolWait(server: DevServer, runId: string): Promise<string> {
    await expect.poll(async () => (await send(server, `/studio/v1/interrupts?runId=${runId}`)).interrupts
      .some((item: { kind: string }) => item.kind === "tool"), { timeout: 30_000 }).toBe(true);
    return (await send(server, `/studio/v1/interrupts?runId=${runId}`)).interrupts.find((item: { kind: string }) => item.kind === "tool").id;
  }
  const decide = (server: DevServer, id: string, body: object) => send(server, `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, body);

  async function openThread(server: DevServer, threadId: string, runId: string): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    // The threads rail is closed by default (the story and the map share the screen); these checks read its rows.
    await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    await page.goto(server.link);
    await page.waitForSelector(S.entriesHome);
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(threadId)}?run=${encodeURIComponent(runId)}`);
    await page.waitForSelector(S.flowNode);
    await page.waitForSelector(`${S.threadRow}[data-thread-id="${threadId}"] ${S.threadRun}`);
    return { watched, page };
  }

  const railRow = (page: Page, threadId: string): Promise<RailRow | null> => page.evaluate((id) => {
    const row = document.querySelector(`[data-testid="thread-row"][data-thread-id="${id}"]`);
    if (row === null) return null;
    return {
      status: row.getAttribute("data-status"), deciding: row.getAttribute("data-deciding-run"),
      mark: row.querySelector('[data-testid="thread-status"]')?.textContent?.trim() ?? null,
      runs: [...row.querySelectorAll('[data-testid="thread-run"]')].map((run) =>
        [run.getAttribute("data-run-id"), run.getAttribute("data-status"), run.textContent?.trim() ?? ""] as [string | null, string | null, string])
    };
  }, threadId);
  const header = async (page: Page) => (await page.locator(S.runStatus).textContent())?.trim();
  async function filterTo(page: Page, value: string): Promise<void> {
    if (await page.locator('[data-testid="thread-status-filter"]').count() === 0) await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.locator('[data-testid="thread-status-filter"]').selectOption(value);
  }
  const listed = (page: Page) => page.locator(S.threadRow).evaluateAll((rows) => rows.map((row) => row.getAttribute("data-thread-id")));

  /** Evidence, `caret: "initial"` (hiding the caret adds a style element of Playwright's own, which the page's CSP refuses). */
  const shoot = (page: Page, name: string) => page.screenshot({ path: path.join(artifactsDir(), `${engine}-rail-${name}.png`), caret: "initial" });
  /** Mid-test evidence in Chromium only: WebKit's screenshot adds an inline style the page's CSP reports (calls.spec.ts shoots in Chromium only too). */
  const evidence = async (page: Page, name: string) => { if (engine === "chromium") await shoot(page, name); };

  async function finish(watched: WatchedContext, page: Page, name: string): Promise<void> {
    await expect.poll(() => calmViolations(page, 0), { timeout: 15_000 }).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await shoot(page, `${name}-done`); // after the checks, as in reload.spec.ts
    await watched.context.close();
  }

  it("one run waits on write_file: the header, the mark, the row and the Waiting filter say Waiting for you; Running does not list it; " +
    "approved, it leaves the Waiting filter at once and says Done", async () => {
    const before = writesIn(outbox).length;
    const threadId = await newThread(dev);
    const runId = await runOn(dev, threadId, NOTE);
    const callId = await toolWait(dev, runId);
    expect((await send(dev, `/studio/v1/runs/${runId}`)).status).toBe("running");
    const { watched, page } = await openThread(dev, threadId, runId);
    await waitForRunStatus(page, "waiting");
    expect(await header(page)).toBe("Waiting for you");
    await expect.poll(() => railRow(page, threadId), { timeout: 15_000 }).toEqual({
      status: "waiting", mark: "Waiting for you", deciding: runId, runs: [[runId, "waiting", expect.stringContaining("Waiting for you")]]
    });
    expect(await page.locator(S.waitingBadge).textContent()).toBe("1 waiting for you");
    await filterTo(page, "busy");
    await expect.poll(() => listed(page), { timeout: 15_000 }).not.toContain(threadId);
    await filterTo(page, "waiting");
    await expect.poll(() => listed(page), { timeout: 15_000 }).toContain(threadId);
    await evidence(page, "one-run-filter-waiting");
    await decide(dev, callId, { decision: "approve" });
    await waitForRunStatus(page, "succeeded", 30_000);
    await expect.poll(() => listed(page), { timeout: 15_000 }).not.toContain(threadId);
    await filterTo(page, "");
    await expect.poll(() => railRow(page, threadId), { timeout: 15_000 })
      .toEqual({ status: "idle", mark: "Done", deciding: runId, runs: [[runId, "succeeded", expect.stringContaining("Done")]] });
    expect(await page.locator(S.waitingBadge).count()).toBe(0);
    expect(writesIn(outbox).slice(before)).toEqual([NOTE.file]);
    await finish(watched, page, "one-run");
  }, 180_000);

  it("two runs: the older waits, the newest was approved and is Done; the thread says Waiting for you (its deciding run is the older), " +
    "nothing says Running; rejected, every row and the mark say Done", async () => {
    const before = writesIn(outbox).length;
    const threadId = await newThread(dev);
    const first = await runOn(dev, threadId, NOTE);
    const firstCall = await toolWait(dev, first);
    const second = await runOn(dev, threadId, NOTE2);
    await decide(dev, await toolWait(dev, second), { decision: "approve" });
    const { watched, page } = await openThread(dev, threadId, second);
    await waitForRunStatus(page, "succeeded");
    await expect.poll(() => railRow(page, threadId), { timeout: 15_000 }).toEqual({
      status: "waiting", mark: "Waiting for you", deciding: first,
      runs: [[first, "waiting", expect.stringContaining("Waiting for you")], [second, "succeeded", expect.stringContaining("Done")]]
    });
    await evidence(page, "two-runs-waiting");
    await page.locator(`${S.threadRun}[data-run-id="${first}"]`).click();
    await waitForRunStatus(page, "waiting");
    expect(await header(page)).toBe("Waiting for you");
    await decide(dev, firstCall, { decision: "reject", reason: "not this file" });
    await waitForRunStatus(page, "succeeded", 30_000);
    await expect.poll(() => railRow(page, threadId), { timeout: 15_000 }).toEqual({
      status: "idle", mark: "Done", deciding: second,
      runs: [[first, "succeeded", expect.stringContaining("Done")], [second, "succeeded", expect.stringContaining("Done")]]
    });
    expect(writesIn(outbox).slice(before)).toEqual([NOTE2.file]);
    await finish(watched, page, "two-runs");
  }, 180_000);

  it("a run paused at a breakpoint: the header and the mark say Paused, the Paused filter lists it and Waiting for you does not, nothing is " +
    "counted; Continue reaches write_file and the mark follows the header to Waiting for you, then Done", async () => {
    const before = writesIn(outbox).length;
    const threadId = await newThread(dev);
    const paused = await send(dev, `/studio/v1/threads/${threadId}/runs`, { input: NOTE, breakpoints: { before: ["assist"] } });
    expect(paused.status).toBe("paused");
    const { watched, page } = await openThread(dev, threadId, paused.id);
    await waitForRunStatus(page, "paused");
    expect(await header(page)).toBe("Paused");
    await expect.poll(() => railRow(page, threadId), { timeout: 15_000 })
      .toEqual({ status: "paused", mark: "Paused", deciding: paused.id, runs: [[paused.id, "paused", expect.stringContaining("Paused")]] });
    expect(await page.locator(S.waitingBadge).count()).toBe(0);
    await evidence(page, "paused");
    await filterTo(page, "waiting");
    await expect.poll(() => listed(page), { timeout: 15_000 }).not.toContain(threadId);
    await filterTo(page, "paused");
    await expect.poll(() => listed(page), { timeout: 15_000 }).toContain(threadId);
    await filterTo(page, "");
    await page.locator(S.runAction).click();
    await waitForRunStatus(page, "waiting", 30_000);
    await expect.poll(() => railRow(page, threadId), { timeout: 15_000 }).toEqual({
      status: "waiting", mark: "Waiting for you", deciding: paused.id, runs: [[paused.id, "waiting", expect.stringContaining("Waiting for you")]]
    });
    expect(await page.locator(S.waitingBadge).textContent()).toBe("1 waiting for you");
    await decide(dev, await toolWait(dev, paused.id), { decision: "approve" });
    await waitForRunStatus(page, "succeeded", 30_000);
    await expect.poll(() => railRow(page, threadId), { timeout: 15_000 }).toMatchObject({ status: "idle", mark: "Done" });
    expect(writesIn(outbox).slice(before)).toEqual([NOTE.file]);
    await finish(watched, page, "paused");
  }, 180_000);

  it("Continue of an older run: its worker dies while it waits (Interrupted on the header and the mark), a newer run is approved " +
    "elsewhere and the rail follows it to Done; Continue asks again and the mark says Waiting for you, not Running", async () => {
    const own = await workspace(`rail-continue-${engine}`);
    const ownOutbox = path.join(own.dir, "outbox");
    const server = await startDev(own.project, { ...own.env, OMEGA_STUDIO_FIXTURE_OUT: ownOutbox });
    try {
      const threadId = await newThread(server);
      const first = await runOn(server, threadId, NOTE);
      await toolWait(server, first);
      const { watched, page } = await openThread(server, threadId, first);
      await waitForRunStatus(page, "waiting");
      const killed = (await send(server, "/studio/v1/info")).worker.pid;
      process.kill(killed, "SIGKILL");
      await waitForRunStatus(page, "interrupted", 30_000);
      await expect.poll(() => railRow(page, threadId), { timeout: 15_000 })
        .toEqual({ status: "interrupted", mark: "Interrupted", deciding: first, runs: [[first, "interrupted", expect.stringContaining("Interrupted")]] });
      await expect.poll(async () => {
        const worker = (await send(server, "/studio/v1/info")).worker;
        return worker.state === "ready" && worker.pid !== killed;
      }, { timeout: 30_000 }).toBe(true);
      const second = await runOn(server, threadId, NOTE2);
      await decide(server, await toolWait(server, second), { decision: "approve" });
      await expect.poll(() => railRow(page, threadId), { timeout: 20_000 }).toEqual({
        status: "idle", mark: "Done", deciding: second,
        runs: [[first, "interrupted", expect.stringContaining("Interrupted")], [second, "succeeded", expect.stringContaining("Done")]]
      });
      expect(await header(page)).toBe("Interrupted");
      await page.locator(S.runAction).click();
      await waitForRunStatus(page, "waiting", 30_000);
      await expect.poll(() => railRow(page, threadId), { timeout: 15_000 }).toEqual({
        status: "waiting", mark: "Waiting for you", deciding: first,
        runs: [[first, "waiting", expect.stringContaining("Waiting for you")], [second, "succeeded", expect.stringContaining("Done")]]
      });
      await evidence(page, "continued-waiting");
      await decide(server, await toolWait(server, first), { decision: "approve" });
      await waitForRunStatus(page, "succeeded", 30_000);
      await expect.poll(() => railRow(page, threadId), { timeout: 15_000 }).toMatchObject({ status: "idle", mark: "Done" });
      expect(writesIn(ownOutbox)).toEqual([NOTE2.file, NOTE.file]);
      await finish(watched, page, "continued");
    } finally {
      server.child.kill("SIGKILL");
      await server.exited;
      await rm(own.dir, { recursive: true, force: true });
    }
  }, 240_000);
});
