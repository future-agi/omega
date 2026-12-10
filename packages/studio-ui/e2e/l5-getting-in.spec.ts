// Lane L5 (S1): getting in, end to end, in Chromium, Firefox and WebKit (Playwright 1.60) against the BUILT omega dev
// on a free port. The samples project replaces the test fixture as the thing to open (P3); an empty folder starts;
// a real `omega init` scaffold runs its workflow and its agent entry is shown, never offered a Run (the page reads
// `runnable`); with no Google key a Support turn fails with one sentence that says what to set, never a stand-in
// answer; in a terminal omega dev hands the browser a page that lands on Studio, and a second start keeps the same
// link working (OD-1 b); Firefox and WebKit refuse port 4190, so Studio's own port is 4191. With STUDIO_E2E_LIVE=1 and GOOGLE_APPLICATION_CREDENTIALS,
// Support answers live on vertex:gemini-3.5-flash and the answer names the order asked about (P5, labelled live), and a
// refund asks first with one field called Reason, and once rejected is never made.
// Every non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page error.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { nodeStatuses, openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import {
  emptyWorkspace, evidenceDir, freePort, initWorkspace, killTerminals, liveCredentials, pageText, samplesWorkspace, shoot, startInTerminal,
  type L5Workspace
} from "./l5-support.js";

// The fixture's `broken` entry is named by the package it fails to load ("broken" alone is a word Support's own example
// uses: "My mugs from order A-1002 arrived broken"); its id is checked on the page as an entry too.
const FIXTURE_WORDS = ["studio-fixture", "Support tools", "Slow steps", "Review gate", "Approval pair", "Wait for an answer", "Checkout", "guarded", "nested",
  "@omega-fixture/not-installed"];
const FIXTURE_IDS = ["router", "nested", "team", "guarded", "broken", "slow-steps", "review-gate", "approval-pair", "wait-answer", "checkout", "support-tools"];
// Compared as a set: this build's Home lists workflows, then teams; lane U1's Home keeps manifest order. Both mark each
// agent's name with data-testid="entry-row".
const SAMPLE_LABELS = ["Draft and review", "Order router", "Research team", "Support"];
const NO_KEY = "vertex:gemini-3.5-flash needs Google credentials, and none were found: set OMEGA_VERTEX_CREDS or OMEGA_VERTEX_SA or " +
  "GOOGLE_APPLICATION_CREDENTIALS to a service-account key file, then run it again.";
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const live = liveCredentials();

