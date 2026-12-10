// Studio's subagent tree, r11 (C2), in a real browser: a conversation whose turn ended while its subagent still runs
// reads "Done · 1 subagent running" on its row in the conversation list, and "Done" once the child ends, at 1440x900
// and 390x844, whether or not it is the conversation shown now, also after a page reload, and without first painting
// a plain "Done" before the running count. The docs project's lead agent (docs/public-docs/orchestration/subagents.md)
// calls subagent_session_start against a scripted OpenAI-compatible server on 127.0.0.1; its reviewer child is a node
// process held for CHILD_MS so it runs past its turn. Deterministic fixture model; no live provider.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { StudioClient } from "@omega/studio-protocol/client";
import { artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, REPO, type DevServer } from "./harness.js";

const WIDE = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const VIEWPORTS = [WIDE, PHONE] as const;
const input = '[data-testid="chat-input"]';
/** How long the reviewer child runs: long past its turn's end and the checks made while it runs. */
const CHILD_MS = 40_000;
const SPAWN_WORDS = "Hand the diff to the reviewer";
const PLAIN_WORDS = "Say hi";
const SPAWN_REPLY = "The reviewer reports: looks fine.";
const PLAIN_REPLY = "Hi there.";
const RUNNING_WORDS = "Done · 1 subagent running";
const RAIL_OPEN_EVENT = "omega-studio-rail-open";
/**
 * How long a check reads a row, past its earliest time, for the state it checks: a row reads its children's count
 * again every 2 s (SUBAGENT_FOLLOW_MS) while one runs, so this spans two of those reads.
 */
const SETTLE_MS = 5_000;

type Content = string | null | Array<{ type?: string; text?: string }>;
type Asked = { stream?: boolean; model?: string; messages?: Array<{ role?: string; content?: Content }> };
type Viewport = { width: number; height: number };
type Seen = { text: string; at: number };

function textOf(content: Content | undefined): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  return "";
}

/** Scripted replies, by the last message: a person's "Hand the diff…" calls subagent_session_start; anything else is plain text. */
function fakeModel(): Promise<{ server: Server; url: string; requests: number[] }> {
  const requests: number[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      const asked = JSON.parse(body || "{}") as Asked;
      requests.push(requests.length);
      const last = asked.messages?.at(-1);
      const spawn = last?.role === "user" && textOf(last.content).includes(SPAWN_WORDS);
      const callId = `call_spawn_${requests.length}`;
      const args = JSON.stringify({ profileId: "reviewer", task: "Review the diff in src/a.ts" });
      const reply = last?.role === "tool" ? SPAWN_REPLY : PLAIN_REPLY;
      const message = spawn
        ? { role: "assistant", content: null, tool_calls: [{ id: callId, type: "function", function: { name: "subagent_session_start", arguments: args } }] }
        : { role: "assistant", content: reply };
      const finish = spawn ? "tool_calls" : "stop";
      const base = { id: `chatcmpl-${requests.length}`, created: 1, model: asked.model ?? "my-model-name" };
      if (asked.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const delta = spawn
          ? { role: "assistant", tool_calls: [{ index: 0, id: callId, type: "function", function: { name: "subagent_session_start", arguments: args } }] }
          : { role: "assistant", content: reply };
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests })));
}

const norm = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

