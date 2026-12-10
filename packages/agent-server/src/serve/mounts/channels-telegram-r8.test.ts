import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { resetBuckets } from "./channel-cue.js";
import { ChannelInbox } from "./channel-inbox.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

// Round 8, Telegram: typing is renewed before its 5 s lapse even while drafts or edits flow, none goes out after the final, and a
// throttled draft or edit resumes at Retry-After (plus at most 150 ms). Fixture: the real mount with a faked clock, a fake Studio run
// stream and a stand-in Bot API behind the mount's fetch option; each call is logged with its time since the inbound update.
// Evidence class: deterministic fixture, not a live Telegram run.
const realTimeout = globalThis.setTimeout;
const nap = (ms = 8) => new Promise<void>(resolve => realTimeout(resolve, ms));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.useRealTimers(); vi.restoreAllMocks(); resetBuckets(); // each fixture has its own faked clock, so none may inherit a bucket
});
const secret = () => randomBytes(32).toString("hex");
async function until(check: () => boolean, label = "condition") {
  for (let i = 0; i < 1500; i += 1) { if (check()) return; await vi.advanceTimersByTimeAsync(10); await nap(3); }
  throw new Error(`timed out waiting for ${label}`);
}
const PRIVATE = "555", GROUP = "-1001", STEP = 50, TYPING_MAX_MS = 4_000, TOLERANCE_MS = 100;
const privateUpdate = () => ({ update_id: 41, message: { message_id: 141, from: { id: 7 }, chat: { id: Number(PRIVATE), type: "private" }, text: "Compare plan A and plan B" } });
const groupUpdate = () => ({ update_id: 42, message: { message_id: 142, from: { id: 7 }, chat: { id: Number(GROUP), type: "supergroup" }, text: "Ada" } });
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Factory = (config: Record<string, unknown>, options: { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
  auth: ServeAuthHandlers; draining: () => boolean; stopped?: () => boolean; fetch: typeof fetch; inbox: ChannelInbox }) => Mount;
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
const limited = (seconds: number) => Response.json({ ok: false, error_code: 429, description: `Too Many Requests: retry after ${seconds}`, parameters: { retry_after: seconds } }, { status: 429 });
type Call = { t: number; method: string; body: Record<string, unknown>; ok: boolean };
async function serve() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const modulePath = "./channels-telegram.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createTelegramChannelMount, "Telegram channel mount must be implemented").toBeTypeOf("function");
  const createMount = module!.createTelegramChannelMount as Factory;
  const token = secret(), upstreamToken = secret(), botToken = `123456789:${secret()}`, secretToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [], posts: Call[] = [];
  const state = { hold: true, output: "Plan A costs less than plan B.",
    /** Answers the nth call (1-based) of a Bot API method instead of accepting it. */
    answer: undefined as undefined | ((method: string, nth: number) => Response | undefined) };
  const boundAuth = bindThreadResourceAuth({}, { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id) } } as unknown as StudioDevStore)!;
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") return reply({ threads: [], total: 0, nextOffset: null });
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
      }
      const getThread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (getThread && method === "GET") { const thread = threads.find(t => t.id === getThread[1]); return reply(thread ?? { error: { code: "not_found", message: "x" } }, thread ? 200 : 404); }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const known = runs.find(run => run.threadId === start[1]); if (known) return reply(known, 202);
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => { try { reply({ ...run, status: "succeeded", output: state.output }); } catch { /* connection gone */ } };
        if (state.hold) held.push(answer); else answer(); return;
      }
      if (/^\/studio\/v1\/runs\/([^/]+)\/stream$/.exec(url.pathname) && method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); return;
      }
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  let inbound = 0, sentCount = 0;
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop()!, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const nth = posts.filter(post => post.method === method).length + 1, t = Date.now() - inbound;
    let response = state.answer?.(method, nth);
    if (response === undefined) {
      if (method === "sendMessage") { sentCount += 1; response = Response.json({ ok: true, result: { message_id: 899 + sentCount } }); }
      else if (method === "editMessageText") response = Response.json({ ok: true, result: { message_id: body["message_id"] } });
      else response = Response.json({ ok: true, result: true });
    }
    posts.push({ t, method, body, ok: ((await response.clone().json()) as { ok: boolean }).ok === true });
    return response;
  };
  const mount = createMount({ deploymentId: "fixture-deployment", entryId: "greet", allowedChats: [GROUP, PRIVATE],
    botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" } },
  { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport, inbox: new ChannelInbox() });
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: boundAuth,
    mounts: [{ name: "telegram-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => {
    release(); let done = false;
    void Promise.allSettled([front.close(100), mount.close(0)]).then(() => { done = true; });
    for (let i = 0; i < 400 && !done; i += 1) { await vi.advanceTimersByTimeAsync(50); await nap(2); }
  });
  let seq = 0;
  const frameText = (text: string) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: "agent", text, model: null, turn: 1, callId: "call-1" } })}\n\n`;
  const advance = async (ms: number) => { for (let left = ms; left > 0; left -= STEP) { await vi.advanceTimersByTimeAsync(Math.min(STEP, left)); await nap(2); } };
  const api = {
    posts, state, advance, now: () => Date.now() - inbound,
    calls: (method: string) => posts.filter(post => post.method === method),
    async post(value: unknown) {
      inbound = Date.now();
      return fetch(`http://127.0.0.1:${front.port}/channels/telegram/greet`, { method: "POST", headers: { "x-telegram-bot-api-secret-token": secretToken }, body: JSON.stringify(value) });
    },
    async emit(text: string) { const frame = frameText(text); backlog.push(frame); for (const s of streams) s.write(frame); await nap(10); },
    connected: () => until(() => streams.length > 0, "the run stream"),
    /** One model frame of ` wN` every `every` ms until `untilMs` after the inbound update. */
    async words(untilMs: number, every: number) { for (let i = 0; api.now() < untilMs; i += 1) { await api.emit(i === 0 ? "w0" : ` w${i}`); await advance(every); } },
    /** Releases the run and runs the clock until the mount has delivered and settled. */
    async finish() {
      release(); let done = false; void mount.settled().then(() => { done = true; });
      for (let spent = 0; !done && spent < 120_000; spent += STEP) { await vi.advanceTimersByTimeAsync(STEP); await nap(2); }
      expect(done, "the mount settles").toBe(true);
    }
  };
  return api;
}
type Fixture = Awaited<ReturnType<typeof serve>>;
/** The gaps between consecutive sendChatAction calls, the last one counted up to `end` (the end of work). */
const typingGaps = (f: Fixture, end: number) => { const ts = f.calls("sendChatAction").map(call => call.t); return ts.map((t, i) => (ts[i + 1] ?? end) - t); };
const expectRenewed = (f: Fixture, end: number) => {
  expect(f.calls("sendChatAction").length - 1, "typing renewals after the first").toBeGreaterThanOrEqual(2);
  for (const gap of typingGaps(f, end)) expect(gap, "gap between typing calls (ms)").toBeLessThanOrEqual(TYPING_MAX_MS + TOLERANCE_MS);
};
/** Whether any sendChatAction was sent after the last call of `method`, by call order. */
const typingAfter = (f: Fixture, method: string) => f.posts.slice(f.posts.map(post => post.method).lastIndexOf(method) + 1).filter(post => post.method === "sendChatAction");

