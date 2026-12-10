// An end-to-end walk of one agent asking another, in Chromium against the BUILT `omega dev` (harness.ts) on a temp
// project whose app (ask-flow.fixture.mjs) has two agents, Trip Planner and Travel Desk, answered by one scripted
// function model: deterministic, keyless, no network (every non-loopback request is aborted and recorded).
//
// Trip Planner asks Travel Desk a quick question (answered), then a slow one with a short askAgents.timeoutMs (the
// call times out, the ask stays open), then collects the slow answer with ask_agent_result and replies. Travel Desk
// so has two asked runs. The walk runs once per viewport, 1440x900 then 390x844, each on its own temp project and
// omega dev, the page itself sending the message, and every step is shot:
//
//   01 Home with both agent cards          05 the chat's tool rows with the answers
//   02 Trip Planner's chat, run going      06 the trace (Timing) of the run that asked
//   03 the turn line / steps while waiting 07 what opens on clicking the asked run
//   04 the call chips after the timeout    08 Home again (Travel Desk's card)
//      and the collect
//
// The walk records what each step shows (the visible text of every data-testid and the page's ask lines) in
// steps.json; it does not assert on that text, so it runs the same with the Studio ask fixes present or not. It fails
// only when a shot is missing. Output: ASK_WALK_OUT (default <artifacts>/ask-flow) gets NN-step-<w>.png, shots.txt
// (one file name per line) and steps.json.
//
//   cd packages/studio-ui && ASK_WALK_OUT=/abs/out npx vitest run --dir e2e ask-flow --no-file-parallelism

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { StudioClient } from "@omega/studio-protocol/client";
import { artifactsDir, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const OUT = process.env.ASK_WALK_OUT ?? path.join(artifactsDir(), "ask-flow");
const WIDTHS = [{ w: 1440, h: 900 }, { w: 390, h: 844 }] as const;
const STEPS = ["home", "chat-running", "waiting", "call-chips", "tool-rows", "trace", "asked-run", "home-again"] as const;
const MESSAGE = "Plan Rowan Vale's usual Lisbon trip. Ask Travel Desk what it knows.";
const ASK_LINE = /ask|asked|Travel Desk|timed out|time out|collect|answered|open for|waiting|working/i;
const AGENT_REPLY = '[data-testid="chat-message"][data-role="agent"]';

const cleanups: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });

interface StepRecord {
  readonly step: string;
  readonly width: number;
  readonly shot: string;
  readonly url: string;
  readonly at: string;
  readonly notes: string[];
  readonly testids: Record<string, string[]>;
  readonly askLines: string[];
  readonly bodyText: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForMark(project: string, name: string, timeoutMs: number): Promise<boolean> {
  const file = path.join(project, ".omega", "ask-walk", name);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (existsSync(file)) return true; await sleep(100); }
  return false;
}

/** What the page shows: every visible data-testid's text (deduplicated, cut), the ask lines of the body text, the body text. */
async function visibleTexts(page: Page): Promise<{ testids: Record<string, string[]>; askLines: string[]; bodyText: string }> {
  const { testids, bodyText } = await page.evaluate(() => {
    const out: Record<string, string[]> = {};
    for (const element of Array.from(document.querySelectorAll<HTMLElement>("[data-testid]"))) {
      if (element.getClientRects().length === 0) continue;
      const style = getComputedStyle(element);
      if (style.visibility === "hidden" || style.display === "none") continue;
      const id = element.getAttribute("data-testid")!;
      const text = (element.innerText ?? "").replace(/\s+\n/g, "\n").trim().slice(0, 600);
      const attrs = ["data-status", "data-state", "data-kind", "data-run-id", "aria-pressed", "href"]
        .map((name) => element.getAttribute(name)).filter((v): v is string => v !== null);
      const entry = attrs.length > 0 ? `${text} {${attrs.join(" ")}}` : text;
      const list = out[id] ?? (out[id] = []);
      if (list.length < 20 && !list.includes(entry)) list.push(entry);
    }
    return { testids: out, bodyText: (document.body.innerText ?? "").slice(0, 12000) };
  });
  const askLines = [...new Set(bodyText.split("\n").map((line) => line.trim()).filter((line) => line !== "" && ASK_LINE.test(line)))].slice(0, 80);
  return { testids, askLines, bodyText };
}

