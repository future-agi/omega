// W3b: inspecting a run on Omega Studio's page, end to end, in Chromium, Firefox and WebKit (Playwright 1.60.0)
// against the BUILT `omega dev` on a copy of the Studio fixture project. The only fake is the model: `router`
// uses a function model (deterministic) that answers {"route":"fast"} after 1.5 s; `checkout` and
// `slow-steps` are fixture code (checkout has no model; its charge_card tool declines on request). Every
// non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page
// error. Requests are counted per page, with their method, to prove what sends nothing.

import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import {
  calmViolations, openEntry, setSendWithoutConversation, STUDIO_SELECTORS as S, takenEdgeIds, toggleStepRaw, turnAction, typeJson, waitForRunStatus,
  showOptional
} from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, settledLook, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";
import { clickStepRow, openRailOnLoad } from "./u2-support.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Op = { op: "add" | "replace"; path: string; value: Json } | { op: "remove"; path: string };
interface Sent { readonly method: string; readonly url: string; readonly body: string | null }

const DECLINED = "Card declined by the fixture bank (declineCard is true).";
const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const hashParams = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "");
const isObject = (value: Json): value is { [key: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value);
const canonical = (value: Json): string => JSON.stringify(value, (_key, item: Json) => (isObject(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]!])) : item));

/** An RFC 6902 diff written here, apart from the page's code: whole values added or removed, arrays by index. */
function independentDiff(before: Json, after: Json, at = ""): Op[] {
  if (canonical(before) === canonical(after)) return [];
  const token = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
  if (isObject(before) && isObject(after)) {
    const gone: Op[] = Object.keys(before).filter((key) => !(key in after)).map((key) => ({ op: "remove", path: `${at}/${token(key)}` }));
    return gone.concat(Object.keys(after).flatMap((key): Op[] => key in before
      ? independentDiff(before[key]!, after[key]!, `${at}/${token(key)}`)
      : [{ op: "add", path: `${at}/${token(key)}`, value: after[key]! }]));
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const shared = Math.min(before.length, after.length);
    const ops: Op[] = before.slice(0, shared).flatMap((item, index) => independentDiff(item, after[index]!, `${at}/${index}`));
    after.slice(shared).forEach((item, index) => ops.push({ op: "add", path: `${at}/${shared + index}`, value: item }));
    for (let index = before.length - 1; index >= shared; index -= 1) ops.push({ op: "remove", path: `${at}/${index}` });
    return ops;
  }
  return [{ op: "replace", path: at, value: after }];
}

/** Applies a patch in order (add, remove, replace), as RFC 6902 says, to a copy. */
function applyPatch(document: Json, patch: readonly Op[]): Json {
  const root = structuredClone(document);
  for (const op of patch) {
    const tokens = op.path.slice(1).split("/").map((item) => item.replaceAll("~1", "/").replaceAll("~0", "~"));
    const parent = tokens.slice(0, -1).reduce<Json>((node, key) => (node as Record<string, Json>)[key]!, root) as Record<string, Json> | Json[];
    const key = tokens.at(-1)!;
    if (Array.isArray(parent)) {
      if (op.op === "add") parent.splice(Number(key), 0, op.value);
      else if (op.op === "remove") parent.splice(Number(key), 1);
      else parent[Number(key)] = op.value;
    } else if (op.op === "remove") delete parent[key];
    else parent[key] = op.value;
  }
  return root;
}

