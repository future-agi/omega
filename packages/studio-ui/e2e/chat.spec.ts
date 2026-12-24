// W10: Chat for agent entries on Omega Studio's page, end to end, in Chromium, Firefox and WebKit (Playwright
// 1.60.0) against the BUILT `omega dev` and its real worker, on a copy of the Studio fixture project. The only
// fake is the model: `support` uses a function model (deterministic) that streams its answer word by word,
// 250 ms apart, and answers from what it is shown ("Reply N to: …" for the Nth message of a branch). Every
// non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page error.

import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { isDeepStrictEqual as same } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const C = {
  view: '[data-testid="chat-view"]',
  input: '[data-testid="chat-input"]',
  send: '[data-testid="chat-send"]',
  stop: '[data-testid="chat-stop"]',
  note: '[data-testid="chat-note"]',
  message: '[data-testid="chat-message"]',
  agent: '[data-testid="chat-message"][data-role="agent"]',
  user: '[data-testid="chat-message"][data-role="user"]',
  text: '[data-testid="chat-text"]',
  toolCall: '[data-testid="chat-tool-call"]'
} as const;

/** A stable JSON (sorted keys) of a value, hashed: an independent check of the server's transcript hash. */
function stableHash(value: unknown): string {
  const stable = (item: unknown): unknown => Array.isArray(item) ? item.map(stable)
    : item !== null && typeof item === "object"
      ? Object.fromEntries(Object.keys(item as object).sort().map((key) => [key, stable((item as Record<string, unknown>)[key])])) : item;
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

const routeOf = (page: Page) => {
  const [path = "", query = ""] = new URL(page.url()).hash.slice(1).split("?");
  return { threadId: decodeURIComponent(path.replace(/^\/t\//, "")), run: new URLSearchParams(query).get("run") ?? "" };
};

/** The transcript the page shows: [role, text] per message. */
function shown(page: Page): Promise<Array<[string, string]>> {
  return page.locator(C.message).evaluateAll((items) => items.map((item) =>
    [item.getAttribute("data-role") ?? "", item.querySelector('[data-testid="chat-text"]')?.textContent ?? ""] as [string, string]));
}

/**
 * Records the last reply's text each time the page renders a change to it while it is being written (a mutation
 * observer, so every text the page showed is seen once, and none is missed between the ticks of a timer).
 */
async function sampleLastReply(page: Page): Promise<void> {
  await page.evaluate(() => {
    const samples: string[] = [];
    (window as unknown as Record<string, unknown>).__chatSamples = samples;
    const look = () => {
      const replies = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
      const last = replies[replies.length - 1];
      if (last?.getAttribute("data-status") === "running") samples.push(last.querySelector('[data-testid="chat-text"]')?.textContent ?? "");
    };
    const observer = new MutationObserver(look);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-status"] });
    (window as unknown as Record<string, unknown>).__chatSampler = observer;
  });
}

async function stopSampling(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    (window as unknown as { __chatSampler: MutationObserver }).__chatSampler.disconnect();
    return (window as unknown as { __chatSamples: string[] }).__chatSamples;
  });
}

async function waitForReplies(page: Page, count: number, status = "succeeded"): Promise<void> {
  await page.waitForFunction(([wanted, state]) => {
    const replies = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
    return replies.length === wanted && replies[replies.length - 1]?.getAttribute("data-status") === state &&
      document.querySelector('[data-testid="chat-view"]')?.getAttribute("data-answering") === "false";
  }, [count, status] as const, { timeout: 30_000 });
}

/** Sends one message from the box and checks its reply arrived over time (several growing partial texts) before it finished. */
async function sendAndWatch(page: Page, message: string, replies: number): Promise<string> {
  await sampleLastReply(page);
  await page.locator(C.input).fill(message);
  await page.locator(C.input).press("Enter");
  await waitForReplies(page, replies);
  const samples = (await stopSampling(page)).filter((text) => text !== "" && text !== "Writing…");
  const final = (await page.locator(C.agent).last().locator(C.text).textContent()) ?? "";
  const partial = [...new Set(samples)].filter((text) => text !== final);
  expect(partial.length, `partial texts seen while "${message}" was answered`).toBeGreaterThanOrEqual(2);
  for (const [index, text] of partial.entries()) expect(final.startsWith(text.trimEnd()), `partial text ${index} is a prefix of the answer`).toBe(true);
  return final;
}

describe.each(e2eEngines())("W10 chat in %s (built omega dev; support uses a function model (deterministic) that streams)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  let threadId = "";
  let originalLeaf = "";
  const posts: string[] = [];

  const chatBody = async (server: DevServer, leaf?: string) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/chat${leaf === undefined ? "" : `?leaf=${leaf}`}`,
      { headers: { authorization: `Bearer ${server.token}` } });
    expect(response.status).toBe(200);
    return response.text();
  };
  const openThread = async (server: DevServer, run?: string) => {
    await page.goto(server.link);
    await page.waitForSelector(S.entriesHome);
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(threadId)}${run === undefined ? "" : `?run=${run}`}`);
    await page.waitForSelector(C.view);
  };

  beforeAll(async () => {
    ws = await workspace(`chat-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    watched = await watchedContext(browser);
    page = await watched.context.newPage();
    // The list of chats asks for its count again after a change, at a moment of its own; that reads and sends nothing.
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (request.method() === "POST" && !pathname.endsWith("/threads/count")) posts.push(pathname);
    });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("an agent entry opens in Chat; three scripted turns stream in and read in order; Chat | Graph (g) shows the agent and its tools", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector(C.view);
    expect(await page.locator('[data-testid="chat-empty"]').textContent() === "Say something to Support.", "the empty chat invites a message").toBe(true);
    expect(await page.locator('[data-testid="mode-chat"]').getAttribute("aria-pressed")).toBe("true");
    // Chat's message box is Chat's own: no border or shadow of the story's composer around its field.
    expect(await page.locator('[data-testid="chat-composer"]').evaluate((form) => {
      const style = getComputedStyle(form);
      return [style.borderTopWidth, style.boxShadow, style.marginBottom];
    })).toEqual(["0px", "none", "0px"]);
    expect(await calmViolations(page)).toEqual([]);
    const replies = [];
    replies.push(await sendAndWatch(page, "Hello there", 1));
    threadId = routeOf(page).threadId;
    expect(threadId).toMatch(/^thread_/);
    replies.push(await sendAndWatch(page, "What can you do for me today", 2));
    replies.push(await sendAndWatch(page, "Thanks for all of that help", 3));
    expect(same(replies, ["Reply 1 to: Hello there", "Reply 2 to: What can you do for me today", "Reply 3 to: Thanks for all of that help"]), "the three replies answer the three messages").toBe(true);
    const chat = JSON.parse(await chatBody(dev));
    expect(same(await shown(page), chat.transcript.map((message: { role: string; text: string }) => [message.role, message.text])), "the page shows the stored transcript").toBe(true);
    expect(chat.transcript).toHaveLength(6);
    originalLeaf = chat.leaf;
    expect(routeOf(page).run).toBe(originalLeaf);
    expect(await calmViolations(page)).toEqual([]);
    // Graph: the graph a turn runs on, with the agent's tools beside it; `g` goes back to Chat.
    await page.locator(C.input).evaluate((element) => (element as HTMLElement).blur());
    await page.keyboard.press("g");
    await page.waitForSelector('[data-testid="agent-graph"]');
    await page.waitForSelector(S.node("support"));
    expect(same(await page.locator('[data-testid="agent-tool"]').allTextContents(), ["lookup_order"]), "Graph lists the agent's one tool").toBe(true);
    expect(new URL(page.url()).hash).toContain("view=graph");
    // The story beside the map (one build) reads each chat turn as the message sent: no id from its place in the chat,
    // and the composer offers the last message, never the turn's own input (which would claim that turn again).
    await page.waitForSelector('[data-testid="turn-input"]');
    expect(same(await page.locator('[data-testid="turn-input"]').allTextContents(),
      ["Hello there", "What can you do for me today", "Thanks for all of that help"]), "each story turn reads as the message sent").toBe(true);
    expect(/chat_turn|"turn"|"after"/.test(await page.locator('[data-testid="story"]').innerText()), "the story shows no chat turn ids").toBe(false);
    // Graph's composer is a message box, as Chat's is; Advanced input holds the last message as the agent's JSON.
    await page.waitForSelector('[data-testid="composer-message"]');
    // Advanced input is in the composer's Options.
    if (!(await page.locator('[data-testid="input-mode"]').isVisible())) await page.locator('[data-testid="composer-options"]').click();
    await page.locator('[data-testid="input-mode"]').click();
    expect(await page.locator('[data-testid="run-input"]').inputValue() === JSON.stringify("Thanks for all of that help", null, 2), "Advanced input holds the last message").toBe(true);
    // The story's composer keeps its own box, inset under the turns (input.css), never Chat's full-width form.
    // Its frame is the shared message box (composer-box) inside it, as Chat's is.
    expect(await page.locator('[data-testid="input-editor"]').evaluate((form) => {
      const style = getComputedStyle(form);
      const frame = form.querySelector<HTMLElement>('[data-testid="composer-box"]');
      return [style.marginLeft, style.marginRight, style.marginBottom, frame === null ? "none" : getComputedStyle(frame).borderTopWidth];
    })).toEqual(["40px", "40px", "16px", "1px"]);
    expect(await calmViolations(page)).toEqual([]);
    await page.locator('[data-testid="mode-chat"]').click();
    await page.waitForSelector(C.view);
    await waitForReplies(page, 3);
    expect((await shown(page)).length).toBe(6);
  }, 90_000);

  it("fake-detector: after an omega dev restart the history is intact and the transcript is byte-identical", async () => {
    const before = await chatBody(dev);
    dev.child.kill("SIGKILL");
    await dev.exited;
    dev = await startDev(ws.project, ws.env);
    expect(await chatBody(dev) === before, "the stored chat is unchanged").toBe(true);
    await openThread(dev);
    await waitForReplies(page, 3);
    expect(same(await shown(page), JSON.parse(before).transcript.map((message: { role: string; text: string }) => [message.role, message.text])), "the page shows the stored transcript").toBe(true);
  }, 90_000);

  it("fake-detector: editing turn 2 makes a branch the rail shows; the original branch's transcript hash is unchanged", async () => {
    const original = JSON.parse(await chatBody(dev, originalLeaf));
    // The rail lists the thread's runs: one per reply.
    await expect.poll(() => page.locator(S.threadRun).count()).toBe(3);
    const second = page.locator(C.user).nth(1);
    await second.hover();
    await second.locator('[data-testid="chat-edit"]').click();
    await page.locator('[data-testid="chat-edit-field"]').fill("Tell me something else");
    await page.locator('[data-testid="chat-edit-field"]').press("Enter");
    await waitForReplies(page, 2);
    expect(same(await shown(page), [
      ["user", "Hello there"], ["agent", "Reply 1 to: Hello there"], ["user", "Tell me something else"], ["agent", "Reply 2 to: Tell me something else"]
    ]), "the edited branch shows the new message and its reply").toBe(true);
    const branchLeaf = routeOf(page).run;
    expect(branchLeaf).not.toBe(originalLeaf);
    expect(await page.locator(C.user).nth(1).locator('[data-testid="chat-choices"]').getAttribute("data-count")).toBe("2");
    await expect.poll(() => page.locator(S.threadRun).count()).toBe(4);
    expect(await page.locator(`${S.threadRun}[data-run-id="${branchLeaf}"]`).count()).toBe(1);
    const kept = JSON.parse(await chatBody(dev, originalLeaf));
    expect(kept.transcriptHash).toBe(original.transcriptHash);
    expect(stableHash(kept.transcript)).toBe(stableHash(original.transcript));
    // Back to the first version of message 2: the original branch, whole.
    await page.locator(C.user).nth(1).locator('[data-testid="chat-choice-previous"]').click();
    await expect.poll(() => routeOf(page).run).toBe(originalLeaf);
    await waitForReplies(page, 3);
    expect(same((await shown(page)).map(([, text]) => text), original.transcript.map((message: { text: string }) => message.text)), "the page shows the original branch's texts").toBe(true);
  }, 90_000);

  it("retrying turn 3 adds an attempt; the previous attempt stays viewable", async () => {
    const third = page.locator(C.agent).nth(2);
    await third.hover();
    await third.locator('[data-testid="chat-retry"]').click();
    await expect.poll(() => routeOf(page).run).not.toBe(originalLeaf);
    await waitForReplies(page, 3);
    const retried = routeOf(page).run;
    const choices = page.locator(C.agent).nth(2).locator('[data-testid="chat-choices"]');
    expect([await choices.getAttribute("data-index"), await choices.getAttribute("data-count")]).toEqual(["1", "2"]);
    const chat = JSON.parse(await chatBody(dev));
    expect(chat.navigation[5].choices.map((choice: { id: string }) => choice.id)).toEqual([originalLeaf, retried]);
    await choices.locator('[data-testid="chat-choice-previous"]').click();
    await expect.poll(() => routeOf(page).run).toBe(originalLeaf);
    await expect.poll(() => page.locator(C.agent).nth(2).getAttribute("data-run-id")).toBe(originalLeaf);
    expect(await page.locator(C.agent).nth(2).locator(C.text).textContent() === "Reply 3 to: Thanks for all of that help", "the third reply is the original one").toBe(true);
  }, 90_000);

  it("tool calls are hidden by default; Show tool calls reveals the same call ids as GET", async () => {
    // The retry above may still be writing its reply (the page says so, Stop showing); a message sent now waits by design.
    await page.waitForSelector(`${C.view}[data-answering="false"]`, { timeout: 30_000 });
    await page.locator(C.input).fill("Where is order 42 right now");
    await page.locator(C.input).press("Enter");
    await waitForReplies(page, 4);
    expect(await page.locator(C.agent).last().locator(C.text).textContent() === "Order 42 has shipped.", "the reply is the tool's answer").toBe(true);
    expect(await page.locator(C.toolCall).count()).toBe(0);
    await page.locator('[data-testid="chat-menu"]').click();
    await page.locator('[data-testid="chat-tool-calls-toggle"]').click();
    await page.waitForSelector(C.toolCall);
    const shownIds = await page.locator(C.toolCall).evaluateAll((items) => items.map((item) => item.getAttribute("data-call-id")));
    const runId = await page.locator(C.agent).last().getAttribute("data-run-id");
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId!)}`);
    const stepIds = run.steps.filter((step: { kind: string }) => step.kind === "agent")
      .flatMap((step: { output: { toolResults: Array<{ id: string }> } }) => step.output.toolResults.map((result) => result.id));
    expect(stepIds.length).toBe(1);
    expect(shownIds).toEqual(stepIds);
    expect(await calmViolations(page)).toEqual([]);
    await page.locator('[data-testid="chat-menu"]').click();
    await page.locator('[data-testid="chat-tool-calls-toggle"]').click();
    expect(await page.locator(C.toolCall).count()).toBe(0);
  }, 90_000);

  it("a send from the page while an API-started reply is written gets 409 thread_busy: the page says so, keeps the message and offers Stop",
    async () => {
      const leaf = routeOf(page).run;
      const replies = await page.locator(C.agent).count();
      const api = await fetch(`${dev.url}/studio/v1/threads/${encodeURIComponent(threadId)}/chat/messages`, {
        method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json", prefer: "respond-async" },
        body: JSON.stringify({ message: `From the API: ${"tell me about tracking numbers and delivery windows ".repeat(4)}`, after: leaf })
      });
      expect(api.status).toBe(202);
      const elsewhere = (await api.json()).id as string;
      // The page has not heard of that reply: it still offers Send, and its send is refused by the server.
      expect(await page.locator(C.send).count()).toBe(1);
      const refused = page.waitForResponse((response) => response.url().endsWith("/chat/messages") && response.request().method() === "POST");
      await page.locator(C.input).fill("Are you there");
      await page.locator(C.input).press("Enter");
      expect((await refused).status()).toBe(409);
      await page.waitForSelector(C.stop);
      expect(await page.locator(C.note).textContent() === "Wait for the answer or stop it", "the note says to wait or stop").toBe(true);
      expect(await page.locator(C.input).inputValue() === "Are you there", "the message stays in the box").toBe(true);
      expect(await page.locator(C.send).count()).toBe(0);
      // The branch shown is unchanged; once the API's reply is done the page offers Send again.
      await page.waitForSelector(C.send, { timeout: 30_000 });
      expect(routeOf(page).run).toBe(leaf);
      expect(await page.locator(C.agent).count()).toBe(replies);
      expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(elsewhere)}`)).status).toBe("succeeded");
      expect(await page.locator(C.note).textContent() === "", "the note is empty once the turn ends").toBe(true);
      expect(await calmViolations(page)).toEqual([]);
    }, 90_000);

  it("while a reply is written a concurrent API send gets 409 thread_busy and the page sends nothing; Stop gives Stopped", async () => {
    const replies = await page.locator(C.agent).count();
    await page.locator(C.input).fill("Please write a long answer about every single thing you know about shipping and about parcels, carriers, " +
      "warehouses, customs, labels, tracking numbers, delays, refunds and returns, and keep going for as long as you can");
    await page.locator(C.input).press("Enter");
    await page.waitForFunction(() => document.querySelector('[data-testid="chat-view"]')?.getAttribute("data-answering") === "true");
    await page.waitForFunction(() => {
      const items = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
      return (items[items.length - 1]?.querySelector('[data-testid="chat-text"]')?.textContent ?? "").startsWith("Reply");
    });
    const response = await fetch(`${dev.url}/studio/v1/threads/${encodeURIComponent(threadId)}/chat/messages`, {
      method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json" }, body: JSON.stringify({ message: "Me too" })
    });
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("thread_busy");
    // Send has become Stop; a second message waits, with the reason in plain words, and nothing is sent.
    expect(await page.locator(C.send).count()).toBe(0);
    expect(await page.locator(C.note).textContent() === "Wait for the answer or stop it", "the note says to wait or stop").toBe(true);
    const sent = posts.length;
    await page.locator(C.input).fill("A second message");
    await page.locator(C.input).press("Enter");
    expect(await page.locator(C.input).inputValue() === "A second message", "the message stays in the box").toBe(true);
    expect(posts.length).toBe(sent);
    await page.locator(C.stop).click();
    await waitForReplies(page, replies + 1, "cancelled");
    const stopped = page.locator(C.agent).last();
    expect(await stopped.locator('[data-testid="chat-reply-status"]').textContent() === "Stopped", "the stopped reply reads Stopped").toBe(true);
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent((await stopped.getAttribute("data-run-id"))!)}`);
    expect(run.status).toBe("cancelled");
    expect(posts.filter((pathname) => pathname.endsWith("/cancel"))).toHaveLength(1);
    expect(await page.locator(C.send).count()).toBe(1);
    expect(await calmViolations(page)).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  }, 90_000);
});
