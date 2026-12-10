import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { resetBuckets } from "./channel-cue.js";
import { ChannelInbox } from "./channel-inbox.js";
import { CHANNEL_RUN_TEXT, INCOMPLETE_EMPTY, NO_ANSWER_EMPTY } from "./channel-send.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

// Fixtures: a fake Studio whose run stream emits `messages` frames and whose join is held until released, and a stand-in Telegram Bot
// API (sendMessage, sendMessageDraft, editMessageText, deleteMessage, sendChatAction) behind the mount's fetch option. Every timer and
// the clock are faked, so the walk is stepped in 50 ms slices and each Bot API call is logged with its time since the inbound update.
// Evidence class: deterministic fixture, not a live Telegram run.
const realTimeout = globalThis.setTimeout;
const nap = (ms = 8) => new Promise<void>(resolve => realTimeout(resolve, ms));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.useRealTimers(); vi.restoreAllMocks(); resetBuckets(); // each fixture has its own faked clock, so none may inherit a bucket
});
const secret = () => randomBytes(32).toString("hex");
// Waits for real I/O while the faked clock creeps on 10 ms at a time: the HTTP client's own timers (an idle socket is validated before
// it is reused) never fire on a frozen clock.
async function until(check: () => boolean, label = "condition") {
  for (let i = 0; i < 1500; i += 1) { if (check()) return; await vi.advanceTimersByTimeAsync(10); await nap(3); }
  throw new Error(`timed out waiting for ${label}`);
}
const PRIVATE = "555", GROUP = "-1001", STEP = 50;
const base = (extra: Record<string, unknown> = {}) => ({ deploymentId: "fixture-deployment", entryId: "greet", allowedChats: [GROUP, PRIVATE],
  botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" }, ...extra });
const privateUpdate = (id = 41, extra: Record<string, unknown> = {}) => ({ update_id: id,
  message: { message_id: id + 100, from: { id: 7 }, chat: { id: Number(PRIVATE), type: "private" }, text: "Compare plan A and plan B", ...extra } });
const groupUpdate = (id = 42, extra: Record<string, unknown> = {}) => ({ update_id: id,
  message: { message_id: id + 100, from: { id: 7 }, chat: { id: Number(GROUP), type: "supergroup" }, text: "Ada", ...extra } });
const header = "x-telegram-bot-api-secret-token";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Factory = (config: Record<string, unknown>, options: { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
  auth: ServeAuthHandlers; draining: () => boolean; stopped?: () => boolean; fetch: typeof fetch; inbox: ChannelInbox }) => Mount;
async function factory(): Promise<Factory> {
  const modulePath = "./channels-telegram.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createTelegramChannelMount, "Telegram channel mount must be implemented").toBeTypeOf("function");
  return module!.createTelegramChannelMount;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
const limited = (seconds: number) => Response.json({ ok: false, error_code: 429, description: `Too Many Requests: retry after ${seconds}`, parameters: { retry_after: seconds } }, { status: 429 });
const refused = (description = "Bad Request: message to edit not found") => Response.json({ ok: false, error_code: 400, description }, { status: 400 });
type Call = { t: number; method: string; body: Record<string, unknown>; ok: boolean; retryAfter?: number };
async function serve(options: { channel?: Record<string, unknown>; durable?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const createMount = await factory();
  const token = secret(), upstreamToken = secret(), botToken = `123456789:${secret()}`, secretToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [], seen: string[] = [];
  const posts: Call[] = [];
  const state = { hold: true, output: "Plan A costs less than plan B.", status: "succeeded", refuseStream: false,
    /** Answers the nth call (1-based) of a Bot API method instead of accepting it. */
    answer: undefined as undefined | ((method: string, nth: number, t: number) => Response | undefined) };
  const boundAuth = bindThreadResourceAuth({}, { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id) } } as unknown as StudioDevStore)!;
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      seen.push(`${method} ${url.pathname}`);
      const body = raw ? JSON.parse(raw) : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") return reply({ threads: [], total: 0, nextOffset: null });
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
      }
      const getThread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (getThread && method === "GET") { const thread = threads.find(t => t.id === getThread[1]); return reply(thread ?? { error: { code: "not_found", message: "x" } }, thread ? 200 : 404); }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const known = runs.find(run => run.threadId === start[1]);
        if (known) return reply(known, 202);
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => { try { reply({ ...run, status: state.status, output: state.status === "succeeded" ? state.output : null }); } catch { /* connection gone */ } };
        if (state.hold) held.push(answer); else answer(); return;
      }
      const stream = /^\/studio\/v1\/runs\/([^/]+)\/stream$/.exec(url.pathname);
      if (stream && method === "GET") {
        if (state.refuseStream) return reply({ error: { code: "not_found", message: "x" } }, 404);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); return;
      }
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const store = options.durable ? await StudioDevStore.open({ location: path.join(await (async () => {
    const root = fileURLToPath(new URL("../../../../../.omega/channel-stream-fixture/", import.meta.url)); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "fixture-")); cleanups.push(() => rm(dir, { recursive: true, force: true })); return dir; })(), "inbox.sqlite") }) : undefined;
  if (store) cleanups.push(async () => { store.close(); });
  let inbound = 0, sentCount = 0;
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop()!, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const nth = posts.filter(post => post.method === method).length + 1, t = Date.now() - inbound;
    let response = state.answer?.(method, nth, t);
    if (response === undefined) {
      if (method === "sendMessage") { sentCount += 1; response = Response.json({ ok: true, result: { message_id: 899 + sentCount } }); }
      else if (method === "editMessageText") response = Response.json({ ok: true, result: { message_id: body["message_id"] } });
      else response = Response.json({ ok: true, result: true });
    }
    const json = await response.clone().json() as { ok: boolean; parameters?: { retry_after?: number } };
    posts.push({ t, method, body, ok: json.ok === true, ...(json.parameters?.retry_after === undefined ? {} : { retryAfter: json.parameters.retry_after }) });
    return response;
  };
  const make = () => createMount(base(options.channel), { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport,
    inbox: store ? new ChannelInbox({ store }) : new ChannelInbox() });
  let mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: boundAuth,
    mounts: [{ name: "telegram-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  // The closes wait on faked timers, so the clock is stepped until they are done.
  cleanups.push(async () => {
    release(); let done = false;
    void Promise.allSettled([front.close(100), mount.close(0)]).then(() => { done = true; });
    for (let i = 0; i < 400 && !done; i += 1) { await vi.advanceTimersByTimeAsync(50); await nap(2); }
  });
  let seq = 0;
  const frameText = (text: string) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: "agent", text, model: null, turn: 1, callId: "call-1" } })}\n\n`;
  const calls = (method: string) => posts.filter(post => post.method === method);
  /** Moves the faked clock by `ms` in 50 ms slices so each call and timer settles in order. */
  const advance = async (ms: number) => { for (let left = ms; left > 0; left -= STEP) { await vi.advanceTimersByTimeAsync(Math.min(STEP, left)); await nap(2); } };
  const api = {
    posts, seen, state, runs, calls, release, advance,
    /** Milliseconds since the inbound update. */
    now: () => Date.now() - inbound,
    /** Runs the fake clock up to `ms` after the inbound update. */
    async until(ms: number) { const left = ms - (Date.now() - inbound); if (left > 0) await advance(left); },
    async post(value: unknown = privateUpdate()) {
      inbound = Date.now();
      return fetch(`http://127.0.0.1:${front.port}/channels/telegram/greet`, { method: "POST", headers: { [header]: secretToken }, body: JSON.stringify(value) });
    },
    async emit(text: string) { const frame = frameText(text); backlog.push(frame); for (const s of streams) s.write(frame); await nap(10); },
    connected: () => until(() => streams.length > 0, "the run stream"),
    /** Releases the run and runs the clock until the mount has delivered and settled. */
    async finish(maxMs = 120_000) {
      release(); let done = false; void mount.settled().then(() => { done = true; });
      for (let spent = 0; !done && spent < maxMs; spent += STEP) { await vi.advanceTimersByTimeAsync(STEP); await nap(2); }
      expect(done, "the mount settles").toBe(true);
    },
    /** One model frame of ` wN` every `every` ms from now until `ms` after the inbound update. */
    async words(untilMs: number, every = 250, from = 0) {
      for (let i = from; api.now() < untilMs; i += 1) { await api.emit(i === 0 ? "w0" : ` w${i}`); await advance(every); }
    },
    async restart() { const closed = mount.close(0); for (let i = 0; i < 20; i += 1) { await vi.advanceTimersByTimeAsync(STEP); await nap(2); } await closed; mount = make(); },
    /** Visible changes (accepted calls) in time order. */
    changes: () => posts.filter(post => post.ok && ["sendChatAction", "sendMessageDraft", "sendMessage", "editMessageText"].includes(post.method)),
    /** The longest stretch with no accepted visible call in [0, end]. */
    worstGap(end: number) {
      let last = 0, worst = 0;
      for (const call of api.changes().filter(c => c.t <= end)) { worst = Math.max(worst, call.t - last); last = call.t; }
      return Math.max(worst, end - last);
    }
  };
  return api;
}
type Fixture = Awaited<ReturnType<typeof serve>>;
const messageCalls = (f: Fixture) => f.posts.filter(post => ["sendMessage", "sendMessageDraft", "editMessageText", "deleteMessage"].includes(post.method));
const alerts = (f: Fixture) => f.calls("sendMessage").filter(call => call.body["disable_notification"] !== true).length;
const gapsOf = (calls: Call[]) => calls.slice(1).map((call, i) => call.t - calls[i]!.t);
const drafts = (f: Fixture) => f.calls("sendMessageDraft");
// A failed run's reply takes the place of the shown text (grade r1 fix a): no kept text and no "Stopped: " label.
const marked = (_shown: string) => CHANNEL_RUN_TEXT.failed;

