// W6: decisions, receipts and breakpoints on Omega Studio's page, end to end, in Chromium, Firefox and WebKit
// (Playwright 1.60.0) against the BUILT `omega dev` (its worker runs the fixture project's code). Scripted
// (deterministic): `approval-pair` and `wait-answer` call no model (settle_order is a fixture tool that moves
// nothing), and `router`'s function model answers {"route":"fast"} after 1.5 s. Every non-loopback request is
// aborted and recorded (there must be none), and so is every CSP violation and page error. The fake detectors:
// two concurrent API decisions give one 200 and one 409 naming the winner's receipt, and changing one stored
// receipt row (its receipt, or its audit record's resource mid-chain or on the newest receipt) so that its own
// record fails makes verify and the audit trail drawer report the break at exactly that receipt, while a row nothing
// can read is one chain-level banner, between the receipts on either side, that marks no receipt.

import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus, turnAction } from "../src/testing/page-objects.js";
import {
  artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, settledLook, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const QUESTION = { question: "Which lane?" };
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";

interface Answer { readonly status: number; readonly body: any; readonly headers: Headers }

async function request(dev: DevServer, method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(dev.url + route, {
    method, headers: { authorization: `Bearer ${dev.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

describe.each(e2eEngines())("W6 decisions, receipts and breakpoints in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`decisions-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    // Kill this block's omega dev before awaiting anything: a hook that times out must not kill the next block's.
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(): Promise<{ watched: WatchedContext; page: Page; resolves: string[] }> {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    const resolves: string[] = [];
    page.on("response", (response) => { if (/\/resolve$/.test(new URL(response.url()).pathname)) resolves.push(String(response.status())); });
    await page.goto(dev.link);
    await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
    return { watched, page, resolves };
  }

  /** Decisions (approvals and waits) the server says are pending now: what the header must count. */
  async function pendingDecisions(): Promise<number> {
    const list = (await request(dev, "GET", "/studio/v1/interrupts")).body.interrupts as Array<{ kind: string }>;
    return list.filter((item) => item.kind !== "breakpoint").length;
  }

  /**
   * The question the run asks now at the step of `before`. A run asks what still waits again, under a new id, each time another
   * of its questions is answered: the id read before that answer decides nothing any more (409).
   */
  async function askedAgain(runId: string, before: { id: string; nodeId: string }): Promise<{ id: string; nodeId: string }> {
    let now: { id: string; nodeId: string } | undefined;
    await expect.poll(async () => {
      const list = (await request(dev, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts as { id: string; nodeId: string }[];
      now = list.find((item) => item.nodeId === before.nodeId && item.id !== before.id);
      return now !== undefined;
    }, { timeout: 15_000 }).toBe(true);
    return now!;
  }

  async function finish(watched: WatchedContext, page: Page): Promise<void> {
    const waiting = await pendingDecisions();
    await expect.poll(() => calmViolations(page, waiting), { timeout: 15_000 }).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  async function axeBothThemes(page: Page, where: string): Promise<void> {
    for (const theme of ["light", "dark"] as const) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = await page.evaluate(() => document.documentElement.dataset.theme ?? "");
        if (before === theme) break;
        await page.locator(S.themeToggle).click();
        await page.waitForFunction((prev) => (document.documentElement.dataset.theme ?? "") !== prev, before);
      }
      await settledLook(page);
      await page.evaluate(AXE);
      const found = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
        const result = await axe.run(document, { resultTypes: ["violations"] });
        return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
          .map((item) => `${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
      });
      expect(found, `axe on ${where} (${theme})`).toEqual([]);
    }
  }

  const badge = (page: Page) => page.locator(S.waitingBadge).textContent();
  const decision = (page: Page) => page.locator(S.decision);

  it("approval-pair: the badge shows 2; approving one with a reason resolves only it; a reject needs a reason and fails the run with it", async () => {
    const { watched, page, resolves } = await openPage();
    await openEntry(page, "approval-pair");
    await startRun(page, { order: "A-1" });
    await waitForRunStatus(page, "waiting");
    await page.waitForSelector(S.waitingBadge);
    const before = await pendingDecisions();
    expect(before, "a fresh omega dev: only this run's two approvals wait").toBe(2);
    await expect.poll(() => badge(page), { timeout: 15_000 }).toBe(`${before} waiting for you`);
    // Both decisions sit in the story: one open card (one filled button) and "Also waiting for you" for the other.
    await page.waitForSelector(S.decision);
    await page.waitForSelector(S.decisionChoice);
    expect(await page.locator(`${S.decision} ${S.decisionApprove}`).count()).toBe(1);
    expect(await page.locator(S.decisionChoice).count()).toBe(1);
    expect(await calmViolations(page, before)).toEqual([]);
    await axeBothThemes(page, "the decision card");
    const runId = runIdOf(page);
    const listed = (await request(dev, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts;
    expect(listed.map((item: { nodeId: string; status: string }) => [item.nodeId, item.status]).sort())
      .toEqual([["discount", "pending"], ["refund", "pending"]]);
    const refund = listed.find((item: { nodeId: string }) => item.nodeId === "refund");
    // Approve refund, with a reason: only refund is decided.
    const choice = page.locator(`${S.decisionChoice}[data-interrupt-id="${refund.id}"]`);
    if (await choice.count() > 0) await choice.click();
    await page.waitForSelector(`${S.decision}[data-interrupt-id="${refund.id}"] ${S.decisionApprove}`);
    await page.locator(S.decisionReason).fill("Checked the order");
    await page.locator(S.decisionApprove).click();
    await expect.poll(() => badge(page), { timeout: 20_000 }).toBe(`${before - 1} waiting for you`);
    // The run asks for discount again: the first request is withdrawn, the new one waits, and nothing else was decided.
    const discount = await askedAgain(runId, listed.find((item: { nodeId: string }) => item.nodeId === "discount"));
    const after = (await request(dev, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}&status=all`)).body.interrupts;
    expect(after.map((item: { nodeId: string; status: string }) => [item.nodeId, item.status]).sort())
      .toEqual([["discount", "pending"], ["discount", "withdrawn"], ["refund", "resolved"]]);
    expect(after.find((item: { nodeId: string }) => item.nodeId === "refund").resolution).toMatchObject({ decision: "approve", reason: "Checked the order" });
    // Reject discount without a reason: refused on the page, nothing sent.
    await page.waitForSelector(`${S.decision}[data-interrupt-id="${discount.id}"]`);
    const sentBefore = resolves.length;
    await page.locator(S.decisionReject).click();
    await page.waitForSelector(S.decisionProblem);
    expect(await page.locator(S.decisionProblem).textContent()).toBe("Add a reason to reject.");
    expect(resolves.length).toBe(sentBefore);
    // With a reason the run fails with that reason.
    await page.locator(S.decisionReason).fill("Discount is too high");
    await page.locator(S.decisionReject).click();
    await waitForRunStatus(page, "failed", 30_000);
    await expect.poll(() => resolves).toEqual(["202", "202"]);
    const run = (await request(dev, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`)).body;
    expect(run.status).toBe("failed");
    // A rejected required approval fails the run at the gate itself: settle never runs, and the page says Rejected, by
    // whom and why, not a generic failure.
    expect(JSON.stringify(run.steps.filter((step: { nodeId: string }) => step.nodeId === "discount").at(-1))).toContain("was rejected: Discount is too high");
    expect(run.steps.some((step: { nodeId: string }) => step.nodeId === "settle")).toBe(false);
    const line = page.locator('[data-testid="run-line"][data-status="failed"]').last();
    await expect.poll(() => line.textContent(), { timeout: 15_000 }).toMatch(/^Rejected at .+ by you: Discount is too high/);
    // The picture is only an artifact. In WebKit, Playwright's screenshot briefly inserts <style>body {}</style> into the
    // page for animation sync, which this page's CSP rightly reports; skipping it there keeps the CSP check strict.
    if (engine !== "webkit") await page.screenshot({ path: path.join(artifactsDir(), `decisions-rejected-${engine}.png`), fullPage: true });
    await finish(watched, page);
  }, 180_000);

  it("an API race gives one 200 and one 409 naming the winner's receipt; a replayed key decides once; the page shows it decided (fake detector)",
    async () => {
    const started = await request(dev, "POST", "/studio/v1/runs", { entry: "approval-pair", input: { order: "A-2" } });
    expect(started.body.status).toBe("waiting");
    const runId = started.body.id as string;
    const listed = (await request(dev, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts;
    const refund = listed.find((item: { nodeId: string }) => item.nodeId === "refund");
    const resolvePath = (id: string) => `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`;
    const race = await Promise.all([
      request(dev, "POST", resolvePath(refund.id), { decision: "approve", reason: "first" }),
      request(dev, "POST", resolvePath(refund.id), { decision: "reject", reason: "second" })
    ]);
    expect(race.map((item) => item.status).sort()).toEqual([200, 409]);
    // Either request may win; the run must then follow the winner's decision (an approved refund lets it finish,
    // a rejected one fails it), never the order the test sent them in.
    const winnerDecision = race[0]!.status === 200 ? "approve" : "reject";
    const winner = race.find((item) => item.status === 200)!;
    const loser = race.find((item) => item.status === 409)!;
    expect(loser.body.error.code).toBe("interrupt_already_resolved");
    expect(loser.body.error.details.receiptId).toBe(winner.body.receipt.id);
    const refundReceipts = (await request(dev, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(refund.id)}`)).body.receipts;
    expect(refundReceipts.map((receipt: { id: string }) => receipt.id)).toEqual([winner.body.receipt.id]);
    const discount = await askedAgain(runId, listed.find((item: { nodeId: string }) => item.nodeId === "discount"));
    const key = { "idempotency-key": `w6-${engine}-replay` };
    const first = await request(dev, "POST", resolvePath(discount.id), { decision: "approve" }, key);
    const replay = await request(dev, "POST", resolvePath(discount.id), { decision: "approve" }, key);
    expect([first.status, replay.status]).toEqual([200, 200]);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.body.receipt.id).toBe(first.body.receipt.id);
    expect((await request(dev, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(discount.id)}`)).body.receipts).toHaveLength(1);
    expect(first.body.run.status).toBe(winnerDecision === "approve" ? "succeeded" : "failed");
    // On the page, each decision made elsewhere is its folded line in the story ("Approved by you · discount · 10:04"),
    // and links to its receipt in the audit trail (the run record).
    const { watched, page } = await openPage();
    await page.evaluate((id) => { window.location.hash = `#/e/approval-pair?run=${encodeURIComponent(id)}`; }, runId);
    const discountLine = page.locator(`${S.decided}[data-receipt-id="${first.body.receipt.id}"]`);
    await discountLine.waitFor();
    await page.locator(`${S.decided}[data-receipt-id="${winner.body.receipt.id}"]`).waitFor();
    expect(await page.locator(S.decided).count()).toBe(2);
    expect(await discountLine.locator("span").first().textContent()).toMatch(/^Approved by you · .+ · \d/);
    expect(await page.locator(`${S.decided}[data-receipt-id="${winner.body.receipt.id}"]`).count()).toBe(1);
    await discountLine.locator('[data-testid="decided-receipt"]').click();
    await page.waitForSelector(`${S.receipt}[data-receipt-id="${first.body.receipt.id}"][data-focused="true"]`);
    await page.waitForSelector(`${S.chainStatus}[data-ok="true"]`);
    await finish(watched, page);
  }, 120_000);

  it("approval-pair: Approve all 2 decides both approvals of a page-started run with one POST /interrupts/resolve and the run succeeds", async () => {
    const { watched, page, resolves } = await openPage();
    await openEntry(page, "approval-pair");
    await startRun(page, { order: "A-3" });
    await waitForRunStatus(page, "waiting");
    await page.waitForSelector(S.decision);
    const all = page.locator('[data-testid="decision-approve-all"]');
    await all.waitFor({ state: "visible", timeout: 15_000 });
    expect((await all.textContent())?.trim()).toBe("Approve all 2");
    const posts: string[] = [];
    page.on("request", (req) => { if (req.method() === "POST" && new URL(req.url()).pathname === "/studio/v1/interrupts/resolve") posts.push(req.url()); });
    await all.click();
    await waitForRunStatus(page, "succeeded", 30_000);
    expect(posts).toHaveLength(1);
    await expect.poll(() => resolves).toEqual(["202"]);
    // The batch was sent from this window: no card says another window decided.
    expect(await page.locator("body").innerText()).not.toContain("in another window");
    await finish(watched, page);
  }, 180_000);

  it("wait-answer: an answer that breaks the schema gets 422 and the form shows each path; a valid answer continues the run", async () => {
    const { watched, page, resolves } = await openPage();
    await openEntry(page, "wait-answer");
    await startRun(page, { customer: "C-7" });
    await waitForRunStatus(page, "waiting");
    await page.waitForSelector(S.waitForm);
    await page.waitForSelector(`${S.waitForm} ${S.field("/plan")}`);
    expect(await page.locator(`${S.waitForm} ${S.field("/plan")}`).count()).toBe(1);
    await page.locator(S.answerMode).click();
    await page.locator(S.answerRaw).fill(JSON.stringify({ plan: "gold", seats: 0 }));
    await page.locator(S.decisionAnswer).click();
    await page.waitForSelector(S.answerProblems);
    await expect.poll(() => resolves).toEqual(["422"]);
    const problems = await page.locator(`${S.answerProblems} li`).allTextContents();
    expect(problems.some((text) => text.startsWith("$.plan "))).toBe(true);
    expect(problems.some((text) => text.startsWith("$.seats "))).toBe(true);
    await page.locator(S.answerMode).click();
    await page.locator(`${S.waitForm} ${S.field("/plan")}`).selectOption({ label: "pro" });
    await page.locator(`${S.waitForm} ${S.field("/seats")}`).fill("3");
    await page.locator(S.decisionAnswer).click();
    await waitForRunStatus(page, "succeeded", 30_000);
    await expect.poll(() => resolves).toEqual(["422", "202"]);
    const run = (await request(dev, "GET", `/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`)).body;
    expect(JSON.stringify(run.output)).toContain('"plan":"pro"');
    await finish(watched, page);
  }, 120_000);

  it("before-dots include input; final pauses the run and Continue finishes it under the same run id", async () => {
    const { watched, page } = await openPage();
    await openEntry(page, "router");
    await page.locator(`${S.breakpointDot}[data-bp-node="input"][data-side="before"]`).waitFor({ state: "attached" });
    await page.locator(`${S.breakpointDot}[data-bp-node="final"][data-side="after"]`).waitFor({ state: "attached" });
    expect(await page.locator(`${S.breakpointRefusal}[data-bp-node="input"][data-side="before"]`).count()).toBe(0);
    expect(await page.locator(`${S.breakpointDot}[data-bp-node="input"][data-side="before"]`).count()).toBe(1);
    expect(await page.locator(`${S.breakpointDot}[data-bp-node="final"][data-side="after"]`).count()).toBe(1);
    const dot = page.locator(`${S.breakpointDot}[data-bp-node="final"][data-side="before"]`);
    await page.locator(S.node("final")).hover();
    await dot.click();
    await expect.poll(() => dot.getAttribute("data-on")).toBe("true");
    expect(await dot.getAttribute("title")).toContain("Saved for next run");
    expect(await dot.getAttribute("title")).not.toContain("Pausing");
    await startRun(page, QUESTION);
    await waitForRunStatus(page, "paused", 30_000);
    // The composer is the pause bar: where it paused, in the node's words, and Continue.
    await expect.poll(() => page.locator('[data-testid="composer-bar"][data-phase="paused"]').innerText()).toContain("Paused before Final");
    const runId = runIdOf(page);
    expect(await page.locator(S.runAction).textContent()).toBe("Continue");
    expect(await calmViolations(page)).toEqual([]);
    await page.locator(S.runAction).click();
    await waitForRunStatus(page, "succeeded", 30_000);
    expect(runIdOf(page)).toBe(runId);
    // The pause bar's Continue decided the pause: its interrupt is resolved by the Continue's receipt.
    const pause = (await request(dev, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}&status=all`)).body.interrupts;
    expect(pause).toHaveLength(1);
    expect(pause[0]).toMatchObject({ kind: "breakpoint", nodeId: "final", status: "resolved", resolution: { decision: "continue" } });
    const continued = (await request(dev, "GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`)).body.receipts;
    expect(continued.map((receipt: { action: string }) => receipt.action)).toEqual(["run.continue", "run.start"]);
    expect(pause[0].resolution.receiptId).toBe(continued[0].id);
    const refused = await request(dev, "PUT", `/studio/v1/runs/${encodeURIComponent(runId)}/breakpoints`, { before: ["final"] });
    expect(refused.status).toBe(409);
    const paused = await request(dev, "POST", "/studio/v1/runs", { entry: "router", input: QUESTION, breakpoints: { before: ["final"] } });
    const entry = await request(dev, "PUT", `/studio/v1/runs/${encodeURIComponent(paused.body.id)}/breakpoints`, { before: ["input"] });
    expect(entry.status).toBe(200);
    expect(entry.body.breakpoints).toEqual({ before: ["input"], after: [] });
    const terminal = await request(dev, "PUT", `/studio/v1/runs/${encodeURIComponent(paused.body.id)}/breakpoints`, { after: ["final"] });
    expect(terminal.status).toBe(200);
    expect(terminal.body.breakpoints).toEqual({ before: [], after: ["final"] });
    const unknown = await request(dev, "PUT", `/studio/v1/runs/${encodeURIComponent(paused.body.id)}/breakpoints`, { after: ["absent"] });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.code).toBe("breakpoint_unknown_node");
    await page.evaluate((id: string) => { window.location.hash = `#/e/router?run=${encodeURIComponent(id)}`; }, paused.body.id as string);
    await waitForRunStatus(page, "paused", 30_000);
    // The pause points shown are the run's own (here: pause after Final), read before a click edits them; two clicks on the
    // before-dot then put it on and take it off again, each accepted for this run's Continue.
    await expect.poll(() => page.locator(`${S.breakpointDot}[data-bp-node="final"][data-side="after"]`).getAttribute("data-on")).toBe("true");
    // A paused run accepts updates for Continue, without claiming an attempt is executing now.
    await dot.click();
    await expect.poll(() => page.getByRole("status").allTextContents()).toContain("Saved for next run · Accepted for this run’s Continue");
    const cleared = page.waitForResponse((res) =>
      res.request().method() === "PUT" && /\/studio\/v1\/runs\/[^/]+\/breakpoints(\?|$)/.test(res.url()) && res.ok());
    await dot.click();
    await (await cleared).finished();
    await expect.poll(() => dot.getAttribute("data-on")).toBe("false");
    await expect.poll(() => dot.getAttribute("title")).toContain("Accepted for this run’s Continue");
    const accepted = await request(dev, "GET", `/studio/v1/runs/${encodeURIComponent(paused.body.id)}/breakpoints`);
    expect(accepted.body).toMatchObject({ runId: paused.body.id, live: false, breakpoints: { before: [], after: ["final"] } });
    // Simulate the UI receiving these real API refusals while its last known run state is still paused.
    for (const response of [refused, unknown]) {
      const wasOn = await dot.getAttribute("data-on");
      let fulfilled = () => {};
      const answered = new Promise<void>((resolve) => { fulfilled = resolve; });
      await page.route("**/studio/v1/runs/*/breakpoints", async (route) => {
        await route.fulfill({ status: response.status, contentType: "application/json", body: JSON.stringify(response.body) });
        fulfilled();
      }, { times: 1 });
      await dot.click();
      await answered;
      await expect.poll(() => page.getByRole("status").allTextContents()).toContain("Saved for next run · Could not apply to this run");
      expect(await dot.getAttribute("data-on")).toBe(wasOn === "true" ? "false" : "true");
      expect(await dot.getAttribute("title")).not.toMatch(/Pausing|Applied to this run/);
    }
    const finalUpdate = page.waitForResponse((res) =>
      res.request().method() === "PUT" && /\/studio\/v1\/runs\/[^/]+\/breakpoints(\?|$)/.test(res.url()) && res.ok());
    await dot.click();
    await (await finalUpdate).finished();
    await expect.poll(() => page.getByRole("status").allTextContents()).toContain("Saved for next run · Accepted for this run’s Continue");
    await finish(watched, page);
  }, 120_000);

  it("a renamed resource on one stored row, mid-chain or newest, marks that receipt; a row nothing can read is one banner and no mark (fake detector)",
    async () => {
      const started = await request(dev, "POST", "/studio/v1/runs", { entry: "approval-pair", input: { order: "A-4" } });
      const runId = started.body.id as string;
      const [one, two] = (await request(dev, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts;
      const approve = async (id: string) =>
        expect((await request(dev, "POST", `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, { decision: "approve" })).status).toBe(200);
      await approve(one.id);
      await approve((await askedAgain(runId, two)).id);
      const all = (await request(dev, "GET", "/studio/v1/receipts")).body;
      const [newest, middle] = (await request(dev, "GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`)).body.receipts;
      expect(newest.seq).toBe(all.total);
      expect((await request(dev, "POST", "/studio/v1/receipts/verify")).body).toMatchObject({ ok: true, length: all.total });
      const audit = path.join(ws.project, ".omega", "studio", "studio-audit.sqlite");
      const editRow = (receiptId: string, edit: string): (() => void) => {
        const db = new DatabaseSync(audit);
        try {
          const row = db.prepare("SELECT entry_id, authorization_json FROM omega_audit_log WHERE json_extract(authorization_json, '$.authorizationId') = ?")
            .get(receiptId) as { entry_id: string; authorization_json: string };
          expect(Number(db.prepare(`UPDATE omega_audit_log SET authorization_json = ${edit} WHERE entry_id = ?`).run(row.entry_id).changes)).toBe(1);
          return () => {
            const again = new DatabaseSync(audit);
            try { again.prepare("UPDATE omega_audit_log SET authorization_json = ? WHERE entry_id = ?").run(row.authorization_json, row.entry_id); }
            finally { again.close(); }
          };
        } finally { db.close(); }
      };
      const renamed = "json_set(authorization_json, '$.resource', 'x.interrupt')";
      const cases = [
        { what: "resource renamed mid-chain", target: middle, edit: renamed, reason: "envelope_mismatch", named: true },
        { what: "resource renamed on the newest receipt", target: newest, edit: renamed, reason: "envelope_mismatch", named: true },
        // Ambiguous: nothing in the row says which receipt it was, so the chain breaks between the one before it and it.
        { what: "a row nothing can read", target: middle, edit: "'{not json'", reason: "unreadable", named: false }
      ];
      const { watched, page } = await openPage();
      await page.evaluate((id) => { window.location.hash = `#/e/approval-pair?run=${encodeURIComponent(id)}`; }, runId);
      await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"] ${S.turnMenu}`);
      for (const { what, target, edit, reason, named } of cases) {
        const restore = editRow(target.id, edit);
        try {
          expect.soft((await request(dev, "POST", "/studio/v1/receipts/verify")).body, what).toMatchObject(named
            ? { ok: false, length: all.total, break: { scope: "receipt", seq: target.seq, receiptId: target.id, reason } }
            : { ok: false, length: all.total, break: { scope: "chain", afterSeq: target.seq - 1, receiptId: null, reason } });
          await turnAction(page, "record");
          await page.waitForSelector(S.chainStatus);
          expect.soft(await page.locator(S.chainStatus).getAttribute("data-ok"), what).toBe("false");
          expect.soft(await page.locator(S.chainStatus).getAttribute("data-scope"), what).toBe(named ? "receipt" : "chain");
          expect.soft(await page.locator(S.chainStatus).textContent(), what).toContain(named
            ? `Chain broken at entry ${target.seq}` : `The run record breaks between #${target.seq - 1} and #${target.seq}`);
          const marked = await page.locator(S.receipt).evaluateAll((rows) => rows.filter((row) => (row as HTMLElement).dataset.broken === "true")
            .map((row) => (row as HTMLElement).dataset.seq));
          expect.soft(marked, `${what}: the rows marked broken`).toEqual(named ? [String(target.seq)] : []);
          await page.locator('[data-testid="drawer-close"]').click();
          await page.waitForSelector(S.auditDrawer, { state: "detached" });
        } finally { restore(); }
        expect((await request(dev, "POST", "/studio/v1/receipts/verify")).body, `${what} put back`).toMatchObject({ ok: true, length: all.total });
      }
      await finish(watched, page);
    }, 120_000);

  it("an earlier turn's decision opens the run record of that turn on its entry, with Timing closed or open; the story stays as it was", async () => {
    // Two turns of one conversation, each approved through the API; the page shows the second turn.
    const thread = (await request(dev, "POST", "/studio/v1/threads", { entryId: "review-gate" })).body as { id: string };
    const decided: Array<{ runId: string; receiptId: string }> = [];
    for (const question of ["first", "second"]) {
      const started = await request(dev, "POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { question } },
        { prefer: "respond-async" });
      const runId = started.body.id as string;
      await expect.poll(async () => (await request(dev, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`)).body.status, { timeout: 30_000 }).toBe("waiting");
      const asks = (await request(dev, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts as Array<{ id: string }>;
      const resolved = await request(dev, "POST", `/studio/v1/interrupts/${encodeURIComponent(asks[0]!.id)}/resolve`, { decision: "approve" });
      expect(resolved.status).toBe(200);
      await expect.poll(async () => (await request(dev, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`)).body.status, { timeout: 30_000 }).toBe("succeeded");
      decided.push({ runId, receiptId: resolved.body.receipt.id as string });
    }
    const [first, second] = decided as [{ runId: string; receiptId: string }, { runId: string; receiptId: string }];
    const { watched, page } = await openPage();
    await page.evaluate(([t, r]) => { window.location.hash = `#/t/${encodeURIComponent(t!)}?run=${encodeURIComponent(r!)}`; }, [thread.id, second.runId]);
    await page.waitForSelector(`${S.decided}[data-receipt-id="${first.receiptId}"]`);
    await page.waitForSelector(`${S.decided}[data-receipt-id="${second.receiptId}"]`);
    const story = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="turn"]')].map((turn) => turn.dataset.runId ?? ""));
    const before = await story();
    expect(before).toEqual([first.runId, second.runId]);
    /** Clicks a decision's "run record" and reads the drawer: the focused entries, every entry's run, Timing's place. */
    async function openRecordOf(receiptId: string): Promise<{ focused: string[]; timing: number; runs: string[]; shown: string }> {
      await page.locator(`${S.decided}[data-receipt-id="${receiptId}"] [data-testid="decided-receipt"]`).click();
      await page.waitForSelector(`${S.receipt}[data-receipt-id="${receiptId}"][data-focused="true"]`, { timeout: 10_000 });
      await page.waitForSelector('[data-testid="timing-view"]', { state: "detached" });
      const runOf = new Map<string, string>();
      for (const { runId } of decided) {
        const listed = (await request(dev, "GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`)).body.receipts as Array<{ id: string }>;
        for (const receipt of listed) runOf.set(receipt.id, runId);
      }
      const seen = await page.evaluate(() => ({
        focused: [...document.querySelectorAll<HTMLElement>('[data-testid="receipt"][data-focused="true"]')].map((row) => row.dataset.receiptId ?? ""),
        listed: [...document.querySelectorAll<HTMLElement>('[data-testid="receipt"]')].map((row) => row.dataset.receiptId ?? ""),
        timing: document.querySelectorAll('[data-testid="timing-view"]').length
      }));
      return { focused: seen.focused, timing: seen.timing, runs: [...new Set(seen.listed.map((id) => runOf.get(id) ?? "?"))], shown: runIdOf(page) };
    }
    async function closeRecord(): Promise<void> {
      await page.locator(`${S.auditDrawer} [data-testid="drawer-close"]`).click();
      await page.waitForSelector(S.auditDrawer, { state: "detached" });
    }
    // Timing closed: turn 1's decision opens turn 1's record on its entry; the page still shows turn 2, the story unchanged.
    expect(await openRecordOf(first.receiptId)).toEqual({ focused: [first.receiptId], timing: 0, runs: [first.runId], shown: second.runId });
    expect(await story()).toEqual(before);
    await closeRecord();
    // The shown turn's own decision still opens its own record.
    expect(await openRecordOf(second.receiptId)).toEqual({ focused: [second.receiptId], timing: 0, runs: [second.runId], shown: second.runId });
    await closeRecord();
    // Timing open (in the map's place): the run record takes its place, on turn 1's entry.
    await turnAction(page, "timing");
    await page.waitForSelector('[data-testid="timing-view"]');
    expect(await openRecordOf(first.receiptId)).toEqual({ focused: [first.receiptId], timing: 0, runs: [first.runId], shown: second.runId });
    expect(await story()).toEqual(before);
    await closeRecord();
    await finish(watched, page);
  }, 120_000);

  it("changing one stored receipt row: verify and the audit trail drawer report the break at that receipt (fake detector)", async () => {
    const started = await request(dev, "POST", "/studio/v1/runs", { entry: "approval-pair", input: { order: "A-3" } });
    const runId = started.body.id as string;
    const listed = (await request(dev, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts;
    await request(dev, "POST", `/studio/v1/interrupts/${encodeURIComponent(listed[0].id)}/resolve`, { decision: "approve" });
    expect((await request(dev, "POST", "/studio/v1/receipts/verify")).body.ok).toBe(true);
    const chain = (await request(dev, "GET", "/studio/v1/receipts")).body.receipts.slice().reverse();
    const target = chain.find((receipt: { runId: string; action: string }) => receipt.runId === runId && receipt.action === "interrupt.resolve");
    const db = new DatabaseSync(path.join(ws.project, ".omega", "studio", "studio-audit.sqlite"));
    try {
      const changed = db.prepare(`UPDATE omega_audit_log SET authorization_json = json_set(authorization_json, '$.metadata.studioReceipt.summary', ?)
        WHERE json_extract(authorization_json, '$.authorizationId') = ?`).run("Approved nothing", target.id);
      expect(Number(changed.changes)).toBe(1);
    } finally { db.close(); }
    const verified = (await request(dev, "POST", "/studio/v1/receipts/verify")).body;
    expect(verified).toMatchObject({ ok: false, break: { scope: "receipt", seq: target.seq, receiptId: target.id, reason: "hash_mismatch" } });
    const { watched, page } = await openPage();
    await page.evaluate((id) => { window.location.hash = `#/e/approval-pair?run=${encodeURIComponent(id)}`; }, runId);
    await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"] ${S.turnMenu}`);
    await turnAction(page, "record");
    await page.waitForSelector(S.chainStatus);
    expect(await page.locator(S.chainStatus).getAttribute("data-ok")).toBe("false");
    expect(await page.locator(S.chainStatus).getAttribute("data-seq")).toBe(String(target.seq));
    expect(await page.locator(S.chainStatus).getAttribute("data-receipt-id")).toBe(target.id);
    expect(await page.locator(S.chainStatus).textContent()).toContain(`Chain broken at entry ${target.seq}`);
    expect(await page.locator(`${S.receipt}[data-receipt-id="${target.id}"]`).getAttribute("data-broken")).toBe("true");
    await finish(watched, page);
  }, 120_000);
});