describe.each(e2eEngines())("W3b inspection in %s (built omega dev; router uses a function model (deterministic))", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`inspect-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    // Before any await: a teardown that outlives its hook timeout keeps running, and must never reach the next engine's server.
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function openPage(): Promise<{ watched: WatchedContext; page: Page; sent: Sent[] }> {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    const sent: Sent[] = [];
    page.on("request", (request) => sent.push({ method: request.method(), url: request.url(), body: request.postData() }));
    await openRailOnLoad(page);
    await page.goto(dev.link);
    await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
    return { watched, page, sent };
  }

  /** Waits until the page has sent nothing for 600 ms (a settled run's last read has landed). */
  async function quiet(sent: readonly Sent[]): Promise<void> {
    let seen = -1;
    await expect.poll(() => { const settled = seen === sent.length; seen = sent.length; return settled; }, { interval: 600, timeout: 15_000 }).toBe(true);
  }

  async function finish(watched: WatchedContext, page: Page): Promise<void> {
    expect(await calmViolations(page)).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await page.evaluate(() => document.documentElement.dataset.theme ?? "");
      if (before === theme) return;
      await page.locator(S.themeToggle).click();
      await page.waitForFunction((prev) => (document.documentElement.dataset.theme ?? "") !== prev, before);
    }
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
  }

  /** axe's serious and critical findings on the page as it is now. */
  async function axeSerious(page: Page, where: string): Promise<void> {
    await settledLook(page);
    await page.evaluate(AXE);
    const found = await page.evaluate(async () => {
      const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
      const result = await axe.run(document, { resultTypes: ["violations"] });
      return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
        .map((item) => `${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
    });
    expect(found, `axe on ${where}`).toEqual([]);
  }

  async function axeBothThemes(page: Page, where: string): Promise<void> {
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      await axeSerious(page, `${where} (${theme})`);
    }
  }

  /** Fills the checkout form (the item rows it needs are added first). */
  async function fillCheckout(page: Page, value: { name: string; vip?: boolean; items: Array<[string, string]>; priority: string; decline?: boolean }) {
    await page.locator(S.field("/customer/name")).fill(value.name);
    if (value.vip === true) await page.locator(S.field("/customer/vip")).check();
    for (let index = 1; index < value.items.length; index += 1) await page.locator('[data-testid="list-add"][data-field="/items"]').click();
    for (const [index, [sku, qty]] of value.items.entries()) {
      await page.locator(S.field(`/items/${index}/sku`)).fill(sku);
      await page.locator(S.field(`/items/${index}/qty`)).fill(qty);
    }
    await page.locator(S.field("/priority")).selectOption({ label: value.priority });
    // Declining the card is optional: it waits behind "+ N optional" until asked for (§6.4).
    if (value.decline === true) { await showOptional(page); await page.locator(S.field("/declineCard")).check(); }
  }

  /** The step panel at step `index + 1` of the run shown, by its link (the step strip that opened it is gone, STUDIO-10X §12.3). */
  async function openStep(page: Page, index: number): Promise<void> {
    const base = new URL(page.url()).hash.split("?")[0]!;
    const run = hashParams(page).get("run")!;
    await page.evaluate((target) => { window.location.hash = target; }, `${base}?run=${encodeURIComponent(run)}&step=${index + 1}&tab=state`);
    await page.waitForSelector(S.stepPanel);
    await page.waitForSelector(`${S.stepPanel} ${S.stepTab("state")}[aria-selected="true"]`);
    await page.waitForFunction((step) => document.querySelector('[data-testid="step-headline"]')?.textContent?.startsWith(`After step ${step}`), index + 1);
  }

  /** The failed step's panel, opened from its row in the story (the page no longer selects it by itself; the failure card says where). */
  async function openFailedStep(page: Page, nodeId: string): Promise<void> {
    await page.waitForSelector('[data-testid="failure-card"]');
    await clickStepRow(page, hashParams(page).get("run")!, nodeId);
    await page.waitForSelector(`${S.stepView}[data-node-id="${nodeId}"] [data-testid="step-did"]`);
  }

  const runInputs = (sent: readonly Sent[]) => sent.filter((item) => item.method === "POST" && /\/runs$/.test(new URL(item.url).pathname))
    .map((item) => (JSON.parse(item.body ?? "{}") as { input: Json }).input);

  it("fake-detector: step 2 State shows nodes.route, and its Diff equals an independent RFC 6902 diff of GET checkpoints 1 and 0", async () => {
    const { watched, page, sent } = await openPage();
    await openEntry(page, "router");
    await page.locator(S.field("/question")).fill("Which lane?");
    await page.locator(S.runSubmit).click();
    await waitForRunStatus(page, "succeeded");
    const runId = hashParams(page).get("run")!;
    const history = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}/checkpoints`);
    expect(history.order).toBe("newest_first");
    const at = (superstep: number) => history.items.map((item: { checkpoint: { phase: string; superstep: number; state: Json } }) => item.checkpoint)
      .find((checkpoint: { phase: string; superstep: number }) => checkpoint.phase === "after_superstep" && checkpoint.superstep === superstep);
    const [zero, one] = [at(0), at(1)];

    await openStep(page, 1);
    await page.waitForSelector(`${S.stepPanel} [data-testid="state-value"] [data-path="/nodes/route"]`);
    expect(hashParams(page).get("step")).toBe("2");
    expect(await page.locator('[data-testid="step-headline"]').textContent()).toBe("After step 2 · finished: route · next: fast");
    await quiet(sent);
    const before = sent.length;
    await page.locator('[data-testid="state-mode-json"]').click();
    await page.waitForSelector('[data-testid="state-view"][data-mode="json"]');
    const json = await page.locator('[data-testid="state-value"]').textContent();
    expect(canonical(JSON.parse(json!) as Json)).toBe(canonical(one.state));
    // The detail level is presentation only: Lifecycle leaves the values out, Full brings back the same text, and nothing is fetched.
    await page.locator('[data-testid="state-detail-lifecycle"]').click();
    await page.waitForSelector('[data-testid="state-view"][data-detail="lifecycle"] [data-testid="state-lifecycle"] [data-node]');
    const rows = await page.locator('[data-testid="state-lifecycle"] [data-node]').evaluateAll((items) => items.map((item) => item.getAttribute("data-node")));
    expect(rows).toEqual(["input", "route"]);
    expect(await page.locator('[data-testid="state-lifecycle"]').textContent()).not.toContain("Which lane?");
    await page.locator('[data-testid="state-detail-full"]').click();
    await page.waitForSelector('[data-testid="state-view"][data-detail="full"] [data-testid="state-value"]');
    expect(await page.locator('[data-testid="state-value"]').textContent()).toBe(json);
    expect(sent.slice(before), "requests while switching views").toEqual([]);
    await page.locator('[data-testid="state-mode-pretty"]').click();
    await page.waitForSelector('[data-testid="state-view"][data-mode="pretty"]');
    await openStep(page, 0);
    await page.waitForFunction(() => document.querySelector('[data-testid="step-headline"]')?.textContent?.startsWith("After step 1"));
    expect(await page.locator('[data-testid="state-value"] [data-path="/nodes/route"]').count()).toBe(0);

    await openStep(page, 1);
    await page.locator(S.stepTab("diff")).click();
    await page.waitForSelector(`${S.stepPanel} ${S.stepTab("diff")}[aria-selected="true"]`);
    await page.waitForSelector(S.diffRow);
    expect(hashParams(page).get("tab")).toBe("diff");
    const shown = await page.locator(S.diffRow)
      .evaluateAll((items) => items.map((item) => `${item.getAttribute("data-op")} ${item.getAttribute("data-path")}`));
    await page.locator('[data-testid="diff-mode-patch"]').click();
    await page.waitForSelector('[data-testid="diff-patch"]');
    const patch = JSON.parse((await page.locator('[data-testid="diff-patch"]').textContent())!) as Op[];
    const expected = independentDiff(zero.state, one.state);
    const keyed = (ops: readonly Op[]) => ops.map((op) => `${op.op} ${op.path} ${"value" in op ? canonical(op.value) : ""}`).sort();
    expect(keyed(patch)).toEqual(keyed(expected));
    expect(shown.sort()).toEqual(patch.map((op) => `${op.op} ${op.path}`).sort());
    expect(canonical(applyPatch(zero.state, patch))).toBe(canonical(one.state));
    expect(patch.every((op) => op.op === "add")).toBe(true);
    expect(patch.filter((op) => op.path.startsWith("/nodes/")).map((op) => op.path)).toEqual(["/nodes/route"]);
    await finish(watched, page);
  }, 120_000);

  it("the schema form submits, and GET of the run's input equals the JSON typed, exactly (checkout, fixture tool, no model)", async () => {
    const { watched, page, sent } = await openPage();
    await openEntry(page, "checkout");
    expect(await page.locator(S.inputEditor).getAttribute("data-mode")).toBe("form");
    await fillCheckout(page, { name: "Ada Lovelace", vip: true, items: [["A1", "2"], ["B2", "1"]], priority: "high" });
    await showOptional(page);
    await page.locator(S.field("/budget")).fill("12.5");
    await page.locator(S.field("/note")).fill('leave <b>at</b> the "door"');
    await page.locator(S.runSubmit).click();
    await waitForRunStatus(page, "succeeded");
    const typed = {
      customer: { name: "Ada Lovelace", vip: true }, items: [{ sku: "A1", qty: 2 }, { sku: "B2", qty: 1 }], priority: "high", budget: 12.5,
      note: 'leave <b>at</b> the "door"'
    };
    expect(runInputs(sent)).toEqual([typed]);
    const runId = hashParams(page).get("run")!;
    expect(new URL(page.url()).hash).toMatch(/^#\/t\/thread_/);
    const state = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}/state`);
    expect(state.values.input).toEqual(typed);
    expect(canonical(state.values.input)).toBe(canonical(typed));
    const view = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    expect(view.steps[0].input).toEqual(typed);
    // A new conversation is named by its first input (lane U2), never "Thread N" or its id.
    expect((await dev.api(`/studio/v1/threads/${encodeURIComponent(view.threadId)}`)).name).toBe("Ada Lovelace");
    await finish(watched, page);
  }, 90_000);

  it("malformed Raw JSON, and input the schema refuses, show inline problems and send no POST", async () => {
    const { watched, page, sent } = await openPage();
    await openEntry(page, "slow-steps");
    await page.waitForSelector(`${S.inputEditor}[data-mode="raw"]`);
    expect(await page.locator(S.inputEditor).getAttribute("data-mode")).toBe("raw");
    expect(await page.locator(S.inputMode).count()).toBe(0);
    // Never "Add an inputSchema to omega.studio.json" (STUDIO-10X §6.4, audit 03-01): what Studio knows, and what to do.
    expect(await page.locator('[data-testid="input-note"]').textContent())
      .toBe(`Slow steps doesn't list what it takes. Write the input as JSON, for example {"topic": "refunds", "depth": 2}; the keys are the ones its own code reads.`);
    const before = sent.length;
    await typeJson(page, '{"question": ');
    await page.locator(S.runSubmit).click();
    await page.waitForSelector(S.inputProblem);
    expect(await page.locator(S.inputProblem).textContent()).toMatch(/^Unfinished, line 1: /);
    await page.locator(S.runInput).press("ControlOrMeta+Enter");
    expect(await page.locator(S.runInput).getAttribute("aria-invalid")).toBe("true");
    await page.evaluate(() => { window.location.hash = "#/e/checkout"; });
    await page.waitForSelector(`${S.inputEditor}[data-mode="form"]`);
    await page.locator(S.runSubmit).click();
    await page.waitForSelector(`${S.field("/customer/name")}[aria-invalid="true"]`);
    expect(await page.locator(S.inputProblem).textContent()).toBe("Fix 4 fields marked above first.");
    await page.locator(S.inputMode).click();
    await page.waitForSelector(`${S.inputEditor}[data-mode="raw"]`);
    await typeJson(page, JSON.stringify({ customer: {}, items: "none", priority: "urgent" }));
    await page.locator(S.runSubmit).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="input-problem"]')?.textContent?.includes("/items must be a list."));
    // The conversations count is a read sent as a POST (its body is the filter); a run or a write is what must not go out.
    expect(sent.slice(before).filter((item) => item.method === "POST" && !item.url.endsWith("/studio/v1/threads/count")), "POSTs").toEqual([]);
    await finish(watched, page);
  }, 90_000);

  // The composer (lane U2) folds a form after each turn and recalls earlier inputs with ⌘↑ / ⌘↓ (Ctrl outside macOS), as its
  // hint says (STUDIO-10X §6.4: "⌘↑ recalls earlier inputs"); plain arrows stay the field's own.
  it("⌘↑ and ⌘↓ recall two earlier inputs without a request, until Run sends the recalled one", async () => {
    const { watched, page, sent } = await openPage();
    await openEntry(page, "checkout");
    const first = { name: "First", items: [["A1", "1"]] as Array<[string, string]>, priority: "low" };
    const second = { name: "Second", items: [["B2", "2"], ["C3", "3"]] as Array<[string, string]>, priority: "normal" };
    for (const [index, value] of [first, second].entries()) {
      await fillCheckout(page, value);
      await page.locator(S.runSubmit).click();
      await page.waitForFunction((count) => document.querySelectorAll('[data-testid="turn"][data-status="succeeded"]').length === count, index + 1, { timeout: 30_000 });
      // The form folds to one line of what was sent; Edit opens it again, holding that input.
      await page.locator('[data-testid="composer-edit"]').click();
      await page.waitForSelector(`${S.inputEditor}[data-mode="form"] ${S.field("/customer/name")}`);
    }
    const name = page.locator(S.field("/customer/name"));
    expect(await name.inputValue()).toBe("Second");
    await name.fill("Third, being typed");
    await quiet(sent);
    const before = sent.length;
    await name.focus();
    await page.keyboard.press("ControlOrMeta+ArrowUp");
    await expect.poll(() => name.inputValue()).toBe("Second");
    expect(await page.locator(S.field("/items/1/sku")).inputValue()).toBe("C3");
    expect(await page.locator('[data-testid="input-recall"]').textContent()).toBe("Earlier input 1 of 2");
    await page.keyboard.press("ControlOrMeta+ArrowUp");
    await expect.poll(() => name.inputValue()).toBe("First");
    expect(await page.locator(S.field("/items/1/sku")).count()).toBe(0);
    await page.keyboard.press("ControlOrMeta+ArrowDown");
    await expect.poll(() => name.inputValue()).toBe("Second");
    expect(sent.slice(before), "requests while recalling").toEqual([]);
    await page.locator(S.runSubmit).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="turn"][data-status="succeeded"]').length === 3, null, { timeout: 30_000 });
    const typed = { customer: { name: "Second" }, items: [{ sku: "B2", qty: 2 }, { sku: "C3", qty: 3 }], priority: "normal" };
    expect(runInputs(sent).at(-1)).toEqual(typed);
    expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(hashParams(page).get("run")!)}/state`)).values.input).toEqual(typed);
    expect(await page.evaluate(() => JSON.stringify(window.localStorage))).not.toContain(dev.token);
    await finish(watched, page);
  }, 120_000);

  it("a failing node shows its error, attempt number and input, and the state when it failed; calm checks pass", async () => {
    const { watched, page } = await openPage();
    await openEntry(page, "checkout");
    await fillCheckout(page, { name: "Grace", items: [["D4", "1"]], priority: "high", decline: true });
    await page.locator(S.runSubmit).click();
    await waitForRunStatus(page, "failed");
    await openFailedStep(page, "charge");
    expect(hashParams(page).get("node")).toBe("charge");
    const runId = hashParams(page).get("run")!;
    const view = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    const charge = view.steps.find((step: { nodeId: string }) => step.nodeId === "charge");
    expect(charge).toMatchObject({ status: "failed", attempts: 2, error: DECLINED });
    // The step view says it in words: what it did (the error), how long and which attempt, what it was called with.
    expect(await page.locator('[data-testid="step-did"]').textContent()).toContain(DECLINED);
    expect(await page.locator('[data-testid="step-view-meta"]').textContent()).toMatch(/^(\d+ ms|\d+\.\d s) · attempt 2 of 2$/);
    expect(await page.locator('[data-node-id="charge"][data-testid="studio-node"]').getAttribute("data-status")).toBe("failed");
    expect(await page.locator('[data-testid="step-given"]').textContent()).toContain("Grace");
    expect(charge.input).toEqual({ customer: { name: "Grace" }, items: [{ sku: "D4", qty: 1 }], priority: "high", declineCard: true });
    // Show raw events: the step's record exactly (its input), and the state when it failed.
    await toggleStepRaw(page);
    await page.waitForSelector('[data-testid="step-view-raw"]');
    const raw = JSON.parse((await page.locator('[data-testid="step-view-raw"]').textContent())!) as { step: { input: unknown; error: string }; stateWhenFailed?: unknown };
    expect(raw.step.input).toEqual(charge.input);
    expect(raw.step.error).toBe(DECLINED);
    const failed = view.checkpoints.find((checkpoint: { phase: string }) => checkpoint.phase === "failed");
    expect(canonical(raw.stateWhenFailed as never)).toBe(canonical(failed.state));
    await finish(watched, page);
  }, 90_000);

  it("a status filter shows only failed threads; the rail creates, renames, runs stateless and deletes, each checked against the API", async () => {
    const { watched, page } = await openPage();
    const ok = await dev.api("/studio/v1/threads", { entryId: "checkout", name: "Paid thread" });
    await dev.api(`/studio/v1/threads/${ok.id}/runs`, { input: { customer: { name: "Paid" }, items: [{ sku: "P1", qty: 1 }], priority: "low" } });
    await openEntry(page, "checkout");
    await fillCheckout(page, { name: "Declined", items: [["X1", "1"]], priority: "low", decline: true });
    await page.locator(S.runSubmit).click();
    await waitForRunStatus(page, "failed");
    const declinedThread = new URL(page.url()).hash.match(/^#\/t\/([^?]+)/)![1]!;
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.locator('[data-testid="thread-status-filter"]').waitFor();
    await page.locator('[data-testid="thread-status-filter"]').selectOption({ label: "Failed" });
    const failedTotal = (await dev.api("/studio/v1/threads?entry=checkout&status=error")).total;
    const allTotal = (await dev.api("/studio/v1/threads?entry=checkout")).total;
    expect(allTotal).toBeGreaterThan(failedTotal);
    await page.waitForFunction((count) => {
      const rows = [...document.querySelectorAll('[data-testid="thread-row"]')];
      return rows.length === count && rows.every((row) => row.getAttribute("data-status") === "error");
    }, failedTotal);
    expect(await page.locator(`${S.threadRow}[data-thread-id="${ok.id}"]`).count()).toBe(0);
    expect(await page.locator(`${S.threadRow}[data-thread-id="${declinedThread}"]`).count()).toBe(1);
    expect(await calmViolations(page)).toEqual([]);
    await page.locator('[data-testid="thread-filter-clear"]').click();
    await page.waitForSelector(`${S.threadRow}[data-thread-id="${ok.id}"]`);

    const row = page.locator(`${S.threadRow}[data-thread-id="${declinedThread}"]`);
    await row.locator('[data-testid="thread-open"]').dblclick();
    await page.locator('[data-testid="thread-rename-field"]').waitFor();
    await page.locator('[data-testid="thread-rename-field"]').fill("Declined card");
    await page.locator('[data-testid="thread-rename-field"]').press("Enter");
    await expect.poll(async () => (await dev.api(`/studio/v1/threads/${declinedThread}`)).name).toBe("Declined card");
    await page.waitForFunction(() => document.querySelector('[data-testid="header"]')?.textContent?.includes("Declined card"));

    const runsBefore = (await dev.api("/studio/v1/runs")).runs.length;
    await setSendWithoutConversation(page, true);
    // The composer folded the failed turn's input; Edit opens it (still declining the card: unchecked for this run).
    await page.locator('[data-testid="composer-edit"]').click();
    await page.waitForSelector('[data-testid="run-note"]');
    // While "Send without a conversation" is on, the composer says what Run starts (its note sits under the composer box).
    expect(await page.locator('[data-testid="run-note"]').textContent()).toBe("This turn is sent without a chat.");
    await page.locator(S.field("/declineCard")).uncheck();
    await fillCheckout(page, { name: "Nobody", items: [["S1", "1"]], priority: "low" });
    await page.locator(S.runSubmit).click();
    await waitForRunStatus(page, "succeeded");
    expect(new URL(page.url()).hash).toMatch(/^#\/e\/checkout\?run=/);
    // It stays said until it is switched off (calm rule 11).
    expect(await page.locator('[data-testid="run-note"]').textContent()).toBe("This turn is sent without a chat.");
    expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(hashParams(page).get("run")!)}`)).threadId).toBeNull();
    expect((await dev.api("/studio/v1/runs")).runs.length).toBe(runsBefore + 1);
    expect((await dev.api("/studio/v1/threads?entry=checkout")).total).toBe(allTotal);
    await setSendWithoutConversation(page, false);
    await page.waitForSelector('[data-testid="run-note"]', { state: "detached" });
    expect(await page.locator('[data-testid="run-note"]').count()).toBe(0);

    // New conversation, from the answer's ⋯ (the conversations list keeps no footer in the workspace: calm rule 14).
    expect(await page.locator('[data-testid="thread-new"]').count()).toBe(0);
    await turnAction(page, "new-conversation");
    await page.waitForURL(/#\/t\/thread_[^?]+$/);
    const created = new URL(page.url()).hash.match(/^#\/t\/([^?]+)$/)![1]!;
    expect((await dev.api(`/studio/v1/threads/${created}`)).name).toBe(`Chat ${allTotal + 1}`);
    await page.waitForSelector(`${S.inputEditor}[data-mode="form"]`);

    await row.locator('[data-testid="thread-menu"]').click();
    await page.locator('[data-testid="thread-delete"]').click();
    await page.waitForSelector('[data-testid="delete-thread"]');
    expect(await page.locator('[data-testid="delete-thread"]').textContent()).toContain("Delete “Declined card”?");
    await page.locator('[data-testid="confirm-delete"]').click();
    await page.waitForSelector(`${S.threadRow}[data-thread-id="${declinedThread}"]`, { state: "detached" });
    await expect.poll(() => dev.api(`/studio/v1/threads/${declinedThread}`).then(() => "found", (error: Error) => error.message)).toMatch(/404/);
    await finish(watched, page);
  }, 120_000);

  it("a deep link reopens the same run, step, node and tab after reload and for a fresh viewer; back and forward move between selections", async () => {
    const { watched, page } = await openPage();
    await openEntry(page, "router");
    await page.locator(S.field("/question")).fill("Deep link?");
    await page.locator(S.runSubmit).click();
    await waitForRunStatus(page, "succeeded");
    const runId = hashParams(page).get("run")!;
    const steps = (await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).checkpoints.filter((item: { phase: string }) => item.phase !== "finished");
    await openStep(page, 1);
    await page.locator(S.stepTab("diff")).click();
    await page.waitForSelector(`${S.stepPanel} ${S.stepTab("diff")}[aria-selected="true"]`);
    await page.waitForFunction(() => window.location.hash.includes("tab=diff"));
    await page.locator(S.node("route")).click();
    await page.waitForFunction(() => window.location.hash.includes("node=route"));
    const hash = new URL(page.url()).hash;
    expect(hash).toMatch(new RegExp(`^#/t/thread_[^?]+\\?run=${runId}&step=2&node=route$`));
    const reopened = async (target: Page) => {
      await target.waitForSelector(`${S.stepView}[data-node-id="route"]`);
      expect(await target.locator('[data-testid="step-given"]').textContent()).toContain("Deep link?");
      // The map shows the run as it was at step 2 (the strip's current dot is gone; the step is in the link).
      expect(hashParams(target).get("step")).toBe("2");
      await target.waitForFunction((count) => document.querySelectorAll('[data-edge-id][data-taken="true"]').length === count, steps[1].matchedEdgeIds.length);
      expect(await takenEdgeIds(target)).toEqual([...steps[1].matchedEdgeIds].sort());
    };
    // The page reloads itself, as F5 does: Playwright's page.reload() in Firefox adds a history entry (checked by
    // hand: history.length grows by one; a location.reload() keeps it), which would make Back land on the same URL.
    await Promise.all([page.waitForEvent("load"), page.evaluate(() => { setTimeout(() => window.location.reload(), 0); })]);
    await reopened(page);
    expect(new URL(page.url()).hash).toBe(hash);
    // The link opened by a fresh viewer (a new browser context, with the key, which the page takes out of the
    // address bar): the same place again.
    const fresh = await watchedContext(browser);
    const other = await fresh.context.newPage();
    await other.goto(`${dev.url}/${hash}&t=${dev.token}`);
    await reopened(other);
    expect(new URL(other.url()).hash).toBe(hash);
    expect([...fresh.elsewhere, ...fresh.violations, ...fresh.errors]).toEqual([]);
    await fresh.context.close();

    await page.goBack();
    await page.waitForSelector(`${S.stepPanel} ${S.stepTab("diff")}[aria-selected="true"]`);
    await page.waitForSelector(S.stepView, { state: "detached" });
    await page.goBack();
    await page.waitForSelector(`${S.stepPanel} ${S.stepTab("state")}[aria-selected="true"]`);
    expect(hashParams(page).get("step")).toBe("2");
    await page.goForward();
    await page.waitForSelector(`${S.stepPanel} ${S.stepTab("diff")}[aria-selected="true"]`);
    await finish(watched, page);
  }, 120_000);
  it("axe finds nothing serious on the form, its problems, the failure context, the step panel and the rail, in light and dark", async () => {
    const { watched, page } = await openPage();
    await openEntry(page, "checkout");
    await axeBothThemes(page, "the input form");
    await page.locator(S.runSubmit).click();
    await page.waitForSelector(S.inputProblem);
    await axeBothThemes(page, "the form's problems");
    await fillCheckout(page, { name: "Axe", items: [["A1", "1"]], priority: "low", decline: true });
    await page.locator(S.runSubmit).click();
    await waitForRunStatus(page, "failed");
    await axeBothThemes(page, "the failure card in the story");
    await openFailedStep(page, "charge");
    await toggleStepRaw(page);
    await page.waitForSelector('[data-testid="step-view-raw"]');
    await axeBothThemes(page, "the step view of the failed step");
    await openStep(page, 1);
    await page.waitForSelector('[data-testid="state-value"]');
    await axeBothThemes(page, "the step panel's State");
    await page.locator(S.stepTab("diff")).click();
    await page.waitForSelector(S.diffRow);
    await axeBothThemes(page, "the step panel's Diff");
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.locator('[data-testid="thread-status-filter"]').waitFor();
    await axeBothThemes(page, "the rail and its filters");
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      await page.locator(`${S.threadRow}[data-current="true"] [data-testid="thread-menu"]`).click();
      await page.locator('[data-testid="thread-delete"]').click();
      await page.waitForSelector('[data-testid="delete-thread"]');
      await axeSerious(page, `the delete confirmation (${theme})`);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="delete-thread"]', { state: "detached" });
    }
    await finish(watched, page);
  }, 120_000);
});