describe("Telegram private chat: drafts", { timeout: 90_000 }, () => {
  it("shows Thinking and typing at once, then a draft every 1.2 s with the newest whole words, and ends with one alerting sendMessage", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.words(10_000);
    const ds = drafts(f), first = ds[0]!;
    expect(first.t).toBeLessThanOrEqual(1_000); expect(first.body["text"]).toBe("Thinking…");
    expect(f.calls("sendChatAction")[0]?.t).toBeLessThanOrEqual(1_000);
    expect(f.calls("sendChatAction")[0]?.body).toEqual({ chat_id: PRIVATE, action: "typing" });
    const id = first.body["draft_id"]; expect(Number.isSafeInteger(id) && (id as number) > 0).toBe(true);
    expect(ds.every(call => call.body["draft_id"] === id && call.body["chat_id"] === PRIVATE && call.body["message_thread_id"] === undefined)).toBe(true);
    const texts = ds.map(call => String(call.body["text"]));
    expect(texts[1]).toMatch(/^w0( w\d+)*$/); // the first answer text comes by about one second
    expect(ds[1]!.t).toBeLessThanOrEqual(1_300);
    for (let i = 2; i < texts.length; i += 1) expect(texts[i]!.startsWith(texts[i - 1]!)).toBe(true); // only growth, whole words
    const textGaps = gapsOf(ds.slice(1));
    expect(textGaps.length).toBeGreaterThan(6);
    for (const gap of textGaps) { expect(gap).toBeGreaterThanOrEqual(1_150); expect(gap).toBeLessThanOrEqual(1_700); }
    expect(f.calls("sendMessage")).toEqual([]); expect(f.calls("editMessageText")).toEqual([]); expect(f.calls("deleteMessage")).toEqual([]);
    expect(f.worstGap(10_000)).toBeLessThanOrEqual(1_700);
    await f.finish();
    expect(f.calls("sendMessage").map(call => call.body)).toEqual([{ chat_id: PRIVATE, text: "Plan A costs less than plan B.", reply_parameters: { message_id: 141 } }]);
    expect(alerts(f)).toBe(1); expect(f.calls("editMessageText")).toEqual([]); expect(f.calls("deleteMessage")).toEqual([]);
  });
  it("refreshes the Thinking draft before it expires and keeps typing when the run stream is refused", async () => {
    const f = await serve(); f.state.refuseStream = true; await f.post(); await nap(100);
    await f.until(45_000);
    expect(drafts(f).map(call => [call.body["text"], Math.round(call.t / 10_000)])).toEqual([["Thinking…", 0], ["Thinking…", 2], ["Thinking…", 4]]);
    expect(drafts(f).every(call => call.t <= 41_000)).toBe(true);
    expect(f.worstGap(45_000)).toBeLessThanOrEqual(2_600);
    expect(f.calls("sendMessage")).toEqual([]);
    await f.finish();
    expect(f.calls("sendMessage")).toHaveLength(1); expect(alerts(f)).toBe(1);
  });
  it("stops drafting after a refused draft, keeps the typing cue, and sends the final at run end", async () => {
    const f = await serve(); f.state.answer = (method, nth) => method === "sendMessageDraft" && nth === 3 ? refused("Bad Request: draft refused") : undefined;
    await f.post(); await f.connected(); await f.words(10_000);
    expect(drafts(f)).toHaveLength(3);
    expect(f.worstGap(10_000)).toBeLessThanOrEqual(2_600);
    expect(f.calls("sendChatAction").length).toBeGreaterThanOrEqual(3);
    await f.finish();
    expect(f.calls("sendMessage")).toHaveLength(1); expect(alerts(f)).toBe(1);
    expect(f.calls("editMessageText")).toEqual([]); expect(f.calls("deleteMessage")).toEqual([]); expect(drafts(f)).toHaveLength(3);
  });
  it("waits Retry-After on a draft 429, then resumes with the newest text while typing continues", async () => {
    const f = await serve(); f.state.answer = (method, nth) => method === "sendMessageDraft" && (nth === 3 || nth === 4) ? limited(2) : undefined;
    await f.post(); await f.connected(); await f.words(10_000);
    const ds = drafts(f), refusedAt = ds.filter(call => !call.ok);
    expect(refusedAt).toHaveLength(2);
    const next = ds.find(call => call.ok && call.t > refusedAt[1]!.t)!;
    expect(next.t - refusedAt[1]!.t).toBeGreaterThanOrEqual(2_000); expect(next.t - refusedAt[1]!.t).toBeLessThanOrEqual(2_600);
    expect(String(next.body["text"]).split(" ").length).toBeGreaterThan(String(refusedAt[1]!.body["text"]).split(" ").length);
    expect(f.worstGap(10_000)).toBeLessThanOrEqual(2_600);
    await f.finish(); expect(alerts(f)).toBe(1); expect(f.calls("sendMessage")).toHaveLength(1);
  });
  it("stops after 30 s of waits when every draft is throttled, keeps typing, and the final still goes at run end", async () => {
    const f = await serve(); f.state.answer = method => method === "sendMessageDraft" ? limited(1) : undefined;
    await f.post(); await f.connected(); await f.words(40_000, 500);
    expect(drafts(f).length).toBeLessThan(40); expect(drafts(f).every(call => call.t <= 36_000)).toBe(true);
    expect(f.calls("sendChatAction").length).toBeGreaterThan(14); expect(f.worstGap(40_000)).toBeLessThanOrEqual(2_600);
    await f.finish();
    expect(f.calls("sendMessage")).toHaveLength(1); expect(alerts(f)).toBe(1);
  });
  it("ends a failed run with one sendMessage that holds the reply for the run in place of the shown text", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit("Plan A costs less."); await f.until(2_600); const shown = String(drafts(f).at(-1)!.body["text"]);
    expect(shown).toBe("Plan A costs less."); await f.finish();
    expect(f.calls("sendMessage").map(call => call.body["text"])).toEqual([marked("Plan A costs less.")]);
    expect(alerts(f)).toBe(1); expect(f.calls("editMessageText")).toEqual([]); expect(f.calls("deleteMessage")).toEqual([]);
  });
  it("ends a failed run before any text with the fixed reply alone, and an empty reply with the stream's no-answer line", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected(); await f.until(3_000); await f.finish();
    expect(f.calls("sendMessage").map(call => call.body["text"])).toEqual([CHANNEL_RUN_TEXT.failed]); expect(alerts(f)).toBe(1);
    const g = await serve(); g.state.output = ""; await g.post(); await g.connected(); await g.until(3_000); await g.finish();
    expect(g.calls("sendMessage").map(call => call.body["text"])).toEqual([NO_ANSWER_EMPTY]); expect(alerts(g)).toBe(1);
  });
  it("sends no typing with indicators off and no draft with streaming off", async () => {
    const f = await serve({ channel: { indicators: false } }); await f.post(); await f.connected(); await f.words(3_000); await f.finish();
    expect(f.calls("sendChatAction")).toEqual([]); expect(drafts(f).length).toBeGreaterThan(1);
    const g = await serve({ channel: { streaming: false } }); await g.post(); await nap(100); await g.until(6_000); await g.finish();
    expect(drafts(g)).toEqual([]); expect(g.calls("sendMessage")).toHaveLength(1); expect(g.calls("sendChatAction").length).toBeGreaterThanOrEqual(2);
  });
  it("keeps message calls inside the per-chat bucket of two at once and one a second after", async () => {
    const f = await serve(); await f.post(); await f.connected(); await f.words(6_000, 100);
    const stamps = messageCalls(f).map(call => call.t);
    for (let i = 0; i < stamps.length; i += 1) expect(stamps.filter(t => t <= stamps[i]! && t > stamps[i]! - 3_000).length).toBeLessThanOrEqual(5);
    await f.finish();
  });
});