describe.each(e2eEngines())("Studio subagent tree r11 (C2) in %s", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let model: Awaited<ReturnType<typeof fakeModel>>;
  let client: StudioClient;

  beforeAll(async () => {
    model = await fakeModel();
    ws = await workspace(`subagent-r11-${engine}`);
    const docs = path.join(REPO, "examples", "docs", "orchestration", "subagents", "studio-project");
    const source = await readFile(path.join(docs, "agent.ts"), "utf8");
    // The reviewer holds its verdict for CHILD_MS, so the child runs on after its turn ends.
    const agent = source.replace("https://llm.example.com/v1", model.url)
      .replace("console.log('verdict: looks fine')", `setTimeout(() => console.log('verdict: looks fine'), ${CHILD_MS})`);
    expect(agent).toContain(model.url);
    expect(agent).toContain(`${CHILD_MS})`);
    await writeFile(path.join(ws.project, "agent.ts"), agent);
    await writeFile(path.join(ws.project, "omega.studio.json"), await readFile(path.join(docs, "omega.studio.json"), "utf8"));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  }, 180_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    await new Promise((done) => model?.server.close(done));
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const newThread = async () => (await client.createThread({ entryId: "lead" })).id;

  /**
   * A page showing conversation `threadId` at `viewport`. With `watch`, every document the page loads records, from its
   * start, each text the status line of conversation `watch` shows (a document-level MutationObserver; the callback runs
   * after each DOM change, before the next paint), in window.__r11Seen.
   */
  async function openPage(viewport: Viewport, threadId: string, watch?: string) {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    if (watch !== undefined) {
      await page.addInitScript((id: string) => {
        const seen: Array<{ text: string; at: number }> = [];
        (window as unknown as { __r11Seen: typeof seen }).__r11Seen = seen;
        const look = () => {
          const word = document.querySelector(`[data-testid="thread-row"][data-thread-id="${id}"] [data-testid="thread-status"]`);
          if (word === null) return;
          const text = (word.textContent ?? "").replace(/\s+/g, " ").trim();
          if (seen.at(-1)?.text !== text) seen.push({ text, at: Date.now() });
        };
        new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
      }, watch);
    }
    await page.goto(dev.link);
    await page.evaluate((id) => { location.hash = `#/t/${id}`; }, threadId);
    await page.waitForSelector(input);
    return { watched, page };
  }

  async function send(page: Page, words: string): Promise<void> {
    await page.locator(input).fill(words);
    await page.locator(input).press("Enter");
  }

  const row = (page: Page, threadId: string) => page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);

  /** Opens the conversation list (at 390 it takes the story's place; below 1280 it starts closed and draws nothing). */
  async function openRail(page: Page): Promise<void> {
    if (await page.locator('[data-testid="threads-rail"][data-open="true"]').count() === 0) {
      await page.evaluate((name) => window.dispatchEvent(new Event(name)), RAIL_OPEN_EVENT);
    }
    await page.locator('[data-testid="threads-rail"][data-open="true"] [data-testid="thread-list"]').waitFor({ timeout: 15_000 });
  }

  /** Closes the list (its Hide button) so the story shows again at 390. */
  async function closeRail(page: Page): Promise<void> {
    const open = page.locator('[data-testid="threads-rail"][data-open="true"]');
    if (await open.count() > 0) await open.locator('[data-testid="rail-toggle"]').click();
    await page.locator(input).waitFor({ timeout: 15_000 });
  }

  /** Shows conversation `threadId` in the same page (the hash route). */
  async function show(page: Page, threadId: string): Promise<void> {
    await page.evaluate((id) => { location.hash = `#/t/${id}`; }, threadId);
    await expect.poll(() => page.locator('[data-testid="chat-view"]').getAttribute("data-thread-id"), { timeout: 15_000 }).toBe(threadId);
    await page.waitForSelector(input);
  }

  async function waitAnswered(page: Page): Promise<void> {
    await expect.poll(() => page.locator('[data-testid="chat-view"]').getAttribute("data-answering"), { timeout: 30_000 }).toBe("false");
  }

  /** Sends the spawn, approves its card in the chat; returns when the approve was clicked (the child starts then). */
  async function spawnAndApprove(page: Page): Promise<number> {
    await send(page, SPAWN_WORDS);
    const approve = page.locator('[data-testid="decision-approve"]').first();
    await approve.waitFor({ timeout: 60_000 });
    await approve.click();
    return Date.now();
  }

  /** The status words of conversation `threadId`'s row, read until they match `want` or `timeout` passes. */
  async function readStatus(page: Page, threadId: string, want: RegExp, timeout: number): Promise<string> {
    const status = row(page, threadId).locator('[data-testid="thread-status"]');
    const end = Date.now() + timeout;
    for (;;) {
      const text = await status.textContent({ timeout: 5_000 }).then(norm, () => "<no status line>");
      if (want.test(text) || Date.now() > end) return text;
      await page.waitForTimeout(200);
    }
  }

  /**
   * Conversation `threadId`'s row in one reading: whether it is the one shown, its status words and its mark's tone
   * ("<no status line>" and "" while the row or its status line is not drawn).
   */
  const rowReading = (page: Page, threadId: string) => page.evaluate((id) => {
    const li = document.querySelector(`[data-testid="thread-row"][data-thread-id="${id}"]`);
    const status = li?.querySelector('[data-testid="thread-status"]');
    const mark = status?.querySelector(".status-mark");
    return {
      current: li?.getAttribute("data-current") ?? null,
      status: status == null ? "<no status line>" : (status.textContent ?? "").replace(/\s+/g, " ").trim(),
      tone: [...(mark?.classList ?? [])].find((name) => name.startsWith("tone-")) ?? ""
    };
  }, threadId);

  /** Labels on conversation `threadId`'s row (name, status word, each turn's label and word) that are cut off or leave the rail. */
  async function cutOff(page: Page, threadId: string): Promise<string[]> {
    const caret = row(page, threadId).locator('[data-testid="thread-caret"]');
    if (await caret.getAttribute("aria-expanded") === "false") await caret.click();
    await row(page, threadId).locator('[data-testid="thread-run"]').first().waitFor({ timeout: 10_000 });
    return row(page, threadId).evaluate((li) => {
      const rail = li.closest('[data-testid="threads-rail"]')!.getBoundingClientRect();
      const parts = [
        ...li.querySelectorAll<HTMLElement>(".thread-label, [data-testid=\"thread-status\"] .status-word"),
        ...li.querySelectorAll<HTMLElement>('[data-testid="thread-run"] .thread-run-name, [data-testid="thread-run"] .status-word')
      ];
      const cut: string[] = [];
      for (const part of parts) {
        const box = part.getBoundingClientRect();
        const text = (part.textContent ?? "").replace(/\s+/g, " ").trim();
        if (part.scrollWidth > part.clientWidth + 1 || box.right > rail.right + 1 || box.left < rail.left - 1 || box.width === 0) {
          cut.push(`${part.className} "${text}" scroll ${part.scrollWidth} client ${part.clientWidth} right ${Math.round(box.right)} rail ${Math.round(rail.right)}`);
        }
      }
      return cut;
    });
  }

  const seenOf = (page: Page) => page.evaluate(() => (window as unknown as { __r11Seen?: Seen[] }).__r11Seen ?? []);
  /** A plain "Done" (no running count) recorded while the child ran (before its end, less a margin). */
  const plainDone = (seen: readonly Seen[], childEnd: number) => seen.filter(({ text, at }) => text === "Done" && at < childEnd).map(({ text }) => text);

  for (const viewport of VIEWPORTS) {
    const w = viewport.width;

    it(`TR11-E2E-NONCURRENT-${w}: a conversation not shown reads "${RUNNING_WORDS}" while its child runs, also after a reload, then "Done"`, async () => {
      const a = await newThread();
      const b = await newThread();
      const { watched, page } = await openPage(viewport, a);
      try {
        const approvedAt = await spawnAndApprove(page);
        await page.getByText(SPAWN_REPLY).first().waitFor({ timeout: 30_000 });
        await waitAnswered(page);
        // Precondition (r10): shown, A's row reads its running child; so the child runs past A's turn.
        await openRail(page);
        expect(await readStatus(page, a, /subagent running/, 15_000), "precondition: A, shown, reads its running child").toBe(RUNNING_WORDS);
        // B becomes the conversation shown; A is not shown.
        await closeRail(page);
        await show(page, b);
        await send(page, PLAIN_WORDS);
        await page.getByText(PLAIN_REPLY).first().waitFor({ timeout: 30_000 });
        await waitAnswered(page);
        await openRail(page);
        const notShown = {
          current: await row(page, a).getAttribute("data-current"),
          status: await readStatus(page, a, /subagent running/, 10_000),
          cutOff: await cutOff(page, a)
        };
        await page.screenshot({ path: path.join(artifactsDir(), `tr11-noncurrent-${w}-before-reload.png`) });
        await page.reload();
        await page.waitForSelector(input);
        await openRail(page);
        const reloaded = {
          current: await row(page, a).getAttribute("data-current"),
          status: await readStatus(page, a, /subagent running/, 10_000),
          cutOff: await cutOff(page, a)
        };
        await page.screenshot({ path: path.join(artifactsDir(), `tr11-noncurrent-${w}-after-reload.png`) });
        const stillRunning = Date.now() < approvedAt + CHILD_MS - 2_000;
        expect({ stillRunning, notShown, reloaded }, `A's row while its child runs, A not shown (B is), at ${w}`).toEqual({
          stillRunning: true,
          notShown: { current: "false", status: RUNNING_WORDS, cutOff: [] },
          reloaded: { current: "false", status: RUNNING_WORDS, cutOff: [] }
        });
        // Once the child ends, A's row (still not shown) reads plain "Done".
        const left = approvedAt + CHILD_MS - Date.now();
        expect(await readStatus(page, a, /^Done$/, left + 20_000), `A's row after its child ended, at ${w}`).toBe("Done");
      } finally { await watched.context.close(); }
    }, 180_000);

    it(`TR11-E2E-N2-SWITCH-${w}: an earlier turn's running child keeps "${RUNNING_WORDS}" on the row 3 s and 8 s after switching to another conversation`, async () => {
      const a = await newThread();
      const b = await newThread();
      const { watched, page } = await openPage(viewport, a);
      try {
        const approvedAt = await spawnAndApprove(page);
        await page.getByText(SPAWN_REPLY).first().waitFor({ timeout: 30_000 });
        await waitAnswered(page);
        // A second, plain turn in A ends while the first turn's child runs.
        await send(page, PLAIN_WORDS);
        await page.getByText(PLAIN_REPLY).first().waitFor({ timeout: 30_000 });
        await waitAnswered(page);
        await openRail(page);
        // Precondition (r10): A open, its row reads the earlier turn's running child.
        expect(await readStatus(page, a, /subagent running/, 15_000), "precondition: A, open, reads its running child").toBe(RUNNING_WORDS);
        // Switch to B from the list, then sample A's row 3 s and 8 s after the switch.
        await row(page, b).locator('[data-testid="thread-open"]').click();
        const switchedAt = Date.now();
        await expect.poll(() => page.locator('[data-testid="chat-view"]').getAttribute("data-thread-id"), { timeout: 15_000 }).toBe(b);
        // `after` is the earliest read: from then on A's row is read again while it lacks the running count, within
        // SETTLE_MS (a row that mounts again with the list paints, then reads its children again); the last reading is checked.
        const running = { current: "false", status: RUNNING_WORDS, tone: "tone-info" };
        const sample = async (after: number) => {
          await page.waitForTimeout(Math.max(0, switchedAt + after - Date.now()));
          await openRail(page);
          let read = await rowReading(page, a);
          await expect.poll(async () => (read = await rowReading(page, a)), { timeout: SETTLE_MS, message: `A's row ${after} ms after switching to B, at ${w}` })
            .toEqual(running);
          return read;
        };
        const at3 = await sample(3_000);
        const at8 = await sample(8_000);
        await page.screenshot({ path: path.join(artifactsDir(), `tr11-n2-switch-${w}.png`) });
        const stillRunning = Date.now() < approvedAt + CHILD_MS - 2_000;
        expect({ stillRunning, at3, at8 }, `A's row after switching to B, at ${w}`).toEqual({
          stillRunning: true,
          at3: { current: "false", status: RUNNING_WORDS, tone: "tone-info" },
          at8: { current: "false", status: RUNNING_WORDS, tone: "tone-info" }
        });
      } finally { await watched.context.close(); }
    }, 180_000);

    it(`TR11-E2E-NO-FLASH-${w}: the row never paints a plain "Done" before the running count, shown or not, also after a reload`, async () => {
      const a = await newThread();
      const b = await newThread();
      const { watched, page } = await openPage(viewport, a, a);
      try {
        // At 1440 the list is open beside the story through the whole turn; at 390 it opens (in the story's place) once
        // the spawn is approved, so A's row mounts while the turn ends or just after.
        if (w === WIDE.width) await openRail(page);
        const approvedAt = await spawnAndApprove(page);
        const childEnd = approvedAt + CHILD_MS - 2_000;
        if (w !== WIDE.width) await openRail(page);
        const shownCount = await readStatus(page, a, /subagent running/, 30_000);
        const shownSeen = await seenOf(page);
        // A not shown: B is, and the page loads again with B; the observer records A's row from the new page's start.
        await closeRail(page);
        await show(page, b);
        await page.reload();
        await page.waitForSelector(input);
        await openRail(page);
        const reloadCount = await readStatus(page, a, /subagent running/, 10_000);
        const reloadSeen = await seenOf(page);
        const current = await row(page, a).getAttribute("data-current");
        const result = {
          stillRunning: Date.now() < childEnd,
          shown: { countShown: /subagent running/.test(shownCount), plainDone: plainDone(shownSeen, childEnd) },
          reloaded: { current, countShown: /subagent running/.test(reloadCount), plainDone: plainDone(reloadSeen, childEnd) }
        };
        const trail = `shown, A's status texts: ${JSON.stringify(shownSeen.map(({ text, at }) => `${at - approvedAt}ms ${text}`))}; `
          + `after reload, A not shown: ${JSON.stringify(reloadSeen.map(({ text, at }) => `${at - approvedAt}ms ${text}`))}`;
        expect(result, `A's status line at ${w}: ${trail}`).toEqual({
          stillRunning: true,
          shown: { countShown: true, plainDone: [] },
          reloaded: { current: "false", countShown: true, plainDone: [] }
        });
      } finally { await watched.context.close(); }
    }, 180_000);

    it(`TR11-E2E-CONTROL-${w}: a turn with no child reads plain "Done"; the shown conversation with a running child keeps its count`, async () => {
      const plain = await newThread();
      const spawning = await newThread();
      const { watched, page } = await openPage(viewport, plain);
      try {
        await send(page, PLAIN_WORDS);
        await page.getByText(PLAIN_REPLY).first().waitFor({ timeout: 30_000 });
        await waitAnswered(page);
        await openRail(page);
        const plainFirst = await readStatus(page, plain, /^Done$/, 15_000);
        await page.waitForTimeout(3_000); // a count would show by now (the first read is at once, then every 2 s)
        const plainLater = await readStatus(page, plain, /^Done$/, 0);
        await closeRail(page);
        await show(page, spawning);
        await spawnAndApprove(page);
        await page.getByText(SPAWN_REPLY).first().waitFor({ timeout: 30_000 });
        await waitAnswered(page);
        await openRail(page);
        const shownRunning = await readStatus(page, spawning, /subagent running/, 15_000);
        const shownCurrent = await row(page, spawning).getAttribute("data-current");
        const shownCut = await cutOff(page, spawning);
        await page.screenshot({ path: path.join(artifactsDir(), `tr11-control-${w}.png`) });
        expect({ plainFirst, plainLater, shownRunning, shownCurrent, shownCut }).toEqual({
          plainFirst: "Done", plainLater: "Done", shownRunning: RUNNING_WORDS, shownCurrent: "true", shownCut: []
        });
      } finally { await watched.context.close(); }
    }, 180_000);
  }
});