describe("r8: Telegram typing and throttled drafts and edits", { timeout: 90_000 }, () => {
  it("r8: private chat typing renews at most 4.0 s after the last sendChatAction while drafts flow", async () => {
    const f = await serve(); await f.post(privateUpdate()); await f.connected();
    await f.words(10_000, 300);
    expect(f.calls("sendMessageDraft").length, "drafts flow about every 1.2 s").toBeGreaterThanOrEqual(7);
    expectRenewed(f, f.now());
  });
  it("r8: group chat typing renews at most 4.0 s after the last sendChatAction while edits flow", async () => {
    const f = await serve(); await f.post(groupUpdate()); await f.connected();
    await f.words(14_000, 300);
    expect(f.calls("editMessageText").length, "edits flow about every 3.5 s").toBeGreaterThanOrEqual(3);
    expectRenewed(f, f.now());
  });
  it("r8: no sendChatAction after the final sendMessage/edit is sent", async () => {
    for (const [update, method] of [[privateUpdate(), "sendMessage"], [groupUpdate(), "editMessageText"]] as const) {
      const f = await serve(); await f.post(update); await f.connected();
      await f.words(update === groupUpdate() ? 8_000 : 6_000, 300);
      const before = f.calls("sendChatAction").length;
      await f.finish(); await f.advance(6_000); // 6 s past the final: no renewal may go out
      expect(f.calls(method).at(-1)?.body["text"], `the final ${method}`).toBe("Plan A costs less than plan B.");
      expect(typingAfter(f, method).map(call => call.t), `sendChatAction after the final ${method}`).toEqual([]);
      expect(before - 1, "typing renewals while the run worked (so the check above is not vacuous)").toBeGreaterThanOrEqual(1);
      await cleanups.pop()!(); vi.useRealTimers(); resetBuckets();
    }
  });
  it("r8: a throttled draft resumes within 150 ms of Retry-After", async () => {
    const f = await serve(); f.state.answer = (method, nth) => method === "sendMessageDraft" && nth === 2 ? limited(1) : undefined; // 1 is Thinking, 2 the first text
    await f.post(privateUpdate()); await f.connected(); await f.words(8_000, 300);
    const drafts = f.calls("sendMessageDraft"), throttled = drafts.find(call => !call.ok)!;
    expect(throttled, "a throttled draft").toBeDefined();
    const next = drafts.find(call => call.ok && call.t > throttled.t)!;
    expect(next.t - throttled.t, "ms from the throttled draft to the next one").toBeGreaterThanOrEqual(1_000);
    expect(next.t - throttled.t, "ms from the throttled draft to the next one").toBeLessThanOrEqual(1_150);
    expect(String(next.body["text"]).length, "the newest text").toBeGreaterThan(String(throttled.body["text"]).length);
  });
  it("r8: a throttled group edit resumes within 150 ms of Retry-After", async () => {
    const f = await serve(); f.state.answer = (method, nth) => method === "editMessageText" && nth === 1 ? limited(1) : undefined;
    await f.post(groupUpdate()); await f.connected(); await f.words(12_000, 500); // the chat bucket (3 tokens) is full again by the first edit at 3.5 s
    const edits = f.calls("editMessageText"), throttled = edits.find(call => !call.ok)!;
    expect(throttled, "a throttled edit").toBeDefined();
    const next = edits.find(call => call.ok && call.t > throttled.t)!;
    expect(next.t - throttled.t, "ms from the throttled edit to the next one").toBeGreaterThanOrEqual(1_000);
    expect(next.t - throttled.t, "ms from the throttled edit to the next one").toBeLessThanOrEqual(1_150);
    expect(String(next.body["text"]).length, "the newest text").toBeGreaterThan(String(throttled.body["text"]).length);
  });
});