describe("Telegram group chat: one message, edited", { timeout: 90_000 }, () => {
  it("sends typing at once, the first words as one alerting message by about one second, and edits 3.5 s apart with typing 1.5 s after each", async () => {
    const f = await serve(); await f.post(groupUpdate()); await f.connected();
    await f.words(12_000);
    expect(f.calls("sendChatAction")[0]!.t).toBeLessThanOrEqual(1_000);
    const send = f.calls("sendMessage")[0]!; expect(send.t).toBeLessThanOrEqual(1_300); expect(send.t).toBeGreaterThanOrEqual(0);
    expect(send.body).toMatchObject({ chat_id: GROUP, reply_parameters: { message_id: 142 } }); expect(send.body["disable_notification"]).toBeUndefined();
    expect(String(send.body["text"])).toMatch(/^w0( w\d+)*$/);
    const edits = f.calls("editMessageText");
    expect(edits.length).toBeGreaterThanOrEqual(3);
    for (const gap of gapsOf([send, ...edits])) { expect(gap).toBeGreaterThanOrEqual(3_500); expect(gap).toBeLessThanOrEqual(4_100); }
    for (const edit of [send, ...edits.slice(0, -1)]) {
      const typing = f.calls("sendChatAction").find(call => call.t > edit.t && call.t <= edit.t + 1_800);
      expect(typing, `typing after the change at ${edit.t}`).toBeDefined(); expect(typing!.t - edit.t).toBeGreaterThanOrEqual(1_400);
    }
    expect(f.worstGap(12_000)).toBeLessThanOrEqual(2_100);
    expect(drafts(f)).toEqual([]); expect(f.calls("deleteMessage")).toEqual([]);
    await f.finish();
    expect(f.calls("sendMessage")).toHaveLength(1); expect(alerts(f)).toBe(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: GROUP, message_id: 900, text: "Plan A costs less than plan B." });
    expect(f.calls("deleteMessage")).toEqual([]);
  });
  it("keeps edits inside 20 a minute and sends no message call beyond the bucket", async () => {
    const f = await serve(); await f.post(groupUpdate()); await f.connected(); await f.words(60_000, 500);
    const stamps = messageCalls(f).map(call => call.t);
    expect(stamps.length).toBeLessThanOrEqual(20);
    for (let i = 0; i < stamps.length; i += 1) expect(stamps.filter(t => t <= stamps[i]! && t > stamps[i]! - 60_000).length).toBeLessThanOrEqual(20);
    expect(f.worstGap(60_000)).toBeLessThanOrEqual(2_100);
    await f.finish();
  });
  it("never deletes and reposts while working: a refused edit stops the edits, the draft and cue stay, and the end is one silent final then one delete", async () => {
    const f = await serve(); f.state.answer = method => method === "editMessageText" ? refused() : undefined;
    await f.post(groupUpdate()); await f.connected(); await f.words(14_000);
    expect(f.calls("editMessageText")).toHaveLength(1); expect(f.calls("deleteMessage")).toEqual([]); expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.worstGap(14_000)).toBeLessThanOrEqual(2_600);
    await f.finish();
    const sends = f.calls("sendMessage");
    expect(sends).toHaveLength(2); expect(sends[1]!.body).toMatchObject({ text: "Plan A costs less than plan B.", disable_notification: true });
    expect(alerts(f)).toBe(1);
    expect(f.calls("deleteMessage").map(call => call.body)).toEqual([{ chat_id: GROUP, message_id: 900 }]);
    const order = f.posts.map(post => post.method); expect(order.lastIndexOf("deleteMessage")).toBeGreaterThan(order.lastIndexOf("sendMessage"));
  });
  it("waits Retry-After on an edit 429 and resumes with the newest text while typing continues", async () => {
    const f = await serve(); f.state.answer = (method, nth) => method === "editMessageText" && nth <= 2 ? limited(2) : undefined;
    await f.post(groupUpdate()); await f.connected(); await f.words(14_000);
    const edits = f.calls("editMessageText"), bad = edits.filter(call => !call.ok);
    expect(bad).toHaveLength(2);
    // The wait is Retry-After (2 s, at most 10% more) and the next edit is also 3.5 s after the refused one started.
    const next = edits.find(call => call.ok)!; expect(next.t - bad[1]!.t).toBeGreaterThanOrEqual(2_000); expect(next.t - bad[1]!.t).toBeLessThanOrEqual(4_000);
    expect(String(next.body["text"]).length).toBeGreaterThan(String(bad[1]!.body["text"]).length);
    expect(f.worstGap(14_000)).toBeLessThanOrEqual(2_600);
    await f.finish(); expect(alerts(f)).toBe(1); expect(f.calls("deleteMessage")).toEqual([]);
  });
  it("when every edit is throttled the previews stop after 30 s of waits, the cue stays, and the final falls back to one silent message and one delete", async () => {
    const f = await serve(); f.state.answer = method => method === "editMessageText" ? limited(5) : undefined;
    await f.post(groupUpdate()); await f.connected(); await f.words(45_000, 500);
    expect(f.calls("editMessageText").length).toBeLessThanOrEqual(7); expect(f.calls("editMessageText").every(call => call.t <= 40_000)).toBe(true);
    expect(f.worstGap(45_000)).toBeLessThanOrEqual(2_600);
    const before = f.calls("editMessageText").length;
    await f.finish();
    expect(f.calls("editMessageText").length - before).toBeLessThanOrEqual(6); // the first attempt and up to five retries
    expect(f.calls("sendMessage").at(-1)!.body).toMatchObject({ text: "Plan A costs less than plan B.", disable_notification: true });
    expect(alerts(f)).toBe(1); expect(f.calls("deleteMessage")).toHaveLength(1);
  });
  it("shows typing every 2.5 s and ends with one alerting sendMessage when the run stream is refused", async () => {
    const f = await serve(); f.state.refuseStream = true; await f.post(groupUpdate()); await nap(100); await f.until(10_000);
    expect(f.calls("sendChatAction")[0]!.t).toBeLessThanOrEqual(1_000); expect(f.worstGap(10_000)).toBeLessThanOrEqual(2_600);
    expect(f.calls("sendChatAction").length).toBeGreaterThanOrEqual(4); expect(messageCalls(f)).toEqual([]);
    await f.finish();
    expect(f.calls("sendMessage")).toHaveLength(1); expect(alerts(f)).toBe(1); expect(f.calls("deleteMessage")).toEqual([]);
  });
  it("edits the draft to the reply for the run when the run fails, and an empty reply with nothing shown sends the empty line alone", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(groupUpdate()); await f.connected();
    await f.emit("Plan A costs less."); await f.until(2_000); await f.finish();
    expect(f.calls("editMessageText").at(-1)!.body).toEqual({ chat_id: GROUP, message_id: 900, text: marked("Plan A costs less.") });
    expect(f.calls("sendMessage")).toHaveLength(1); expect(f.calls("deleteMessage")).toEqual([]); expect(alerts(f)).toBe(1);
    const g = await serve(); g.state.output = ""; await g.post(groupUpdate()); await g.connected(); await g.until(2_000); await g.finish();
    expect(g.calls("sendMessage").map(call => call.body["text"])).toEqual([NO_ANSWER_EMPTY]); expect(alerts(g)).toBe(1);
  });
  it("a refused draft ends a failed run with one silent message holding the reply for the run, then one delete", async () => {
    const f = await serve(); f.state.status = "failed"; f.state.answer = method => method === "editMessageText" ? refused() : undefined;
    await f.post(groupUpdate()); await f.connected(); await f.emit("Plan A costs less."); await f.until(1_500); await f.finish();
    const sends = f.calls("sendMessage"); expect(sends).toHaveLength(2);
    expect(sends[1]!.body).toMatchObject({ text: marked("Plan A costs less."), disable_notification: true });
    expect(f.calls("deleteMessage")).toHaveLength(1); expect(alerts(f)).toBe(1);
  });
  it("sends typing and the reply into the topic the update came from", async () => {
    const f = await serve(); await f.post(groupUpdate(42, { message_thread_id: 10 })); await f.connected(); await f.emit("Plan A costs less."); await f.until(2_000);
    expect(f.calls("sendChatAction")[0]!.body).toEqual({ chat_id: GROUP, action: "typing", message_thread_id: 10 });
    expect(f.calls("sendMessage")[0]!.body).toMatchObject({ message_thread_id: 10 }); await f.finish();
  });
});

