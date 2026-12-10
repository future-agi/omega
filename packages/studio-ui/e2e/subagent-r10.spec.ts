// Studio's subagent tree, r10, in a real browser: the docs project's lead agent (docs/public-docs/orchestration/subagents.md,
// "Subagents in Omega Studio") calls subagent_session_start against a scripted OpenAI-compatible server on 127.0.0.1;
// its reviewer child is a node process held for CHILD_MS so it runs past its turn. Fix 1: approving the spawn with the
// Subagents panel open shows the child (or a "Starting subagent" row) within 1 s and focuses it, at 1440x900 and
// 390x844. Fix 2: a conversation's row in the rail keeps the running count of an earlier turn after a later turn ends,
// and does not take the done look while the child runs. Fix 6: at 1440x900 (beside the chat, not a modal) Tab from the
// panel's last control wraps to its first. Deterministic fixture model; no live provider.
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
const input = '[data-testid="chat-input"]';
const drawer = '[data-testid="subagents-drawer"]';
/** How long the reviewer child runs: long past its turn's end and the checks made while it runs. */
const CHILD_MS = 45_000;
const SPAWN_WORDS = "Hand the diff to the reviewer";
const PLAIN_WORDS = "Say hi";
const SPAWN_REPLY = "The reviewer reports: looks fine.";
const PLAIN_REPLY = "Hi there.";

type Content = string | null | Array<{ type?: string; text?: string }>;
type Asked = { stream?: boolean; model?: string; messages?: Array<{ role?: string; content?: Content }> };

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