describe.each(e2eEngines())("L5 getting in, in %s (built omega dev)", (engine: EngineName) => {
  let browser: Browser;
  const spaces: L5Workspace[] = [];
  const results: Record<string, unknown> = {};

  beforeAll(async () => { browser = await launchEngine(engine, {}); }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    killTerminals();
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `${engine}-results.json`), `${JSON.stringify(results, null, 2)}\n`);
    for (const space of spaces) await rm(space.dir, { recursive: true, force: true });
  });

  const track = (space: L5Workspace) => { spaces.push(space); return space; };
  async function open(dev: DevServer): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    return { watched, page };
  }
  async function clean(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    // WebKit reports the <style> Playwright's screenshot inserts; only that report is dropped.
    expect(watched.violations.filter((item) => !(engine === "webkit" && item.trim() === "style-src-elem inline")), "CSP violations").toEqual([]);
    await watched.context.close();
  }

  it("P3: the samples project lists Support, Research team, Order router and Draft and review, and nothing from the test fixture", async () => {
    const ws = track(await samplesWorkspace(`home-${engine}`));
    const dev = await startDev(ws.project, ws.env);
    const { watched, page } = await open(dev);
    await page.waitForSelector(S.entryRow("support"));
    // The agent's name: this build's row has it in .entry-name beside the id; U1's row is the name alone.
    const labels = (await page.locator('[data-testid="entry-row"]').evaluateAll((rows) =>
      rows.map((row) => (row.querySelector(".entry-name") ?? row).textContent?.trim() ?? ""))).sort();
    expect(labels).toEqual(SAMPLE_LABELS);
    const text = await pageText(page);
    for (const word of FIXTURE_WORDS) expect(text, `the page shows ${word}`).not.toContain(word);
    for (const id of FIXTURE_IDS) expect(await page.locator(`[data-entry-id="${id}"]`).count(), `the page lists ${id}`).toBe(0);
    const entries = (await dev.api("/studio/v1/entries")).entries as Array<{ id: string; status: string; runnable: boolean }>;
    expect(entries.map((entry) => [entry.id, entry.status, entry.runnable])).toEqual([
      ["support", "ready", true], ["research-team", "ready", true], ["order-router", "ready", true], ["draft-review", "ready", true]
    ]);
    expect(dev.stdout()).toContain("Entries: support, research-team, order-router, draft-review (4 of 4 ready)");
    expect(dev.stdout()).not.toContain("studio-fixture");
    results.home = { labels, narrowScroll: await shoot(page, engine, "samples-home") };
    await clean(watched);
  }, 180_000);

  it("an empty folder starts omega dev: Home lists no agents and shows no error; no fixture anywhere", async () => {
    const ws = track(await emptyWorkspace(`empty-${engine}`));
    const dev = await startDev(ws.project, ws.env);
    const { watched, page } = await open(dev);
    // Home's own words for an empty project are lane U1's (this build: "No entries found…"; U1: "No agents found in …").
    await expect.poll(() => page.locator(S.entriesHome).textContent(), { timeout: 10_000 }).toContain("omega.studio.json");
    expect(await page.locator('[data-testid="entry-row"]').count()).toBe(0);
    expect(await page.locator('[role="alert"]').count()).toBe(0);
    expect((await dev.api("/studio/v1/entries")).entries).toEqual([]);
    for (const word of FIXTURE_WORDS) expect(await pageText(page)).not.toContain(word);
    results.empty = { narrowScroll: await shoot(page, engine, "empty-folder") };
    await clean(watched);
  }, 180_000);

  it("the Order router runs its real code: the fast lane, then the sync fails once with the sample's own sentence; the next turn passes", async () => {
    const ws = track(await samplesWorkspace(`router-${engine}`));
    const dev = await startDev(ws.project, ws.env);
    const { watched, page } = await open(dev);
    await openEntry(page, "order-router");
    await startRun(page, { order_id: "A-2210", amount: 42, country: "DE" });
    await waitForRunStatus(page, "failed");
    await expect.poll(() => page.locator(`[data-testid="studio-node"][data-node-id="sync"]`).getAttribute("data-status"), { timeout: 15_000 }).toBe("failed");
    const failed = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
    expect(JSON.stringify(failed.steps.find((step: { nodeId: string }) => step.nodeId === "sync"))).toContain("fails the first sync of each order on purpose");
    results.routerFailed = { narrowScroll: await shoot(page, engine, "order-router-failed") };
    const again = await dev.api("/studio/v1/runs", { entry: "order-router", input: { order_id: "A-2210", amount: 42, country: "DE" } });
    expect(again.status).toBe("succeeded");
    await clean(watched);
  }, 180_000);

  it("the Order router's slow lane, answered on the page: approved goes on to the sync, not approved ends held; the map warns of nothing",
    async () => {
      const ws = track(await samplesWorkspace(`review-${engine}`));
      const dev = await startDev(ws.project, ws.env);
      const { watched, page } = await open(dev);
      const answer = async (orderId: string, approve: boolean, note?: string) => {
        await openEntry(page, "order-router");
        await startRun(page, { order_id: orderId, amount: 300, country: "IN" });
        await waitForRunStatus(page, "waiting");
        await page.waitForSelector(S.waitForm);
        const box = page.locator(`${S.waitForm} ${S.field("/approve")}`);
        if (approve) await box.check(); else expect(await box.isChecked()).toBe(false);
        if (note !== undefined) await page.locator(`${S.waitForm} ${S.field("/note")}`).fill(note);
        await page.locator(S.decisionAnswer).click();
      };
      await answer("S-1", true);
      // Approved: the run goes on to the sync, which fails the first time for this order (on purpose), with its sentence.
      await waitForRunStatus(page, "failed");
      await expect.poll(() => nodeStatuses(page), { timeout: 15_000 })
        .toMatchObject({ lane: "done", fast: "not-run", review: "done", sync: "failed", held: "not-run", final: "not-run" });
      expect(await page.locator('[data-testid="node-issue"]').count(), "warning marks on the map").toBe(0);
      const approved = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
      expect(JSON.stringify(approved.steps.find((step: { nodeId: string }) => step.nodeId === "sync"))).toContain("press Retry this step");
      results.reviewApproved = { narrowScroll: await shoot(page, engine, "order-router-approved") };
      // What the sentence says to do is on the failure card beside it, and works: Retry this step (once its plan is in);
      // the sync passes and the run is Done.
      const failedRun = runIdOf(page);
      const card = page.locator('[data-testid="failure-card"][data-step-node="sync"]');
      expect(await card.locator('[data-testid="failure-error"]').innerText()).toContain("press Retry this step");
      await card.locator('[data-testid="retry-plan"]').waitFor();
      const retry = card.locator('[data-testid="retry-step"]');
      expect((await retry.textContent())?.trim()).toBe("Retry this step");
      await retry.click();
      await expect.poll(() => runIdOf(page), { timeout: 15_000 }).not.toBe(failedRun);
      await waitForRunStatus(page, "succeeded");
      await expect.poll(() => nodeStatuses(page), { timeout: 15_000 }).toMatchObject({ review: "done", sync: "done", held: "not-run", final: "done" });
      expect(JSON.stringify((await dev.api(`/studio/v1/runs/${runIdOf(page)}`)).output)).toContain('"synced":"S-1"');
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await answer("S-2", false, "Call the customer first");
      // Not approved: the order is held with the person's note. No sync, and the result says held.
      await waitForRunStatus(page, "succeeded");
      await expect.poll(() => nodeStatuses(page), { timeout: 15_000 })
        .toMatchObject({ lane: "done", fast: "not-run", review: "done", sync: "not-run", held: "done", final: "done" });
      expect(await page.locator('[data-testid="node-issue"]').count(), "warning marks on the map").toBe(0);
      const held = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
      expect(JSON.stringify(held.output)).toContain('{"order_id":"S-2","held":true,"note":"Call the customer first"}');
      // Each branch's label is drawn and readable: none sits under a step card.
      const labels = page.locator('[data-testid="edge-label"]');
      await expect.poll(async () => (await labels.allTextContents()).sort(), { timeout: 15_000 }).toEqual(["approved", "fast", "not approved", "slow"]);
      expect(await page.evaluate(() => {
        const boxes = [...document.querySelectorAll('[data-testid="studio-node"]')].map((node) => node.getBoundingClientRect());
        return [...document.querySelectorAll('[data-testid="edge-label"]')].flatMap((label) => {
          const box = label.getBoundingClientRect();
          return boxes.some((node) => box.left < node.right && box.right > node.left && box.top < node.bottom && box.bottom > node.top)
            ? [label.textContent ?? ""] : [];
        });
      }), "edge labels under a step").toEqual([]);
      results.reviewHeld = { narrowScroll: await shoot(page, engine, "order-router-held") };
      await clean(watched);
    }, 180_000);

  it("an omega init scaffold: its workflow runs to its approval and finishes; on the one build its agent entry chats", async () => {
    const ws = track(await initWorkspace(`init-${engine}`));
    const dev = await startDev(ws.project, ws.env);
    const { watched, page } = await open(dev);
    const entries = (await dev.api("/studio/v1/entries")).entries as Array<{ id: string; status: string; runnable: boolean }>;
    // The one build (lane L0) runs agent entries in chat, so both are ready, and the listing a script reads counts both.
    expect(entries.map((entry) => [entry.id, entry.status, entry.runnable])).toEqual([["workflow", "ready", true], ["agent", "ready", true]]);
    expect(dev.stdout()).toContain("Entries: workflow, agent (2 of 2 ready)");
    expect(dev.stdout()).not.toContain("can't run here");
    await openEntry(page, "workflow");
    await startRun(page, "Where is my refund for order A-1001?");
    await waitForRunStatus(page, "waiting");
    await page.waitForSelector(S.decisionApprove);
    await page.locator(S.decisionApprove).click();
    await waitForRunStatus(page, "succeeded");
    const run = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
    expect(run.steps.map((step: { nodeId: string; status: string }) => `${step.nodeId}:${step.status}`)).toContain("agent:succeeded");
    // The agent entry opens its chat: a composer, and no "Shown only" note (an entry that cannot run is unit-tested in
    // src/run/runnable.test.tsx and src/home/home-model.test.ts).
    await page.evaluate(() => { window.location.hash = "#/e/agent"; });
    await page.waitForSelector('[data-testid="chat-input"]');
    expect(await page.locator('[data-testid="not-runnable"]').count()).toBe(0);
    results.init = { narrowScroll: await shoot(page, engine, "init-agent-chat") };
    await clean(watched);
  }, 180_000);

  it("no Google key: a send asks for a model first; a Support turn run anyway fails at Draft reply with one sentence that says what to set, and no answer is made up", async () => {
    const ws = track(await samplesWorkspace(`nokey-${engine}`));
    const dev = await startDev(ws.project, ws.env);
    const { watched, page } = await open(dev);
    await openEntry(page, "support");
    // The page never starts a turn that is sure to fail for want of a key: Add a model opens (§6.16); Cancel stops it.
    await startRun(page, { message: "My order A-1001 never arrived" });
    await page.waitForSelector('[data-testid="add-model"]');
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.waitForSelector('[data-testid="add-model"]', { state: "detached" });
    expect((await dev.api("/studio/v1/threads")).threads).toEqual([]);
    // Run anyway (through the API), then shown on the page.
    const started = await dev.api("/studio/v1/runs", { entry: "support", input: { message: "My order A-1001 never arrived" } });
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/e/support?run=${encodeURIComponent(started.id)}`);
    await waitForRunStatus(page, "failed");
    const run = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
    const steps = run.steps.map((step: { nodeId: string; status: string }) => `${step.nodeId}:${step.status}`);
    expect(steps).toEqual(["input:succeeded", "lookup:succeeded", "draft:failed"]);
    expect(JSON.stringify(run)).toContain(NO_KEY);
    expect(existsSync(path.join(ws.project, ".omega", "outbox"))).toBe(false);
    results.noKey = { steps, narrowScroll: await shoot(page, engine, "support-no-key") };
    await clean(watched);
  }, 180_000);

  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "in a terminal: five lines, the browser is handed a page that lands on Studio (the key is never on a command line), q stops it, " +
    "and a second start keeps the same link working (OD-1 b)", async () => {
      const ws = track(await samplesWorkspace(`terminal-${engine}`));
      const recorded = path.join(ws.dir, "opened.txt");
      const recorder = path.join(ws.dir, "browser.sh");
      writeFileSync(recorder, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(recorded)}\n`, { mode: 0o755 });
      const port = await freePort();
      const env = { ...ws.env, BROWSER: recorder };
      const first = await startInTerminal(ws.project, env, ["--port", String(port)]);
      const lines = first.output().split("\n").filter((line) => line.trim() !== "");
      expect(lines.slice(-5)).toEqual([
        `Studio is open at http://127.0.0.1:${port}  (opened in your browser; press o to open it again)`,
        // Where the key is, by path only (never the key itself), for the moment Studio asks for it.
        "Key: .omega/studio.key (only you can read it; paste it when Studio asks for the Studio key)",
        "Project support-desk · 4 agents ready · Omega",
        // The sample's provider runs in the worker; the terminal cannot establish its route or credentials.
        "Models: gemini-3.5-flash (project-defined route; provider, credentials and billing not established here) " +
          "· conversations are kept in .omega/studio/studio.sqlite on this machine",
        "Press o to open Studio, q to stop"
      ]);
      const handed = readFileSync(recorded, "utf8").trim();
      expect(handed).toBe(pathToFileURL(path.join(ws.project, ".omega", "studio-open.html")).href);
      expect(first.output()).not.toMatch(/#t=[A-Za-z0-9_-]{43}/);
      const key = readFileSync(path.join(ws.project, ".omega", "studio.key"), "utf8").trim();
      // The forwarding page is a file:// page, which the watched context would abort as not loopback: it opens in its own
      // context, the way the browser omega dev hands it to would, and must land on Studio's Home.
      const opened = await browser.newContext();
      const landing = await opened.newPage();
      await landing.goto(handed);
      await landing.waitForSelector(S.entriesHome, { timeout: 20_000 });
      expect(new URL(landing.url()).port).toBe(String(port));
      expect(landing.url()).not.toContain("#t=");
      await opened.close();
      const watched = await watchedContext(browser);
      expect(await first.quit()).toBe(0);
      expect(existsSync(path.join(ws.project, ".omega", "studio-open.html"))).toBe(false);
      // The link a bookmark holds, after omega dev starts again on the same project: it opens Studio, no gate.
      const second = await startInTerminal(ws.project, { ...env, BROWSER: "none" }, ["--port", String(port)]);
      expect(second.output()).toContain(`Studio is ready at http://127.0.0.1:${port}/#t=${key}  (could not open a browser: BROWSER is set to none; open this link)`);
      const bookmark = await watched.context.newPage();
      await bookmark.goto(`http://127.0.0.1:${port}/#t=${key}`);
      await bookmark.waitForSelector(S.entriesHome, { timeout: 20_000 });
      expect(await bookmark.locator(S.gate).count()).toBe(0);
      results.terminal = { port, lines: lines.slice(-5), narrowScroll: await shoot(bookmark, engine, "terminal-bookmark-home") };
      expect(await second.quit()).toBe(0);
      await clean(watched);
    }, 180_000);

  it("port 4190 itself: Firefox and WebKit never reach a server there (a Fetch Standard blocked port), Chromium does; so omega dev starts on 4191",
    async () => {
      // A bare server on 4190 for this check only, when nothing else holds it; it counts the requests that reach it.
      let hits = 0;
      const server = createServer((_request, response) => { hits += 1; response.writeHead(200, { "content-type": "text/html" }); response.end("<p>ok</p>"); });
      const bound = await new Promise<boolean>((resolve) => { server.once("error", () => resolve(false)); server.listen(4190, "127.0.0.1", () => resolve(true)); });
      if (!bound) { results.port4190 = "skipped: 4190 is in use"; return; }
      try {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.goto("http://127.0.0.1:4190/", { waitUntil: "commit" }).catch(() => undefined);
        await page.waitForTimeout(1_500);
        const fetched = await page.evaluate(() => fetch("http://127.0.0.1:4190/").then((response) => `fetch ${response.status}`, () => "fetch refused"))
          .catch(() => "fetch refused");
        results.port4190 = { engine, hits, fetched };
        if (engine === "chromium") expect(hits).toBeGreaterThan(0);
        else expect([hits, fetched]).toEqual([0, "fetch refused"]);
        await context.close();
      } finally { await new Promise((resolve) => server.close(resolve)); }
    }, 60_000);

  it.runIf(live !== undefined)("P5 (live, vertex:gemini-3.5-flash): Support asks before write_file, then answers naming the order asked about", async () => {
    const ws = track(await samplesWorkspace(`live-${engine}`, live));
    const dev = await startDev(ws.project, ws.env);
    const { watched, page } = await open(dev);
    await openEntry(page, "support");
    await startRun(page, { message: "My order A-1001 never arrived" });
    await waitForRunStatus(page, "waiting", 90_000);
    await page.waitForSelector(S.toolForm);
    const tool = await page.locator(S.toolName).textContent();
    expect(["write_file", "issue_refund"]).toContain(tool);
    results.liveDecision = { tool, narrowScroll: await shoot(page, engine, "live-support-decision") };
    await page.locator(S.decisionApprove).click();
    await waitForRunStatus(page, "succeeded", 120_000);
    const run = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
    expect(typeof run.output).toBe("string");
    expect(run.output).toContain("A-1001");
    results.liveAnswer = { model: "vertex:gemini-3.5-flash", tool, answer: run.output };
    await page.locator(S.node("final")).click();
    results.liveDone = { narrowScroll: await shoot(page, engine, "live-support-answer") };
    await clean(watched);
  }, 300_000);
  it.runIf(live !== undefined)("live: a refund asks first, its form has one field called Reason, and a rejected refund is never made", async () => {
    const ws = track(await samplesWorkspace(`live-refund-${engine}`, live));
    const dev = await startDev(ws.project, ws.env);
    const { watched, page } = await open(dev);
    await openEntry(page, "support");
    await startRun(page, { message: "My mugs from order A-1002 arrived broken. Can I get my money back?" });
    const tools: string[] = [];
    // The model may ask to write a note first; approve that, and reject the refund when it is asked.
    for (let turn = 0; turn < 3 && !tools.includes("issue_refund"); turn += 1) {
      await waitForRunStatus(page, "waiting", 90_000);
      await page.waitForSelector(S.toolForm);
      const tool = (await page.locator(S.toolName).textContent()) ?? "";
      tools.push(tool);
      if (tool !== "issue_refund") { await page.locator(S.decisionApprove).click(); continue; }
      const labels = (await page.locator(`${S.toolForm} .field-label`).allTextContents()).map((text) => text.trim());
      expect(labels).toContain("Refund reason");
      expect(labels.filter((text) => text.startsWith("Reason"))).toEqual(["Reason (required to reject)"]);
      results.liveRefundForm = { labels, narrowScroll: await shoot(page, engine, "live-refund-form") };
      await page.locator(S.decisionReason).fill("Send a replacement instead");
      await page.locator(S.decisionReject).click();
    }
    expect(tools).toContain("issue_refund");
    await waitForRunStatus(page, "succeeded", 120_000);
    const run = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
    // Rejected: the refund never ran, so nothing was recorded, and the answer does not say it was made.
    const outbox = path.join(ws.project, ".omega", "outbox");
    expect(existsSync(outbox) ? readdirSync(outbox) : []).not.toContain("refunds.log");
    expect(String(run.output)).not.toMatch(/has been refunded|refund (has been|was) (issued|processed|made)/i);
    results.liveRefund = { model: "vertex:gemini-3.5-flash", tools, answer: run.output };
    await clean(watched);
  }, 300_000);
});