describe("Telegram restart", { timeout: 90_000 }, () => {
  it("sends one typing cue per active reply when the mount closes, and the resumed reply sends its cue before any text call", async () => {
    const f = await serve({ durable: true }); await f.post(); await f.connected(); await f.words(3_000);
    const before = f.calls("sendChatAction").length;
    await f.restart();
    const closing = f.calls("sendChatAction").slice(before); expect(closing.length).toBeGreaterThanOrEqual(1);
    const mark = f.posts.length, resumedAt = f.now();
    await until(() => f.seen.filter(line => line.endsWith("/join")).length >= 2, "the second join"); await f.advance(1_500);
    const after = f.posts.slice(mark); expect(after[0]?.method).toBe("sendChatAction");
    expect(after[0]!.t - resumedAt).toBeLessThanOrEqual(200);
    expect(after.findIndex(call => call.method === "sendMessageDraft")).toBeGreaterThan(0);
    await f.finish(); expect(alerts(f)).toBe(1);
  });
  it("a group reply continues by editing the recorded message after a restart", async () => {
    const f = await serve({ durable: true }); await f.post(groupUpdate()); await f.connected(); await f.words(2_000);
    expect(f.calls("sendMessage")).toHaveLength(1);
    const before = f.calls("sendChatAction").length; await f.restart();
    expect(f.calls("sendChatAction").length).toBeGreaterThan(before);
    const mark = f.posts.length;
    await until(() => f.seen.filter(line => line.endsWith("/join")).length >= 2, "the second join"); await f.advance(1_000);
    expect(f.posts.slice(mark)[0]?.method).toBe("sendChatAction");
    await f.finish();
    expect(f.calls("sendMessage")).toHaveLength(1); expect(f.calls("editMessageText").at(-1)?.body).toMatchObject({ message_id: 900, text: "Plan A costs less than plan B." });
  });
});

