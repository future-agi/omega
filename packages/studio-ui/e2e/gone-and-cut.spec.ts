// W7 (fix c5.1): what page A says when its run is deleted, or its connection is cut, OUTSIDE the page, end to end in
// Chromium, Firefox and WebKit (Playwright 1.60.0) against the BUILT `omega dev` (function models, deterministic).
//  1. The thread page A shows (a run paused before `assist`) is deleted from the API: within 2 s page A says the
//     thread was deleted, with no status word, no run action, no rail row and no breadcrumb naming it, and keeps
//     saying only that; its link opens the entry, where Run applies.
//  2. The same kind of run shown on its entry's screen: the story says the run was deleted, with no status word and
//     only the composer (which applies), and no node keeps a status; a fresh page on the deleted run's link says it was not found.
//     Deleted from page A's own rail, the page moves to the entry once the server agrees: it never says the thread was
//     deleted. While its run executes, Delete… is refused in place: the dialog says why with no Delete, and a refusal
//     from the server after all leaves the page and the thread where they were.
//  3. A real connection cut (a loopback TCP proxy resets every connection and refuses new ones for 2 s) while the
//     write_file wait is approved elsewhere, and 4. a cut while page A follows a running run: once the server answers
//     again (Try again on the gate, as a person would), within 6 s every surface says what the server says and the run
//     bar says nothing untrue beside it (no "Reconnecting…", no old failure), and goes on doing so for 3 s.
//  5. The browser going offline (no cut: only its word) sends page A to the "Can't reach omega dev" gate within 5 s,
//     with the header saying it is not following changes, while the write_file wait is decided elsewhere; once the
//     browser says the network is back, the page asks again by itself (no Retry pressed) and within 6 s every surface
//     says what the server says, with nothing untrue beside it, for 3 s.
// Every non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page error.

import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, loopbackProxy, startDev, watchedContext, workspace, type DevServer, type EngineName, type LoopbackProxy,
  type WatchedContext
} from "./harness.js";