it("ask flow walk: Trip Planner asks Travel Desk, one ask times out and is collected; every step shot at 1440 and 390", async () => {
  mkdirSync(OUT, { recursive: true });
  const records: StepRecord[] = [];
  const shots: string[] = [];
  const elsewhere: string[] = [];
  const expected = WIDTHS.flatMap(({ w }) => STEPS.map((step, index) => `${String(index + 1).padStart(2, "0")}-${step}-${w}.png`));
  const flush = () => {
    writeFileSync(path.join(OUT, "steps.json"), JSON.stringify({ expected, records }, null, 2));
    writeFileSync(path.join(OUT, "shots.txt"), shots.join("\n") + (shots.length > 0 ? "\n" : ""));
  };
  flush();
  for (const { w, h } of WIDTHS) {
    try { await walk(w, h, records, shots, elsewhere, flush); }
    catch (error) { records.push({ step: "walk", width: w, shot: "", url: "", at: new Date().toISOString(), notes: [`walk stopped: ${String(error)}`], testids: {}, askLines: [], bodyText: "" }); }
    flush();
  }
  expect(elsewhere, "no request left the machine").toEqual([]);
  expect(expected.filter((name) => !existsSync(path.join(OUT, name)) || !shots.includes(name)), "missing shots").toEqual([]);
}, 360_000);

