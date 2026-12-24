// W5 x W10: Chat on Omega Studio's page under `omega dev --max-concurrent-runs 1`, end to end, in Chromium, Firefox
// and WebKit (Playwright 1.60.0) against the BUILT `omega dev` and its real worker, on a copy of the Studio fixture
// project. The only fake is the model: `support` uses a function model (deterministic) that streams its answer word
// by word, 250 ms apart ("Reply N to: …"). The only slot is taken by another thread's long reply, started over the
// API and cancelled when the test frees the slot, so a reply sent from the page waits `queued` for as long as the
// test looks at it. On the merge as it was, the page showed such a reply as Queued with Send (no Stop), sent a second
// message the server accepted, and never showed the answer until a reload.

import { rm } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const C = {
  view: '[data-testid="chat-view"]',
  input: '[data-testid="chat-input"]',
  send: '[data-testid="chat-send"]',
  stop: '[data-testid="chat-stop"]',
  note: '[data-testid="chat-note"]',
  agent: '[data-testid="chat-message"][data-role="agent"]',
  text: '[data-testid="chat-text"]'
} as const;

/** The slot-taking reply's message: about 300 words, so its answer streams for about 36 s unless it is cancelled. */
const LONG = `Hold the only slot: ${"tell me about tracking numbers delivery windows and parcels ".repeat(38)}`;