// Rulings Q1, Q3 and Q4 for a run's end. Fixture: the same fake Studio and stand-in Bot API; deterministic, not a live Telegram run.
const STUDIO_ERROR = "provider quota exceeded for account 12345";
const texts = (f: Fixture) => f.posts.map(post => String(post.body["text"] ?? ""));
describe("Telegram end of a run that failed, was cancelled, or ended empty", { timeout: 90_000 }, () => {
  it("Q1: failed run with nothing shown sends Core's fixed reply alone", async () => {
    for (const [status, fixed] of [["failed", CHANNEL_RUN_TEXT.failed], ["cancelled", CHANNEL_RUN_TEXT.cancelled]] as const) {
      for (const [chat, update] of [[PRIVATE, privateUpdate()], [GROUP, groupUpdate()]] as const) {
        const f = await serve(); f.state.status = status; await f.post(update); await f.connected();
        Object.assign(f.runs[0]!, { error: STUDIO_ERROR }); await f.until(3_000); await f.finish();
        // One message, the fixed sentence, through the final path: no stream line, no edit, no delete, Studio's error never shown.
        expect(f.calls("sendMessage").map(call => call.body["text"]), `${status} in ${chat}`).toEqual([fixed]);
        expect(f.calls("sendMessage")[0]!.body).toMatchObject({ chat_id: chat, reply_parameters: { message_id: Number(update.message.message_id) } });
        expect(alerts(f)).toBe(1); expect(f.calls("editMessageText")).toEqual([]); expect(f.calls("deleteMessage")).toEqual([]);
        expect(texts(f).some(text => text.includes(STUDIO_ERROR) || text.includes("Something went wrong") || text.includes("No answer was written"))).toBe(false);
      }
    }
  });
  it("Q1: failed run with text shown replaces the text with the reply for the run, with no label", async () => {
    for (const [status, fixed] of [["failed", CHANNEL_RUN_TEXT.failed], ["cancelled", CHANNEL_RUN_TEXT.cancelled]] as const) {
      const g = await serve(); g.state.status = status; await g.post(privateUpdate()); await g.connected();
      Object.assign(g.runs[0]!, { error: STUDIO_ERROR }); await g.emit("Plan A costs less."); await g.until(2_600);
      expect(String(drafts(g).at(-1)!.body["text"])).toBe("Plan A costs less."); await g.finish();
      // A private chat's drafts are not edited: one final holds the reply alone, with no dash line.
      expect(g.calls("sendMessage").map(call => call.body["text"])).toEqual([fixed]);
      expect(alerts(g)).toBe(1); expect(g.calls("editMessageText")).toEqual([]); expect(g.calls("deleteMessage")).toEqual([]);
      expect(texts(g).some(text => text.includes(STUDIO_ERROR) || text.includes("— ") || text.includes("stopped early"))).toBe(false);
      const f = await serve(); f.state.status = status; await f.post(groupUpdate()); await f.connected();
      Object.assign(f.runs[0]!, { error: STUDIO_ERROR }); await f.emit("Plan A costs less."); await f.until(2_000); await f.finish();
      // A group's preview is edited in place: the same message becomes the reply and nothing else is sent.
      expect(f.calls("sendMessage").map(call => call.body["text"])).toEqual(["Plan A costs less."]);
      expect(f.calls("editMessageText").map(call => call.body)).toEqual([{ chat_id: GROUP, message_id: 900, text: fixed }]);
      expect(f.calls("deleteMessage")).toEqual([]); expect(alerts(f)).toBe(1);
      expect(texts(f).some(text => text.includes(STUDIO_ERROR) || text.includes("— ") || text.includes("stopped early"))).toBe(false);
    }
  });
  it("Q1: succeeded run with empty output keeps the empty line", async () => {
    const f = await serve(); f.state.output = ""; await f.post(privateUpdate()); await f.connected();
    await f.emit("Plan A costs less."); await f.until(2_600); await f.finish();
    expect(f.calls("sendMessage").map(call => call.body["text"])).toEqual([`Plan A costs less.\n\n— ${INCOMPLETE_EMPTY}`]);
    const g = await serve(); g.state.output = ""; await g.post(privateUpdate()); await g.connected(); await g.until(3_000); await g.finish();
    expect(g.calls("sendMessage").map(call => call.body["text"])).toEqual([NO_ANSWER_EMPTY]);
    const h = await serve(); h.state.output = ""; await h.post(groupUpdate()); await h.connected();
    await h.emit("Plan A costs less."); await h.until(2_000); await h.finish();
    expect(h.calls("editMessageText").map(call => call.body["text"])).toEqual([`Plan A costs less.\n\n— ${INCOMPLETE_EMPTY}`]);
    for (const run of [f, g, h]) expect(texts(run).some(text => text.includes(CHANNEL_RUN_TEXT.failed) || text.includes(CHANNEL_RUN_TEXT.cancelled))).toBe(false);
  });
  it("Q3: the final after plain previews goes out as HTML and is re-sent as plain text when Telegram cannot parse it", async () => {
    const cannot = () => refused("Bad Request: can't parse entities: Unsupported start tag");
    const output = "Plan A costs **less** & more than plan B.", html = "Plan A costs <b>less</b> &amp; more than plan B.", plain = "Plan A costs less & more than plan B.";
    // A private chat: drafts carry no parse_mode, the final sendMessage does, and the refused final is re-sent as plain text.
    const f = await serve(); f.state.output = output; f.state.answer = (method, nth) => method === "sendMessage" && nth === 1 ? cannot() : undefined;
    await f.post(privateUpdate()); await f.connected(); await f.emit("Plan A costs **less** & more."); await f.until(2_600); await f.finish();
    expect(drafts(f).length).toBeGreaterThan(1); expect(drafts(f).every(call => call.body["parse_mode"] === undefined)).toBe(true);
    expect(String(drafts(f).at(-1)!.body["text"])).toBe("Plan A costs **less** & more.");
    const sends = f.calls("sendMessage");
    expect(sends.map(call => [call.body["text"], call.body["parse_mode"]])).toEqual([[html, "HTML"], [plain, undefined]]);
    // Accepted by Telegram, the final is sent once as HTML.
    const h = await serve(); h.state.output = output; await h.post(privateUpdate()); await h.connected(); await h.until(2_000); await h.finish();
    expect(h.calls("sendMessage").map(call => [call.body["text"], call.body["parse_mode"]])).toEqual([[html, "HTML"]]);
  });
  it("Q3: a group preview message carries no parse_mode and the refused final edit is re-sent as plain text", async () => {
    const cannot = () => refused("Bad Request: can't parse entities: Unsupported start tag");
    const output = "Plan A costs **less** & more than plan B.", html = "Plan A costs <b>less</b> &amp; more than plan B.", plain = "Plan A costs less & more than plan B.";
    // The preview message and its edits carry no parse_mode, the final edit does, and the refused edit is re-sent as plain text.
    const g = await serve(); g.state.output = output; g.state.answer = (method, nth) => method === "editMessageText" && nth === 1 ? cannot() : undefined;
    await g.post(groupUpdate()); await g.connected(); await g.emit("Plan A costs **less** & more."); await g.until(2_000); await g.finish();
    expect(g.calls("sendMessage").map(call => [call.body["text"], call.body["parse_mode"]])).toEqual([["Plan A costs **less** & more.", undefined]]);
    expect(g.calls("editMessageText").map(call => [call.body["text"], call.body["parse_mode"]])).toEqual([[html, "HTML"], [plain, undefined]]);
    expect(g.calls("deleteMessage")).toEqual([]);
  });
  it("Q4: a redriven message opens no second stream", async () => {
    // The first delivery fails (the final edit and the final send are refused); the in-process redrive 30 s later resumes through the recorded preview.
    const f = await serve(); f.state.answer = (method, nth) => method === "editMessageText" || (method === "sendMessage" && nth === 2) ? refused("Bad Request: refused") : undefined;
    await f.post(groupUpdate()); await f.connected(); await f.emit("Plan A costs less."); await f.until(2_000);
    expect(f.calls("sendMessage").map(call => call.body["text"])).toEqual(["Plan A costs less."]);
    await f.finish(); expect(f.calls("sendMessage")).toHaveLength(2); // the first final was refused
    await f.advance(31_000); await until(() => f.calls("sendMessage").length >= 3, "the redriven final"); await f.finish();
    // One preview message in all: the redrive sent the final as a new message and took the old preview down, and drafted or streamed nothing.
    expect(f.calls("sendMessage").map(call => call.body["text"])).toEqual(["Plan A costs less.", "Plan A costs less than plan B.", "Plan A costs less than plan B."]);
    expect(drafts(f)).toEqual([]);
    expect(f.seen.filter(line => line.endsWith("/stream"))).toHaveLength(1);
    expect(f.seen.filter(line => line.endsWith("/join"))).toHaveLength(1);
    expect(f.calls("deleteMessage").map(call => call.body)).toEqual([{ chat_id: GROUP, message_id: 900 }]);
  });
});