async function walk(w: number, h: number, records: StepRecord[], shots: string[], elsewhere: string[], flush: () => void): Promise<void> {
  const ws = await workspace(`ask-flow-${w}`);
  cleanups.push(() => rm(ws.dir, { recursive: true, force: true }));
  await writeFile(path.join(ws.project, "ask.mjs"), readFileSync(fileURLToPath(new URL("./ask-flow.fixture.mjs", import.meta.url)), "utf8"));
  await writeFile(path.join(ws.project, "omega.studio.json"), JSON.stringify({ name: "Ask walk", entries: [
    { id: "trip-planner", kind: "agent", module: "./ask.mjs", export: "tripPlanner", label: "Trip Planner" },
    { id: "travel-desk", kind: "agent", module: "./ask.mjs", export: "travelDesk", label: "Travel Desk" }
  ] }, null, 2));
  const dev: DevServer = await startDev(ws.project, ws.env);
  const stopDev = async () => {
    if (dev.child.exitCode !== null || dev.child.signalCode !== null) return;
    dev.child.kill("SIGTERM");
    const forced = setTimeout(() => dev.child.kill("SIGKILL"), 5000);
    try { await dev.exited; } finally { clearTimeout(forced); }
  };
  cleanups.push(stopDev);
  const browser: Browser = await launchEngine("chromium", ws.env);
  cleanups.push(() => browser.close());
  const watched = await watchedContext(browser, { viewport: { width: w, height: h } });
  // Tool calls shown in the chat (the per-viewer choice ChatMenu's "Show tool calls" stores).
  await watched.context.addInitScript(() => { try { localStorage.setItem("omega-studio-chat-tool-calls", "shown"); } catch { /* fine */ } });
  const page = await watched.context.newPage();
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  let thread = { id: "" };

  const shoot = async (index: number, step: string, notes: string[]) => {
    const name = `${String(index).padStart(2, "0")}-${step}-${w}.png`;
    const stepNotes = [...notes];
    try { await page.screenshot({ path: path.join(OUT, name), animations: "disabled", timeout: 15_000 }); shots.push(name); }
    catch (error) { stepNotes.push(`screenshot failed: ${String(error)}`); }
    let texts = { testids: {} as Record<string, string[]>, askLines: [] as string[], bodyText: "" };
    try { texts = await visibleTexts(page); } catch (error) { stepNotes.push(`text read failed: ${String(error)}`); }
    records.push({ step: `${String(index).padStart(2, "0")}-${step}`, width: w, shot: name, url: page.url().replace(/#t=[^&/]*/, "#t=<token>"),
      at: new Date().toISOString(), notes: stepNotes, ...texts });
    flush();
  };
  /** Runs a step's action; a failure is noted, not thrown, so the walk goes on and shoots what the page shows. */
  const act = async (notes: string[], fn: () => Promise<string | void>) => {
    try { const note = await fn(); if (note) notes.push(note); }
    catch (error) { notes.push(`step action failed: ${String(error).split("\n")[0]}`); }
  };
  const mark = async (notes: string[], name: string, timeoutMs: number) => {
    if (!await waitForMark(ws.project, name, timeoutMs)) notes.push(`fixture mark ${name} not seen within ${timeoutMs / 1000} s`);
  };
  /** The chat API's tool calls of the thread's agent replies (with each call's ask outcome where the server stamps one). */
  const chatCalls = async () => {
    try {
      const chat = await client.chat(thread.id) as unknown as { transcript?: Array<Record<string, unknown>> };
      const calls = (chat.transcript ?? []).filter((m) => m.role === "agent").map((m) => m.toolCalls ?? null);
      return `chat API toolCalls: ${JSON.stringify(calls).slice(0, 6000)}`;
    } catch (error) { return `chat API read failed: ${String(error).slice(0, 200)}`; }
  };
  const replyStatus = async () => `agent reply status: ${await page.locator(AGENT_REPLY).last().getAttribute("data-status", { timeout: 2000 }).catch(() => "none")}`;

  // 1. Home with both agent cards.
  let notes: string[] = [];
  await act(notes, async () => {
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]', { timeout: 30_000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-card"]').length >= 2, undefined, { timeout: 10_000 }).catch(() => undefined);
    await sleep(500);
    return `agent cards: ${await page.locator('[data-testid="agent-card"]').count()}`;
  });
  await shoot(1, STEPS[0], notes);

  // 2. Trip Planner's chat with the run going: shot while Travel Desk works on the first (quick) ask.
  notes = [];
  thread = await client.createThread({ entryId: "trip-planner" });
  notes.push(`thread: ${thread.id}`);
  await act(notes, async () => {
    await page.evaluate((id) => { location.hash = `#/t/${id}`; }, thread.id);
    await page.waitForSelector('[data-testid="chat-input"]', { timeout: 20_000 });
    await page.locator('[data-testid="chat-input"]').fill(MESSAGE);
    await page.locator('[data-testid="chat-input"]').press("Enter");
  });
  await mark(notes, "quick-ask-received", 20_000);
  await sleep(500);
  notes.push(await replyStatus());
  notes.push(await chatCalls());
  await shoot(2, STEPS[1], notes);

  // 3. The turn line / steps while Trip Planner waits on the slow ask (Travel Desk is working on it, not timed out yet).
  notes = [];
  await mark(notes, "slow-ask-received", 20_000);
  await sleep(1200);
  notes.push(await replyStatus());
  notes.push(await chatCalls());
  await shoot(3, STEPS[2], notes);

  // Between 3 and 4: what the page says while the collect waits (recorded, not shot).
  const collectNotes: string[] = [];
  await mark(collectNotes, "collect-sent", 20_000);
  await sleep(1200);
  try {
    const texts = await visibleTexts(page);
    records.push({ step: "03b-collecting", width: w, shot: "", url: page.url().replace(/#t=[^&/]*/, "#t=<token>"), at: new Date().toISOString(),
      notes: [...collectNotes, await replyStatus(), await chatCalls()], ...texts });
  } catch { /* recorded only */ }

  // 4. The call chips after the timeout and the collect: the run has finished.
  notes = [];
  await mark(notes, "replied", 30_000);
  await act(notes, async () => {
    await page.waitForSelector(`${AGENT_REPLY}:not([data-status="running"])`, { timeout: 20_000 });
    await sleep(1000);
  });
  notes.push(await replyStatus());
  notes.push(await chatCalls());
  await shoot(4, STEPS[3], notes);

  // 5. The chat's tool rows with the answers, scrolled into view.
  notes = [];
  await act(notes, async () => {
    const rows = page.locator('[data-testid="chat-tool-calls"]').last();
    if (await rows.count() === 0) return "no chat-tool-calls list on the page";
    await rows.scrollIntoViewIfNeeded({ timeout: 5000 });
    await sleep(300);
    return `tool rows: ${await rows.locator(":scope > li").count()}`;
  });
  await shoot(5, STEPS[4], notes);

  // 6. The trace of the run that asked: the thread's run in the graph view, Timing on (the Map pane opened first where it is folded away).
  notes = [];
  let runId: string | null = null;
  try { runId = (await client.chat(thread.id)).leaf ?? null; } catch (error) { notes.push(`chat read failed: ${String(error).slice(0, 200)}`); }
  notes.push(`asking run: ${runId}`);
  try {
    const tree = await dev.api<{ askedRuns?: unknown[] }>(`/studio/v1/runs/${encodeURIComponent(runId ?? "")}/trace-tree`);
    notes.push(`trace-tree askedRuns: ${JSON.stringify(tree.askedRuns ?? null)}`);
  } catch (error) { notes.push(`trace-tree read failed: ${String(error).slice(0, 300)}`); }
  await act(notes, async () => {
    await page.evaluate(({ id, run }) => { location.hash = `#/t/${id}${run === null ? "?" : `?run=${run}&`}view=graph`; }, { id: thread.id, run: runId });
    const toggle = page.locator('[data-testid="map-timing-toggle"]').first();
    await toggle.waitFor({ state: "visible", timeout: 6000 }).catch(() => undefined);
    if (!await toggle.isVisible()) {
      const map = page.getByRole("button", { name: "Map", exact: true });
      if (await map.count() > 0 && await map.first().isVisible()) { await map.first().click(); await toggle.waitFor({ state: "visible", timeout: 6000 }).catch(() => undefined); }
    }
    if (!await toggle.isVisible()) return "no visible map-timing-toggle";
    if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
    await page.waitForSelector('[data-testid="trace-span"]', { timeout: 10_000 }).catch(() => undefined);
    await sleep(500);
    return `trace spans: ${await page.locator('[data-testid="trace-span"]').count()}`;
  });
  await shoot(6, STEPS[5], notes);

  // 7. Click the asked run: a control naming the asked run (an asked-run test id, else a link or button naming Travel
  // Desk's run, else the trace row of the ask that Travel Desk answered).
  notes = [];
  await act(notes, async () => {
    const candidates = [
      page.locator('[data-testid*="asked-run"], [data-testid*="ask-run"], [data-testid*="asked"] a, [data-testid*="asked"] button'),
      page.locator("a, button, [role=link], [role=button]").filter({ hasText: /Travel Desk.?s run|asked run|Open Travel Desk|Travel Desk run/i }),
      page.locator('[data-testid="trace-span"]').filter({ hasText: /Answered by Travel Desk|Travel Desk/ }),
      page.locator("a, button, [role=link]").filter({ hasText: /Travel Desk/ })
    ];
    for (const [index, candidate] of candidates.entries()) {
      const count = await candidate.count();
      for (let i = 0; i < count; i += 1) {
        const target = candidate.nth(i);
        if (!await target.isVisible()) continue;
        const label = (await target.innerText()).replace(/\s+/g, " ").trim().slice(0, 200);
        const before = page.url();
        await target.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
        await target.click({ timeout: 5000 });
        await sleep(1500);
        const after = page.url().replace(/#t=[^&/]*/, "#t=<token>");
        return `clicked (query ${index + 1} of 4, item ${i + 1}): "${label}"; url ${before === page.url() ? "unchanged" : `now ${after}`}; pages open: ${watched.context.pages().length}`;
      }
    }
    return "no control naming the asked run was found; nothing clicked";
  });
  await shoot(7, STEPS[6], notes);

  // 8. Home again: Travel Desk's card after its two asked runs.
  notes = [];
  await act(notes, async () => {
    await page.evaluate(() => { location.hash = "#/"; });
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]', { timeout: 20_000 });
    await sleep(1000);
    const cards = await page.locator('[data-testid="agent-card"]').allInnerTexts();
    return `agent cards: ${JSON.stringify(cards.map((text) => text.replace(/\s+/g, " ").trim()))}`;
  });
  try {
    const runs = await dev.api<{ runs?: Array<Record<string, unknown>> }>("/studio/v1/runs?limit=50");
    notes.push(`runs API: ${JSON.stringify((runs.runs ?? []).map((run) => ({ id: run.id, workflowId: run.workflowId, entryId: run.entryId, status: run.status, threadId: run.threadId })))}`);
  } catch (error) { notes.push(`runs API read failed: ${String(error).slice(0, 200)}`); }
  await shoot(8, STEPS[7], notes);

  records.push({ step: "guard", width: w, shot: "", url: "", at: new Date().toISOString(),
    notes: [`non-loopback requests: ${JSON.stringify(watched.elsewhere)}`, `page errors: ${JSON.stringify(watched.errors)}`, `CSP violations: ${JSON.stringify(watched.violations)}`],
    testids: {}, askLines: [], bodyText: "" });
  elsewhere.push(...watched.elsewhere);
  await browser.close().catch(() => undefined);
  await stopDev();
}