const threadOf = (page: Page) => decodeURIComponent(new URL(page.url()).hash.slice(1).split("?")[0]!.replace(/^\/t\//, ""));

/** The last reply on the page is `status`, and the page is (or is not) answering. */
function lastReply(page: Page, status: string, answering: boolean, count: number): Promise<unknown> {
  return page.waitForFunction(([state, busy, wanted]) => {
    const replies = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
    return replies.length === wanted && replies[replies.length - 1]?.getAttribute("data-status") === state &&
      document.querySelector('[data-testid="chat-view"]')?.getAttribute("data-answering") === String(busy);
  }, [status, answering, count] as const, { timeout: 30_000 });
}

describe.each(e2eEngines())("W5 x W10 chat under --max-concurrent-runs 1 in %s (built omega dev; support streams, function model (deterministic))",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let watched: WatchedContext;
    let page: Page;
    let threadId = "";
    const posts: string[] = [];
    /** Slot-taking runs; one a test left running is cancelled after it, so the next test starts with a free slot. */
    const slots: string[] = [];
    const busy = async () => (await dev.api<{ runs: Array<{ status: string }> }>("/studio/v1/runs")).runs
      .filter((run) => run.status === "running" || run.status === "queued").length;

    const post = (route: string, body: unknown) => fetch(`${dev.url}${route}`, {
      method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json", prefer: "respond-async" },
      body: JSON.stringify(body)
    });
    /** Another thread's long reply takes the only slot; it runs until `free` cancels it. */
    const takeSlot = async () => {
      const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "support" });
      const response = await post(`/studio/v1/threads/${encodeURIComponent(thread.id)}/chat/messages`, { message: LONG });
      expect(response.status).toBe(202);
      const run = (await response.json()) as { id: string; status: string };
      slots.push(run.id);
      expect(run.status).toBe("running");
      const free = async () => { expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(run.id)}/cancel`, {})).status).toBe("cancelled"); };
      return { runId: run.id, free };
    };
    const runOf = (runId: string) => dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);

    beforeAll(async () => {
      ws = await workspace(`chat-limit-${engine}`);
      dev = await startDev(ws.project, ws.env, 0, ["--max-concurrent-runs", "1"]);
      browser = await launchEngine(engine, ws.env);
      watched = await watchedContext(browser);
      page = await watched.context.newPage();
      // The list of chats asks for its count again after a change, at a moment of its own; that reads and sends nothing.
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (request.method() === "POST" && !pathname.endsWith("/threads/count")) posts.push(pathname);
      });
    }, 120_000);

    afterEach(async () => {
      for (const runId of slots.splice(0)) {
        if ((await runOf(runId)).status === "running") await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}/cancel`, {});
      }
      // Whatever waited behind it runs and ends.
      await expect.poll(busy, { timeout: 30_000, interval: 200 }).toBe(0);
    });

    afterAll(async () => {
      await browser?.close();
      killAllDevServers();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    it("fake-detector: a reply waiting queued offers Stop, a concurrent API send gets 409 thread_busy and the page sends nothing; once the " +
      "slot frees it streams in and is answered with no reload; the next message is given its answer", async () => {
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.locator(S.entryRow("support")).click();
      await page.waitForSelector(C.view);
      const slot = await takeSlot();
      // A marker a reload would lose, and every text the reply shows while it is running.
      await page.evaluate(() => {
        const marks = window as unknown as Record<string, unknown>;
        const samples: string[] = [];
        marks.__sameDocument = true;
        marks.__running = samples;
        marks.__sampler = setInterval(() => {
          const reply = document.querySelector('[data-testid="chat-message"][data-role="agent"]');
          if (reply?.getAttribute("data-status") === "running") samples.push(reply.querySelector('[data-testid="chat-text"]')?.textContent ?? "");
        }, 20);
      });
      await page.locator(C.input).fill("Hello while queued");
      await page.locator(C.input).press("Enter");
      await lastReply(page, "queued", true, 1);
      threadId = threadOf(page);
      const queued = (await page.locator(C.agent).last().getAttribute("data-run-id"))!;
      expect((await runOf(queued)).status).toBe("queued");
      // Send has become Stop; the API's send on the thread is refused, and so is the page's: nothing is sent.
      await page.waitForSelector(C.stop);
      expect(await page.locator(C.send).count()).toBe(0);
      const api = await post(`/studio/v1/threads/${encodeURIComponent(threadId)}/chat/messages`, { message: "Me too" });
      expect(api.status).toBe(409);
      expect(((await api.json()) as { error: { code: string } }).error.code).toBe("thread_busy");
      const sent = posts.length;
      await page.locator(C.input).fill("A second message");
      await page.locator(C.input).press("Enter");
      expect(await page.locator(C.input).inputValue() === "A second message", "the message stays in the box").toBe(true);
      expect(await page.locator(C.note).textContent() === "Wait for the answer or stop it", "the note says to wait or stop").toBe(true);
      expect(posts.length).toBe(sent);
      expect((await dev.api(`/studio/v1/threads/${encodeURIComponent(threadId)}/runs`)).runs).toHaveLength(1);
      expect([(await runOf(queued)).status, (await runOf(slot.runId)).status]).toEqual(["queued", "running"]);
      // The slot frees: the same page shows the reply arriving, then its answer.
      await slot.free();
      await lastReply(page, "succeeded", false, 1);
      const samples = await page.evaluate(() => {
        const marks = window as unknown as { __sampler: number; __running: string[]; __sameDocument?: boolean };
        clearInterval(marks.__sampler);
        return { running: marks.__running, sameDocument: marks.__sameDocument === true };
      });
      const answer = "Reply 1 to: Hello while queued";
      expect(await page.locator(C.agent).last().locator(C.text).textContent() === answer, "the first reply is the whole answer").toBe(true);
      expect(samples.sameDocument, "the page was not reloaded").toBe(true);
      const partial = [...new Set(samples.running)].filter((text) => text !== "" && text !== "Writing…" && text !== answer);
      expect(partial.length, "partial texts seen while the reply streamed").toBeGreaterThanOrEqual(2);
      for (const [index, text] of partial.entries()) expect(answer.startsWith(text.trimEnd()), `partial text ${index} is a prefix of the answer`).toBe(true);
      expect((await runOf(queued)).status).toBe("succeeded");
      // The message kept in the box goes now, and its turn is given the conversation with the first answer.
      await page.locator(C.input).press("Enter");
      await lastReply(page, "succeeded", false, 2);
      const second = (await page.locator(C.agent).last().getAttribute("data-run-id"))!;
      expect(await page.locator(C.agent).last().locator(C.text).textContent() === "Reply 2 to: A second message", "the second reply answers the kept message").toBe(true);
      // The turn's input, as its run's input step recorded it.
      const steps = (await runOf(second)).steps as Array<{ nodeId: string; output: { history: unknown } }>;
      expect(steps.find((step) => step.nodeId === "input")?.output.history).toEqual([
        { role: "user", content: "Hello while queued" }, { role: "assistant", content: answer }
      ]);
    }, 120_000);

    it("Stop on a reply that waits queued gives Stopped before it ever runs; the page offers Send again", async () => {
      const slot = await takeSlot();
      const cancels = posts.filter((pathname) => pathname.endsWith("/cancel")).length;
      const replies = await page.locator(C.agent).count();
      await page.locator(C.input).fill("Stop me before I start");
      await page.locator(C.input).press("Enter");
      await lastReply(page, "queued", true, replies + 1);
      const queued = (await page.locator(C.agent).last().getAttribute("data-run-id"))!;
      await page.locator(C.stop).click();
      await lastReply(page, "cancelled", false, replies + 1);
      expect(await page.locator(C.agent).last().locator('[data-testid="chat-reply-status"]').textContent() === "Stopped", "the queued reply reads Stopped").toBe(true);
      expect(posts.filter((pathname) => pathname.endsWith("/cancel")).length).toBe(cancels + 1);
      const run = await runOf(queued);
      expect([run.status, run.steps]).toEqual(["cancelled", []]);
      expect((await runOf(slot.runId)).status).toBe("running");
      await slot.free();
      await page.waitForSelector(C.send);
      expect(threadOf(page)).toBe(threadId);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    }, 120_000);
  });
