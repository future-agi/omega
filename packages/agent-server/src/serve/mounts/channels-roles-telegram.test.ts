import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { resetBuckets } from "./channel-cue.js";
import { ChannelInbox } from "./channel-inbox.js";
import { CHANNEL_RUN_TEXT } from "./channel-send.js";
import { createTelegramChannelMount } from "./channels-telegram.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

// Fixtures copied from channels-telegram-fixes.test.ts: a fake Studio with a run stream that emits `messages` frames (with the
// LangGraph `message` the Studio producer adds) and a join held for release, plus a stand-in Telegram Bot API behind the mount's
// fetch option. A group chat (a supergroup, id 555) takes the edit-in-place path; every timer is faked.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  resetBuckets(); // the per-chat message bucket is shared process-wide; each fixture starts with a full one
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const realTimeout = globalThis.setTimeout; // the fixtures fake every timer; real waits are for the HTTP stand-ins
const nap = (ms = 60) => new Promise<void>(resolve => realTimeout(resolve, ms));
// While real I/O is awaited the faked clock creeps on, so the HTTP client's own timers (an idle socket is validated before reuse) fire.
async function waitFor(check: () => boolean, label = "condition") {
  for (let i = 0; i < 400; i += 1) { if (check()) return; if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(10); await nap(i < 20 ? 3 : 20); }
  throw new Error(`timed out waiting for ${label}`);
}
/** Waits for `work` while the faked clock is stepped on, for work that sleeps on a faked timer (a retry wait, a close grace). */
async function drive<T>(work: Promise<T>): Promise<T> {
  let done = false; const watched = work.finally(() => { done = true; });
  for (let i = 0; i < 2_400 && !done; i += 1) { if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(50); await nap(2); }
  return watched;
}
const base = { indicators: false, deploymentId: "fixture-deployment", entryId: "greet", allowedChats: ["-1001", "555"],
  botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" } };
const groupChatUpdate = { update_id: 41, message: { message_id: 141, from: { id: 7 }, chat: { id: 555, type: "supergroup" }, text: "Compare plan A and plan B" } };
const header = "x-telegram-bot-api-secret-token";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Frame = { text?: string | null; callId?: string; nodeId?: string; turn?: number; message?: Record<string, unknown> };
async function serve() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const token = secret(), upstreamToken = secret(), botToken = `123456789:${secret()}`, secretToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [];
  const posts: Array<{ method: string; body: Record<string, unknown> }> = [];
  const state = { hold: true, output: "Plan A costs less than plan B.", status: "succeeded" };
  const boundAuth = bindThreadResourceAuth({}, { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id) } } as unknown as StudioDevStore)!;
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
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
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); return;
      }
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  let nextId = 900;
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop()!;
    posts.push({ method, body: JSON.parse(String(init?.body)) });
    if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: nextId++ } });
    return Response.json({ ok: true, result: method === "deleteMessage" ? true : { message_id: 900 } });
  };
  const mount = createTelegramChannelMount(base, { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport, inbox: new ChannelInbox() }) as Mount;
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: boundAuth,
    mounts: [{ name: "telegram-roles", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await drive(Promise.allSettled([front.close(100), mount.close(100)])); });
  let seq = 0;
  const frameText = (frame: Frame) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: frame.nodeId ?? "agent", text: frame.text ?? null, model: null, turn: frame.turn ?? 1, callId: frame.callId ?? "call-1",
      ...(frame.message === undefined ? {} : { message: frame.message, metadata: { langgraph_node: frame.nodeId ?? "agent", langgraph_step: frame.turn ?? 1 } }) } })}\n\n`;
  const calls = (method: string) => posts.filter(post => post.method === method);
  return { posts, state, calls, release,
    post: () => fetch(`http://127.0.0.1:${front.port}/channels/telegram/greet`, { method: "POST", headers: { [header]: secretToken }, body: JSON.stringify(groupChatUpdate) }),
    async emit(frame: Frame) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); await nap(); },
    connected: () => waitFor(() => streams.length > 0, "the run stream"),
    /** Moves the faked clock by `ms` in 100 ms slices, so a Bot API call started in one slice finishes before the next. */
    async advance(ms: number) { for (let left = ms; left > 0; left -= 100) { await vi.advanceTimersByTimeAsync(Math.min(100, left)); await nap(2); } await nap(); },
    settle: () => drive(mount.settled()) };
}

// LangGraph pieces as the Studio producer frames them: `callId` is the message id, `message` the LangGraph message.
const ai = (id: string, text: string): Frame => ({ text, callId: id, message: { type: "AIMessageChunk", id, content: text } });
const TOOL_TEXT = "ROW secret-row-42.", HUMAN_TEXT = "HUMAN-ECHO-7 compare again.", TOOL_ERROR_TEXT = "Error: TOOL-FAIL-9 lookup refused.";
const tool: Frame = { text: TOOL_TEXT, callId: "tool-msg-1", nodeId: "tools", turn: 2,
  message: { type: "tool", id: "tool-msg-1", content: TOOL_TEXT, tool_call_id: "tool-call-1", name: "lookup", status: "success" } };
const human: Frame = { text: HUMAN_TEXT, callId: "human-msg-1", nodeId: "agent", turn: 2, message: { type: "human", id: "human-msg-1", content: HUMAN_TEXT } };
const toolError: Frame = { text: TOOL_ERROR_TEXT, callId: "tool-msg-2", nodeId: "tools", turn: 3,
  message: { type: "tool", id: "tool-msg-2", content: TOOL_ERROR_TEXT, tool_call_id: "tool-call-2", name: "lookup", status: "error" } };
const OTHER_TEXTS = ["secret-row-42", "HUMAN-ECHO-7", "TOOL-FAIL-9"];
// Group previews keep 3.5 s apart; each step here waits past that.
const STEP = 4000;

describe("Telegram previews and message roles", () => {
  it("tool, human and tool error frames leave the preview as it was, and an AI chunk then changes it", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit(ai("ai-msg-1", "Plan A costs less.")); await f.advance(STEP);
    const previews = () => [...f.calls("sendMessage"), ...f.calls("editMessageText")].map(call => call.body.text);
    expect(previews()).toEqual(["Plan A costs less."]);
    const before = f.posts.length;
    await f.emit(tool); await f.advance(STEP);
    await f.emit(human); await f.advance(STEP);
    await f.emit(toolError); await f.advance(STEP);
    expect(f.posts.length).toBe(before);
    for (const other of OTHER_TEXTS) expect(JSON.stringify(f.posts)).not.toContain(other);
    await f.emit(ai("ai-msg-2", "Plan B adds support.")); await f.advance(STEP);
    expect(f.calls("editMessageText").map(call => call.body.text)).toEqual(["Plan A costs less.\n\nPlan B adds support."]);
    f.release(); await f.settle();
  });

  it("a failed run whose frames include tool output replaces the AI text with the reply for the run, and no call carries the tool output", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit(ai("ai-msg-1", "Plan A costs less.")); await f.advance(STEP);
    await f.emit(tool); await f.advance(STEP);
    await f.emit(toolError); await f.advance(STEP);
    await f.emit(ai("ai-msg-2", "Plan B adds support.")); await f.advance(STEP);
    f.release(); await f.settle();
    for (const post of f.posts) for (const other of OTHER_TEXTS) expect(JSON.stringify(post.body)).not.toContain(other);
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: "555", message_id: 900,
      text: CHANNEL_RUN_TEXT.failed });
  });
});