describe.each(e2eEngines())("Studio subagent tree r10 in %s", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let model: Awaited<ReturnType<typeof fakeModel>>;
  let client: StudioClient;

  beforeAll(async () => {
    model = await fakeModel();
    ws = await workspace(`subagent-r10-${engine}`);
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

  /** A new conversation with the lead, shown at `viewport`. */
  async function openThread(viewport: { width: number; height: number }) {
    const threadId = (await client.createThread({ entryId: "lead" })).id;
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.evaluate((id) => { location.hash = `#/t/${id}`; }, threadId);
    await page.waitForSelector(input);
    return { threadId, watched, page };
  }

  async function send(page: Page, words: string): Promise<void> {
    await page.locator(input).fill(words);
    await page.locator(input).press("Enter");
  }

  /** Alt+S opens the conversation's Subagents panel. */
  async function openPanel(page: Page): Promise<void> {
    await page.keyboard.press("Alt+KeyS");
    await page.locator(drawer).waitFor({ timeout: 15_000 });
  }

  /** Fix 1 at one size: what the panel shows 1 s after Approve is clicked in its card. */
  async function approveInPanel(viewport: { width: number; height: number }) {
    const { watched, page } = await openThread(viewport);
    try {
      await send(page, SPAWN_WORDS);
      // The spawn waits for a person: its card shows in the chat.
      await page.locator('[data-testid="decision-approve"]').first().waitFor({ timeout: 60_000 });
      await openPanel(page);
      const approve = page.locator(`${drawer} [data-testid="subagents-pending"] [data-testid="decision-approve"]`);
      await approve.waitFor({ timeout: 15_000 });
      await page.waitForTimeout(300); // layout settles
      await page.screenshot({ path: path.join(artifactsDir(), `fix1-${viewport.width}-before.png`) });
      await approve.click();
      // Within 1000 ms of the click: a row for the child (or the starting row), no empty words, focus in the panel.
      const settled = await page.waitForFunction((selector) => {
        const panel = document.querySelector(selector);
        if (panel === null) return false;
        const text = panel.textContent ?? "";
        const row = panel.querySelector('[role="treeitem"]') !== null || panel.querySelector('[data-testid="subagents-starting"]') !== null || /Starting subagent/.test(text);
        const empty = /started no subagents|No turn of this conversation started a subagent/.test(text);
        return row && !empty && panel.contains(document.activeElement);
      }, drawer, { timeout: 1_000, polling: 50 }).then(() => true, () => false);
      const seen = await page.evaluate((selector) => {
        const panel = document.querySelector(selector);
        const text = panel?.textContent ?? "";
        const active = document.activeElement;
        return {
          panelShown: panel !== null,
          childOrStartingRow: panel !== null && (panel.querySelector('[role="treeitem"]') !== null || panel.querySelector('[data-testid="subagents-starting"]') !== null || /Starting subagent/.test(text)),
          emptyWords: /started no subagents|No turn of this conversation started a subagent/.test(text),
          focusInPanel: panel !== null && panel.contains(active),
          focused: active === null ? "null" : `${active.tagName}${active.getAttribute("data-testid") === null ? "" : `[${active.getAttribute("data-testid")}]`}`,
          panelText: text.replace(/\s+/g, " ").slice(0, 240)
        };
      }, drawer);
      await page.screenshot({ path: path.join(artifactsDir(), `fix1-${viewport.width}-after.png`) });
      return { size: `${viewport.width}x${viewport.height}`, settled, childOrStartingRow: seen.childOrStartingRow, emptyWords: seen.emptyWords, focusInPanel: seen.focusInPanel, seen };
    } finally { await watched.context.close(); }
  }

  it("fix 1: approving a spawn with the panel open shows the child or a starting row within 1 s and focuses it", async () => {
    const results = [];
    for (const viewport of [WIDE, PHONE]) results.push(await approveInPanel(viewport));
    const got = results.map(({ size, settled, childOrStartingRow, emptyWords, focusInPanel }) => ({ size, settled, childOrStartingRow, emptyWords, focusInPanel }));
    expect(got, `1 s after Approve: ${JSON.stringify(results.map(({ size, seen }) => ({ size, ...seen })))}`).toEqual([
      { size: "1440x900", settled: true, childOrStartingRow: true, emptyWords: false, focusInPanel: true },
      { size: "390x844", settled: true, childOrStartingRow: true, emptyWords: false, focusInPanel: true }
    ]);
  }, 200_000);

  it("fix 2: the conversation row keeps the running count of an earlier turn after a later turn ends", async () => {
    const { threadId, watched, page } = await openThread(WIDE);
    try {
      // Turn 1 starts the reviewer, which runs on for CHILD_MS after the turn ends.
      await send(page, SPAWN_WORDS);
      const approve = page.locator('[data-testid="decision-approve"]').first();
      await approve.waitFor({ timeout: 60_000 });
      await approve.click();
      await page.getByText(SPAWN_REPLY).first().waitFor({ timeout: 30_000 });
      await expect.poll(() => page.locator('[data-testid="chat-view"]').getAttribute("data-answering"), { timeout: 30_000 }).toBe("false");
      // Turn 2: a plain reply, no spawn; it ends while the child still runs.
      await send(page, PLAIN_WORDS);
      await page.getByText(PLAIN_REPLY).first().waitFor({ timeout: 30_000 });
      await expect.poll(() => page.locator('[data-testid="chat-view"]').getAttribute("data-answering"), { timeout: 30_000 }).toBe("false");
      const row = page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
      const turnRows = row.locator('[data-testid="thread-run"]');
      await expect.poll(() => turnRows.count(), { timeout: 15_000 }).toBe(2);
      // Precondition: the child runs (turn 1's own row says so), so what the conversation's line says is the check.
      await expect.poll(() => turnRows.first().textContent(), { timeout: 15_000, message: "turn 1's row reads its running child" }).toMatch(/1 subagent running/);
      await expect.poll(async () => row.locator('[data-testid="thread-status"]').evaluate((status) => {
        const mark = status.querySelector(".status-mark");
        const text = (status.textContent ?? "").trim();
        return { text, running: /1 subagent running/.test(text), doneLook: mark === null || mark.classList.contains("tone-success") };
      }), { timeout: 8_000, message: "the conversation's status line while turn 1's child runs after turn 2 ended" })
        .toMatchObject({ running: true, doneLook: false });
    } finally {
      await page.screenshot({ path: path.join(artifactsDir(), "fix2-1440.png") }).catch(() => undefined);
      await watched.context.close();
    }
  }, 150_000);

  it("fix 6: Tab from the last panel control at 1440 wraps inside the panel", async () => {
    const { watched, page } = await openThread(WIDE);
    try {
      await send(page, PLAIN_WORDS);
      await page.getByText(PLAIN_REPLY).first().waitFor({ timeout: 30_000 });
      await expect.poll(() => page.locator('[data-testid="chat-view"]').getAttribute("data-answering"), { timeout: 30_000 }).toBe("false");
      await openPanel(page);
      await expect.poll(() => page.locator(drawer).getAttribute("data-modal"), { message: "the panel at 1440 sits beside the chat" }).toBe("false");
      await page.locator(`${drawer} [data-testid="subagents-empty"], ${drawer} [role="treeitem"]`).first().waitFor({ timeout: 15_000 });
      // The panel's Tab stops, as a person meets them: shown, enabled, not taken out of the order.
      const stops = await page.evaluate((selector) => {
        const panel = document.querySelector<HTMLElement>(selector)!;
        const all = [...panel.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex='-1'])")]
          .filter((element) => element.getAttribute("tabindex") !== "-1" && !element.matches(":disabled") && !element.closest("[hidden], [inert]") && element.getClientRects().length > 0);
        all.forEach((element, index) => element.setAttribute("data-r10-stop", String(index)));
        return all.length;
      }, drawer);
      expect(stops, "the panel has more than one Tab stop").toBeGreaterThan(1);
      await page.locator(`${drawer} [data-r10-stop="${stops - 1}"]`).focus();
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-r10-stop"))).toBe(String(stops - 1));
      await page.keyboard.press("Tab");
      const landed = await page.evaluate((selector) => {
        const active = document.activeElement;
        const panel = document.querySelector(selector);
        return {
          inPanel: panel !== null && active !== null && panel.contains(active),
          stop: active?.getAttribute("data-r10-stop") ?? null,
          focused: active === null ? "null" : `${active.tagName}${active.getAttribute("data-testid") === null ? "" : `[${active.getAttribute("data-testid")}]`}`
        };
      }, drawer);
      expect(landed, `Tab from the last of ${stops} panel stops landed on ${landed.focused}`).toEqual({ inPanel: true, stop: "0", focused: landed.focused });
    } finally { await watched.context.close(); }
  }, 120_000);
});