// The run's action as the conversation page offers it (lane U2): Stop while it runs, Continue when it stopped part way;
// while it waits the decision card in the story is the action, and once it ended the composer's Send is (no run action).
const ACTION: Readonly<Record<string, string | null>> = {
  running: "Stop", waiting: null, paused: "Continue", interrupted: "Continue", succeeded: null, failed: null, cancelled: null
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Truth { run: string; thread: string; badge: number }
interface Look {
  header: string | null; action: string | null; send: boolean; row: string | null; mark: string | null; badge: number; decisionOpen: boolean;
  nodes: Record<string, string | null>; reconnecting: boolean; problem: string | null; gate: string | null; gone: string | null; missing: string | null;
  crumbs: string; changes: string | null;
}

describe.each(e2eEngines())("W7 runs deleted or cut off elsewhere in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let proxy: LoopbackProxy;
  let browser: Browser;
  let outbox: string;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await workspace(`gone-${engine}`);
    outbox = path.join(ws.dir, "outbox");
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: outbox });
    proxy = await loopbackProxy(dev.port);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await proxy?.close();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const writes = (file: string) => existsSync(path.join(outbox, "writes.log"))
    ? readFileSync(path.join(outbox, "writes.log"), "utf8").split("\n").filter((line) => line.includes(file)) : [];
  async function api(method: string, route: string, body?: unknown, async = false): Promise<any> {
    const response = await fetch(dev.url + route, {
      method, headers: { authorization: `Bearer ${dev.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(async ? { prefer: "respond-async" } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`);
    return response.status === 204 ? undefined : response.json();
  }
  const newThread = async (entryId: string) => (await api("POST", "/studio/v1/threads", { entryId })) as { id: string };
  const runOn = async (threadId: string, input: unknown, extra: object = {}) =>
    (await api("POST", `/studio/v1/threads/${threadId}/runs`, { input, ...extra }, true)).id as string;
  const statusIs = (runId: string, status: string) =>
    expect.poll(async () => (await api("GET", `/studio/v1/runs/${runId}`)).status, { timeout: 30_000, interval: 25 }).toBe(status);
  const pendingTool = async (runId: string) => ((await api("GET", `/studio/v1/interrupts?runId=${runId}`)).interrupts as Array<{ id: string; kind: string }>)
    .find((item) => item.kind === "tool");

  async function truth(threadId: string, runId: string): Promise<Truth> {
    const run = await api("GET", `/studio/v1/runs/${runId}`);
    const thread = await api("GET", `/studio/v1/threads/${threadId}`);
    const pending = (await api("GET", "/studio/v1/interrupts")).interrupts as Array<{ runId: string; kind: string }>;
    const tool = pending.some((item) => item.runId === runId && item.kind === "tool");
    const badge = pending.filter((item) => item.kind !== "breakpoint").length;
    return { run: tool && run.status === "running" ? "waiting" : run.status, thread: thread.status, badge };
  }

  const look = (page: Page, threadId: string, runId: string): Promise<Look> => page.evaluate(([thread, run]) => {
    const row = document.querySelector(`[data-testid="thread-row"][data-thread-id="${thread}"]`);
    const badge = document.querySelector('[data-testid="waiting-badge"]')?.textContent?.trim() ?? "";
    return {
      header: document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") ?? null,
      action: document.querySelector('[data-testid="run-action"]')?.textContent?.trim() ?? null,
      send: document.querySelector('[data-testid="run-submit"]') !== null,
      row: row?.querySelector(`[data-testid="thread-run"][data-run-id="${run}"]`)?.getAttribute("data-status") ?? null,
      mark: row?.getAttribute("data-status") ?? null,
      badge: badge === "" ? 0 : Number(badge.split(" ")[0]),
      // A decision card in the story that still asks (a decided one folds to a line with no buttons).
      decisionOpen: document.querySelector('[data-testid="decision"] [data-testid="decision-approve"], [data-testid="decision"] [data-testid="decision-answer"]') !== null,
      nodes: Object.fromEntries([...document.querySelectorAll('[data-testid="studio-node"]')].map((node) => [node.getAttribute("data-node-id"),
        node.getAttribute("data-status")])),
      reconnecting: document.querySelector('[data-testid="reconnecting"]') !== null,
      problem: document.querySelector('[data-testid="run-problem"]')?.textContent ?? null,
      gate: document.querySelector('[data-testid="gate"]')?.getAttribute("data-gate") ?? null,
      gone: document.querySelector('[data-testid="run-gone"]')?.getAttribute("data-gone") ?? null,
      missing: document.querySelector('[data-testid="screen-missing"]')?.textContent ?? null,
      crumbs: document.querySelector('nav[aria-label="Breadcrumb"]')?.textContent ?? "",
      changes: document.querySelector('[data-testid="changes-reconnecting"], [data-testid="changes-problem"]')?.textContent ?? null
    };
  }, [threadId, runId] as const);

  /** What on page A disagrees with the server, or says something untrue beside it (empty: nothing). */
  function off(seen: Look, now: Truth): string[] {
    const out: string[] = [];
    if (seen.header !== now.run) out.push(`header ${seen.header}`);
    if (seen.row !== now.run) out.push(`rail row ${seen.row}`);
    if (seen.mark !== now.thread) out.push(`mark ${seen.mark} (server ${now.thread})`);
    if (seen.badge !== now.badge) out.push(`badge ${seen.badge} (server ${now.badge})`);
    const action = ACTION[now.run] ?? null;
    if (seen.action !== action) out.push(`action ${seen.action} (applies: ${action})`);
    if (now.run === "waiting" && !seen.decisionOpen) out.push("no decision card asks");
    if (now.run !== "waiting" && seen.decisionOpen) out.push("a decision card still asks");
    const under = Object.values(seen.nodes).some((node) => node === "running" || node === "waiting");
    if (!["running", "waiting"].includes(now.run) && under) out.push("a node runs");
    if (seen.reconnecting) out.push("run bar says Reconnecting…");
    if (seen.problem !== null) out.push(`run bar says ${seen.problem}`);
    if (seen.gate !== null) out.push(`gate ${seen.gate}`);
    if (seen.changes !== null) out.push(`header says ${seen.changes}`);
    return out;
  }

  /** Within `ms` of now, page A agrees (pressing Try again on the "Can't reach" gate, as a person would); then for 3 s more. */
  async function agreeAndHold(page: Page, threadId: string, runId: string, ms: number): Promise<number> {
    const began = Date.now();
    let last: string[] = [];
    for (;;) {
      const seen = await look(page, threadId, runId);
      // Bounded: the gate may close between the read and the click, and an unbounded click then waits 30 s for it.
      if (seen.gate === "unreachable") {
        await page.locator(S.gatePrimary).click({ timeout: 1_000 }).catch(() => undefined);
        await page.locator(`${S.gate}[data-gate="unreachable"]`).waitFor({ state: "detached", timeout: 1_000 }).catch(() => undefined);
        last = ["gate unreachable"];
      } else {
        last = off(seen, await truth(threadId, runId));
        if (last.length === 0) break;
      }
      if (Date.now() - began > ms) throw new Error(`page A still disagrees ${ms} ms after the server answered again: ${last.join("; ")}`);
      await sleep(50);
    }
    const agreed = Date.now() - began;
    for (const until = Date.now() + 3_000; Date.now() < until; await sleep(250)) {
      last = off(await look(page, threadId, runId), await truth(threadId, runId));
      if (last.length > 0) throw new Error(`page A stopped agreeing with the server: ${last.join("; ")}`);
    }
    return agreed;
  }

  /** Page A says only what `honest` allows for 3 s (sampled every 250 ms). */
  async function holds(page: Page, threadId: string, runId: string, honest: (seen: Look) => string[]): Promise<void> {
    for (const until = Date.now() + 3_000; Date.now() < until; await sleep(250)) {
      const wrong = honest(await look(page, threadId, runId));
      if (wrong.length > 0) throw new Error(`page A says something untrue: ${wrong.join("; ")}`);
    }
  }

  async function openPage(origin: string, hash: string): Promise<Page> {
    const watched = await watchedContext(browser);
    contexts.push(watched);
    const page = await watched.context.newPage();
    // The threads rail is closed by default beside the story (lane U2); these checks read its rows.
    await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    await page.goto(`${origin}/#t=${dev.token}`);
    try {
      await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      await page.evaluate((target) => { window.location.hash = target; }, hash);
      await page.waitForSelector(S.flowNode);
    } catch (error) {
      // What the page showed, and what it asked last: a stall is then said with its evidence, not only as a timeout.
      const shown = await page.evaluate(() => ({
        hash: window.location.hash, state: document.querySelector('[data-testid="entries-home"]')?.getAttribute("data-state") ?? null,
        gate: document.querySelector("[data-gate]")?.getAttribute("data-gate") ?? null, text: document.body.innerText.slice(0, 300)
      })).catch((reason: unknown) => ({ unreadable: String(reason) }));
      const asked = watched.requests.slice(-12).map((item) => new URL(item.url).pathname);
      throw new Error(`${error instanceof Error ? error.message : String(error)}\npage: ${JSON.stringify(shown)}\nlast requests: ${asked.join(", ")}`);
    }
    return page;
  }
  async function cleanPages(): Promise<void> {
    for (const watched of contexts.splice(0)) {
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }
  }
  /** A run on a new thread, paused before `assist` (its action is Continue). */
  async function pausedRun(file: string) {
    const thread = await newThread("support-tools");
    const runId = await runOn(thread.id, { note: "Deleted elsewhere.", file }, { breakpoints: { before: ["assist"] } });
    await statusIs(runId, "paused");
    return { thread, runId };
  }

  it("the thread page A shows is deleted from the API: within 2 s page A says so, names neither the thread nor a status, and offers no action", async () => {
    const { thread, runId } = await pausedRun("gone-1.txt");
    const page = await openPage(dev.url, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    await waitForRunStatus(page, "paused");
    await page.waitForFunction(() => /^Deleted elsewhere\./.test(document.querySelector('nav[aria-label="Breadcrumb"] .crumb-thread')?.textContent ?? ""));
    // The thread as the breadcrumb names it now: it has no name of its own, so its first input titles it (never its id).
    const name = (await page.locator('nav[aria-label="Breadcrumb"] .crumb-thread').textContent())!;
    expect(name).toMatch(/^Deleted elsewhere\./);
    expect(name).not.toMatch(/thread_/);
    await api("DELETE", `/studio/v1/threads/${thread.id}`);
    const began = Date.now();
    await page.waitForSelector('[data-testid="screen-missing"][data-deleted="true"]', { timeout: 2_000 });
    expect(Date.now() - began).toBeLessThanOrEqual(2_000);
    await holds(page, thread.id, runId, (seen) => [
      ...(seen.missing?.includes("This thread was deleted") === true ? [] : [`screen ${seen.missing}`]),
      ...(seen.header === null ? [] : [`status ${seen.header}`]), ...(seen.action === null ? [] : [`action ${seen.action}`]),
      ...(seen.mark === null ? [] : ["a rail row"]), ...(seen.crumbs.includes(name) ? [`breadcrumb ${seen.crumbs}`] : []),
      ...(seen.problem === null ? [] : [`failure ${seen.problem}`]), ...(seen.reconnecting ? ["Reconnecting…"] : [])
    ]);
    // Its link opens the entry, where a new run can be made.
    await page.locator('[data-testid="missing-entry"]').click();
    await page.waitForSelector(S.runSubmit);
    await page.waitForSelector(S.runStatus, { state: "detached" });
    expect(await page.locator(S.runStatus).count()).toBe(0);
    expect(writes("gone-1.txt")).toEqual([]);
    await cleanPages();
  }, 120_000);

  it("a run on its entry's screen is deleted with its thread: the story says so with only the composer, which applies; a fresh page: not found", async () => {
    const { thread, runId } = await pausedRun("gone-2.txt");
    const hash = `#/e/support-tools?run=${encodeURIComponent(runId)}`;
    const page = await openPage(dev.url, hash);
    await waitForRunStatus(page, "paused");
    expect(await page.locator(S.runAction).textContent()).toBe("Continue");
    await api("DELETE", `/studio/v1/threads/${thread.id}`);
    const began = Date.now();
    await page.waitForSelector('[data-testid="run-gone"][data-gone="deleted"]', { timeout: 2_000 });
    expect(Date.now() - began).toBeLessThanOrEqual(2_000);
    const deletedRun = (seen: Look, gone: string) => [
      ...(seen.gone === gone ? [] : [`run bar ${seen.gone}`]), ...(seen.header === null ? [] : [`status ${seen.header}`]),
      ...(seen.action === null ? [] : [`action ${seen.action}`]), ...(seen.send ? [] : ["no composer"]), ...(seen.problem === null ? [] : [`failure ${seen.problem}`]),
      ...(seen.reconnecting ? ["Reconnecting…"] : []), ...(seen.mark === null ? [] : ["a rail row"]),
      ...Object.entries(seen.nodes).filter(([, status]) => status !== "static").map(([id, status]) => `node ${id} ${status}`)
    ];
    await holds(page, thread.id, runId, (seen) => deletedRun(seen, "deleted"));
    expect(await page.locator(S.pauseNote).count()).toBe(0);
    // The composer applies: it is the page's one filled button, ready for a new turn.
    expect(await page.locator(S.runSubmit).getAttribute("data-variant")).toBe("primary");
    expect(await page.locator('[data-testid="run-problem"]').count()).toBe(0);
    // A fresh page on the deleted run's link: the server does not know it.
    const fresh = await openPage(dev.url, hash);
    await fresh.waitForSelector('[data-testid="run-gone"][data-gone="not-found"]', { timeout: 15_000 });
    await holds(fresh, thread.id, runId, (seen) => deletedRun(seen, "not-found"));
    expect(await fresh.locator('[data-testid="run-loading"]').count()).toBe(0);
    expect(writes("gone-2.txt")).toEqual([]);
    await cleanPages();
  }, 120_000);

  it("the thread page A shows, deleted from its own rail: once the server agrees the page moves to the entry, never saying it was deleted", async () => {
    const { thread, runId } = await pausedRun("gone-3.txt");
    const page = await openPage(dev.url, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    await waitForRunStatus(page, "paused");
    // Every frame from here on: whether a "deleted" screen or the deleted run's status was ever on the page.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __seen: string[] }).__seen = seen;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="screen-missing"]') !== null) seen.push("missing screen");
        if (document.querySelector('[data-testid="run-gone"]') !== null) seen.push("run gone");
      }).observe(document.body, { subtree: true, childList: true, attributes: true });
    });
    const row = page.locator(`${S.threadRow}[data-thread-id="${thread.id}"]`);
    await row.locator('[data-testid="thread-menu"]').click();
    await page.locator('[data-testid="thread-delete"]').click();
    await page.locator('[data-testid="confirm-delete"]').click();
    await row.waitFor({ state: "detached" });
    await expect.poll(() => new URL(page.url()).hash).toMatch(/^#\/e\/support-tools/);
    await page.waitForSelector(S.runSubmit);
    await page.waitForSelector(S.runStatus, { state: "detached" });
    const quietEnd = Date.now() + 1_000;
    let flashed: string[] = [];
    await expect.poll(async () => {
      flashed = await page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
      if (flashed.length > 0) return "flashed";
      return Date.now() >= quietEnd ? "quiet" : "waiting";
    }, { interval: 100, timeout: 5_000 }).not.toBe("waiting");
    expect(flashed).toEqual([]);
    expect([await page.locator(S.runStatus).count(), await page.locator('[data-testid="run-problem"]').count()]).toEqual([0, 0]);
    // Back to the deleted thread's link: now it says the thread was deleted (the page left it, so it is no longer leaving).
    await page.goBack();
    await expect.poll(() => page.locator('[data-testid="screen-missing"]').getAttribute("data-deleted").catch(() => null)).toBe("true");
    await cleanPages();
  }, 120_000);

  it("Delete… on the thread page A shows while its run executes (write_file waits): refused in place, the page stays, the thread stays", async () => {
    const thread = await newThread("support-tools");
    const runId = await runOn(thread.id, { note: "Busy.", file: "busy-1.txt" });
    await expect.poll(async () => (await pendingTool(runId)) !== undefined, { timeout: 30_000 }).toBe(true);
    const hash = `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`;
    const page = await openPage(dev.url, hash);
    await waitForRunStatus(page, "waiting");
    await page.waitForSelector(`${S.threadRow}[data-thread-id="${thread.id}"] [data-testid="thread-run"][data-run-id="${runId}"][data-status="waiting"]`);
    const row = page.locator(`${S.threadRow}[data-thread-id="${thread.id}"]`);
    await row.locator('[data-testid="thread-menu"]').click();
    await page.locator('[data-testid="thread-delete"]').click();
    const sheet = page.locator('[data-testid="delete-thread"]');
    await expect.poll(() => sheet.getAttribute("data-executing")).toBe("true");
    expect(await sheet.locator('[data-testid="delete-thread-problem"]').textContent()).toContain("A run of this thread is executing.");
    await page.locator('[data-testid="confirm-delete"]').waitFor({ state: "detached" });
    expect(await page.locator('[data-testid="confirm-delete"]').count()).toBe(0);
    await sleep(500);
    expect(new URL(page.url()).hash.split("&")[0]).toBe(hash);
    expect(await page.locator('[data-testid="screen-missing"]').count()).toBe(0);
    await page.locator('[data-testid="keep-thread"]').click();
    await sheet.waitFor({ state: "detached" });
    expect((await api("GET", `/studio/v1/threads/${thread.id}`)).id).toBe(thread.id);
    // The server refuses after all (its run started between the look and the press): the page still stays on the thread.
    await api("POST", `/studio/v1/interrupts/${encodeURIComponent((await pendingTool(runId))!.id)}/resolve`, { decision: "approve" });
    await statusIs(runId, "succeeded");
    await waitForRunStatus(page, "succeeded");
    await page.waitForSelector(`${S.threadRow}[data-thread-id="${thread.id}"] [data-testid="thread-run"][data-run-id="${runId}"][data-status="succeeded"]`);
    await page.route("**/studio/v1/threads/*", async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      await route.fulfill({ status: 409, contentType: "application/json",
        body: JSON.stringify({ error: { code: "thread_busy", message: "Thread has a run executing", details: { threadId: thread.id } } }) });
    });
    await row.locator('[data-testid="thread-menu"]').click();
    await page.locator('[data-testid="thread-delete"]').click();
    await expect.poll(() => sheet.getAttribute("data-executing")).toBe("false");
    await page.locator('[data-testid="confirm-delete"]').click();
    await expect.poll(async () => await sheet.locator('[data-testid="delete-thread-problem"]').textContent().catch(() => null))
      .toContain("A run of this thread is executing.");
    expect(new URL(page.url()).hash.split("&")[0]).toBe(hash);
    expect([await page.locator('[data-testid="screen-missing"]').count(), await row.count()]).toEqual([0, 1]);
    await page.unroute("**/studio/v1/threads/*");
    await cleanPages();
  }, 120_000);

  it("a 2 s cut while write_file is approved elsewhere: after it every surface agrees within 6 s, with no Reconnecting… or old failure", async () => {
    const thread = await newThread("support-tools");
    const runId = await runOn(thread.id, { note: "Cut off.", file: "cut-1.txt" });
    await expect.poll(async () => (await pendingTool(runId)) !== undefined, { timeout: 30_000 }).toBe(true);
    const page = await openPage(`http://127.0.0.1:${proxy.port}`, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    await agreeAndHold(page, thread.id, runId, 15_000);
    proxy.refuse(true);
    proxy.cut();
    await api("POST", `/studio/v1/interrupts/${encodeURIComponent((await pendingTool(runId))!.id)}/resolve`, { decision: "approve" });
    await sleep(2_000);
    await page.waitForSelector(`${S.gate}[data-gate="unreachable"]`);
    await statusIs(runId, "succeeded");
    proxy.refuse(false);
    expect(await agreeAndHold(page, thread.id, runId, 6_000)).toBeLessThanOrEqual(6_000);
    expect(writes("cut-1.txt")).toHaveLength(1);
    await cleanPages();
  }, 120_000);

  it("the browser going offline sends page A to the gate at once, saying it is not following changes; back online, it asks again and agrees", async () => {
    const thread = await newThread("support-tools");
    const runId = await runOn(thread.id, { note: "Back online.", file: "cut-3.txt" });
    await expect.poll(async () => (await pendingTool(runId)) !== undefined, { timeout: 30_000 }).toBe(true);
    const page = await openPage(`http://127.0.0.1:${proxy.port}`, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    await agreeAndHold(page, thread.id, runId, 15_000);
    // No request of the page's own fails first: the browser's word that the network went makes it ask the server.
    await page.context().setOffline(true);
    await page.waitForSelector(`${S.gate}[data-gate="unreachable"]`, { timeout: 5_000 });
    await page.waitForSelector('[data-testid="changes-problem"][data-held="true"]');
    expect((await look(page, thread.id, runId)).changes, "the header behind the gate").toBe("Not following changes");
    const call = (await pendingTool(runId))!;
    await api("POST", `/studio/v1/interrupts/${encodeURIComponent(call.id)}/resolve`, { decision: "reject", reason: "Decided offline." });
    await statusIs(runId, "succeeded");
    await page.context().setOffline(false);
    // Nobody presses Retry: the browser's word that the network is back makes the page ask again.
    const began = Date.now();
    for (let last: string[] = []; ; await sleep(50)) {
      last = off(await look(page, thread.id, runId), await truth(thread.id, runId));
      if (last.length === 0) break;
      if (Date.now() - began > 6_000) throw new Error(`page A still disagrees 6 s after the network came back: ${last.join("; ")}`);
    }
    // It agrees now (no gate is left to press), and goes on agreeing for 3 s.
    expect(await agreeAndHold(page, thread.id, runId, 1_000)).toBeLessThanOrEqual(1_000);
    expect(writes("cut-3.txt")).toEqual([]);
    await cleanPages();
  }, 120_000);

  it("a cut while page A follows a running run: Done on every surface within 6 s after it ends, every node Done, nothing untrue beside it", async () => {
    // Held at a pause point until page A shows it, so the 2.4 s run cannot end before a loaded host has opened the page.
    const thread = await newThread("slow-steps");
    const runId = await runOn(thread.id, {}, { breakpoints: { before: ["step1"] } });
    await statusIs(runId, "paused");
    const page = await openPage(`http://127.0.0.1:${proxy.port}`, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    await waitForRunStatus(page, "paused");
    const paused = await api("GET", `/studio/v1/runs/${runId}`);
    await api("POST", `/studio/v1/runs/${runId}/continue`, { checkpointId: paused.lastCheckpointId }, true);
    await waitForRunStatus(page, "running");
    proxy.refuse(true);
    proxy.cut();
    await sleep(1_000);
    proxy.refuse(false);
    await statusIs(runId, "succeeded");
    expect(await agreeAndHold(page, thread.id, runId, 6_000)).toBeLessThanOrEqual(6_000);
    expect(Object.values((await look(page, thread.id, runId)).nodes).every((status) => status === "done")).toBe(true);
    await cleanPages();
  }, 120_000);
});
