// W7: a node's Calls on Omega Studio's page, end to end, in Chromium, Firefox and WebKit (Playwright 1.60.0) against
// the BUILT `omega dev` (its worker runs the fixture project's code). Function model (deterministic, streaming,
// paced): `support-tools`'s model calls write_file (reporting usage), then, after the tool, streams its reply word by
// word (reporting none). Every non-loopback request is aborted and recorded (there must be none), and so is every CSP
// violation and page error. Fake detectors: the streamed text is seen growing on the page before the reply is in;
// the prompt the page shows holds the instructions' marker on the local lane and nothing on `--content-lane=off`; the
// trace drawer and the threads rail say what the run's header says while write_file waits for a person (the server's
// run index says running then), and the open drawer follows the run to its end; the trace says what the header says
// after its worker is killed and after Continue finishes it.

import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, openEntry, startRun, STUDIO_SELECTORS as S, turnAction, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, settledLook, type DevServer, type EngineName,
  type WatchedContext
} from "./harness.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const PROMPT_MARKER = "desk-policy-marker-7d1c";
const SYNC_FAILURE = "The CRM is unreachable (scripted failure).";
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const node = (id: string) => `[data-testid="studio-node"][data-node-id="${id}"]`;

describe.each(e2eEngines())("W7 Calls in %s (built omega dev; function model, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let wsOff: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let off: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`calls-${engine}`);
    const env = { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") };
    dev = await startDev(ws.project, env);
    wsOff = await workspace(`calls-off-${engine}`);
    off = await startDev(wsOff.project, { ...wsOff.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(wsOff.dir, "outbox") }, 0, ["--content-lane=off"]);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    for (const dir of [ws?.dir, wsOff?.dir]) if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  // Each test starts from a project where nothing waits. A test that stops partway (an assertion failing while
  // write_file asks first) leaves its run waiting in this omega dev, and the next test's check that nothing waits counted
  // it ("a badge with nothing waiting: 1 waiting for you", g-firefox-2): after each test, every run with a decision still
  // pending is cancelled in both omega devs, and a page the test left open is closed.
  const opened: WatchedContext[] = [];
  afterEach(async () => {
    for (const watched of opened.splice(0)) await watched.context.close().catch(() => undefined);
    for (const server of [dev, off]) {
      if (server === undefined) continue;
      const pending = await server.api<{ interrupts: { runId: string }[] }>("/studio/v1/interrupts").catch(() => ({ interrupts: [] }));
      for (const runId of new Set(pending.interrupts.map((item) => item.runId))) {
        await server.api(`/studio/v1/runs/${encodeURIComponent(runId)}/cancel`, {}).catch(() => undefined);
      }
    }
  });

  async function openPage(server: DevServer): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser);
    opened.push(watched);
    const page = await watched.context.newPage();
    await page.goto(server.link);
    await page.waitForSelector(S.entriesHome);
    return { watched, page };
  }

  async function finish(watched: WatchedContext, page: Page): Promise<void> {
    await expect.poll(() => calmViolations(page, 0), { timeout: 15_000 }).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  async function axeBothThemes(page: Page, where: string): Promise<void> {
    for (const theme of ["light", "dark"] as const) {
      for (let attempt = 0; attempt < 3 && await page.evaluate(() => document.documentElement.dataset.theme) !== theme; attempt += 1) {
        await page.locator(S.themeToggle).click();
      }
      await settledLook(page);
      await page.evaluate(AXE);
      const found = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
        const result = await axe.run(document, { resultTypes: ["violations"] });
        return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
          .map((item) => `${item.id}: ${item.nodes.map((target: { target: string[] }) => target.target.join(" ")).join(" | ")}`);
      });
      expect(found, `axe on ${where} (${theme})`).toEqual([]);
    }
  }

  /** A screenshot for the record, in Chromium only: WebKit's screenshot adds an inline style the page's CSP reports. */
  async function evidence(page: Page, name: string): Promise<void> {
    if (engine === "chromium") await page.screenshot({ path: path.join(artifactsDir(), `w7-${name}-${engine}.png`), caret: "initial" });
  }

  /** Opens a node's step view (in the story's column): its calls are listed there whole, under "LLM calls (N)" (S2-TRACE). */
  async function openCalls(page: Page, nodeId: string): Promise<void> {
    await page.locator(node(nodeId)).click();
    await page.waitForSelector(`${S.stepView}[data-node-id="${nodeId}"]`);
    await page.waitForSelector(S.nodeCalls);
  }

  /** Opens the turn's timing (its trace) from the answer's ⋯ and reads each row: kind, name, status and the words it shows. */
  async function traceRows(page: Page): Promise<string[][]> {
    if (await page.locator(S.stepView).count() > 0) await page.locator(S.stepViewBack).click();
    await turnAction(page, "timing");
    await page.waitForSelector(S.traceSpan);
    return page.locator(S.traceSpan).evaluateAll((items) => items.map((item) => [(item as HTMLElement).dataset.kind ?? "",
      (item as HTMLElement).dataset.name ?? "", (item as HTMLElement).dataset.status ?? "", item.querySelector(".trace-meta")?.textContent ?? ""]));
  }

  /** The rows the open trace drawer shows now, as `traceRows` reads them. */
  const shownRows = (page: Page): Promise<string[][]> => page.locator(S.traceSpan).evaluateAll((items) => items.map((item) => [
    (item as HTMLElement).dataset.kind ?? "", (item as HTMLElement).dataset.name ?? "", (item as HTMLElement).dataset.status ?? "",
    item.querySelector(".trace-meta")?.textContent ?? ""]));

  const resolveFirst = async (server: DevServer, runId: string, body: object) => {
    const list = await server.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
    return server.api(`/studio/v1/interrupts/${encodeURIComponent(list.interrupts[0].id)}/resolve`, body);
  };

  it("Calls shows the model call with its prompt (the instructions' marker), its tokens and its cost, not priced (no price set for its model), the waiting write_file; the " +
    "streamed reply grows live; then the reply, 'Tokens unavailable', the tool's progress in order, a failing tool's error, and the trace", async () => {
    const { watched, page } = await openPage(dev);
    await openEntry(page, "support-tools");
    await startRun(page, { ...NOTE, failSync: true });
    await waitForRunStatus(page, "waiting");
    const runId = runIdOf(page);
    await openCalls(page, "assist");
    await page.waitForSelector(`${S.call("tool")}[data-status="waiting"]`);
    const first = page.locator(S.call("model")).first();
    expect(await first.getAttribute("data-name")).toBe("support-tools-function-deterministic");
    expect(await first.locator('[data-testid="call-summary"]').textContent()).toBe("32 in · 9 out tokens · Asked for write_file");
    await first.locator('[data-testid="call-head"]').click();
    expect(await first.locator('[data-testid="call-cost"] dd').textContent()).toBe("$—");
    expect(await first.locator('[data-testid="call-cost"] dd').getAttribute("title")).toBe("No price for support-tools-function-deterministic when this call was recorded");
    const messages = first.locator('[data-testid="prompt-message"]');
    expect(await messages.count()).toBe(2);
    expect(await messages.nth(0).getAttribute("data-role")).toBe("system");
    expect(await messages.nth(0).textContent()).toContain(PROMPT_MARKER);
    expect(await messages.nth(1).textContent()).toContain(NOTE.note);
    const waiting = page.locator(S.call("tool"));
    expect(await waiting.getAttribute("data-name")).toBe("write_file");
    expect(await waiting.locator(".call-status").textContent()).toBe("Waiting for you");
    expect(await calmViolations(page, 1)).toEqual([]);
    await evidence(page, "calls");
    await axeBothThemes(page, "the Calls tab");

    // Live tokens: record every text the streaming row shows, then approve; the reply streams word by word.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { seenLive: string[] }).seenLive = seen;
      new MutationObserver(() => {
        const text = document.querySelector('[data-testid="call-live-text"]')?.textContent ?? "";
        if (text !== "" && seen.at(-1) !== text) seen.push(text);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await resolveFirst(dev, runId, { decision: "approve" });
    await waitForRunStatus(page, "failed", 30_000);
    await expect.poll(() => page.locator(S.call("model")).count(), { timeout: 15_000 }).toBe(2);
    const reply = page.locator(S.call("model")).nth(1);
    const summary = await reply.locator('[data-testid="call-summary"]').textContent();
    expect(summary).toMatch(/^Tokens unavailable · The write_file call came back: /);
    await reply.locator('[data-testid="call-head"]').click();
    const replied = (await reply.locator('[data-testid="call-reply"] pre').textContent())!;
    expect(replied).toMatch(/I told the support desk what happened\.$/);
    const seen = await page.evaluate(() => (window as unknown as { seenLive: string[] }).seenLive);
    expect(seen.length, "the streamed reply was seen growing").toBeGreaterThan(1);
    for (const partial of seen) expect(replied.startsWith(partial), `${JSON.stringify(partial)} is how the reply began`).toBe(true);
    expect(seen.at(0)!.length).toBeLessThan(replied.length);
    expect(await page.locator(S.callStreaming).count()).toBe(0);
    expect(await page.locator(S.call("tool")).getAttribute("data-status")).toBe("succeeded");

    // The progress tool: three updates, in order, under one call.
    await openCalls(page, "export");
    const exported = page.locator(S.call("tool"));
    expect(await exported.getAttribute("data-name")).toBe("export_report");
    expect(await exported.locator('[data-testid="call-summary"]').textContent()).toBe('3 updates · last: {"page":3,"of":3}');
    await exported.locator('[data-testid="call-head"]').click();
    expect(await exported.locator('[data-testid="progress-update"]').allTextContents())
      .toEqual(['{"page":1,"of":3}', '{"page":2,"of":3}', '{"page":3,"of":3}']);

    // The failing tool: its call failed with its error.
    await openCalls(page, "sync");
    const failed = page.locator(S.call("tool"));
    expect(await failed.getAttribute("data-status")).toBe("failed");
    expect(await failed.locator('[data-testid="call-summary"]').textContent()).toContain(SYNC_FAILURE);
    // What the step used, in words: its tool.
    expect(await page.locator('[data-testid="step-used"]').textContent()).toContain("sync_crm");

    // The turn's local trace: the answer's ⋯ > Timing.
    await page.locator(S.stepViewBack).click();
    await turnAction(page, "timing");
    await page.waitForSelector(S.traceSpan);
    const spans = await page.locator(S.traceSpan).evaluateAll((items) => items.map((item) => [
      (item as HTMLElement).dataset.kind, (item as HTMLElement).dataset.name, (item as HTMLElement).dataset.status
    ]));
    expect(spans.filter(([kind]) => kind === "step").map(([, name, status]) => `${name}:${status}`))
      .toEqual(["input:succeeded", "assist:succeeded", "export:succeeded", "sync:failed"]);
    expect(spans.filter(([kind]) => kind === "tool").map(([, name, status]) => `${name}:${status}`))
      .toEqual(["write_file:succeeded", "export_report:succeeded", "sync_crm:failed"]);
    expect(spans.filter(([kind]) => kind === "model")).toHaveLength(2);
    expect(spans[0]).toEqual(["run", runId, "failed"]);
    await evidence(page, "trace");
    await page.locator('[data-testid="map-timing-toggle"]').click(); // [Map | Timing] back to the map (S2-TRACE)
    await finish(watched, page);
  }, 180_000);

  it("while write_file waits for a person (the server's run index says running) the trace and the threads rail say what the header " +
    "says: the Run row, the assist step and the call are Waiting for you, still open, nothing Running; the open drawer follows the run, " +
    "approved, to Done with nothing Running or waiting", async () => {
    const { watched, page } = await openPage(dev);
    await openEntry(page, "support-tools");
    await startRun(page, { ...NOTE, file: "trace-follows.txt" });
    await waitForRunStatus(page, "waiting");
    const runId = runIdOf(page);
    expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status).toBe("running");
    const header = (await page.locator(S.runStatus).textContent())!.trim();
    expect(header).toBe("Waiting for you");
    expect(await page.locator(node("assist")).getAttribute("data-status")).toBe("waiting");
    // The conversations rail is closed by default beside the story and draws nothing then: \\ (or the answer's ⋯ > Show
    // conversations) opens it to read its rows.
    await page.locator("body").press("\\");
    await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]');
    const railRun = page.locator(`${S.threadRun}[data-run-id="${runId}"]`);
    await expect.poll(() => railRun.getAttribute("data-status"), { timeout: 15_000 }).toBe("waiting");
    expect(await railRun.textContent()).toContain("Waiting for you");
    expect(await page.locator(`${S.threadRow}[data-current="true"]`).getAttribute("data-status")).toBe("waiting");

    const waiting = await traceRows(page);
    expect(waiting[0]).toEqual(["run", runId, "waiting", `${header} · still open`]);
    expect(waiting.filter(([, , status]) => status === "running")).toEqual([]);
    // The trace tree (S2-TRACE): a step's words go on with its tokens and cost, the waiting call keeps its row under the
    // step (not started, so no bar), and the wait for a person is its own row.
    const head = (words: string) => words.split(" · ").slice(0, 2).join(" · ");
    expect(waiting.filter(([, , status]) => status === "waiting").map(([kind, name, , words]) => [kind, name, kind === "step" ? head(words!) : words])).toEqual([
      ["run", runId, "Waiting for you · still open"], ["step", "assist", "Waiting for you · still open"],
      ["tool", "write_file", "Waiting for you · still open · destructive"], ["wait", "write_file", "write_file in Assist · still open"]
    ]);
    await evidence(page, "trace-waiting");

    // The drawer stays open: approving moves the header, and the drawer reads the trace again each time it moves.
    await resolveFirst(dev, runId, { decision: "approve" });
    await waitForRunStatus(page, "succeeded", 30_000);
    await expect.poll(async () => (await shownRows(page))[0]?.slice(0, 3), { timeout: 15_000 }).toEqual(["run", runId, "succeeded"]);
    const done = await shownRows(page);
    expect(done[0]![3]).toMatch(/^Done · \d/);
    expect(done.filter(([, , status]) => status === "running" || status === "waiting")).toEqual([]);
    expect(done.filter(([kind]) => kind === "tool").map(([, name, status]) => `${name}:${status}`)).toContain("write_file:succeeded");
    expect(done.filter(([kind, name]) => kind === "step" && name === "assist").map(([, , status]) => status)).toEqual(["succeeded"]);
    await expect.poll(() => railRun.getAttribute("data-status"), { timeout: 15_000 }).toBe("succeeded");
    await evidence(page, "trace-followed");
    await page.locator('[data-testid="map-timing-toggle"]').click(); // [Map | Timing] back to the map (S2-TRACE)
    await finish(watched, page);
  }, 180_000);

  it("the trace says what the header says: the worker killed while write_file waits leaves the run and its step Interrupted, nothing " +
    "Running; after Continue (a new attempt) and approve the Run row says Done and the killed attempt's step stays Interrupted", async () => {
    const { watched, page } = await openPage(dev);
    await openEntry(page, "support-tools");
    await startRun(page, { ...NOTE, file: "trace-honesty.txt" });
    await waitForRunStatus(page, "waiting");
    const runId = runIdOf(page);
    const killed = (await dev.api("/studio/v1/info")).worker.pid;
    process.kill(killed, "SIGKILL");
    await waitForRunStatus(page, "interrupted");
    const interrupted = await traceRows(page);
    expect(interrupted[0]).toEqual(["run", runId, "interrupted", "Interrupted · no end recorded"]);
    expect(interrupted.filter(([, , status]) => status === "running")).toEqual([]);
    expect(interrupted.filter(([kind, name]) => kind === "step" && name === "assist").map(([, , status, words]) => [status, words!.split(" · ").slice(0, 2).join(" · ")]))
      .toEqual([["interrupted", "Interrupted · no end recorded"]]);
    await evidence(page, "trace-interrupted");
    await page.locator('[data-testid="map-timing-toggle"]').click(); // [Map | Timing] back to the map (S2-TRACE)

    await expect.poll(async () => {
      const worker = (await dev.api("/studio/v1/info")).worker;
      return worker.state === "ready" && worker.pid !== killed;
    }, { timeout: 15_000 }).toBe(true);
    expect(await page.locator(S.runAction).innerText()).toBe("Continue");
    await page.locator(S.runAction).click();
    await page.getByTestId("continue-again-confirm").click(); // the step that was at work runs again (run/ContinueAgain.tsx)
    const pending = async () => (await dev.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).interrupts
      .filter((item: { status: string }) => item.status === "pending") as Array<{ id: string }>;
    await expect.poll(async () => (await pending()).length, { timeout: 15_000 }).toBe(1);
    await dev.api(`/studio/v1/interrupts/${encodeURIComponent((await pending())[0]!.id)}/resolve`, { decision: "approve" });
    await waitForRunStatus(page, "succeeded", 30_000);
    const done = await traceRows(page);
    expect(done[0]!.slice(0, 3)).toEqual(["run", runId, "succeeded"]);
    expect(done[0]![3]).toMatch(/^Done · \d/);
    expect(done.filter(([, , status]) => status === "running")).toEqual([]);
    expect(done.filter(([kind, name]) => kind === "step" && name === "assist").map(([, , status]) => status)).toEqual(["interrupted", "succeeded"]);
    await evidence(page, "trace-continued");
    await page.locator('[data-testid="map-timing-toggle"]').click(); // [Map | Timing] back to the map (S2-TRACE)
    await finish(watched, page);
  }, 180_000);

  it("fake detector (function model, deterministic): on --content-lane=off Calls lists the same calls with no prompt, text or arguments, " +
    "and no text streams", async () => {
    const { watched, page } = await openPage(off);
    await openEntry(page, "support-tools");
    await startRun(page, NOTE);
    await waitForRunStatus(page, "waiting");
    await openCalls(page, "assist");
    await page.waitForSelector('[data-testid="calls-lane-off"]');
    await resolveFirst(off, runIdOf(page), { decision: "approve" });
    await waitForRunStatus(page, "succeeded", 30_000);
    await expect.poll(() => page.locator(S.call("model")).count(), { timeout: 15_000 }).toBe(2);
    expect(await page.locator(S.callStreaming).count()).toBe(0);
    const first = page.locator(S.call("model")).first();
    await first.locator('[data-testid="call-head"]').click();
    expect(await first.locator('[data-testid="call-body"]').textContent()).toContain("Its prompt and reply were not kept (content lane off).");
    expect(await page.locator(S.nodeCalls).textContent()).not.toContain(PROMPT_MARKER);
    const write = page.locator(S.call("tool"));
    await write.locator('[data-testid="call-head"]').click();
    expect(await write.locator('[data-testid="call-arguments"]').textContent()).toContain("Not kept");
    await finish(watched, page);
  }, 180_000);
});
